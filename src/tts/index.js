/**
 * 语音合成（TTS）：把她的回复变成一条语音发出去。
 *
 * 为什么单独成一个模块（而不是塞进 tools 或 channel）：
 *   · 它不是「模型主动去查」的工具，也不是「入站输入的转换」（那是 asr/），
 *     而是**出站内容的形态**——和「分段发送」是同一层，属于回复的投递方式。
 *   · 合成要能独立开关、独立报错、独立降级（合成不出来就回文字，内容不能丢）。
 *
 * 协议（2026-11-20 用真实 key 实测确认，见 DeepSeek 文档 guides/tts）：
 *   POST {baseUrl}/tools/tts
 *   body: { text, voice_id, format, filter_markdown }
 *   响应是**音频字节流**（不是 JSON）：format=wav 返回 audio/wav，边合成边返回。
 *
 * ⚠️ 端点不是 OpenAI 那套 `/audio/speech`（试那个会 404，probe 里踩过）。
 *
 * 实测数据（2026-11-20）：
 *   「你好，我是隆的助手，这是一条语音测试。」→ 200 / audio/wav / 174764 字节；
 *   把这段 wav 回喂 DeepSeek ASR，转写回「你好，我是龙的助手。这是一条语音测试。」（同音字差异，正常）。
 *
 * 计费：每 10,000 计费字符 3 元；**汉字算 2 个字符**，英文字母/数字/空格算 1 个。
 * 所以这里也要按同一口径估算，日志里如实写「多少计费字符」，别让人以为按字数算。
 */

/** 官方给的两个音色（没有自定义音色接口） */
export const VOICE_IDS = ['stella', 'tide']
export const DEFAULT_VOICE = 'stella'

/**
 * 计费字符（与官方口径一致：汉字 2、其他 1）。
 * 只用于日志与「太长就截断」的判断，不参与计费（计费在服务端算）。
 */
export function billedChars(text) {
  let n = 0
  for (const ch of String(text || '')) n += /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/.test(ch) ? 2 : 1
  return n
}

/**
 * 合成前的文本清理：语音里不该念出 Markdown 符号。
 * 官方有 filter_markdown，但那是「去掉格式」；这里再兜一层**念不出来的东西**
 * （代码块、链接 URL、表格分隔线），否则会听到 "asterisk asterisk" 这种噪音。
 */
