/**
 * OpenAI 兼容客户端：/models、/chat/completions、/embeddings。
 * DeepSeek 与硅基流动共用此实现，差异仅在能力参数（见 catalog.js）。
 */

import fs from 'node:fs'

function normalize(baseUrl) {
  return String(baseUrl || '').replace(/\/+$/, '')
}

/**
 * Responses 协议诊断。
 *
 * 为什么要单独写文件：这类问题是间歇性的（同一段代码十次里错一次），
 * 而 server.log 只看得到最终那句「模型调用失败」，看不到我们实际发出去的形状。
 * console.warn 只进 docker logs，不会进 server.log，所以直接落一个独立文件。
 */
const PROTOCOL_LOG_MAX = Math.max(64 * 1024, Number(process.env.RESPONSES_DEBUG_MAX_BYTES) || 4 * 1024 * 1024)
let protocolBytes = 0

function protocolLog(line) {
  try {
    const file = process.env.RESPONSES_DEBUG_LOG || '/app/data/responses-debug.log'
    const text = new Date().toISOString() + ' ' + line + '\n'
    // ⚠️ 这个文件**必须有上限**：它是排查用的，正常运行时几乎不写，
    //    但一旦协议出现间歇性错误就会持续追加（实测一天能写几百 MB）。
    if (protocolBytes > PROTOCOL_LOG_MAX) return
    fs.appendFileSync(file, text)
    protocolBytes += Buffer.byteLength(text)
    if (protocolBytes > PROTOCOL_LOG_MAX) {
      // 超限后换一份新的，旧的留 .1 供对照
      try {
        fs.renameSync(file, file + '.1')
      } catch (_) {}
      protocolBytes = 0
    }
  } catch (_) {}
}

async function request(url, { apiKey, method = 'POST', body, timeout = 120000 } = {}) {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), timeout)
  let res
  try {
    res = await fetch(url, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {})
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: ac.signal
    })
  } catch (err) {
    if (err.name === 'AbortError') throw new Error('请求模型服务超时')
    throw new Error(`请求模型服务失败：${err.message}`)
  } finally {
    clearTimeout(timer)
  }
  const text = await res.text()
  let json = null
  try {
    json = JSON.parse(text)
  } catch (_) {
    /* 非 JSON */
  }
  if (!res.ok) {
    const msg = json?.error?.message || json?.message || text.slice(0, 200)
    throw new Error(`模型接口 ${res.status}：${msg}`)
  }
  return json ?? {}
}

/** 拉取可用模型列表（GET /models） */
export async function listModels({ baseUrl, apiKey }) {
  const data = await request(`${normalize(baseUrl)}/models`, { apiKey, method: 'GET', timeout: 30000 })
  const list = Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : []
  return list.map((m) => (typeof m === 'string' ? m : m?.id)).filter(Boolean)
}

function toResponseTools(tools) {
  return (tools || []).map((tool) => {
    const fn = tool?.function || tool || {}
    return {
      type: 'function',
      name: fn.name,
      description: fn.description || '',
      parameters: fn.parameters || { type: 'object', properties: {} }
    }
  })
}

export function responseInputSummary(input) {
  const callIds = []
  const outputIds = []
  let noIdCalls = 0
  for (const item of input || []) {
    if (item?.type === 'function_call') {
      if (item.call_id) callIds.push(item.call_id)
      else noIdCalls++
    }
    if (item?.type === 'function_call_output' && item.call_id) outputIds.push(item.call_id)
  }
  const callSet = new Set(callIds)
  const outputSet = new Set(outputIds)
  return {
    items: (input || []).length,
    calls: callIds.length,
    outputs: outputIds.length,
    duplicateCalls: callIds.length - callSet.size,
    duplicateOutputs: outputIds.length - outputSet.size,
    noIdCalls,
    missing: [...callSet].filter((id) => !outputSet.has(id)),
    orphan: [...outputSet].filter((id) => !callSet.has(id))
  }
}

