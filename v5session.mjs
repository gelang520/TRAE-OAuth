// Canonical message hashing and bounded LRU checkpoint store for Trae CN
// V5 stateful session continuation (`context_id` + `history_id_list`).
//
// Checkpoints are indexed strictly by `${bucket}|${postPrefixHash}`, where
// `postPrefixHash` covers the system prompt, every prior non-system message,
// and the exact assistant message delivered to the client. This prevents
// collisions across parallel sub-agents or regenerations while supporting
// native `history_id_list` rollback when a client edits or retries a turn.

import { createHash } from "node:crypto"

export const V5_SESSION_TTL_MS = 2 * 60 * 60 * 1000
export const V5_SESSION_MAX_CHECKPOINTS = 1024

export const ALLOWED_TOOL_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"])

const SYSTEM_REMINDER_ONLY_RE = /^\s*(?:<system-reminder>(?:(?!<\/?system-reminder>)[\s\S])*?<\/system-reminder>\s*)+$/

const normNewlines = (s) => String(s ?? "").replace(/\r\n?/g, "\n")

export function sha256(text) {
  return createHash("sha256").update(String(text ?? ""), "utf8").digest("hex")
}

export function stableStringify(v, seen = new Set()) {
  if (v === null || v === undefined) return "null"
  const t = typeof v
  if (t === "number") return Number.isFinite(v) ? JSON.stringify(v) : "null"
  if (t === "boolean" || t === "string") return JSON.stringify(v)
  if (t !== "object") return "null"
  if (seen.has(v)) return '"[Circular]"'
  seen.add(v)
  try {
    if (Array.isArray(v)) {
      return "[" + v.map((x) => stableStringify(x, seen)).join(",") + "]"
    }
    const keys = Object.keys(v).sort()
    const parts = []
    for (const k of keys) {
      if (v[k] === undefined) continue
      parts.push(JSON.stringify(k) + ":" + stableStringify(v[k], seen))
    }
    return "{" + parts.join(",") + "}"
  } finally {
    seen.delete(v)
  }
}

export function canonicalJsonArgs(raw) {
  if (raw == null || raw === "") return "{}"
  if (typeof raw === "object") return stableStringify(raw)
  const trimmed = normNewlines(String(raw)).trim()
  if (!trimmed) return "{}"
  try {
    const parsed = JSON.parse(trimmed)
    if (parsed && typeof parsed === "object") return stableStringify(parsed)
  } catch {}
  return trimmed
}

const isThinkingPart = (p) => !!p && typeof p === "object" && (p.type === "thinking" || p.type === "reasoning")

export function extractImageDescriptor(p) {
  if (!p || typeof p !== "object") return null
  if (p.type === "image" && p.source && typeof p.source === "object") {
    if (p.source.type === "base64" && typeof p.source.data === "string") {
      const mime = String(p.source.media_type ?? "").toLowerCase().replace("image/jpg", "image/jpeg")
      const data = p.source.data.replace(/\s+/g, "")
      if (!data || !ALLOWED_TOOL_IMAGE_MIMES.has(mime)) return { kind: "invalid", mime, raw: "" }
      const buf = Buffer.from(data, "base64")
      if (!buf.length) return { kind: "invalid", mime, raw: "" }
      const normalized = `data:${mime};base64,${data}`
      return {
        kind: "data",
        mime,
        dataUrl: normalized,
        raw: normalized,
      }
    }
    if (p.source.type === "url" && typeof p.source.url === "string") {
      return { kind: "url", raw: p.source.url }
    }
  }
  const hasImgShape = p.type === "image_url" || p.type === "image" || p.type === "input_image" || p.image_url != null
  if (!hasImgShape) return null
  const url = typeof p.image_url === "string" ? p.image_url : (p.image_url?.url ?? p.url ?? "")
  if (typeof url !== "string" || !url) return { kind: "invalid", raw: "" }
  const m = /^data:([^;,]+)(?:;[^;,]*)*;base64,/i.exec(url)
  if (m) {
    const mime = m[1].toLowerCase().replace("image/jpg", "image/jpeg")
    const b64 = url.slice(m[0].length).trim()
    if (!b64 || !ALLOWED_TOOL_IMAGE_MIMES.has(mime)) return { kind: "invalid", mime, raw: url }
    const buf = Buffer.from(b64, "base64")
    if (!buf.length) return { kind: "invalid", mime, raw: url }
    const normalized = `data:${mime};base64,${b64}`
    return { kind: "data", mime, dataUrl: normalized, raw: normalized }
  }
  return { kind: "url", raw: url }
}

