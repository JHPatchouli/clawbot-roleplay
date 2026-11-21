/**
 * 语音合成命令：看状态、开关、换音色、试听、查看触发口径。
 *
 * 为什么要有 `/tts say <文字>`：语音只能在微信里听，
 * 而合成失败的原因分好几种（没配 key / 文本太长 / 内容审核 / 发送通道不支持语音）。
 * 一条命令就能把前三种与第四种分开，不用等下一轮聊天才发现。
 */
import { VOICE_IDS, DEFAULT_VOICE, billedChars, speakableText } from '../tts/index.js'

export function registerTtsCommands(router) {
  router.register({
    name: 'tts',
    aliases: ['say'],
    description: '语音合成：状态 / on|off / voice stella|tide / say <文字> / rules',
    run: async ({ args, services, inbound, context }) => {
      const { tts, configStore, reply, config, channel } = services
      if (!tts) return reply('语音合成模块未启用。')
      const [sub, ...rest] = args || []
      const a = rest[0]
      const opt = () => (configStore.get() || config || {}).tts || {}

      if (sub === 'on' || sub === 'off') {
        configStore.set({ tts: { enabled: sub === 'on' } })
        const s = tts.status()
        const tail = sub === 'on' && !s.usable ? '\n⚠️ 现在还不可用：' + s.usableReason : ''
        return reply('语音合成：' + (sub === 'on' ? '开启' : '关闭') + '（立即生效）' + tail)
      }

      if (sub === 'voice' || sub === '音色') {
        const v = String(a || '').toLowerCase()
        if (!v) return reply('可用音色：' + VOICE_IDS.join(' / ') + '\n当前：' + tts.status().voiceId)
        if (!VOICE_IDS.includes(v)) return reply('没有这个音色：' + v + '\n可用：' + VOICE_IDS.join(' / ') + '（stella 女声 / tide 男声）')
        configStore.set({ tts: { voiceId: v } })
        return reply('语音音色已换成：' + v + '（立即生效）')
      }

      if (sub === 'chars' || sub === 'max') {
        const n = Number(a)
        if (!Number.isFinite(n) || n < 20) return reply('用法：/tts chars <计费字符上限>\n当前：' + (Number(opt().maxChars) || 300))
        configStore.set({ tts: { maxChars: Math.round(n) } })
        return reply('语音长度上限已设为 ' + Math.round(n) + ' 计费字符（超过就改回文字，不会念一半）。')
      }

      if (sub === 'say' || sub === '试听') {
        const text = rest.join(' ').trim()
        if (!text) return reply('用法：/tts say <要念的文字>')
        const t = await tts.synthesize(text)
        if (!t.ok) return reply('合成失败：' + t.reason)
        if (!channel?.sendVoice) return reply('合成成功（' + t.bytes + 'B），但当前通道不支持发语音。')
        try {
          // 用本轮新鲜的 context_token（语音和图片一样，要靠它才能发到这个会话）
          await channel.sendVoice(inbound.userId, t.buffer, inbound.contextToken, {})
          return reply('已发出语音：' + t.bytes + 'B，' + t.ms + 'ms，计费字符 ' + t.chars + '。')
        } catch (e) {
          return reply('合成成功（' + t.bytes + 'B），但发语音失败：' + e.message)
        }
      }

      if (sub === 'rules' || sub === '触发') {
        return reply(
          [
            '什么时候会回语音（只有这两种，且只管**下一条**）：',
            '① 你这条消息本身就是语音',
            '② 你明确要求（「用语音回我」「说给我听」）',
            '',
            '以下情况一律改回文字（内容不能因为换了投递方式就丢掉）：',
            '· 回复超过 ' + (Number(opt().maxChars) || 300) + ' 计费字符（念一半会丢内容）',
            '· 合成失败 / 发送失败 / /tts off',
            '',
            '计费：每 10,000 计费字符 3 元；汉字算 2 个字符，其他算 1 个。'
          ].join('\n')
        )
      }

      // 默认：状态
      const s = tts.status()
      const l = s.last
      const lines = [
        '语音合成：' + (s.enabled ? '开启' : '关闭') + (s.usable ? '（可用）' : '（不可用：' + s.usableReason + '）'),
        '· 服务商：' + s.provider + '　音色：' + s.voiceId + '　格式：' + s.format,
        '· 长度上限：' + s.maxChars + ' 计费字符（超出改回文字）',
        '· 触发：收到语音 / 明确要求语音 → 只回下一条'
      ]
      if (l) {
        lines.push(
          '',
          '最近一次合成：' + (l.ok ? '成功' : '失败 — ' + l.reason) + '（' + new Date(l.at).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }) + '）'
        )
        if (l.ok) lines.push('· ' + l.bytes + 'B　' + l.ms + 'ms　计费字符 ' + l.chars)
      }
      lines.push('', '命令：/tts on|off　/tts voice ' + VOICE_IDS.join('|') + '　/tts say <文字>　/tts rules')
      return reply(lines.join('\n'))
    }
  })
}

export { VOICE_IDS, DEFAULT_VOICE, billedChars, speakableText }