/**
 * 把 Responses 输入修成**服务商一定接受**的形状。
 *
 * 为什么必须在发请求前修，而不是发完再看报错：线上反复出现
 * `No tool output found for tool call call_00_xxx`（2026-10-19、10-20、10-21、10-30、11-01、11-04）。
 * 原因是历史回放时同一个 call_id 可能重复出现，或某条工具结果在裁剪中丢失；
 * 服务商按 item 逐条配对，只要有一个 function_call 没有紧随的 output 就整单 400。
 *
 * 这里强制三条不变量：
 *   ① 每个 call_id 只保留一次 function_call（重复的丢弃，后面的不重复声明）；
 *   ② 每个 function_call 后面**一定**紧跟且只跟一条 output（缺失的补占位）；
 *   ③ 孤立的 output 直接丢弃。
 */
export function sanitizeResponseInput(input) {
  const kept = []
  const outputs = new Map()
  const seenCalls = new Set()
  let droppedCalls = 0
  let droppedOutputs = 0
  let droppedNoId = 0
  for (const item of input || []) {
    if (item?.type === 'function_call') {
      const id = item.call_id
      if (!id) {
        droppedNoId++
        continue
      }
      if (seenCalls.has(id)) {
        droppedCalls++
        continue
      }
      seenCalls.add(id)
      kept.push({ kind: 'call', item, id })
      continue
    }
    if (item?.type === 'function_call_output') {
      const id = item.call_id
      if (!id || outputs.has(id)) {
        droppedOutputs++
        continue
      }
      outputs.set(id, item)
      continue
    }
    kept.push({ kind: 'other', item })
  }
  const repaired = []
  let filled = 0
  for (const entry of kept) {
    repaired.push(entry.item)
    if (entry.kind !== 'call') continue
    const known = outputs.get(entry.id)
    if (known) {
      repaired.push(known)
      outputs.delete(entry.id)
      continue
    }
    filled++
    repaired.push({
      type: 'function_call_output',
      call_id: entry.id,
      output: '（这次工具没有返回结果，无法继续使用它的输出）'
    })
  }
  droppedOutputs += outputs.size
  return {
    input: repaired,
    stats: { droppedCalls, droppedNoId, droppedOutputs, filled }
  }
}

export { buildResponseInput as toResponseInput }

function toResponseContent(content, role) {
  if (!Array.isArray(content)) return content
  const imageRole = role === 'user' || role === 'developer'
  return content.flatMap((part) => {
    if (part?.type === 'image_url' || part?.type === 'input_image') {
      if (!imageRole) return []
      const image = part.image_url?.url || part.image_url || part.imageUrl
      return image ? [{ type: 'input_image', image_url: image, ...(part.detail ? { detail: part.detail } : {}) }] : []
    }
    if (part?.type === 'text' || part?.type === 'input_text' || part?.type === 'output_text') {
      return [{ type: role === 'assistant' ? 'output_text' : 'input_text', text: String(part.text || '') }]
    }
    return [part]
  })
}

function buildResponseInput(messages) {
  const input = []
  for (const message of messages || []) {
    if (message?.role === 'tool') {
      input.push({ type: 'function_call_output', call_id: message.call_id || message.tool_call_id, output: String(message.content || '') })
      continue
    }
    // ⚠️ 思考模式下服务商要求把上一轮的 thought 也带回去，否则工具调用会被当成
    //    「没有对应输出」（线上表现为 No tool output found for tool call xxx，
    //    2026-10-19 起反复出现）。所以上一条响应的原始 output 项优先原样回放。
    //
    // ⚠️ 但**不能只回放原始项**：原始项里若只有思考、没有调用（或调用项被过滤掉），
    //    就会出现「assistant 声明了调用、input 里却没有」的情况，服务商同样会拒。
    //    所以原始项回放之后，再用 tool_calls 把缺的调用补齐（同名只补一次）。
    const declared = new Set()
    if (Array.isArray(message?.responseItems) && message.responseItems.length) {
      for (const item of message.responseItems) {
        if (!item || typeof item !== 'object') continue
        if (item.type === 'reasoning') {
          input.push({ ...item })
          continue
        }
        if (item.type === 'function_call') {
          const id = item.call_id || item.id
          if (id) declared.add(String(id))
          input.push({
            type: 'function_call',
            call_id: id,
            name: item.name,
            arguments: item.arguments || '{}'
          })
        }
      }
    }
    for (const call of message?.tool_calls || []) {
      const id = call.call_id || call.id
      if (id && declared.has(String(id))) continue
      input.push({
        type: 'function_call',
        call_id: id,
        name: call.function?.name,
        arguments: call.function?.arguments || '{}'
      })
    }
    if (message?.content) {
      const role = message.role === 'tool' ? 'user' : message.role
      input.push({ role, content: toResponseContent(message.content, role) })
    }
  }
  return input
}

