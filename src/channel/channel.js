/**
 * ClawBot 通道：长轮询收消息 + 发送消息 + 「正在输入」。
 *
 * 职责边界：只负责「通道」——消息收发、游标、重试、幂等。
 * 业务（命令/角色扮演）通过 onMessage 回调交给上层。
 */
import { apiRequest, assertBizOk, buildBaseInfo } from './http.js'
import { buildUploadMeta } from './media.js'
import { normalizeInbound, buildOutgoingText, buildOutgoingItem } from './messages.js'
import { chunkText, splitSegments } from '../util/text.js'
import { createSendLimiter, capSegments } from './limiter.js'
import { enqueuePending, readPending, writePending, pendingStats } from './pending.js'
import { safeInboundText } from '../logger.js'
import https from 'node:https'

/**
 * 解析 WAV → 单声道 s16le PCM + 采样率。
 *
 * ⚠️ **不要用现成的 WAV 解析器**（silk-wasm 的 isWav/getWavFileInfo 也不行）：
 * DeepSeek 的 TTS 是「边合成边返回」，返回的 WAV 头部 RIFF 长度是占位值
 * （实测 `riffSize=0xFFFFFFFF`，解析器报
 * 「Main chunk length (4294967303) does not match file size」直接抛错）。
 * asr/index.js 里解码 SILK 时也踩过同一个坑（那里自己写 WAV 头）。
 *
 * 所以这里只信 fmt 块里的参数，data 一律取到文件末尾。
 */
export function pcmFromWav(buf) {
  if (!buf || buf.length < 44) throw new Error('WAV 太短')
  if (buf.subarray(0, 4).toString('latin1') !== 'RIFF' || buf.subarray(8, 12).toString('latin1') !== 'WAVE') {
    throw new Error('不是 WAV 文件')
  }
  let off = 12
  let fmt = null
  let dataStart = -1
  while (off + 8 <= buf.length) {
    const id = buf.subarray(off, off + 4).toString('latin1')
    const size = buf.readUInt32LE(off + 4)
    const body = off + 8
    if (id === 'fmt ') {
      fmt = {
        audioFormat: buf.readUInt16LE(body),
        channels: buf.readUInt16LE(body + 2),
        sampleRate: buf.readUInt32LE(body + 4),
        bitsPerSample: buf.readUInt16LE(body + 14)
      }
    } else if (id === 'data') {
      dataStart = body
      break
    }
    // size 可能是假的（占位值），所以只借它找下一个块；找不到就退出，别死循环
    const next = body + (size === 0 ? 0 : size)
    if (next <= off) break
    off = next
  }
  if (!fmt) throw new Error('WAV 缺少 fmt 块')
  if (dataStart < 0) throw new Error('WAV 缺少 data 块')
  if (fmt.bitsPerSample !== 16) throw new Error('只支持 16 位 PCM（实际 ' + fmt.bitsPerSample + ' 位）')
  let pcm = buf.subarray(dataStart)
  // SILK 要单声道：双声道取左声道（与 DeepSeek ASR「双声道只识别左声道」同一口径）
  if (fmt.channels === 2) {
    const frames = Math.floor(pcm.length / 4)
    const mono = Buffer.alloc(frames * 2)
    for (let i = 0; i < frames; i++) pcm.copy(mono, i * 2, i * 4, i * 4 + 2)
    pcm = mono
  }
  if (!pcm.length) throw new Error('WAV 里没有音频数据')
  return { pcm, sampleRate: fmt.sampleRate, channels: fmt.channels }
}

/**
 * 线性插值重采样（16 位单声道 PCM）。
 *
 * 为什么需要：TTS 出来的是 24kHz，而微信语音（SILK）的标准采样率是 **16kHz**
 * ——入站那条真实语音就是 `sample_rate=16000`。24k 的 SILK 客户端放不出来
 * （实测：接口 ret=0、微信端不显示），所以必须先把 PCM 降到 16k。
 *
 * 语音场景不追求高保真：线性插值会有轻微高频损失，但对说话完全够用，
 * 而且不引入任何依赖（容器里没有 ffmpeg/sox）。
 */
function resamplePcm16(pcm, fromRate, toRate) {
  if (!pcm || !pcm.length || !fromRate || !toRate || fromRate === toRate) return pcm
  const inFrames = Math.floor(pcm.length / 2)
  if (!inFrames) return pcm
  const ratio = fromRate / toRate
  const outFrames = Math.max(1, Math.floor(inFrames / ratio))
  const out = Buffer.alloc(outFrames * 2)
  for (let i = 0; i < outFrames; i++) {
    const pos = i * ratio
    const i0 = Math.floor(pos)
    const i1 = Math.min(i0 + 1, inFrames - 1)
    const frac = pos - i0
    const s0 = pcm.readInt16LE(i0 * 2)
    const s1 = pcm.readInt16LE(i1 * 2)
    const v = Math.round(s0 + (s1 - s0) * frac)
    out.writeInt16LE(Math.max(-32768, Math.min(32767, v)), i * 2)
  }
  return out
}

/** SILK 文件头（与 asr 那边同一个判定：0x02 + `#!SILK`） */
const SILK_MAGIC = Buffer.from([0x02, 0x23, 0x21, 0x53, 0x49, 0x4c, 0x4b])
const detectSilk = (buf) => Boolean(buf && buf.length >= 7 && buf.subarray(0, 7).equals(SILK_MAGIC))

/**
 * silk-wasm 懒加载（与 asr 那边同样的理由：没装就如实报，不让整个服务起不来）。
 * 失败不缓存，下次再试。
 */
let silkCodecPromise = null
function loadSilkCodec() {
  if (!silkCodecPromise) {
    silkCodecPromise = import('silk-wasm')
      .then((m) => m)
      .catch(() => {
        silkCodecPromise = null
        return null
      })
  }
  return silkCodecPromise
}

/**
 * 从 WAV 头算时长（毫秒）；不是 WAV 或算不出就返回 0。
 *
 * 为什么要算：语音消息要带 playtime（客户端显示「3″」并按时长播放）。
 * 传 0 有些客户端会当成「未知时长」直接不播，所以能算就算。
 * 注意 data 段起点不能假设是 36（fmt 块可能更长），所以搜 `data` 标记。
 */
