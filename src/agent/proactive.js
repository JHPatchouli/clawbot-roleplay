/**
 * 「她主动开口」的调度器：**随机时间由她先说话**（2026-09-27 用户要求）。
 *
 * 为什么单独一个模块：这是唯一一条「没有人跟她说话」的发起路径，风险集中在三件事上——
 * 打扰过头、把正常回复搞挂、事后关不掉。所以设计上是三条硬约束：
 *
 *  ① **默认关**（`config.proactive.enabled`），`/proactive off` 可在线关掉，关掉即不再排定时器；
 *  ② 能不能开口是**纯函数**决定的（静默时段 / 每日上限 / 距上次说话够久 / 随机间隔范围），
 *     自检可以直接断言，不用等真实定时器；
 *  ③ 定时器 `unref()`（不阻止进程退出）、整轮包 try（出错只记日志）——
 *     **绝不允许影响正常回复链路**。
 *
 * 真正「说话」交给 `router.initiateTurn()`：那条路与正常一轮完全一样（人设 / 世界书 / 历史 /
 * 相关记忆 / 感知时间 / 工具），所以 token 消耗、限流、失败回落待发队列全都一致。
 */

const DEFAULT_TZ = 'Asia/Shanghai'

/** 本地时区的「今天是几号」（YYYY-MM-DD）；每日上限按**本地日历日**算，不用 UTC 日 */
function dayInTz(ms, tz) {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).formatToParts(new Date(ms))
    const get = (t) => (parts.find((p) => p.type === t) || {}).value || ''
    return get('year') + '-' + get('month') + '-' + get('day')
  } catch (_) {
    return new Date(ms).toISOString().slice(0, 10)
  }
}

/** 本地时区的小时（0~23）*/
function hourInTz(ms, tz) {
  try {
    return Number(
      new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', hourCycle: 'h23' })
        .formatToParts(new Date(ms))
        .find((p) => p.type === 'hour').value
    )
  } catch (_) {
    return new Date(ms).getHours()
  }
}

/** 本地时区的年月日时分（用来把「今晚十点」换算成时间戳）*/
function partsInTz(ms, tz) {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23'
    }).formatToParts(new Date(ms))
    const get = (t) => Number((parts.find((p) => p.type === t) || {}).value)
    return { y: get('year'), m: get('month'), d: get('day'), h: get('hour'), min: get('minute') }
  } catch (_) {
    const d = new Date(ms)
    return { y: d.getFullYear(), m: d.getMonth() + 1, d: d.getDate(), h: d.getHours(), min: d.getMinutes() }
  }
}

/** 该时区在 ms 时刻相对 UTC 的偏移（毫秒，东八区为正）*/
function tzOffsetMs(ms, tz) {
  const p = partsInTz(ms, tz)
  return Date.UTC(p.y, p.m - 1, p.d, p.h, p.min) - (ms - (ms % 60000))
}

/**
 * 把「几点」解析成时间戳（**按角色所在时区**）。
 *
 * 为什么要这个：用户说的是「今晚十点」，而工具原来只收「过 N 分钟」，
 * 模型得自己换算——线上真的因此出现「嘴上答应、没落库」（2026-11-04）：
 * 她回「好，今晚十点我会提醒你」，但工具调用 0 次，22 点自然什么也没发生。
 *
 * 支持：`22:00`、`22`、`晚上10点`、`22:00:00`、`2026-11-04 22:00`、`11-04 22:00`。
 * @returns {number|null} 绝对时间戳；认不出来返回 null
 */