export function fromResponse(data, model) {
  if (data?.choices) return fromChatCompletion(data, model)
  const output = Array.isArray(data?.output) ? data.output : []
  const text = output
    .filter((item) => item?.type === 'message')
    .flatMap((item) => item.content || [])
    .map((part) => part?.text || '')
    .join('')
  const reasoning = output
    .filter((item) => item?.type === 'reasoning')
    .flatMap((item) => item.content || [])
    .map((part) => part?.text || '')
    .join('')
  const calls = output.filter((item) => item?.type === 'function_call')
  const raw = calls.map((call) => ({ id: call.call_id || call.id, call_id: call.call_id || call.id, type: 'function', function: { name: call.name, arguments: call.arguments || '{}' } }))
  const rawUsage = data?.usage
  const usage = rawUsage
    ? {
        prompt_tokens: usageNumber(rawUsage.input_tokens),
        completion_tokens: usageNumber(rawUsage.output_tokens),
        total_tokens: usageNumber(rawUsage.total_tokens),
        prompt_tokens_details: { cached_tokens: usageNumber(rawUsage.input_tokens_details?.cached_tokens) }
      }
    : null
  return {
    text: text.trim(),
    reasoning: reasoning.trim(),
    toolCalls: normalizeToolCalls(raw),
    rawToolCalls: raw,
    // 原样保留 reasoning / function_call 项：下一轮必须把 thought 一起回传，
    // 否则思考模式的服务商会认为工具调用没有对应结果。
    responseItems: output.filter((item) => item && (item.type === 'reasoning' || item.type === 'function_call')),
    usage: normalizeUsage(usage),
    model: data?.model || model,
    finishReason: data?.status === 'incomplete' ? 'length' : data?.status || null
  }
}

function usageNumber(value) {
  return Number.isFinite(Number(value)) ? Number(value) : 0
}

/**
 * 对话补全（非流式）。
 *
 * 传 `tools` 时走原生 function calling；返回值额外带上 `toolCalls`（归一化）
 * 与 `rawToolCalls`（原样回传，因为下一轮要把它塞回 assistant 消息）。
 *
 * @returns {{text:string, reasoning:string, toolCalls:Array, rawToolCalls:Array, usage:object|null, model:string}}
 */