function wavDurationMs(buf) {
  try {
    if (!buf || buf.length < 44) return 0
    if (buf.subarray(0, 4).toString('latin1') !== 'RIFF') return 0
    const byteRate = buf.readUInt32LE(28)
    if (!byteRate) return 0
    const at = buf.indexOf('data', 12, 'latin1')
    const dataStart = at >= 0 ? at + 8 : 44
    const declared = at >= 0 ? buf.readUInt32LE(at + 4) : buf.length - 44
    // 有的实现把 data 长度写成 0xFFFFFFFF（见过），所以以实际字节数为上限
    const usable = Math.min(declared, buf.length - dataStart)
    if (usable <= 0) return 0
    return Math.round((usable / byteRate) * 1000)
  } catch (_) {
    return 0
  }
}

/**
 * 用**独立连接**上传一段字节流（不共用进程里的 keep-alive 连接池）。
 *
 * 为什么不用 fetch（2026-09-17 实测）：同一个进程里 media_type=1 连试 3 次全 500，
 * 紧接着 media_type=3 就 200；而**新起的进程**里同样 media_type=1 连试 4 次全 200。
 * 图片与文件很可能落在不同后端/不同连接上，而 app 里那一条（池里的）坏了 —— fetch 只能复用池子，
 * 换不掉。自己开 https 请求（`agent:false`）+ 短超时 + 拿全状态码/响应头/响应体，
 * 既能换新连接，也能把失败原因看仔细。
 * @returns {Promise<{status:number, headers:object, body:string, bytes:number, ms:number}>}
 */
function putBuffer(url, buf, timeoutMs, logger) {
  return new Promise((resolve, reject) => {
    let u
    try {
      u = new URL(url)
    } catch (e) {
      reject(new Error('上传地址不合法：' + url.slice(0, 60)))
      return
    }
    const t0 = Date.now()
    const req = https.request(
      {
        method: 'POST',
        hostname: u.hostname,
        port: u.port || 443,
        path: u.pathname + u.search,
        headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': buf.length },
        agent: false, // ← 关键：不复用连接池，每次都是新连接
        timeout: timeoutMs
      },
      (res) => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', (c) => {
          if (body.length < 4096) body += c
        })
        res.on('end', () =>
          resolve({ status: res.statusCode, headers: res.headers || {}, body, bytes: buf.length, ms: Date.now() - t0 })
        )
      }
    )
    req.on('timeout', () => {
      req.destroy(new Error('上传超时'))
    })
    req.on('error', (e) => reject(new Error('媒体上传失败：' + e.message)))
    logger?.debug?.(`媒体上传 ${u.hostname} ${buf.length}B…`)
    req.end(buf)
  })
}

const DEFAULT_LONGPOLL_MS = 35000
const CURSOR_KEY = 'channel.getUpdatesBuf'
const MAX_BACKOFF_MS = 30000

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * 把两条入站消息并成一条。
 * 用于「图文合并窗口」：用户先发图、隔一两秒再补一句话时，
 * 应当作为**一轮**处理，而不是先答图、再答那句话。
 */
function mergeInbounds(a, b) {
  const join = (x, y) => [x, y].filter((s) => s && String(s).trim()).join('\n')
  return {
    ...a,
    text: join(a.text, b.text),
    images: [...(a.images || []), ...(b.images || [])],
    files: [...(a.files || []), ...(b.files || [])],
    voices: [...(a.voices || []), ...(b.voices || [])],
    videos: [...(a.videos || []), ...(b.videos || [])],
    // 回复要用最新一条的 contextToken
    contextToken: b.contextToken || a.contextToken
  }
}

export class Channel {
  constructor({ credentials, store, config, logger, onMessage, dataDir, putImpl }) {
    this.creds = credentials
    this.store = store
    this.config = config
    this.logger = logger
    this.onMessage = onMessage
    this.dataDir = dataDir || null
    // 媒体上传那一步的实现（默认独立 https 连接，见 putBuffer）。
    // 留成可注入是为了自检能**换掉真实网络**来测重试/超时，不至于把测试变成联网测。
    this.putImpl = putImpl || putBuffer
    this.buf = store.get(CURSOR_KEY, '')
    this.running = false
    this.failures = 0
    this.seen = new Set() // 消息幂等（进程内）
    this.stoppedReason = null
    // 用户 → 最近一次的 context_token：后台委托的结果是「几分钟后才回的话」，
    // 那时早就不在任何一轮入站里了，得靠这份记录（同时落盘，重启不丢）
    this.lastTokens = new Map()
    // 图文合并窗口：userId → { inbound, timer, deadline, count }
    // 图片到达后不立即处理，先等 mergeWindowMs，看用户会不会补一句话。
    this.mergePending = new Map()
    // 出站限流：固定间隔无法兼顾「不触发」与「不慢」，改为 AIMD 自学习
    this.limiter = createSendLimiter({
      windowMs: config.reply?.windowMs ?? 15000,
      maxPerWindow: config.reply?.maxPerWindow ?? 6,
      minPerWindow: config.reply?.minPerWindow ?? 1,
      logger
    })
    // 待发队列补发状态机：同一时刻只跑一轮补发，避免定时器与「发送成功后顺手补发」撞车
    this.draining = false
    this.pendingBlockedUntil = 0
    // 定时兜底：长时间没有任何消息时也要把队列送出去。
    // unref 让它不阻止进程退出（selftest / 一次性脚本里不会把进程吊住）。
    const retryMs = Number(config.reply?.pendingRetryMs ?? 60000)
    if (retryMs > 0) {
      this.pendingTimer = setInterval(() => {
        this.drainPending().catch(() => {})
      }, retryMs)
      this.pendingTimer.unref?.()
    }
  }

  get baseUrl() {
    return this.creds.baseUrl
  }

  async start() {
    this.running = true
    // 连接起停通知失败不应阻断启动（网络抖动/接口变更均可容忍）
    try {
      await this.#notify('notifystart')
    } catch (err) {
      this.logger.warn('通知连接启动失败（忽略继续）：', err.message)
    }
    this.logger.info('ClawBot 通道已启动，开始长轮询收消息')
    // 上次停机前没发出去的内容还压在队列里 → 起来了就补发
    if (readPending(this.dataDir).length) {
      const n = readPending(this.dataDir).length
      this.logger.info(`发现 ${n} 条待发内容（上次未能送出），开始补发`)
      this.drainPending().catch(() => {})
    }
    this.loopPromise = this.#loop()
    return this.loopPromise
  }

  async stop(reason = 'manual') {
    if (!this.running) return
    this.running = false
    this.stoppedReason = reason
    // 停服时丢掉还压在合并窗口里的消息（不再回复）
    for (const p of this.mergePending.values()) clearTimeout(p.timer)
    this.mergePending.clear()
    this.logger.info('正在停止通道：', reason)
    await this.#notify('notifystop').catch(() => {})
  }