export function speakableText(text, { maxChars = 300 } = {}) {
  let s = String(text || '')
    .replace(/```[\s\S]*?```/g, '（代码略）')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, '链接')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*\|.*\|\s*$/gm, '')
    .replace(/[*_~#>]+/g, '')
    .replace(/\s+\n/g, '\n')
    .trim()
  if (maxChars > 0 && billedChars(s) > maxChars) {
    // 按「计费字符」截断，但不要把一个字劈开：逐字符累加
    let out = ''
    let n = 0
    for (const ch of s) {
      n += /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/.test(ch) ? 2 : 1
      if (n > maxChars) break
      out += ch
    }
    s = out.trim() + '…'
  }
  return s
}

/**
 * @param {object} opts
 * @param {object} [opts.configStore] 每轮实时读配置（`/tts` 改完立即生效）
 * @param {object} [opts.providerStore] 复用 Provider 的 key（不在语音这里再配一遍）
 * @param {Function} [opts.fetchImpl] 注入 fetch（自检替掉真实网络）
 */
export function createTts({ configStore, config, providerStore, logger, fetchImpl } = {}) {
  const options = () => (configStore?.get?.() || config || {}).tts || {}
  const log = logger || { info() {}, warn() {}, debug() {} }
  let last = null

  /** 用哪家、有没有钥匙（默认复用 Provider，与 asr 同一套约定） */
  function providerInfo() {
    const opt = options()
    const id = opt.provider || 'deepseek'
    const p = providerStore?.get?.(id) || null
    if (!p) return { id, ok: false, reason: '没有这个服务商：' + id + '（/provider 查看）' }
    if (!p.apiKey) return { id, ok: false, reason: '服务商 ' + id + ' 没配密钥' }
    return { id, ok: true, baseUrl: p.baseUrl, apiKey: p.apiKey }
  }

  function available() {
    const opt = options()
    if (opt.enabled === false) return { ok: false, reason: '语音合成已关闭（/tts on 打开）' }
    const pv = providerInfo()
    if (!pv.ok) return { ok: false, reason: pv.reason }
    return { ok: true, reason: null }
  }

  /**
   * 合成一段语音。
   * @returns {Promise<{ok:boolean, buffer?:Buffer, format?:string, bytes?:number, chars?:number, ms:number, reason?:string}>}
   */
  async function synthesize(rawText) {
    const opt = options()
    const t0 = Date.now()
    const avail = available()
    if (!avail.ok) return { ok: false, ms: 0, reason: avail.reason }

    const text = speakableText(rawText, { maxChars: Number(opt.maxChars) || 300 })
    if (!text) return { ok: false, ms: 0, reason: '没有可朗读的文本' }
    const chars = billedChars(text)

    const pv = providerInfo()
    const format = opt.format === 'pcm' ? 'pcm' : 'wav'
    const voiceId = VOICE_IDS.includes(opt.voiceId) ? opt.voiceId : DEFAULT_VOICE
    const ac = new AbortController()
    const timeoutMs = Math.max(5000, Number(opt.timeoutMs) || 60000)
    const timer = setTimeout(() => ac.abort(), timeoutMs)
    try {
      const r = await (fetchImpl || fetch)(String(pv.baseUrl).replace(/\/+$/, '') + '/tools/tts', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + pv.apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text,
          voice_id: voiceId,
          format,
          // 朗读前去掉 Markdown 格式（官方参数；我们在 speakableText 里已经清过一遍，
          // 这一层留着是因为官方实现更完整，双重保险不冲突）
          filter_markdown: opt.filterMarkdown !== false
        }),
        signal: ac.signal
      })
      const ms = Date.now() - t0
      if (!r.ok) {
        // 把响应体留下来：400 = 文本没通过内容审核，429 = 并发超限，503/504 = 对方抖动
        const body = await r.text().catch(() => '')
        const reason = '合成接口 HTTP ' + r.status + (body ? '：' + body.slice(0, 200) : '')
        last = { ok: false, ms, reason, at: Date.now(), chars }
        return { ok: false, ms, reason }
      }
      const buffer = Buffer.from(await r.arrayBuffer())
      if (!buffer.length) {
        const reason = '合成接口返回了空音频'
        last = { ok: false, ms, reason, at: Date.now(), chars }
        return { ok: false, ms, reason }
      }
      last = { ok: true, ms, bytes: buffer.length, chars, format, voiceId, at: Date.now(), text }
      log.info('[tts] 合成完成 ' + ms + 'ms ' + buffer.length + 'B 计费字符=' + chars + ' 音色=' + voiceId)
      return { ok: true, ms, buffer, format, bytes: buffer.length, chars, voiceId, text }
    } catch (e) {
      const ms = Date.now() - t0
      const why = e.name === 'AbortError' ? '合成超时（' + timeoutMs + 'ms）' : e.message
      last = { ok: false, ms, reason: why, at: Date.now(), chars }
      log.warn('[tts] 合成失败：' + why)
      return { ok: false, ms, reason: why }
    } finally {
      clearTimeout(timer)
    }
  }

  const lastResult = () => (last ? { ...last } : null)

  function status() {
    const opt = options()
    const pv = providerInfo()
    const avail = available()
    return {
      enabled: opt.enabled !== false,
      provider: pv.id,
      providerOk: pv.ok,
      providerReason: pv.reason,
      voiceId: VOICE_IDS.includes(opt.voiceId) ? opt.voiceId : DEFAULT_VOICE,
      format: opt.format === 'pcm' ? 'pcm' : 'wav',
      maxChars: Number(opt.maxChars) || 300,
      timeoutMs: Number(opt.timeoutMs) || 60000,
      usable: avail.ok,
      usableReason: avail.reason,
      last
    }
  }

  return { synthesize, available, status, last: lastResult, _providerInfo: providerInfo }
}