export function parseAtTime(input, { tz = 'Asia/Shanghai', nowMs = Date.now() } = {}) {
  const raw = String(input || '').trim()
  if (!raw) return null
  const cn = raw
    .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/[：]/g, ':')
    .replace(/[．]/g, '.')
    // 「十点」「十一点」这类得先换成阿拉伯数字，否则后面的数字解析全部落空
    .replace(/[零一二两三四五六七八九十]+/g, (m) => {
      const map = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }
      if (m === '十') return '10'
      const idx = m.indexOf('十')
      if (idx === -1) return String(map[m] ?? '')
      const high = idx === 0 ? 1 : (map[m[0]] ?? 0)
      const lowStr = m.slice(idx + 1)
      const low = lowStr ? (map[lowStr] ?? 0) : 0
      return String(high * 10 + low)
    })
  // 「十一点半」→「11点30分」：先补上「半」，否则会被当成整点
  const cnHalf = cn.replace(/点半/g, '点30分')
  // 中文时段 → 24 小时制
  let s = cnHalf.replace(/凌晨|早上|上午|中午|下午|傍晚|晚上|夜里|今晚|明晚|今早|明早/g, ' ').replace(/\s+/g, ' ').trim()
  const pmHint = /下午|傍晚|晚上|夜里|今晚|明晚/.test(cnHalf)
  const amHint = /凌晨|早上|上午|今早|明早/.test(cnHalf)
  s = s.replace(/点|時|时/g, ':').replace(/分/g, '').replace(/\s*:\s*$/, '')
  const datePart = /(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s)
  const shortDate = /(?:^|\s)(\d{1,2})-(\d{1,2})(?=\s|$)/.exec(s)
  const timePart = /(\d{1,2})(?::(\d{1,2}))?/.exec(s.replace(/(\d{4}-\d{1,2}-\d{1,2})/, '').replace(/(\d{1,2}-\d{1,2})/, ''))
  if (!timePart) return null
  let h = Number(timePart[1])
  const min = Number(timePart[2] || 0)
  if (!Number.isFinite(h) || h < 0 || h > 24 || !Number.isFinite(min) || min < 0 || min > 59) return null
  if (pmHint && h < 12) h += 12
  if (amHint && h === 12) h = 0
  if (h === 24) h = 0

  // 「明天早上八点」这类前缀：不识别会当成今天，凌晨说话时就差一天
  const dayOffset = /大后天/.test(cnHalf) ? 3 : /后天/.test(cnHalf) ? 2 : /明天|明早|明晚/.test(cnHalf) ? 1 : 0

  const base = partsInTz(nowMs, tz)
  let y = base.y
  let m = base.m
  let d = base.d + dayOffset
  if (datePart) {
    y = Number(datePart[1])
    m = Number(datePart[2])
    d = Number(datePart[3])
  } else if (shortDate) {
    m = Number(shortDate[1])
    d = Number(shortDate[2])
    if (m < base.m || (m === base.m && d < base.d)) y += 1
  }
  // 先按「该时区的本地时间」拼成 UTC 数字，再减掉时区偏移 → 真正的 UTC 时间戳
  const naive = Date.UTC(y, m - 1, d, h, min)
  let guess = naive - tzOffsetMs(nowMs, tz)
  guess = naive - tzOffsetMs(guess, tz)
  if (!datePart && !shortDate && !dayOffset && guess <= nowMs) {
    // 只给了时间且已经过了 → 指明天
    const next = Date.UTC(y, m - 1, d + 1, h, min)
    let g2 = next - tzOffsetMs(nowMs, tz)
    g2 = next - tzOffsetMs(g2, tz)
    return g2
  }
  return guess
}

/** 本地时区的可读时间（回执用，让模型能如实说「几点」）*/
function labelInTz(ms, tz) {
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone: tz,
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23'
    }).format(new Date(ms))
  } catch (_) {
    return new Date(ms).toISOString()
  }
}

/** 短 uid（日志用） */
const short = (u) => String(u || '').slice(0, 10) + '…'

