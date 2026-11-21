/**
 * 向量（Embedding）：解析配置并调用 OpenAI 兼容 /embeddings。
 * 对话模型与向量模型可来自不同 Provider（默认硅基流动）。
 */
import { createEmbedding } from '../providers/client.js'

export function resolveEmbedding(providerStore, config) {
  const id = (config.embedding && config.embedding.provider) || providerStore.activeId
  const p = providerStore.get(id)
  if (!p) return null
  return {
    providerId: id,
    baseUrl: p.baseUrl,
    apiKey: p.apiKey,
    model: (config.embedding && config.embedding.model) || p.embedModel || ''
  }
}

export function isEmbeddingReady(providerStore, config) {
  // 显式关闭（`embedding.enabled = false`）——用于「这家欠费/不想再花钱」时**彻底停掉**，
  // 而不是留着 key 每轮去打一次 402：那样既要等超时、又会把日志刷满，
  // 而且外部看是「明明失败了却还在一直请求」。
  if (config.embedding && config.embedding.enabled === false) return false
  const e = resolveEmbedding(providerStore, config)
  return Boolean(e && e.apiKey && e.baseUrl && e.model)
}

export function createEmbedder({ providerStore, config }) {
  return {
    ready() {
      return isEmbeddingReady(providerStore, config)
    },
    info() {
      return resolveEmbedding(providerStore, config)
    },
    async embed(input) {
      const e = resolveEmbedding(providerStore, config)
      if (!e || !e.apiKey) throw new Error('未配置向量模型（/embed model <名称> 并配置对应 Provider）')
      return createEmbedding({ baseUrl: e.baseUrl, apiKey: e.apiKey, model: e.model, input })
    }
  }
}