export async function chatCompletion({
  baseUrl,
  apiKey,
  model,
  messages,
  temperature,
  maxTokens,
  extra,
  tools,
  toolChoice
}) {
  const body = { model, messages, stream: false }
  if (temperature != null) body.temperature = temperature
  if (maxTokens != null) body.max_tokens = maxTokens
  // 只在调用方显式传入时附带 tools，避免影响不支持该参数的服务商
  if (Array.isArray(tools) && tools.length) {
    body.tools = tools
    if (toolChoice) body.tool_choice = toolChoice
  }
  if (extra && typeof extra === 'object') Object.assign(body, extra)
  if (extra?.apiMode === 'responses') {
    // 先修配对再发：服务商只要看到一个没有工具结果的 function_call 就整单 400，
    // 不能指望上游历史一定干净（见 sanitizeResponseInput 注释）。
    const sanitized = sanitizeResponseInput(buildResponseInput(messages))
    const repaired = sanitized.stats.droppedCalls + sanitized.stats.droppedNoId +
      sanitized.stats.droppedOutputs + sanitized.stats.filled
    if (repaired > 0) {
      protocolLog('[responses] 已修正工具调用配对 ' + JSON.stringify(sanitized.stats))
    }
    const responseBody = {
      model,
      input: sanitized.input,
      stream: false,
      reasoning: { effort: extra.thinking?.type === 'disabled' ? 'none' : extra.reasoning_effort || 'high' }
    }
    if (temperature != null) responseBody.temperature = temperature
    if (maxTokens != null) responseBody.max_output_tokens = maxTokens
    if (extra?.response_format?.type === 'json_object') responseBody.text = { format: { type: 'json_object' } }
    if (Array.isArray(tools) && tools.length) responseBody.tools = toResponseTools(tools)
    if (model === 'deepseek-v4-pro') responseBody.tools = [...(responseBody.tools || []), { type: 'web_search' }]
    const summary = responseInputSummary(responseBody.input)
    if (summary.missing.length || summary.orphan.length || summary.duplicateCalls || summary.duplicateOutputs || summary.noIdCalls) {
      // 修完还不对说明 sanitize 本身有 bug：宁可在这里大声报错，也不要发出去换一个看不懂的 400
      throw new Error('Responses 工具调用配对修复失败：' + JSON.stringify(summary))
    }
    const endpoint = `${normalize(baseUrl).replace(/\/v1$/i, '')}/responses`
    let data
    try {
      data = await request(endpoint, { apiKey, body: responseBody })
    } catch (err) {
      const message = String((err && err.message) || err)
      // 思考模式协议不兼容时的兜底：服务商要求把上一轮的思考原样带回来，
      // 但只要有一轮拿不到（空思考 / 项类型变了 / 历史被裁剪），整轮就废掉，
      // 用户看到的是「模型调用失败」。工具其实已经执行过了，没理由让这句回复消失。
      // 所以：这类 400 自动关掉思考再发一次——这一轮一定能说完。
      if (/reasoning_(text|content).{0,40}must be passed back/i.test(message)) {
        const relaxed = {
          ...responseBody,
          reasoning: { effort: 'none' },
          input: responseBody.input.filter((item) => item?.type !== 'reasoning')
        }
        try {
          protocolLog('[responses] 思考回传被拒，已关闭思考重试一次：' + message.slice(0, 160))
          data = await request(endpoint, { apiKey, body: relaxed })
          return fromResponse(data, model)
        } catch (err2) {
          protocolLog('[responses] 关闭思考后仍失败：' + String((err2 && err2.message) || err2).slice(0, 200))
          throw err2
        }
      }
      try {
        protocolLog('[responses] 请求失败 ' + JSON.stringify({
          types: responseBody.input.map((x) => x?.type || x?.role),
          reasoning: responseBody.input.filter((x) => x?.type === 'reasoning').length,
          summary: responseInputSummary(responseBody.input),
          error: message.slice(0, 300)
        }))
      } catch (_) {}
      throw err
    }
    return fromResponse(data, model)
  }
  const data = await request(`${normalize(baseUrl)}/chat/completions`, { apiKey, body })
  return fromChatCompletion(data, model)
}

function fromChatCompletion(data, model) {
  const choice = data?.choices?.[0] || {}
  const msg = choice.message || {}
  const raw = Array.isArray(msg.tool_calls) ? msg.tool_calls : []
  return {
    text: (msg.content || '').trim(),
    reasoning: (msg.reasoning_content || '').trim(),
    toolCalls: normalizeToolCalls(raw),
    rawToolCalls: raw,
    usage: normalizeUsage(data?.usage),
    model: data?.model || model,
    // finish_reason 原本被丢掉，于是「模型没说话」和「模型被截断」在日志里长得一样。
    // 现在留着：'length' = 撞 max_tokens（另一回事），其余多半是服务商返回了空 content。
    finishReason: choice.finish_reason || null
  }
}