export function createProactive({
  config,
  store,
  logger,
  fire,
  listUsers,
  lastActivityAt,
  now = () => Date.now(),
  random = Math.random,
  setTimer = setTimeout,
  clearTimer = clearTimeout
}) {
  let timer = null
  let stopped = true
  /** 上一次「跳过到期提醒」的原因，避免同一原因反复刷日志 */
  let lastSkipNote = ''
  const log = logger || { info() {}, warn() {} }

  const cfg = () => config.proactive || {}
  const tz = () => cfg().timeZone || DEFAULT_TZ
  const readState = (k, d) => {
    try {
      return store.get(k, d)
    } catch (_) {
      return d
    }
  }
  const writeState = (k, v) => {
    try {
      store.set(k, v)
    } catch (_) {}
  }

  /** 现在是不是「不该打扰」的时段（跨零点也要对，比如 23~9） */
  function inQuietHours(ms) {
    const from = Number(cfg().quietFromHour ?? 23)
    const to = Number(cfg().quietToHour ?? 9)
    if (!Number.isFinite(from) || !Number.isFinite(to) || from === to) return false
    const h = hourInTz(ms, tz())
    return from < to ? h >= from && h < to : h >= from || h < to
  }

  /** 今天已经主动说了几次 */
  function firedToday(userId, ms) {
    const st = readState('proactive:fired:' + userId, null)
    if (!st || st.day !== dayInTz(ms, tz())) return 0
    return Number(st.n) || 0
  }

  /**
   * 随机间隔（毫秒）：落在 [minGapMinutes, maxGapMinutes] 内。
   *
   * ⚠️ 单位当年就抛过（2026-09-27）：原来写成 `Math.max(lo, Number(maxGapMinutes)) * 60000`，
   * 而 `lo` 已经是**毫秒**、`maxGapMinutes` 是**分钟** —— 两者相较永远选 `lo`，
   * 结果上限被算成 `lo × 60000`（线上参数下是 20 分钟 → 7.2e10 毫秒 ≈ 两年），
   * 「首次检查」几乎永远排不到，看上去就像功能没生效。
   * 教训：**同一个算式里不要混单位**；先全部用分钟算，最后只乘一次。
   */
  function reminderKey(userId) {
    return 'proactive:reminder:' + userId
  }

  function planKey(userId) {
    return 'proactive:plan:' + userId
  }

  function readReminder(userId) {
    const saved = readState(reminderKey(userId), null)
    if (saved && typeof saved === 'object' && Number(saved.at) > 0) {
      return { at: Number(saved.at), text: String(saved.text || '').slice(0, 200) }
    }
    const legacyAt = Number(readState('proactive:at:' + userId, 0)) || 0
    return legacyAt > 0 ? { at: legacyAt, text: '' } : null
  }

  function dueReminders(ms, users) {
    return (users || [])
      .map((uid) => ({ uid, reminder: readReminder(uid) }))
      .filter((item) => item.reminder && item.reminder.at <= ms)
      .sort((a, b) => a.reminder.at - b.reminder.at)
  }

  function planFor(userId) {
    const saved = readState(planKey(userId), null)
    return saved && saved.mode === 'random' ? saved : null
  }

  function randomDelayMs() {
    const loMin = Math.max(10, Math.min(720, Number(cfg().minGapMinutes ?? 60)))
    const hiMin = Math.max(loMin, Math.min(720, Number(cfg().maxGapMinutes ?? 240)))
    const r = Math.min(1, Math.max(0, Number(random()) || 0))
    return Math.round((loMin + r * (hiMin - loMin)) * 60000)
  }

  /**
   * 距「这个用户最早能被开口」还有多少毫秒；0 表示现在就可以或算不出精确时刻。
   *
   * 为什么要单独算：`nextDelayMs` 里「到期 → 1 秒后再看」是对的（提醒要准点），
   * 但**到期 ≠ 能发**。若被「刚聊过」「静默时段」挡着，提醒不会被消费，
   * 于是每 1 秒又 tick 一次 —— 线上表现就是日志每秒刷一行
   * 「跳过到期提醒：刚刚才聊过（1 分钟前）」，一直刷到静默期结束。
   */
  function msUntilAllowed(uid, ms) {
    if (!blockReason(uid, ms)) return 0
    // 静默时段：找到第一个不在静默时段的分钟点
    if (inQuietHours(ms)) {
      let t = ms + 60000
      for (let i = 0; i < 1440 && inQuietHours(t); i++) t += 60000
      return Math.max(60000, t - ms)
    }
    // 刚聊过：等到最小静默间隔结束
    const last = Number(lastActivityAt ? lastActivityAt(uid) : 0) || 0
    const silenceMs = Math.max(0, Number(cfg().minSilenceMinutes ?? 30)) * 60000
    if (last && ms - last < silenceMs) return Math.max(60000, last + silenceMs - ms)
    // 未开启 / 每日上限 / 被用户锁定：算不出更早的时刻，按正常节奏检查即可
    return 0
  }

  function nextDelayMs(users = null) {
    const checkMin = Math.max(1, Math.min(30, Number(cfg().checkEveryMinutes ?? 5)))
    let delay = checkMin * 60000
    // 「过 N 分钟再找我」要真的按时到：若有人预约了且比随机间隔更早，就按那个时间叫醒自己
    const ms = now()
    for (const uid of users || (listUsers ? listUsers() : []) || []) {
      const reminder = readReminder(uid)
      if (!reminder) continue
      const wait = reminder.at - ms
      if (wait > 0) {
        if (wait < delay) delay = wait
        continue
      }
      // 已到期：能发就立刻发，被挡住就退避到最早可执行时刻（至少 1 分钟，避免忙循环）
      const blockedFor = msUntilAllowed(uid, ms)
      if (blockedFor <= 0) return 1000
      if (blockedFor < delay) delay = blockedFor
    }
    return delay
  }

  /**
   * 现在能不能对她开口（**纯函数**，便于自检）。
   * @returns {null|string} null = 可以发；字符串 = 不能发的原因
   */
  function blockReason(userId, ms) {
    const c = cfg()
    if (!c.enabled) return '未开启'
    // 用户手动关过（`/proactive off`）→ 她自己不能翻回来，否则「回滚闸门」就形同虚设
    if (c.lockedByUser) return '他让我先安静一会儿（要恢复得他开口）'
    const cap = Number(c.maxPerDay ?? 0)
    if (cap > 0 && firedToday(userId, ms) >= cap) return '今天已经主动说过 ' + cap + ' 次了'
    const reminder = readReminder(userId)
    const plan = planFor(userId)
    if (!reminder && !plan) return '她还没有决定什么时候找你'
    // ⚠️ 这里**不能**因为「她选了随机」就直接放行：静默时段、夜间和最小间隔是框架兜底，
    //    模型的选择只决定「什么时候想说话」，不能决定「能不能打扰」。
    if (reminder && ms < reminder.at) {
      return '约好了再等 ' + Math.max(1, Math.round((reminder.at - ms) / 60000)) + ' 分钟'
    }
    if (inQuietHours(ms)) return '静默时段'
    const last = Number(lastActivityAt ? lastActivityAt(userId) : 0) || 0
    const silenceMs = Number(c.minSilenceMinutes ?? 30) * 60000
    if (last && ms - last < silenceMs) {
      return '刚刚才聊过（' + Math.round((ms - last) / 60000) + ' 分钟前）'
    }
    return null
  }

  /**
   * 她（模型）能改的那几项设置，**全部在这里夹取**——安全边界写在代码里，
   * 不靠提示词（提示词只是「告诉她范围」，越界必须被代码挡回去）。
   *
   * 为什么这样定范围（2026-09-27 用户要求「赋予她修改调度器的能力，安全范围内即可」）：
   *   · 间隔 ≥10 分钟：再密就是骚扰了；上限 720（12 小时）让她能说「今天晚点再找你」
   *   · 每天 ≤6 次：防止她一口气把额度刷完
   *   · 静默时段**必须覆盖凌晨 1~6 点**：可以放宽到 20 点~10 点，但不许把半夜变成可打扰时段
   *   · 只能「暂停」不能「恢复」：用户 `/proactive off` 之后她不许自己翻回来（回滚闸门要有意义）
   *   · 「过 N 分钟再找我」同样夹在 10~720 分钟内
   * @returns {{ok:boolean, changed:object, clamped:string[], settings:object, reason?:string}}
   */
  function applySettings(userId, patch = {}) {
    const c = cfg()
    const clamped = []
    const next = {}
    const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null)
    const clampPair = (lo0, hi0) => {
      let lo = Math.max(10, Math.min(720, lo0))
      let hi = Math.max(10, Math.min(720, hi0))
      if (lo !== lo0) clamped.push('间隔下限夹到 ' + lo + ' 分钟')
      if (hi !== hi0) clamped.push('间隔上限夹到 ' + hi + ' 分钟')
      if (hi < lo) {
        hi = lo
        clamped.push('上限比下限小，已抬到下限')
      }
      return [lo, hi]
    }

    if (patch.gapMin !== undefined || patch.gapMax !== undefined) {
      const lo0 = num(patch.gapMin) ?? Number(c.minGapMinutes ?? 60)
      const hi0 = num(patch.gapMax) ?? Number(c.maxGapMinutes ?? 240)
      const [lo, hi] = clampPair(lo0, hi0)
      next.minGapMinutes = lo
      next.maxGapMinutes = hi
    }
    if (patch.silenceMinutes !== undefined) {
      const v = num(patch.silenceMinutes)
      if (v !== null) {
        const cl = Math.max(10, Math.min(1440, v))
        if (cl !== v) clamped.push('静默时长夹到 ' + cl + ' 分钟')
        next.minSilenceMinutes = cl
      }
    }
    if (patch.maxPerDay !== undefined) {
      const v = num(patch.maxPerDay)
      if (v !== null) {
        const cl = Math.max(1, Math.min(6, Math.round(v)))
        if (cl !== v) clamped.push('每天上限夹到 ' + cl + ' 次')
        next.maxPerDay = cl
      }
    }
    if (patch.quietFrom !== undefined || patch.quietTo !== undefined) {
      let from = num(patch.quietFrom) ?? Number(c.quietFromHour ?? 23)
      let to = num(patch.quietTo) ?? Number(c.quietToHour ?? 9)
      from = Math.max(20, Math.min(23, Math.round(from)))
      to = Math.max(6, Math.min(10, Math.round(to)))
      if (from !== num(patch.quietFrom) && patch.quietFrom !== undefined) clamped.push('静默时段起点夹到 ' + from + ' 点')
      if (to !== num(patch.quietTo) && patch.quietTo !== undefined) clamped.push('静默时段终点夹到 ' + to + ' 点')
      next.quietFromHour = from
      next.quietToHour = to
    }
    if (patch.pause === true) next.enabled = false
    if (patch.resume === true) {
      if (c.lockedByUser) {
        return { ok: false, reason: '他刚才让我先安静一会儿，要重新开始得他开口（不能自己翻回来）', changed: {}, clamped, settings: settingsView() }
      }
      next.enabled = true
    }
    if (patch.mode === 'random') {
      try {
        store.set(planKey(userId), { mode: 'random' })
      } catch (_) {}
    }
    if (patch.mode === 'scheduled' || patch.mode === 'off') {
      try {
        store.remove(planKey(userId))
      } catch (_) {}
    }
    let scheduledAt = 0
    if (patch.atTime !== undefined && patch.atTime !== null && patch.atTime !== '') {
      const text = String(patch.reminder || patch.note || '').replace(/\s+/g, ' ').trim().slice(0, 200)
      if (!text) {
        return { ok: false, reason: '要写清到点提醒什么，不能只定时间', changed: {}, clamped, settings: settingsView() }
      }
      const ms0 = now()
      const target = parseAtTime(patch.atTime, { tz: tz(), nowMs: ms0 })
      if (!target) {
        return { ok: false, reason: '没看懂这个时间（可以写 22:00，或「晚上十点」）', changed: {}, clamped, settings: settingsView() }
      }
      let at = Math.max(target, ms0 + 60000)
      if (target < ms0 + 60000) clamped.push('这个时间已经过了，按一分钟后排')
      // 上限 24 小时：早上说「今晚十点」就有十几小时，12 小时会把承诺提前掉
      const cap = ms0 + 24 * 3600000
      if (at > cap) {
        at = cap
        clamped.push('提醒最多排 24 小时内，已夹到 24 小时后')
      }
      const last = Number(lastActivityAt ? lastActivityAt(userId) : 0) || 0
      const silenceMs = Number(c.minSilenceMinutes ?? 30) * 60000
      const earliest = Math.max(ms0, last + silenceMs)
      if (at < earliest) {
        at = earliest
        clamped.push('距上次说话太近，已顺延到静默期结束后')
      }
      // 落在不打扰时段 → 顺延到静默结束（而不是默默丢掉这条提醒）。
      // ⚠️ 这里**不能**再被上面那个 12 小时上限截断：否则会停在「仍在静默时段」的时刻，
      //    提醒虽然不是丢了，但要等到天亮才发，和她自己说的「明早七点」对不上。
      if (inQuietHours(at)) {
        let t = at
        for (let i = 0; i < 96 && inQuietHours(t); i++) t += 15 * 60000
        at = t
        clamped.push('这个时间在不打扰时段，已顺延到 ' + labelInTz(at, tz()))
      }
      try {
        store.set(reminderKey(userId), { at, text })
        store.remove('proactive:at:' + userId)
      } catch (_) {}
      scheduledAt = at
    }
    if (patch.inMinutes !== undefined) {
      const v = num(patch.inMinutes)
      const text = String(patch.reminder || patch.note || '').replace(/\s+/g, ' ').trim().slice(0, 200)
      if (!text) {
        return { ok: false, reason: '要写清到点提醒什么，不能只定时间', changed: {}, clamped, settings: settingsView() }
      }
      if (v !== null) {
        const cl = Math.max(10, Math.min(720, Math.round(v)))
        if (cl !== v) clamped.push('提醒时间夹到 ' + cl + ' 分钟')
        const last = Number(lastActivityAt ? lastActivityAt(userId) : 0) || 0
        const silenceMs = Number(c.minSilenceMinutes ?? 30) * 60000
        const earliest = Math.max(now(), last + silenceMs)
        const requested = now() + cl * 60000
        const at = Math.max(requested, earliest)
        if (at !== requested) clamped.push('距上次说话太近，已顺延到静默期结束后')
        try {
          store.set(reminderKey(userId), { at, text })
          store.remove('proactive:at:' + userId)
        } catch (_) {}
        scheduledAt = at
      }
    }
    if (Object.keys(next).length) {
      try {
        config.proactive = { ...(c || {}), ...next }
      } catch (_) {}
    }
    const changed = { ...next }
    if (scheduledAt) {
      changed.atTime = scheduledAt
      changed.atLabel = labelInTz(scheduledAt, tz())
    }
    if (patch.mode) changed.mode = patch.mode === 'random' ? 'random' : 'scheduled'
    if (patch.inMinutes !== undefined) {
      changed.nextInMinutes = Math.max(10, Math.min(720, Math.round(num(patch.inMinutes) || 0)))
      if (patch.reminder || patch.note) changed.reminder = String(patch.reminder || patch.note).slice(0, 200)
    }
    log.info('[proactive] 她改了设置：' + JSON.stringify(changed) + (clamped.length ? '（夹取：' + clamped.join('；') + '）' : ''))
    return { ok: true, changed, clamped, settings: settingsView() }
  }

  /** 当前设置（给她/给命令看的一份干净快照）*/
  function settingsView() {
    const c = cfg()
    return {
      enabled: !!c.enabled,
      lockedByUser: !!c.lockedByUser,
      minGapMinutes: Number(c.minGapMinutes ?? 60),
      maxGapMinutes: Number(c.maxGapMinutes ?? 240),
      minSilenceMinutes: Number(c.minSilenceMinutes ?? 30),
      maxPerDay: Number(c.maxPerDay ?? 0),
      quietFromHour: Number(c.quietFromHour ?? 23),
      quietToHour: Number(c.quietToHour ?? 9)
    }
  }


  async function fireOne(uid, ms, hint = null) {
    const r = await fire(uid, hint).catch((e) => ({ ok: false, reason: (e && e.message) || String(e) }))
    if (r && r.ok) {
      writeState('proactive:fired:' + uid, {
        day: dayInTz(ms, tz()),
        n: firedToday(uid, ms) + 1,
        at: ms
      })
      try {
        store.remove(reminderKey(uid))
        store.remove('proactive:at:' + uid)
      } catch (_) {}
      log.info('[proactive] 她主动开口了：' + short(uid) + '（今天第 ' + (firedToday(uid, ms) + 1) + ' 次）')
    } else {
      log.warn('[proactive] 主动开口没成功：' + ((r && r.reason) || '未知'))
    }
    return r
  }

  async function tick() {
    timer = null
    if (stopped) return
    try {
      const ms = now()
      const users = (listUsers ? listUsers() : []) || []
      if (!cfg().enabled) {
        log.info('[proactive] 未开启，跳过本次（下次仍会检查）')
      } else {
        const due = dueReminders(ms, users)
        const randomUsers = users.filter((uid) => planFor(uid) && !blockReason(uid, ms))
        if (due.length) {
          const item = due[0]
          const why = blockReason(item.uid, ms)
          if (why) {
            // 同一个人、同一个原因连续跳过时只记一次：静默时段里 5 分钟醒一次，
            // 每醒一次写一行「跳过到期提醒」会白刷十小时日志。原因变了（比如静默结束、
            // 又聊过）才重新记。
            const note = item.uid + '|' + why
            if (note !== lastSkipNote) {
              lastSkipNote = note
              log.info('[proactive] 跳过到期提醒 ' + short(item.uid) + '：' + why)
            }
          } else {
            lastSkipNote = ''
            log.info('[proactive] 执行她安排的提醒：' + short(item.uid))
            await fireOne(item.uid, ms, item.reminder.text || null)
          }
        } else if (randomUsers.length) {
          const uid = randomUsers[0]
          log.info('[proactive] 按她选择的随机节奏开口：' + short(uid))
          await fireOne(uid, ms, null)
          try {
            store.set(reminderKey(uid), { at: ms + randomDelayMs(), text: '' })
          } catch (_) {}
        } else {
          log.info('[proactive] 她还没有选择到点提醒或随机开口')
        }
      }
    } catch (e) {
      log.warn('[proactive] 调度出错（不影响正常回复）：' + e.message)
    } finally {
      schedule(nextDelayMs())
    }
  }

  function schedule(delayMs) {
    if (stopped) return
    if (timer) clearTimer(timer)
    // unref：定时器不该阻止进程退出（容器里 SIGTERM 后要能干净退出）
    timer = setTimer(() => {
      void tick()
    }, delayMs)
    if (timer && typeof timer.unref === 'function') timer.unref()
  }

  return {
    start() {
      if (!stopped) return
      stopped = false
      const d = nextDelayMs()
      schedule(d)
      log.info(
        '[proactive] 调度已启动：每 ' +
          Math.round(d / 60000) +
          ' 分钟检查她安排的提醒；每天最多 ' +
          Number(cfg().maxPerDay ?? 0) +
          ' 次；静默时段 ' +
          Number(cfg().quietFromHour ?? 23) +
          ' 点到 ' +
          Number(cfg().quietToHour ?? 9) +
          ' 点）'
      )
    },
    stop() {
      stopped = true
      if (timer) clearTimer(timer)
      timer = null
      log.info('[proactive] 调度已停止')
    },
    running() {
      return !stopped
    },
    /** 立刻让她开口一次（`/proactive now` 用；忽略静默时段，但**不**忽略开关） */
    async fireNow(userId) {
      if (!cfg().enabled) return { ok: false, reason: '未开启（先 /proactive on）' }
      const r = await fire(userId).catch((e) => ({ ok: false, reason: (e && e.message) || String(e) }))
      if (r && r.ok) {
        const ms = now()
        writeState('proactive:fired:' + userId, {
          day: dayInTz(ms, tz()),
          n: firedToday(userId, ms) + 1,
          at: ms
        })
        try {
          store.remove(reminderKey(userId))
          store.remove('proactive:at:' + userId)
        } catch (_) {}
      }
      return r
    },
    /** 她（模型）改设置：安全范围在 applySettings 里夹取 */
    applySettings,
    settingsView,
    /** 给 `/proactive` 状态用 */
    status() {
      const ms = now()
      const users = (listUsers ? listUsers() : []) || []
      return {
        enabled: !!cfg().enabled,
        running: !stopped,
        minGapMinutes: Number(cfg().minGapMinutes ?? 60),
        maxGapMinutes: Number(cfg().maxGapMinutes ?? 240),
        minSilenceMinutes: Number(cfg().minSilenceMinutes ?? 30),
        maxPerDay: Number(cfg().maxPerDay ?? 0),
        quietFromHour: Number(cfg().quietFromHour ?? 23),
        quietToHour: Number(cfg().quietToHour ?? 9),
        quietNow: inQuietHours(ms),
        nextDelayMinutes: Math.round(nextDelayMs() / 60000),
        users: users.map((u) => {
          const last = Number(lastActivityAt ? lastActivityAt(u) : 0) || 0
          const reminder = readReminder(u)
          return {
            userId: u,
            firedToday: firedToday(u, ms),
            silentMinutes: last ? Math.round((ms - last) / 60000) : null,
            reminderAt: reminder ? reminder.at : 0,
            reminderText: reminder ? reminder.text : '',
            blockReason: blockReason(u, ms)
          }
        })
      }
    },
    // 自检用（纯函数，不碰定时器）
    _tick: tick,
    _blockReason: blockReason,
    _nextDelayMs: nextDelayMs,
    _randomDelayMs: randomDelayMs,
    _applySettings: applySettings,
    _dayInTz: (ms) => dayInTz(ms, tz()),
    _hourInTz: (ms) => hourInTz(ms, tz())
  }
}