  async #notify(kind) {
    const path = `/ilink/bot/msg/${kind}`
    const resp = await apiRequest(this.baseUrl, path, {
      method: 'POST',
      body: { base_info: buildBaseInfo(this.config) },
      token: this.creds.token,
      cfg: this.config,
      timeout: 10000
    })
    return assertBizOk(resp, path)
  }

  async #loop() {
    while (this.running) {
      try {
        const resp = await this.#getUpdates()
        const timeoutMs = Number(resp?.longpolling_timeout_ms) || DEFAULT_LONGPOLL_MS
        if (resp?.get_updates_buf) {
          this.buf = resp.get_updates_buf
          this.store.set(CURSOR_KEY, this.buf) // 立即持久化游标，重启可续跑
        }
        this.failures = 0
        const msgs = Array.isArray(resp?.msgs) ? resp.msgs : []
        for (const raw of msgs) {
          await this.handleRaw(raw)
        }
        if (msgs.length === 0) await sleep(Math.min(timeoutMs, 1000))
      } catch (err) {
        if (!this.running) break
        if (err.code === 'TOKEN_INVALID') {
          this.logger.error('bot_token 已失效（errcode=-14），需要重新扫码登录。停止轮询。')
          this.running = false
          this.stoppedReason = 'token_invalid'
          this.onTokenInvalid?.()
          break
        }
        this.failures += 1
        const backoff = Math.min(2 ** this.failures * 500, MAX_BACKOFF_MS)
        this.logger.warn(`收消息失败(第 ${this.failures} 次)，${backoff}ms 后重试：`, err.message)
        await sleep(backoff)
      }
    }
  }

  async #getUpdates() {
    const path = '/ilink/bot/getupdates'
    const resp = await apiRequest(this.baseUrl, path, {
      method: 'POST',
      body: { get_updates_buf: this.buf, base_info: buildBaseInfo(this.config) },
      token: this.creds.token,
      cfg: this.config,
      timeout: 40000
    })
    return assertBizOk(resp, path)
  }

  /**
   * 处理一条原始入站消息（含图文合并窗口）。
   * 公开而非私有：这样 selftest 能直接喂消息验证合并时序，不用起长轮询。
   */
  async handleRaw(raw) {
    // 只处理用户消息；Bot 自身消息跳过
    if (raw?.message_type !== 1) return
    const id = raw?.message_id ?? raw?.client_id
    if (id != null) {
      if (this.seen.has(id)) return
      this.seen.add(id)
      if (this.seen.size > 2000) this.seen.clear()
    }
    const inbound = normalizeInbound(raw)
    if (inbound.userId && inbound.contextToken) {
      this.lastTokens.set(inbound.userId, inbound.contextToken)
      this.store.set('ctxToken:' + inbound.userId, inbound.contextToken)
    }
    // 含密钥的命令 / 粘贴的 JSON 一律脱敏，避免密钥写进 server.log（见 logger.safeInboundText）
    const kinds = [inbound.text ? 'text' : null, inbound.images?.length ? `image×${inbound.images.length}` : null, inbound.files?.length ? `file×${inbound.files.length}` : null, inbound.voices?.length ? `voice×${inbound.voices.length}` : null, inbound.videos?.length ? `video×${inbound.videos.length}` : null].filter(Boolean).join('+')
    this.logger.info(`← 收到消息 from=${inbound.userId} kind=${kinds || 'empty'} text=${safeInboundText(inbound.text)}`)
    // 文件诊断：只打印字段名
    if (inbound.files?.length) {
      for (const f of inbound.files) {
        const media = f.media || {}
        this.logger.info(
          `  文件 name=${f.file_name || '?'} len=${f.len || '?'} media 字段=[${Object.keys(media).join(',')}] full_url=${media.full_url ? '有' : '无'} aes_key=${media.aes_key ? '有' : '无'}`
        )
      }
    }
    // 图片诊断：只打印字段名，不打印 URL / key
    if (inbound.images?.length) {
      for (const img of inbound.images) {
        const media = img.media || {}
        this.logger.info(
          `  图片 media 字段=[${Object.keys(media).join(',')}] full_url=${media.full_url ? '有' : '无'} encrypt_query_param=${media.encrypt_query_param ? '有' : '无'} aes_key=${media.aes_key ? '有' : '无'} aeskey(hex)=${img.aeskey ? '有' : '无'} encrypt_type=${media.encrypt_type ?? '-'} mid_size=${img.midSize || 0}`
        )
      }
    }
    // 视频诊断：只打印字段名，不打印 URL / key
    if (inbound.videos?.length) {
      for (const v of inbound.videos) {
        const media = v.media || {}
        this.logger.info(
          `  视频 media 字段=[${Object.keys(media).join(',')}] full_url=${media.full_url ? '有' : '无'} encrypt_query_param=${media.encrypt_query_param ? '有' : '无'} aes_key=${media.aes_key ? '有' : '无'} aeskey(hex)=${v.aeskey ? '有' : '无'} encrypt_type=${media.encrypt_type ?? '-'} video_size=${v.videoSize || 0}`
        )
      }
    }
    // 语音诊断：只打印字段名，不打印 URL / key（协议文档没公开它的确切字段，
    // 这条日志是确认「真实的 voice_item 长什么样」的唯一入口，见 docs §10.41）
    //
    // 2026-11-20 补：出站语音要照抄入站结构，所以**字段值**也得看得见——
    // 第一版出站用了 WAV + duration/voice_size，接口 ret=0 但微信端不显示。
    // 现在把 encode_type / bits_per_sample / sample_rate / playtime 的真实值打出来，
    // 出站就按这几个抄（text 是平台自带的识别文字，出站不需要）。
    if (inbound.voices?.length) {
      for (const v of inbound.voices) {
        const media = v.media || {}
        const raw = v.raw || {}
        this.logger.info(
          `  语音 item 字段=[${(v.itemKeys || []).join(',')}] voice_item 字段=[${(v.fields || []).join(',')}] media 字段=[${Object.keys(media).join(',')}] full_url=${media.full_url ? '有' : '无'} aes_key=${media.aes_key ? '有' : '无'} aeskey(hex)=${v.aeskey ? '有' : '无'} duration=${v.duration || 0} 自带文字=${v.text ? '有' : '无'}`
        )
        this.logger.info(
          `  语音编码参数（出站照抄用）：encode_type=${raw.encode_type ?? '-'} bits_per_sample=${raw.bits_per_sample ?? '-'} sample_rate=${raw.sample_rate ?? '-'} playtime=${raw.playtime ?? '-'}`
        )
      }
    }
    const hasContent =
      Boolean(inbound.text) ||
      (inbound.images?.length || 0) > 0 ||
      (inbound.files?.length || 0) > 0 ||
      (inbound.voices?.length || 0) > 0 ||
      (inbound.videos?.length || 0) > 0
    if (!hasContent) {
      // 认不出来的内容**绝不静默丢弃**（2026-09-27）：协议文档没公开所有 item 形状，
      // 而静默失败最难查 —— 对方发了东西却什么都没有，连日志都要靠猜。
      // 这里把「类型 + 字段名」记下来，并交回上层回一句话（用户在微信里当场能看见）。
      const items = inbound.items || []
      if (items.length) {
        const info = items.map((it) => `type=${it?.type} 字段=[${Object.keys(it || {}).join(',')}]`).join(' ｜ ')
        this.logger.warn('收到无法识别的消息内容：' + info)
        try {
          await this.onMessage?.({ ...inbound, unknownItems: info })
        } catch (e) {
          this.logger.warn('回报「认不出来」时出错（忽略）：' + e.message)
        }
      }
      return
    }

    // ---- 图文合并窗口 ----
    // 聊天习惯常是「先发一张图，再补一句话」。如果图片一到就交给模型，
    // 就会先把图答了、紧接着又答那句话——所以要先把图压一会儿。
    //
    // 窗口策略：滑动 + 硬上限。
    //   每收到一条补充文本就往后顺延 windowMs，但总等待不超过 capMs
    //   （否则用户一直打字就会一直不回复）。
    const hasImage = (inbound.images || []).length > 0
    const hasOtherMedia =
      (inbound.files || []).length > 0 || (inbound.voices || []).length > 0 || (inbound.videos || []).length > 0
    const isPlainText = Boolean(inbound.text && inbound.text.trim()) && !hasImage && !hasOtherMedia
    const windowMs = Number(this.config.reply?.mergeWindowMs ?? 2500)
    const capMs = Math.max(windowMs, Number(this.config.reply?.mergeMaxWaitMs ?? 8000))

    const pending = this.mergePending.get(inbound.userId)
    if (pending) {
      if (isPlainText) {
        // 图后面补的话 → 并成一轮
        pending.inbound = mergeInbounds(pending.inbound, inbound)
        pending.count += 1
        const now = Date.now()
        const fireAt = Math.min(now + windowMs, pending.capAt)
        const left = fireAt - now
        if (left > 0) {
          clearTimeout(pending.timer)
          pending.fireAt = fireAt
          pending.timer = setTimeout(() => this.#flushPending(inbound.userId), left)
          this.logger.info(`[merge] 已并入后续文本，共 ${pending.count} 条，${left}ms 后再处理`)
          return
        }
        this.logger.info(`[merge] 已达总等待上限，立即处理 ${pending.count} 条`)
        await this.#flushPending(inbound.userId)
        return
      }
      // 其它类型（文件/视频/命令）不并入对话，先把待处理的发出去，避免串味
      await this.#flushPending(inbound.userId)
    }

    if (hasImage) {
      if (!(windowMs > 0)) {
        await this.#dispatchInbound(inbound)
        return
      }
      const now = Date.now()
      const timer = setTimeout(() => this.#flushPending(inbound.userId), windowMs)
      this.mergePending.set(inbound.userId, {
        inbound,
        timer,
        count: 1,
        capAt: now + capMs,
        fireAt: now + windowMs
      })
      this.logger.info(`[merge] 图片到达，先等 ${windowMs}ms 看是否有后续文本（总上限 ${capMs}ms）…`)
      return
    }

    await this.#dispatchInbound(inbound)
  }

  /** 合并窗口结束：把累积的消息当作一轮交给上层 */
  async #flushPending(userId) {
    const p = this.mergePending.get(userId)
    if (!p) return
    this.mergePending.delete(userId)
    clearTimeout(p.timer)
    if (p.count > 1) this.logger.info(`[merge] 窗口结束，${p.count} 条消息并为一轮处理`)
    await this.#dispatchInbound(p.inbound)
  }

  /**
   * 本轮处理允许花多久。
   *
   * 为什么不能写死 90s（2026-09-16 线上踩到）：
   *   · provider 自己的请求超时是 **120s**（client.js）——比 90s 还长，慢一轮就会被误判超时；
   *   · 委托的预算是「硬超时 × (1+续跑)」，默认就是 195s×2 —— 委托**必然**超时，
   *     用户收到的是一句「⚠️ 处理这条消息出错：消息处理超时（90s）」，
   *     而活还在后台跑，跑完的结果没处可去（日志里 03:56:07 就是这种）。
   * 所以底数取 150s（> provider 的 120s），长的活靠 `extendTimeout` **运行时申请**。
   */
  #handleTimeoutMs() {
    const v = Number(this.config.channel?.handleTimeoutMs)
    // 只有「没配 / 配成非正数」才回落默认；**不要**用 Math.max 抬下限——
    // 那样自检里配的 200ms 会被悄悄抬到 5s，测试就变成「以为在测超时，其实测了个寂寞」（踩过）
    return Number.isFinite(v) && v > 0 ? v : 150000
  }

  /**
   * 交给上层处理（带超时与错误回复）。
   * 第二个参数给上半层一个「申请延长本轮时限」的口子（委托这类真的要算很久的活必须能申请）。
   */
  async #dispatchInbound(inbound) {
    this.logger.info('[channel] 交由上层处理')
    const startedAt = Date.now()
    // 时长文案：过 1s 就说秒，否则说毫秒（自检里配的是 200ms，别显示成「超时（0s）」）
    const dur = (ms) => (ms >= 1000 ? Math.round(ms / 1000) + 's' : Math.round(ms) + 'ms')
    let deadline = startedAt + this.#handleTimeoutMs()
    let timer = null
    let rejectTurn = null
    let settled = false
    const arm = () => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        if (!settled && rejectTurn) {
          rejectTurn(new Error(`消息处理超时（${dur(deadline - startedAt)}）`))
        }
      }, Math.max(1, deadline - Date.now()))
      timer.unref?.()
    }
    /** 本轮申请延长时限；返回还剩多少毫秒（已结束/没给数就返回 0） */
    const extendTimeout = (ms) => {
      const add = Math.max(0, Number(ms) || 0)
      if (!add || settled) return 0
      deadline += add
      this.logger.info(`[channel] 本轮申请延长处理时间 +${dur(add)}（本轮总上限 ${dur(deadline - startedAt)}）`)
      arm()
      return Math.max(0, deadline - Date.now())
    }
    try {
      await Promise.race([
        this.onMessage?.(inbound, { extendTimeout }),
        new Promise((_, reject) => {
          rejectTurn = reject
          arm()
        })
      ])
    } catch (err) {
      this.logger.error('处理消息出错：', err.message)
      await this.sendText(inbound.userId, `⚠️ 处理这条消息出错：${err.message}`, inbound.contextToken).catch(() => {})
    } finally {
      settled = true
      clearTimeout(timer)
    }
  }

  /** 原始长文本发送：仅按长度切分，不做语义分段（用于导出 JSON） */
  async sendRaw(toUserId, text, contextToken) {
    await this.sendText(toUserId, text, contextToken)
  }

  /**
   * 发送单条文本（超长按长度切分，不拆分语义分段），用于 /cot 与 /export。
   *
   * 发不出去同样不丢：把**还没送出去的块**落盘排队（一次失败只影响它之后的块，
   * 已经送出去的块不会重复发）。但块数多于 pendingMaxChunks 时改为抛出：
   * 几百块的长导出塞进队列会撞上限，被丢掉的尾部就成了**静默截断**——
   * 那比「明确失败、请重新执行命令」更糟（/export 在容器内还留着副本）。
   */
  async sendText(toUserId, text, contextToken) {
    if (!text) return false
    const chunks = chunkText(text, this.config.reply?.maxCharsPerMessage || 1800)
    for (let i = 0; i < chunks.length; i++) {
      const ok = await this.sendTextMsg(toUserId, chunks[i], contextToken, { tries: 3, label: '文本' })
      if (!ok) {
        const rest = chunks.slice(i)
        const maxChunks = Number(this.config.reply?.pendingMaxChunks ?? 20)
        if (rest.length > maxChunks) {
          throw new Error(`文本发送失败（剩余 ${rest.length} 块超出排队上限，可能触发微信限流，稍后重新执行本命令）`)
        }
        const { queued } = enqueuePending(
          this.dataDir,
          rest.map((t) => ({ userId: toUserId, contextToken, text: t })),
          { cap: Number(this.config.reply?.pendingMaxItems ?? 500) }
        )
        this.logger.warn(`文本发送受阻，剩余 ${rest.length} 块已存入待发队列（队列 ${queued} 条），恢复后自动补发`)
        return false
      }
    }
    void this.drainPending()
    return true
  }

  /**
   * 这个用户**最后已知**的 context_token。
   *
   * 为什么需要（2026-09-16）：委托改成后台跑之后，「结果」是在几分钟之后才回的话，
   * 那时早就不在任何一轮入站里了。token 已在 `handleRaw` 里持久化（`ctxToken:<uid>`），
   * 这里只是把它读出来（内存里没有就回落到磁盘，重启也不丢）。
   * 过期了怎么办：`sendReply` 发不出去会落到**待发队列**（下次入站补发），不会默默丢掉。
   */
  lastTokenFor(userId) {
    if (!userId) return null
    if (this.lastTokens.has(userId)) return this.lastTokens.get(userId)
    try {
      return this.store.get('ctxToken:' + userId) || null
    } catch (_) {
      return null
    }
  }

  /**
   * 发送回复：按分句拆成多条消息逐条发送，条间加入拟人停顿。
   * （角色扮演提示词要求逐行分段，这里对应「像人类聊天逐条发送」）
   *
   * 分段条数上限（reply.maxSegmentsPerReply，默认 10）：
   *   实测一次回复超过约 10 条必现 ret=-2 prepare failed，且触发后数秒内
   *   连单条也发不出去。因此先把超长回复合并到上限以内，
   *   而不是等第 11 条擞墙后再把剩余内容挤成一条重试。
   */
  async sendReply(toUserId, text, contextToken) {
    if (!text) return false
    // 没给 token 就用「最后已知」的那个：委托结果这种「几分钟后才回的话」
    // 根本没有本轮 token 可传，而待发队列 / 只发文字的场景也会走这里。
    const token = contextToken || this.lastTokenFor(toUserId)
    const replyCfg = this.config.reply || {}
    const rawSegs = splitSegments(text, replyCfg)
    const maxSeg = Number(replyCfg.maxSegmentsPerReply ?? 10)
    const segs = capSegments(rawSegs, maxSeg)
    if (segs.length < rawSegs.length) {
      this.logger.info(`分段 ${rawSegs.length} 条超出上限 ${maxSeg}，已合并为 ${segs.length} 条`)
    }
    const base = replyCfg.segmentDelayMs ?? 1200
    const jitter = replyCfg.segmentJitterMs ?? 500
    this.logger.info(`→ 发送回复（${segs.length} 段）to=${toUserId} 额度=${this.limiter.quota}`)
    for (let i = 0; i < segs.length; i++) {
      this.logger.info(`   [${i + 1}/${segs.length}] ${JSON.stringify(segs[i].slice(0, 80))}`)
      const ok = await this.sendTextMsg(toUserId, segs[i], token, { tries: 3, label: `分段 ${i + 1}/${segs.length}` })
      if (!ok) {
        // 连续失败（多为限流）：把剩余内容合并成一条再试，能少发一条是一条
        const rest = segs.slice(i).join('\n')
        this.logger.warn('分段发送受阻，改为合并剩余 ' + (segs.length - i) + ' 段重试')
        const ok2 = await this.sendTextMsg(toUserId, rest, token, { tries: 2, label: '合并重试' })
        if (!ok2) {
          // ⚠️ 这里**绝对不能一抛了之**：抛出去等于这段内容从世界上消失——
          // 用户等半天什么都没收到，只在日志里留一行 WARN。
          // 改为落盘排队（data/pending-replies.json），限流恢复后由 drainPending 补发。
          const { queued, dropped } = enqueuePending(this.dataDir, [{ userId: toUserId, contextToken: token, text: rest }], {
            cap: Number(this.config.reply?.pendingMaxItems ?? 500)
          })
          this.logger.warn(`发送受阻，剩余内容已存入待发队列（队列 ${queued} 条），恢复后自动补发`)
          if (dropped) this.logger.error(`待发队列超过上限，丢弃了最旧的 ${dropped} 条（请检查微信侧限流是否长期未恢复）`)
          return false
        }
        return true
      }
      if (i < segs.length - 1) {
        // 拟人停顿：基础值 + 少量长度相关 + 随机抖动（避免固定节奏触发限流）
        await sleep(base + Math.min(segs[i].length * 8, 600) + Math.floor(Math.random() * jitter))
      }
    }
    // 这一轮全发出去，说明账号已经恢复 → 顺手把待发队列清一清
    void this.drainPending()
    return true
  }

  /**
   * 补发待发队列。
   *
   * 设计取舍：
   *   · 每条只试 1 次（tries:1）——它已经在队列里等过了，不在这里做三段重试，
   *     否则一轮补发能把窗口额度全耗光，正常对话反而被饿死；
   *   · 失败即**整轮停**：限流是账号级的，这一条发不出去后面多半也发不出去，
   *     继续硬撞只会把冷却拖得更长（limiter 注释里记着这个教训）；
   *   · 走同一个 limiter，不绕过限流——补发的是真内容，但不该享有特权。
   */
  async drainPending() {
    if (!this.dataDir) return { sent: 0, left: 0, skipped: true }
    if (this.draining) return { sent: 0, left: 0, skipped: true }
    const list = readPending(this.dataDir)
    if (!list.length) return { sent: 0, left: 0 }
    if (Date.now() < this.pendingBlockedUntil) return { sent: 0, left: list.length, skipped: true }
    this.draining = true
    try {
      let i = 0
      for (; i < list.length; i++) {
        const item = list[i]
        // 补发时优先用**最新**的 token：入队时那个往往已经过期了。
        // ⚠️ 顺序写反过一次（item.contextToken 优先）：待发队列里存的永远是入队那一刻的 token，
        //    而 iLink 的 context_token 只在会话活跃期有效。线上表现是
        //    「用户说话了，bot 也生成了回复，但补发一直 ret=-2 prepare failed」——
        //    因为它在拿十几天前的 token 反复重试最新的会话。必须让新 token 盖过旧的。
        const token = this.lastTokenFor(item.userId) || item.contextToken
        const ok = await this.sendTextMsg(item.userId, item.text, token, {
          tries: 1,
          label: '补发'
        })
        if (!ok) break
        this.logger.info('待发补发成功：' + JSON.stringify(String(item.text).slice(0, 40)))
      }
      const left = list.slice(i)
      // 只给「卡住的那一条」累加次数，方便日后判断是限流还是内容本身的问题
      if (left.length) left[0] = { ...left[0], tries: (left[0].tries || 0) + 1 }
      writePending(this.dataDir, left)
      if (i > 0) this.logger.info(`待发队列补发 ${i} 条，剩余 ${left.length} 条`)
      // 队头连续失败很多次就不再像「限流」了（限流是分钟级的，早该恢复）：
      // 说清楚，别让人只看见次数在涨（此时它会一直堵着后面的，这是已知取舍）
      if (left.length && left[0].tries === 10) {
        this.logger.error('待发队列队头连续 10 次补发失败：可能不是限流，而是这条内容本身发不出去（/pending 看预览）')
      }
      if (left.length && left[0].tries > 10) {
        const delay = Math.min(3600000, this.limiter.cooldownRemaining + 60000 * 2 ** Math.min(left[0].tries - 10, 6))
        this.pendingBlockedUntil = Date.now() + delay
        this.logger.warn(`待发队列暂停自动补发 ${Math.round(delay / 1000)} 秒（队头已失败 ${left[0].tries} 次）`)
      }
      return { sent: i, left: left.length }
    } finally {
      this.draining = false
    }
  }

  /** 待发队列概况（/status 用） */
  pendingStats() {
    return pendingStats(this.dataDir)
  }

  /**
   * 统一发送出口：取限流许可 → 发请求 → 校验业务 ret → 把结果反馈给限流器。
   *
   * 为何只在这里限流：
   *   旧实现里 #sendWithRetry 与 #sendOnce 各自调了一次 #throttle，
   *   同一条消息占两个窗口额度（实际吞吐只有配置的一半），
   *   而媒体发送（文件/图片）则完全没走限流。
   */
  async #sendMsg(msg, { tries = 3, label = '消息' } = {}) {
    const path = '/ilink/bot/sendmessage'
    for (let n = 0; n < tries; n++) {
      await this.limiter.acquire()
      try {
        const resp = await apiRequest(this.baseUrl, path, {
          method: 'POST',
          body: { msg, base_info: buildBaseInfo(this.config) },
          token: this.creds.token,
          cfg: this.config,
          timeout: 30000
        })
        // 诊断（临时）：语音发送 ret=0 但客户端不显示，需要看服务端到底回了什么
        // （有没有 msg_id / 有没有 warning / 是不是被静默丢弃）。
        if (label === '语音' && process.env.VOICE_DEBUG_RESULT !== '0') {
          this.logger.info('[voice-debug] sendmessage 响应=' + JSON.stringify(resp).slice(0, 500))
        }
        assertBizOk(resp, path)
        this.limiter.onSuccess()
        return true
      } catch (e) {
        if (e.ret === -2) this.limiter.onThrottled()
        const retriable = e.ret === -2 || e.code === 'ETIMEDOUT' || e.ret === undefined
        this.logger.warn(`发送失败（${label}，第 ${n + 1}/${tries} 次）：${e.message}`)
        if (!retriable || n === tries - 1) return false
        await sleep(1500 * (n + 1))
      }
    }
    return false
  }

  /**
   * 发送文本消息。
   * 公开（原为 #sendTextMsg）的两个理由：
   *   ① 它是通道**唯一的文本出口**，待发队列的补发要复用同一条路径；
   *   ② 测试需要能替换它（selftest 用假出口验证「发不出去 → 落盘 → 补发」）。
   */
  sendTextMsg(toUserId, text, contextToken, opts) {
    return this.#sendMsg(buildOutgoingText({ toUserId, text, contextToken }), opts)
  }

  /** 发送任意 item（图片/文件/视频） */
  #sendItem(toUserId, item, contextToken, opts) {
    return this.#sendMsg(buildOutgoingItem({ toUserId, item, contextToken, messageState: opts?.messageState }), opts)
  }

  /** 上传媒体到 CDN，返回 media 引用所需数据 */
  async #uploadMedia(buffer, mediaType, toUserId, maxBytes) {
    if (!buffer?.length) throw new Error('媒体内容为空')
    // ⚠️ 运行时护栏（2026-09-17 血案）：调用方**必须**传 Buffer。
    //    曾经 router.js 里的 sendImage 包装签名写成了 (buf)，而工具是按 fn(name, buf) 调的，
    //    于是**文件名**成了「媒体内容」：字符串也有 .length，所以校验一路通过，
    //    最后只在日志里看到一句莫名其妙的 HTTP 500（16 字节 = AES 补齐后的文件名长度），
    //    而工具又按设计退化成文件通道 → 用户收到的永远是「要点开的文件」。
    //    这里当场拦下：错的层自己报出来，别让人和日志都去猜。
    if (!Buffer.isBuffer(buffer)) {
      throw new Error(
        `媒体内容必须是 Buffer，实际是 ${typeof buffer}` +
          (typeof buffer === 'string' ? `（"${buffer.slice(0, 40)}"）` : '') +
          '——多半是调用方参数顺序错了：应为 (toUserId, buffer, ...)'
      )
    }
    const limit = maxBytes ?? this.config.media?.maxSendBytes ?? 20 * 1024 * 1024
    if (buffer.length > limit) throw new Error(`媒体过大（${buffer.length}B，上限 ${limit}B），暂不支持发送`)
    const tries = Math.max(1, Number(this.config.media?.uploadTries ?? 3))
    const timeoutMs = Math.max(5000, Number(this.config.media?.uploadTimeoutMs ?? 60000))
    let lastErr = null
    for (let i = 1; i <= tries; i++) {
      try {
        return await this.#uploadOnce(buffer, mediaType, toUserId, timeoutMs)
      } catch (e) {
        lastErr = e
        // 见下方注释：CDN 会偶发 500 / 卡住，所以换一个新 filekey 重试（每次上传都是新 key，重试安全）
        if (e && e.retryable === false) break
        if (i < tries) {
          this.logger.warn(`[upload] 第 ${i}/${tries} 次上传失败（${e.message}），换新 filekey 重试`)
          // 失败后**等一下**再试：三次挤在同一毫秒里往往撞到同一个后端（线上实测三条 500 全在同一秒）
          await sleep(400 * i)
        }
      }
    }
    throw lastErr
  }

  /**
   * 一次上传尝试（取地址 + PUT 密文）。
   *
   * 两件事都是线上实打实踩出来的（2026-09-17）：
   *   ① **PUT 必须自己带超时**：原来只有 getuploadurl 那一步有 30s 超时，PUT 是无保护的，
   *       CDN 卡住就会一直挂着 → 整轮被通道的 150s 判超时，用户收到「处理消息出错」。
   *   ② **CDN 会偶发 500 / 卡住**：探针里连续上传时，第一笔 200、第二笔就卡住不动了；
   *      线上也出现过两次「媒体上传失败 HTTP 500」（响应体空）。所以重试要有（见 #uploadMedia），
   *      并且 5xx/超时这类才重试，4xx（签名/参数错）重试没意义。
   */
  async #uploadOnce(buffer, mediaType, toUserId, timeoutMs) {
    const meta = buildUploadMeta(buffer)

    const upPath = '/ilink/bot/getuploadurl'
    const upResp = await apiRequest(this.baseUrl, upPath, {
      method: 'POST',
      body: {
        filekey: meta.filekey,
        media_type: mediaType,
        to_user_id: toUserId,
        rawsize: meta.rawsize,
        rawfilemd5: meta.rawfilemd5,
        filesize: meta.filesize,
        no_need_thumb: true,
        aeskey: meta.aeskeyHex,
        base_info: buildBaseInfo(this.config)
      },
      token: this.creds.token,
      cfg: this.config,
      timeout: 30000
    })
    assertBizOk(upResp, upPath)

    const uploadUrl = upResp.upload_full_url
    if (!uploadUrl || !/^https:\/\//i.test(uploadUrl)) {
      throw new Error('未获取到可信的上传地址（upload_full_url），响应字段=' + Object.keys(upResp).join(','))
    }
    // PUT **用自己的独立连接**（不用进程里那套 keep-alive 连接池）。
    // ⚠️ 2026-09-17 教训：这里当时把「图片全 500」归因于「app 里那条连接坏了」，**错了**。
    //    真因是调用方参数顺序（见 #uploadMedia 的 Buffer 护栏）：上传的是文件名字符串。
    //    独立连接 + 完整的失败诊断（host/status/已发字节数）倒是留了下来——
    //    正是日志里那句「16 字节已发出」把这个 bug 破了案。**失败路径必须保住诊断信息。**
    const putRes = await this.putImpl(uploadUrl, meta.cipher, timeoutMs, this.logger)
    if (putRes.status !== 200) {
      const host = (() => {
        try {
          return new URL(uploadUrl).host
        } catch (_) {
          return '?'
        }
      })()
      const err = new Error(
        `媒体上传失败 HTTP ${putRes.status}（host=${host}` +
          (putRes.headers.server ? ', server=' + putRes.headers.server : '') +
          `, ${putRes.bytes} 字节已发出）` +
          (putRes.body ? '：' + String(putRes.body).slice(0, 200) : '')
      )
      // 4xx = 签名/参数不对，重试也不会变好；5xx/429 = 对方抖动，值得重试
      if (!(putRes.status >= 500 || putRes.status === 429)) err.retryable = false
      throw err
    }
    const encryptedParam = putRes.headers['x-encrypted-param']
    if (!encryptedParam) throw new Error('上传响应缺少 x-encrypted-param')

    // ⚠️ 与官方实现对齐：media.aes_key 是「AES key 十六进制字符串」的 base64，
    // 不是 16 字节原始 key 的 base64（Buffer.from(hexString) 取的是 hex 的 ASCII 字节）。
    return {
      media: {
        encrypt_query_param: encryptedParam,
        aes_key: Buffer.from(meta.aeskeyHex).toString('base64'),
        encrypt_type: 1
      },
      aesKeyHex: meta.aeskeyHex,
      rawSize: meta.rawsize,
      encryptedSize: meta.filesize
    }
  }

  /**
   * 发送文件（.json 等）
   * @param {object} [opts] { lenAsNumber } 用于诊断 len 字段类型
   */
  async sendFile(toUserId, buffer, fileName, contextToken, opts = {}) {
    const up = await this.#uploadMedia(buffer, 3, toUserId)
    const item = {
      type: 4,
      file_item: {
        media: up.media,
        file_name: fileName,
        len: opts.lenAsNumber ? up.rawSize : String(up.rawSize)
      }
    }
    const ok = await this.#sendItem(toUserId, item, contextToken, { tries: 3, label: '文件 ' + fileName })
    if (!ok) throw new Error('文件发送失败（' + fileName + '）')
    this.logger.info(`→ 已发送文件 ${fileName}（${up.rawSize}B, len=${opts.lenAsNumber ? 'number' : 'string'}）`)
  }

  /** 发送图片 */
  async sendImage(toUserId, buffer, contextToken) {
    const up = await this.#uploadMedia(buffer, 1, toUserId)
    const item = {
      type: 2,
      image_item: { media: up.media, mid_size: up.encryptedSize }
    }
    const ok = await this.#sendItem(toUserId, item, contextToken, { tries: 3, label: '图片' })
    if (!ok) throw new Error('图片发送失败')
    this.logger.info(`→ 已发送图片（${up.rawSize}B）`)
  }

  /**
   * 发送语音消息。
   *
   * 协议形状**照抄入站**（2026-11-20 线上第一条真实语音确认）：
   *   voice_item 字段 = [media, encode_type, bits_per_sample, sample_rate, playtime, text]
   *
   * ⚠️ 第一版用 WAV + `duration`/`voice_size` 发送，接口返回成功（ret=0）但**微信端没显示**——
   *    也就是「服务端收下了，客户端不知道怎么解」。微信语音要 SILK，字段名也要用 playtime。
   *    这是「成功码 ≠ 送达」的典型：只看 ret=0 会以为发成功了。
   *
   * @param {object} [opts] { format, playtimeMs, sampleRate, mediaType, encodeType }
   */
  async sendVoice(toUserId, buffer, contextToken, opts = {}) {
    const mediaType = Number(opts.mediaType) || 4
    let sampleRate = Number(opts.sampleRate) || 16000

    // 2026-11-20 把能试的组合都试遍了，结论记在这里免得后来人重走一遍：
    //
    //   | 内容 | voice_item            | 结果 |
    //   |------|-----------------------|------|
    //   | SILK | 只有 media            | ret=-2 prepare failed |
    //   | SILK | media + 元数据        | **ret=0**（客户端仍不显示）|
    //   | SILK | media + 元数据 + text | ret=-2 prepare failed |
    //   | MP3  | 只有 media            | ret=-2 prepare failed |
    //   | MP3  | media + 元数据        | ret=-2 prepare failed |
    //
    // 也就是说**服务端只认 SILK + 元数据**（它要 playtime 等字段才「准备」得了），
    // 而 MP3 它准备不了。可即便如此，客户端始终不显示语音——
    // 连「把用户自己那条语音的原始字节原样发回去」都不显示（已实测）。
    // ⇒ 这个 bot 通道能**接收**语音，但**出站语音不会被客户端呈现**。
    //
    // 所以这里保留 SILK + 元数据（唯一 ret=0 的组合，不会因失败重试白耗限流额度），
    // 上层再用「文字保底」保证内容一定送到（见 router 的 deliverReply）。
    const isSilk = detectSilk(buffer)
    let audio = buffer
    let playtimeMs = Number(opts.playtimeMs) || 0
    if (!isSilk) {
      const codec = await loadSilkCodec()
      if (!codec) throw new Error('没装 SILK 编码器（silk-wasm），无法把音频转成微信语音')
      let pcm = buffer
      if (buffer && buffer.length > 12 && buffer.subarray(0, 4).toString('latin1') === 'RIFF') {
        const parsed = pcmFromWav(buffer)
        pcm = parsed.pcm
        if (parsed.sampleRate && parsed.sampleRate !== sampleRate) pcm = resamplePcm16(pcm, parsed.sampleRate, sampleRate)
      }
      const enc = await codec.encode(pcm, sampleRate)
      audio = Buffer.from(enc.data)
      playtimeMs = Math.round(enc.duration) || playtimeMs
    }
    if (!playtimeMs) playtimeMs = wavDurationMs(buffer)
    if (!audio || !audio.length) throw new Error('语音内容为空')

    const up = await this.#uploadMedia(audio, mediaType, toUserId)
    // 元数据是必需的：缺了服务端直接 prepare failed（playtime 尤其关键）
    const voiceItem = {
      media: up.media,
      encode_type: Number(opts.encodeType) || 4,
      bits_per_sample: 16,
      sample_rate: sampleRate,
      playtime: playtimeMs
    }
    const ok = await this.#sendItem(toUserId, { type: 3, voice_item: voiceItem }, contextToken, {
      tries: 2,
      label: '语音',
      messageState: opts.messageState
    })
    if (!ok) {
      throw new Error('语音发送失败（media_type=' + mediaType + '，' + up.rawSize + 'B）')
    }
    this.logger.info(`→ 已发送语音（silk ${up.rawSize}B，playtime=${playtimeMs}ms，${sampleRate}Hz，media_type=${mediaType}）`)
    return { rawSize: up.rawSize, playtimeMs, mediaType }
  }

  /**
   * 发送视频（P7）。
   *
   * 👍 已实测（2026-09-12）：回发 589939B 的 mp4，用 video_item + video_size 即可送达。
   *
   * ⚠️ 但微信会压缩**视频通道**：协议未公开「不压缩」开关，唯一的无损途径是
   * 走**文件通道**（sendFile，media_type 3）——文件不压缩（见交接文档 7.3）。
   * 出站视频 item 结构：{ type:5, video_item:{ media:{...}, video_size:<大小> } }
   *
   * @param {object} [opts] { fileName, sizeField }
   */
  async sendVideo(toUserId, buffer, contextToken, opts = {}) {
    const limit = this.config.media?.maxVideoBytes ?? 10 * 1024 * 1024
    const up = await this.#uploadMedia(buffer, 2, toUserId, limit)
    const sizeField = opts.sizeField || this.config.media?.videoSizeField || 'video_size'
    const videoItem = { media: up.media, [sizeField]: up.encryptedSize }
    if (opts.fileName) videoItem.file_name = opts.fileName
    const ok = await this.#sendItem(toUserId, { type: 5, video_item: videoItem }, contextToken, { tries: 2, label: '视频' })
    if (!ok) throw new Error('视频发送失败（sizeField=' + sizeField + '）')
    this.logger.info(`→ 已发送视频（${up.rawSize}B，sizeField=${sizeField}）`)
    return { rawSize: up.rawSize, sizeField }
  }

  /**
   * 「正在输入」状态。按文档：先 getconfig 取 typing_ticket，再 sendtyping(status)。
   * status: 1=正在输入，2=取消。失败不影响正常回复。
   */
  async sendTyping(toUserId, contextToken, status = 1) {
    if (this.config.typing?.enabled === false) return
    try {
      let ticket = this.store.get('typingTicket:' + toUserId)
      if (!ticket) {
        const cPath = '/ilink/bot/getconfig'
        const cresp = await apiRequest(this.baseUrl, cPath, {
          method: 'POST',
          body: { ilink_user_id: toUserId, context_token: contextToken || '', base_info: buildBaseInfo(this.config) },
          token: this.creds.token,
          cfg: this.config,
          timeout: 8000
        })
        assertBizOk(cresp, cPath)
        ticket = cresp.typing_ticket
        if (ticket) this.store.set('typingTicket:' + toUserId, ticket)
      }
      if (!ticket) return
      const path = '/ilink/bot/sendtyping'
      await apiRequest(this.baseUrl, path, {
        method: 'POST',
        body: { ilink_user_id: toUserId, typing_ticket: ticket, status, base_info: buildBaseInfo(this.config) },
        token: this.creds.token,
        cfg: this.config,
        timeout: 8000
      })
    } catch (err) {
      this.logger.debug('输入状态失败（忽略）：', err.message)
    }
  }
}