/**
 * 归一化 token 用量，**重点是缓存命中**——各家字段名不一样：
 *   - DeepSeek：`prompt_cache_hit_tokens` / `prompt_cache_miss_tokens`
 *   - OpenAI 兼容：`prompt_tokens_details.cached_tokens`
 * 归一化之后才能一处统计、一处展示，否则缓存命中率永远是黑盒。
 * @returns {{prompt,completion,total,cacheHit,cacheMiss,hitRate}|null}
 */
export function normalizeUsage(u) {
  if (!u || typeof u !== 'object') return null
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null)
  const prompt = num(u.prompt_tokens)
  const completion = num(u.completion_tokens)
  const hit = num(u.prompt_cache_hit_tokens ?? u.prompt_tokens_details?.cached_tokens)
  let miss = num(u.prompt_cache_miss_tokens)
  if (miss == null && prompt != null && hit != null) miss = Math.max(0, prompt - hit)
  return {
    prompt,
    completion,
    total: num(u.total_tokens),
    cacheHit: hit,
    cacheMiss: miss,
    // 厂商没给缓存字段时是 null（不能当成 0%，否则看起来像「全没命中」）
    hitRate: prompt && hit != null ? hit / prompt : null
  }
}

/** 把各家格式的 tool_calls 归一化为 { id, name, args }（args 解析失败则为空对象） */
export function normalizeToolCalls(list) {
  if (!Array.isArray(list)) return []
  return list
    .map((c) => {
      const fn = c?.function || {}
      let args = {}
      try {
        args = fn.arguments ? JSON.parse(fn.arguments) : {}
      } catch (_) {
        args = {}
      }
      return { id: String(c?.id || ''), call_id: String(c?.call_id || c?.id || ''), name: String(fn.name || ''), args }
    })
    .filter((c) => c.name)
}

/** 查询账户余额（DeepSeek：GET /user/balance，路径在 API 根域而非 /v1 下） */
export async function getUserBalance({ baseUrl, apiKey }) {
  const root = normalize(baseUrl).replace(/\/v1$/i, '')
  return request(`${root}/user/balance`, { apiKey, method: 'GET', timeout: 20000 })
}

/** 文本向量（OpenAI 兼容 /embeddings） */
export async function createEmbedding({ baseUrl, apiKey, model, input, dimension }) {
  const body = { model, input }
  if (dimension) body.dimensions = Number(dimension)
  const data = await request(`${normalize(baseUrl)}/embeddings`, { apiKey, body, timeout: 60000 })
  const vecs = (data?.data || []).map((d) => d.embedding)
  return Array.isArray(input) ? vecs : vecs[0]
}

/**
 * 重排（Rerank）。硅基流动等厂商提供 OpenAI 兼容之外的 /rerank 端点：
 *   POST {baseUrl}/rerank  { model, query, documents, top_n }
 *   → { results: [{ index, relevance_score }] }
 * 各家返回字段略有出入（也有用 `relevance_score` / `score` / `index` / `document_id` 的），
 * 这里统一归一化成 [{ index, score }]，拿不到的条目直接丢掉，由调用方兜底。
 */
export async function createRerank({ baseUrl, apiKey, model, query, documents, topN }) {
  const docs = Array.isArray(documents) ? documents.map((d) => String(d ?? '')) : []
  if (!docs.length) return []
  const body = { model, query: String(query ?? ''), documents: docs }
  if (topN) body.top_n = Number(topN)
  const data = await request(`${normalize(baseUrl)}/rerank`, { apiKey, body, timeout: 60000 })
  const arr = data?.results || data?.data || []
  return arr
    .map((r) => {
      const index = Number(r?.index ?? r?.document_id ?? r?.id)
      const score = Number(r?.relevance_score ?? r?.score ?? r?.relevance)
      return { index, score }
    })
    .filter((r) => Number.isInteger(r.index) && r.index >= 0 && r.index < docs.length && Number.isFinite(r.score))
    .sort((a, b) => b.score - a.score)
}