export function extractMessageText(content) {
  if (content == null) return ""
  if (typeof content === "string") return normNewlines(content)
  if (!Array.isArray(content)) {
    if (typeof content === "object" && !isThinkingPart(content) && !extractImageDescriptor(content)) {
      return normNewlines(content.text ?? content.content ?? "")
    }
    return ""
  }
  const texts = []
  for (const p of content) {
    if (typeof p === "string") {
      if (p) texts.push(normNewlines(p))
      continue
    }
    if (!p || typeof p !== "object" || isThinkingPart(p) || extractImageDescriptor(p)) continue
    if (["text", "input_text", "output_text"].includes(p.type) || (!p.type && "text" in p)) {
      const s = normNewlines(p.text ?? p.content ?? "")
      if (s) texts.push(s)
    }
  }
  return texts.join("\n")
}

export function hasMessageImages(content) {
  if (!content || typeof content === "string") return false
  const list = Array.isArray(content) ? content : [content]
  return list.some((p) => !!extractImageDescriptor(p))
}

// Strict detector for Kimi Code / harness `<system-reminder>` user messages:
// matches only when the entire user message (no images, no interstitial user
// text) consists of one or more balanced `<system-reminder>...</system-reminder>`
// blocks.
export function isSystemReminderUserMsg(m) {
  if (!m || typeof m !== "object") return false
  if (String(m.role ?? "").toLowerCase() !== "user") return false
  if (hasMessageImages(m.content)) return false
  const text = extractMessageText(m.content).trim()
  if (!text) return false
  return SYSTEM_REMINDER_ONLY_RE.test(text)
}

// Canonicalize a single OpenAI-shaped message for prefix hashing. Returns null
// when legacy `function_call` is present so stateful matching cleanly declines.
export function canonicalMsg(m) {
  if (!m || typeof m !== "object") return null
  if (m.function_call != null) return null
  const role = String(m.role ?? "user").toLowerCase()
  const parts = []
  const rawParts = m.content == null ? [] : typeof m.content === "string" ? [m.content] : Array.isArray(m.content) ? m.content : [m.content]
  const textBuf = []
  const flushText = () => {
    if (!textBuf.length) return
    const joined = textBuf.join("\n").trim()
    textBuf.length = 0
    if (joined) parts.push({ t: "text", v: joined })
  }
  for (const p of rawParts) {
    if (typeof p === "string") {
      const s = normNewlines(p)
      if (s) textBuf.push(s)
      continue
    }
    if (!p || typeof p !== "object" || isThinkingPart(p)) continue
    const img = extractImageDescriptor(p)
    if (img) {
      flushText()
      parts.push({ t: "img", v: sha256(img.raw) })
      continue
    }
    if (["text", "input_text", "output_text"].includes(p.type) || (!p.type && "text" in p)) {
      const s = normNewlines(p.text ?? p.content ?? "")
      if (s) textBuf.push(s)
    }
  }
  flushText()

  const out = { role, parts }
  if (role === "assistant") {
    const tcs = Array.isArray(m.tool_calls) ? m.tool_calls : []
    out.toolCalls = tcs.map((tc) => ({
      id: String(tc?.id ?? "").trim(),
      name: String(tc?.function?.name ?? tc?.name ?? "").trim(),
      args: canonicalJsonArgs(tc?.function?.arguments ?? tc?.arguments ?? ""),
    }))
  } else if (role === "tool" || role === "function") {
    out.toolCallId = String(m.tool_call_id ?? "").trim()
    out.name = String(m.name ?? "").trim()
  }
  return out
}

export function hashCanonicalMsg(m) {
  const c = canonicalMsg(m)
  if (!c) return null
  return sha256(stableStringify(c))
}

export function extendPrefixHash(prevHash, msg) {
  const mh = hashCanonicalMsg(msg)
  if (!mh) return null
  return sha256(`${prevHash}|${mh}`)
}

export function hashMessages(messages) {
  if (!Array.isArray(messages)) return { unsupported: true }
  const sysCanon = []
  const nonSys = []
  const msgHashes = []
  for (const m of messages) {
    if (!m || typeof m !== "object") continue
    const c = canonicalMsg(m)
    if (!c) return { unsupported: true }
    if (c.role === "system" || c.role === "developer") {
      sysCanon.push(c)
    } else {
      nonSys.push(m)
      msgHashes.push(sha256(stableStringify(c)))
    }
  }
  const sysHash = sha256(stableStringify(sysCanon))
  const prefixHashes = new Array(nonSys.length)
  let cur = sysHash
  for (let i = 0; i < nonSys.length; i++) {
    cur = sha256(`${cur}|${msgHashes[i]}`)
    prefixHashes[i] = cur
  }
  return {
    unsupported: false,
    sysHash,
    nonSys,
    msgHashes,
    prefixHashes,
    endHash: cur,
  }
}

function normalizeToolChoice(tc) {
  if (tc == null || tc === "auto") return "auto"
  if (typeof tc === "string") return tc.toLowerCase()
  if (typeof tc === "object") {
    const name = tc.function?.name ?? tc.name ?? ""
    return { type: String(tc.type ?? "function"), name: String(name) }
  }
  return "auto"
}

export function toolsSignature(req, offered) {
  const list = Array.isArray(offered) ? offered : []
  const sigObj = {
    toolChoice: normalizeToolChoice(req?.tool_choice),
    tools: list.map((fn) => [
      String(fn?.name ?? ""),
      normNewlines(String(fn?.description ?? "")).trim(),
      canonicalJsonArgs(fn?.parameters ?? {}),
    ]),
  }
  return sha256(stableStringify(sigObj))
}

export class V5SessionStore {
  constructor({ maxCheckpoints = V5_SESSION_MAX_CHECKPOINTS, ttlMs = V5_SESSION_TTL_MS } = {}) {
    this._max = maxCheckpoints
    this._ttl = ttlMs
    this._byPostPrefix = new Map() // `${bucket}|${postPrefixHash}` -> Checkpoint
    this._byConv = new Map()       // conversationId -> Set<fullKey>
  }

  get size() {
    return this._byPostPrefix.size
  }

  _removeKey(fullKey) {
    const cp = this._byPostPrefix.get(fullKey)
    if (!cp) return
    this._byPostPrefix.delete(fullKey)
    const set = this._byConv.get(cp.conversationId)
    if (set) {
      set.delete(fullKey)
      if (!set.size) this._byConv.delete(cp.conversationId)
    }
  }

  _evict(now) {
    for (const [k, cp] of this._byPostPrefix) {
      if (now - cp.updatedAt > this._ttl) this._removeKey(k)
      else break
    }
    while (this._byPostPrefix.size > this._max) {
      const oldest = this._byPostPrefix.keys().next().value
      if (oldest === undefined) break
      this._removeKey(oldest)
    }
  }

  get(bucket, postPrefixHash, now = Date.now()) {
    if (!bucket || !postPrefixHash) return null
    this._evict(now)
    const fullKey = `${bucket}|${postPrefixHash}`
    const cp = this._byPostPrefix.get(fullKey)
    if (!cp) return null
    if (now - cp.updatedAt > this._ttl) {
      this._removeKey(fullKey)
      return null
    }
    // Refresh LRU recency & idle TTL monotonically so _evict can stop at the
    // first non-expired entry while keeping active multi-hour sessions alive.
    const refreshed = { ...cp, updatedAt: now }
    this._byPostPrefix.delete(fullKey)
    this._byPostPrefix.set(fullKey, refreshed)
    return refreshed
  }

  put(checkpoint, now = Date.now()) {
    if (!checkpoint?.bucket || !checkpoint?.postPrefixHash || !checkpoint?.conversationId) return
    const fullKey = `${checkpoint.bucket}|${checkpoint.postPrefixHash}`
    if (this._byPostPrefix.has(fullKey)) this._removeKey(fullKey)
    const stored = { ...checkpoint, updatedAt: now }
    this._byPostPrefix.set(fullKey, stored)
    let set = this._byConv.get(stored.conversationId)
    if (!set) {
      set = new Set()
      this._byConv.set(stored.conversationId, set)
    }
    set.add(fullKey)
    this._evict(now)
  }

  invalidateConversation(conversationId) {
    if (!conversationId) return
    const set = this._byConv.get(conversationId)
    if (!set) return
    for (const k of [...set]) {
      const cur = this._byPostPrefix.get(k)
      if (cur && cur.conversationId === conversationId) {
        this._byPostPrefix.delete(k)
      }
    }
    this._byConv.delete(conversationId)
  }

  clear() {
    this._byPostPrefix.clear()
    this._byConv.clear()
  }
}
