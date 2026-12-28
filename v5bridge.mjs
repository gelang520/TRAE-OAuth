// Trae CN's agent-v5 chat: POST /api/agent/v5/generate, the channel the
// official Trae CN 3.4.44 client speaks on api5-normal.mchost.guru.
//
// Wire format:
//   * Body is AES-256-GCM sealed with the same client key as agentv3.mjs:
//     first 8 key bytes XORed with an 8-byte random salt (x-request-pin),
//     12-byte nonce, x-requested-at (unix seconds) as AAD, body =
//     base64(nonce || ciphertext || tag).
//   * No X-Helios / X-Medusa / X-Neptune headers are required; version
//     headers (3.4.44 / 20261222) are enforced (wrong pair -> 500 5900000).
//   * The prompt rides in input.user_message.messages[0].text_content;
//     render_context variables.input/raw_input are kept empty to cut
//     plaintext and encryption size by two-thirds.
//   * mode_type=2 unlocks the Max context window at identical unit credit
//     pricing, avoiding the ~190k-token 4026 compaction cliff of mode_type=0.
//     Single user_message text is capped at 1,500,000 UTF-8 bytes (code 4044),
//     while variables.environment_context carries overflow prefixes cleanly
//     with full KV-cache hits up to the model's compaction ceiling (~650k-700k
//     tokens for 1M models).

import { appendFileSync, mkdirSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto"
import { declaredCall, flatten, offeredOf } from "./agentv3.mjs"
import {
  V5SessionStore,
  extendPrefixHash,
  extractImageDescriptor,
  extractMessageText,
  hashMessages,
  isSystemReminderUserMsg,
  sha256,
  toolsSignature,
} from "./v5session.mjs"

export { V5SessionStore }

export const V5_PATH = "/api/agent/v5/generate"
export const V5_CLIENT = { version: "3.4.44", code: "20261222" }
export const V5_UMSG_MAX_BYTES = 1_450_000
export const V5_PROMPT_MAX_BYTES = 3_800_000
export const V5_TOOL_IMAGE_MAX_BYTES = 1_000_000
export const V5_MAX_HISTORY_IDS = 900
export const V5_REASONING_REPLAY_DEFAULT_CHARS = 48_000
export const V5_OVERFLOW_CODES = new Set(["4026", "4044"])
export const isV5Overflow = (code) => V5_OVERFLOW_CODES.has(String(code ?? ""))
export const v5Status = (code, status) => (isV5Overflow(code) || String(code ?? "") === "V5_STALL" ? 400 : status)

const BASE_KEY = Buffer.from("6195f24ca4d430f8a4833de7db8dac37d148a084e7464a351ffa68585c16b955", "hex")
const TEMPLATE_TEXT = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "v5template.json"), "utf8")
const SSE_LINE_MAX = 4 * 1024 * 1024
const OLD_IMAGE = "[历史图片（早前轮次已发过，本轮未重新附上）]"
const UNSEEN_IMAGE = "[an image, which this model can't see]"
const REASONING_TRUNCATED = "[Earlier reasoning truncated]\n"

// Hidden Trae CN entries that are aliases of a visible model: asked by their
// own name, v5 stalls on progress_notice; asked as the visible model, they
// answer normally.
const V5_ALIAS = {
  Doubao_1_6: "Doubao-Seed-Code",
  "doubao-for-auto": "Doubao-Seed-Code",
}
export function v5ModelAlias(model) {
  const raw = String(model ?? "").trim().replace(/^trae-cn\//i, "")
  return V5_ALIAS[raw] ?? raw
}

const LEVELS = {
  max: "extra_high", xhigh: "extra_high", extra_high: "extra_high",
  low: "light", light: "light", minimal: "light",
  medium: "high", high: "high", default: "high",
}
const levelOf = (effort) => LEVELS[String(effort ?? "").toLowerCase()] || "high"

export function v5StallMs() {
  const n = Number(process.env.MAGPIE_TRAE_V5_STALL_MS)
  return Number.isFinite(n) && n > 0 ? n : 120_000
}

export function v5MaxBytes() {
  const n = Number(process.env.MAGPIE_TRAE_V5_MAX_BYTES)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : V5_PROMPT_MAX_BYTES
}

export function v5InputTokens() {
  const n = Number(process.env.MAGPIE_TRAE_V5_INPUT_TOKENS)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

// Default is "error": keep full conversation intact up to v5MaxBytes() and
// return OpenAI 400 context_length_exceeded past it so routing groups fail
// over cleanly without silent history loss or account cooldown. Set
// TRAE_V5_OVERFLOW=clip (or MAGPIE_TRAE_V5_INPUT_TOKENS) to clip instead.
export function v5OverflowMode() {
  const raw = String(process.env.TRAE_V5_OVERFLOW ?? "").trim().toLowerCase()
  if (raw === "clip") return "clip"
  if (raw === "error") return "error"
  return v5InputTokens() > 0 ? "clip" : "error"
}

export function v5DefaultModeType() {
  const raw = String(process.env.TRAE_V5_MODE_TYPE ?? "").trim()
  if (raw === "0") return 0
  if (raw === "2") return 2
  return 2
}

export function v5VisionHintEnabled() {
  const raw = String(process.env.TRAE_V5_VISION_HINT ?? "").trim().toLowerCase()
  return !["0", "false", "off", "no"].includes(raw)
}

export function v5StatefulEnabled() {
  const raw = String(process.env.TRAE_V5_STATEFUL ?? "").trim().toLowerCase()
  return !["0", "false", "off", "no"].includes(raw)
}

export function v5ReasoningReplayEnabled() {
  const raw = String(process.env.TRAE_V5_REASONING_REPLAY ?? "").trim().toLowerCase()
  return !["0", "false", "off", "no"].includes(raw)
}

export function v5ReasoningReplayMaxChars() {
  const n = Number(process.env.TRAE_V5_REASONING_MAX_CHARS)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : V5_REASONING_REPLAY_DEFAULT_CHARS
}

const PROGRESS = new Set(["output_text_delta", "reasoning_delta", "tool_call_delta", "request_completion", "error", "token_usage"])
const WRAPPER_ID_KEYS = new Set(["toolName", "tool_name", "name"])
const TRAE_SUBAGENT_NAMES = new Set(["task", "agent"])
const TOOL_NOT_AVAILABLE_RE = /\bnot available in given tool list\b|\btool['’]?s? name\b[^\n]*\bnot available\b/i
const EXTERNAL_MCP_PREFIX_RE = /^mcp(?:__|[:.])/i
const DIRECT_IMAGE_READ_TOOLS = new Set(["viewimage", "readimage", "openimage", "inspectimage", "loadimage"])
const FILE_READ_TOOLS = new Set(["read", "readfile", "viewfile", "fileread", "readlocalfile", "getfile"])
const IMAGE_CAPABLE_DESC_RE = /\b(?:images?|png|jpe?g|webp|gif|bmp|multimodal)\b|图片|图像/i
const IMAGE_UNSUPPORTED_DESC_RE = /\b(?:cannot|can['’]?t|unable to|does not|doesn['’]?t|not support(?:ed|s)?|never|do not|don['’]?t)\b[^.\n]{0,40}\b(?:images?|png|jpe?g|webp|gif)\b|不支持[^。\n]{0,20}(?:图片|图像)/i
const plainName = (s) => String(s ?? "").toLowerCase().replace(/[\s_.-]+/g, "")

export function sealV5(plain, { salt = randomBytes(8), nonce = randomBytes(12), at = Math.floor(Date.now() / 1000) } = {}) {
  const key = Buffer.from(BASE_KEY)
  for (let i = 0; i < 8; i++) key[i] ^= salt[i]
  const c = createCipheriv("aes-256-gcm", key, nonce)
  c.setAAD(Buffer.from(String(at), "ascii"))
  const ct = Buffer.concat([c.update(Buffer.from(plain, "utf8")), c.final()])
  return { body: Buffer.concat([nonce, ct, c.getAuthTag()]).toString("base64"), pin: Buffer.from(salt).toString("hex"), at: String(at) }
}

export function unsealV5(body, pin, at) {
  const key = Buffer.from(BASE_KEY)
  const salt = Buffer.from(pin, "hex")
  for (let i = 0; i < 8; i++) key[i] ^= salt[i]
  const b = Buffer.from(body, "base64")
  const d = createDecipheriv("aes-256-gcm", key, b.subarray(0, 12))
  d.setAAD(Buffer.from(String(at), "ascii"))
  d.setAuthTag(b.subarray(b.length - 16))
  return Buffer.concat([d.update(b.subarray(12, b.length - 16)), d.final()]).toString("utf8")
}

export function v5Headers(a, site, sealed) {
  const trace = randomBytes(16).toString("hex")
  const span = randomBytes(8).toString("hex")
  const { version, code } = V5_CLIENT
  return {
    "Content-Type": "application/json",
    Accept: "*/*",
    "User-Agent": "TraeClient/TTNet",
    Authorization: `Cloud-IDE-JWT ${a.token}`,
    "x-ide-token": a.token,
    "app-version": version,
    "package-type": "stable_cn",
    "x-app-id": site.appId,
    "x-app-version": version,
    "x-app-version-code": code,
    "x-ide-version": version,
    "x-ide-version-code": code,
    "x-ide-version-type": "stable",
    "x-device-id": String(a.deviceId ?? ""),
    "x-device-brand": String(site.brand || "All Series"),
    "x-device-cpu": "Intel",
    "x-device-type": "windows",
    "x-machine-id": String(a.machineId ?? ""),
    "x-os-version": "Windows 11 Pro",
    "x-user-region": "CN",
    "x-harness": "1",
    "x-bridge-transport": "aha",
    "x-agent-host-type": "0",
    "x-lgw-req-sdk-type": "3",
    "x-trae-exec-review-capability": "exec_review_v1",
    "x-custom-trace-id": trace,
    traceparent: `00-${trace}-${span}-01`,
    "x-flow-traceparent": `04-${trace}-${span}-01`,
    "x-request-id": "req_" + randomUUID(),
    "x-trae-request-id": "req_" + randomBytes(12).toString("hex"),
    "x-lscbd-aid": "787976",
    "x-ss-dp": "787976",
    "x-lscbd-platform": "windows",
    "x-ahanet-timeout": "86400",
    "x-tt-trace-id": `00-${trace}${span}-${trace}${span.slice(0, 6)}-01`,
    referer: "https://trae-api-cn.mchost.guru/api/agent/v5/generate",
    ...(sealed ? { "x-request-pin": sealed.pin, "x-requested-at": sealed.at, "x-requested-at-ms": String(Date.now()) } : {}),
  }
}

// Hold Beijing clock to the day (00:00:00) like agentv3.mjs:dayOf so a
// per-second timestamp cannot bust server-side KV-cache prefixes across turns.
function beijingClock(now = new Date()) {
  const f = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
    weekday: "long",
  })
  const p = Object.fromEntries(f.formatToParts(now).map((x) => [x.type, x.value]))
  return { date: `${p.year}-${p.month}-${p.day}`, stamp: `${p.year}${p.month}${p.day} 00:00:00, ${p.weekday}` }
}

function plainPrompt(messages) {
  if (!Array.isArray(messages)) return ""
  const text = (c) => {
    if (typeof c === "string") return c
    if (Array.isArray(c)) return c.map(text).filter(Boolean).join("\n")
    if (c && typeof c === "object") return String(c.text ?? c.content ?? "")
    return ""
  }
  const blocks = []
  for (const m of messages) {
    if (!m || typeof m !== "object") continue
    const role = String(m.role ?? "user")
    const body = text(m.content).trim()
    if (body) blocks.push(role === "system" || role === "developer" ? body : `${role === "assistant" ? "Assistant" : "User"}: ${body}`)
  }
  return blocks.join("\n\n")
}

const declaredTools = (req) => new Map(offeredOf(req ?? {}).map((fn) => [fn.name, {
  name: fn.name, description: String(fn.description ?? ""), parameters: fn.parameters ?? { type: "object", properties: {} },
}]))

// Identify declared built-in client tools that read local image files so V5
// can surface their image-reading capability when Trae's deferred tool router
// hides tool descriptions on the initial turn.
export function v5ImageReadTools(tools) {
  const list = tools instanceof Map ? [...tools.values()] : Array.isArray(tools) ? tools : [...declaredTools(tools).values()]
  const names = []
  for (const fn of list) {
    const name = String(fn?.name ?? "").trim()
    if (!name || EXTERNAL_MCP_PREFIX_RE.test(name)) continue
    const key = plainName(name)
    if (DIRECT_IMAGE_READ_TOOLS.has(key)) {
      names.push(name)
      continue
    }
    if (FILE_READ_TOOLS.has(key)) {
      const desc = String(fn?.description ?? "")
      if (IMAGE_CAPABLE_DESC_RE.test(desc) && !IMAGE_UNSUPPORTED_DESC_RE.test(desc)) {
        names.push(name)
      }
    }
  }
  return names
}

export function v5VisionHint(tools, sees = true) {
  if (!sees || !v5VisionHintEnabled()) return ""
  const names = v5ImageReadTools(tools)
  if (!names.length) return ""
  const listed = names.map((n) => `\`${n}\``).join(", ")
  const plural = names.length > 1
  return `[Capability note: Native image input is enabled in this session. Deferred ${plural ? "tools" : "tool"} ${listed} ${plural ? "support" : "supports"} reading local image files directly; prefer ${plural ? "them" : "it"} over external vision tools when inspecting local images.]`
}

function withSystemHint(asked, hint) {
  if (!hint || !asked?.prompt?.trim()) return asked
  return { ...asked, system: asked.system ? `${asked.system}\n\n${hint}` : hint }
}

// Extract reasoning text from an OpenAI/Anthropic assistant message using
// strict priority fallback (never concatenating duplicate fields).
export function extractReasoning(m) {
  if (!m || typeof m !== "object") return ""
  if (typeof m.reasoning_content === "string" && m.reasoning_content.trim()) return m.reasoning_content.trim()
  if (typeof m.reasoning === "string" && m.reasoning.trim()) return m.reasoning.trim()
  if (Array.isArray(m.content)) {
    const parts = []
    for (const p of m.content) {
      if (!p || typeof p !== "object") continue
      if (p.type === "thinking" && typeof p.thinking === "string" && p.thinking.trim()) parts.push(p.thinking.trim())
      else if (p.type === "reasoning" && typeof (p.text ?? p.content) === "string" && String(p.text ?? p.content).trim()) {
        parts.push(String(p.text ?? p.content).trim())
      }
    }
    if (parts.length) return parts.join("\n")
  }
  return ""
}

function findActiveTurnStart(messages) {
  if (!Array.isArray(messages)) return 0
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (!m || typeof m !== "object") continue
    if (String(m.role ?? "").toLowerCase() === "user" && !isSystemReminderUserMsg(m)) return i
  }
  return messages.length
}

function tailCharsSafe(text, maxChars) {
  if (maxChars <= 0) return ""
  if (text.length <= maxChars) return text
  const start = text.length - maxChars
  const c = text.charCodeAt(start)
  return text.slice(c >= 0xdc00 && c <= 0xdfff ? start + 1 : start)
}

// Pre-inject bounded active-turn reasoning_content once on stateless/fresh
// prompts (strictly for assistant turns after the last real user message).
// Calling this once before fitV5/readV5/v5PromptBytes guarantees exact byte
// parity across overflow precheck, clip mode, and request construction.
export function prepareV5Messages(messages, {
  replayReasoning = v5ReasoningReplayEnabled(),
  maxChars = v5ReasoningReplayMaxChars(),
} = {}) {
  if (!replayReasoning || maxChars <= 0 || !Array.isArray(messages) || !messages.length) return messages
  const activeStart = findActiveTurnStart(messages)
  if (activeStart >= messages.length - 1) return messages
  const candidates = []
  for (let i = activeStart + 1; i < messages.length; i++) {
    const m = messages[i]
    if (!m || typeof m !== "object" || String(m.role ?? "").toLowerCase() !== "assistant") continue
    const r = extractReasoning(m)
    if (r) candidates.push({ idx: i, text: r })
  }
  if (!candidates.length) return messages

  const chosen = new Map()
  let left = maxChars
  for (let k = candidates.length - 1; k >= 0 && left > 0; k--) {
    const { idx, text } = candidates[k]
    if (text.length <= left) {
      chosen.set(idx, text)
      left -= text.length
    } else if (left >= 256) {
      const keep = Math.max(64, left - REASONING_TRUNCATED.length)
      chosen.set(idx, REASONING_TRUNCATED + tailCharsSafe(text, keep))
      left = 0
      break
    } else {
      break
    }
  }
  if (!chosen.size) return messages

  return messages.map((m, idx) => {
    const r = chosen.get(idx)
    if (!r) return m
    const block = `[Assistant prior reasoning]:\n${r}`
    if (typeof m.content === "string") {
      return { ...m, content: m.content.trim() ? `${block}\n\n${m.content}` : block }
    }
    if (Array.isArray(m.content)) {
      return { ...m, content: [{ type: "text", text: block }, ...m.content] }
    }
    if (m.content && typeof m.content === "object") {
      return { ...m, content: [{ type: "text", text: block }, m.content] }
    }
    return { ...m, content: block }
  })
}

const imageKey = (image) => createHash("sha256").update(image.data).digest("hex")

// Upload each distinct active-turn image once (deduped by SHA-256).
export async function v5Images(messages, put) {
  const flat = flatten(messages, { sees: true })
  const unique = new Map()
  for (const image of flat?.images ?? []) {
    const k = imageKey(image)
    if (!unique.has(k)) unique.set(k, image)
  }
  const ids = new Map()
  await Promise.all([...unique.entries()].map(async ([k, image]) => { ids.set(k, await put(image)) }))
  return ids
}

function readV5(messages, sees, imageIds) {
  let flat = flatten(messages, { sees })
  let ids = (flat?.images ?? []).map((image) => imageIds?.get(imageKey(image)))
  if (!flat || ids.some((id) => !id)) {
    flat = flatten(messages, { sees: false })
    ids = []
  }
  return flat ? { system: flat.system, prompt: flat.prompt, ids } : { system: "", prompt: plainPrompt(messages), ids: [] }
}
const wholeOf = (r) => (r.system ? `${r.system}\n\n${r.prompt}` : r.prompt)

export function v5PromptBytes(messages, sees = true, imageIds = null, req = null) {
  const prepared = prepareV5Messages(messages)
  const hint = req ? v5VisionHint(declaredTools(req), sees) : ""
  const asked = withSystemHint(readV5(prepared, sees, imageIds), hint)
  return Buffer.byteLength(wholeOf(asked), "utf8")
}

// Replace image parts inside an older kept message with OLD_IMAGE text so
// dropping intermediate assistant turns in clip mode cannot re-promote an
// un-uploaded historical image to "current" and wipe fresh turn images.
const isImagePart = (p) => !!p && typeof p === "object" && (p.type === "image_url" || p.type === "image" || p.type === "input_image" || p.image_url != null)
function demoteImages(msg) {
  if (!msg || typeof msg !== "object" || !Array.isArray(msg.content)) return msg
  if (!msg.content.some(isImagePart)) return msg
  return { ...msg, content: msg.content.map((p) => (isImagePart(p) ? { type: "text", text: OLD_IMAGE } : p)) }
}

const charCost = (c) => (c >= 0x2e80 && c <= 0x9fff) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xfe30 && c <= 0xfe4f) || (c >= 0xff00 && c <= 0xffef) ? 0.6 : 0.2
function v5Tokens(text) {
  let n = 0
  for (let i = 0; i < text.length; i++) n += charCost(text.charCodeAt(i))
  return Math.ceil(n)
}

function tailByTokens(text, budget) {
  let at = text.length
  for (let left = budget; at > 0; at--) {
    left -= charCost(text.charCodeAt(at - 1))
    if (left < 0) break
  }
  const c = text.charCodeAt(at)
  return text.slice(c >= 0xdc00 && c <= 0xdfff ? at + 1 : at)
}

function tailByBytes(text, maxBytes) {
  if (maxBytes <= 0) return ""
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text
  let at = text.length
  let used = 0
  while (at > 0) {
    let step = 1
    let code = text.charCodeAt(at - 1)
    if (code >= 0xdc00 && code <= 0xdfff && at >= 2) {
      const hi = text.charCodeAt(at - 2)
      if (hi >= 0xd800 && hi <= 0xdbff) {
        step = 2
        code = 0x10000 + ((hi - 0xd800) << 10) + (code - 0xdc00)
      }
    }
    const b = code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4
    if (used + b > maxBytes) break
    used += b
    at -= step
  }
  return text.slice(at)
}

const OMITTED = "[Earlier messages were omitted.]"
const CUT_START = "[The start of this message was omitted.]\n"

// Clip a conversation to both UTF-8 byte budget (maxBytes, guarding 4044)
// and optional token budget (maxTokens > 0, guarding 4026 under mode_type=0
// or explicit MAGPIE_TRAE_V5_INPUT_TOKENS).
function fitV5(messages, sees, imageIds, tools, { maxBytes = v5MaxBytes(), maxTokens = 0, hint = "" } = {}) {
  const read = (list) => withSystemHint(readV5(list, sees, imageIds), hint)
  const all = read(messages)
  const toolText = tools.size ? JSON.stringify([...tools.values()]) : ""
  const tokenBudget = maxTokens > 0 ? Math.max(maxTokens - Math.ceil(toolText.length * 0.35) - 200, Math.ceil(maxTokens / 4)) : Infinity
  const byteBudget = Math.max(128, maxBytes)
  const fits = (r) => {
    const w = wholeOf(r)
    return Buffer.byteLength(w, "utf8") <= byteBudget && (tokenBudget === Infinity || v5Tokens(w) <= tokenBudget)
  }
  if (fits(all) || !Array.isArray(messages)) return all

  const msgs = messages.filter((m) => m && typeof m === "object")
  const isSys = (m) => /^(system|developer)$/i.test(String(m.role ?? ""))
  const sys = msgs.filter(isSys)
  const rest = msgs.filter((m) => !isSys(m))
  const tCost = (m) => v5Tokens(wholeOf(readV5([m], false))) + 10
  const bCost = (m) => Buffer.byteLength(wholeOf(readV5([m], false)), "utf8") + 16
  const tCosts = rest.map(tCost)
  const bCosts = rest.map(bCost)
  const hintBytes = hint ? Buffer.byteLength(hint, "utf8") + 2 : 0
  const hintTokens = hint ? v5Tokens(hint) + 2 : 0
  let tLeft = tokenBudget === Infinity ? Infinity : tokenBudget - sys.reduce((n, m) => n + tCost(m), 0) - hintTokens - 10
  let bLeft = byteBudget - sys.reduce((n, m) => n + bCost(m), 0) - hintBytes - 64

  let first = rest.length > 1 && bCosts[0] <= bLeft / 4 && (tokenBudget === Infinity || tCosts[0] <= tLeft / 4)
  if (first) {
    bLeft -= bCosts[0]
    if (tokenBudget !== Infinity) tLeft -= tCosts[0]
  }
  let from = rest.length
  while (from > (first ? 1 : 0) && bCosts[from - 1] <= bLeft && (tokenBudget === Infinity || tCosts[from - 1] <= tLeft)) {
    from--
    bLeft -= bCosts[from]
    if (tokenBudget !== Infinity) tLeft -= tCosts[from]
  }
  if (rest.length && from === rest.length) from--
  const kept = () => {
    const omitted = from > (first ? 1 : 0)
    const head = first ? [omitted ? demoteImages(rest[0]) : rest[0]] : []
    return read([
      ...sys,
      ...(omitted ? [{ role: "system", content: OMITTED }] : []),
      ...head,
      ...rest.slice(from),
    ])
  }
  let out = kept()
  while (!fits(out) && (first || from < rest.length - 1)) {
    if (from === rest.length - 1) first = false
    else from++
    out = kept()
  }
  if (fits(out)) return out

  const cutBytes = Buffer.byteLength(CUT_START, "utf8")
  const sysBytes = Buffer.byteLength(out.system, "utf8")
  const sysTokens = tokenBudget === Infinity ? 0 : v5Tokens(out.system)
  const keepSystem = !!out.system && sysBytes <= byteBudget / 2 && (tokenBudget === Infinity || sysTokens <= tokenBudget / 2)
  const baseText = keepSystem ? out.prompt : wholeOf(out)
  const availBytes = Math.max(64, byteBudget - (keepSystem ? sysBytes + 2 : 0) - cutBytes)
  let clipped = tailByBytes(baseText, availBytes)
  if (tokenBudget !== Infinity) {
    const availTokens = Math.max(32, tokenBudget - (keepSystem ? sysTokens : 0) - 20)
    if (v5Tokens(clipped) > availTokens) clipped = tailByTokens(clipped, availTokens)
  }
  return keepSystem ? { ...out, prompt: CUT_START + clipped } : { ...out, system: "", prompt: CUT_START + clipped }
}

// Split an oversized prompt (> umsgMaxBytes, avoiding Trae's 1.5 MB 4044
// gate on user_message) into an append-stable prefix in
// variables.environment_context and the active trailing turn in user_message.
// Prompts <= umsgMaxBytes stay verbatim in user_message with empty envText.
const ENV_OPEN = "<conversation_context>\n"
const ENV_CLOSE = "\n</conversation_context>"
const SPLIT_CONT_NOTE = "[Continued from earlier context in environment_context]\n"
const SPLIT_FALLBACK_USER = "Continue from the conversation context above."

export function splitV5Prompt(prompt, { umsgMaxBytes = V5_UMSG_MAX_BYTES, hasImages = false } = {}) {
  const limit = Number.isFinite(umsgMaxBytes) ? Math.max(256, Math.floor(umsgMaxBytes)) : V5_UMSG_MAX_BYTES
  if (Buffer.byteLength(prompt, "utf8") <= limit) {
    return { envText: "", userText: prompt }
  }
  const safeTailBudget = Math.max(128, limit - Buffer.byteLength(SPLIT_CONT_NOTE, "utf8") - 16)
  const tryCut = (at) => {
    if (at <= 0) return null
    const head = prompt.slice(0, at)
    const tail = prompt.slice(at + 2)
    return tail.trim() && Buffer.byteLength(tail, "utf8") <= limit
      ? { envText: ENV_OPEN + head + ENV_CLOSE, userText: tail }
      : null
  }
  // Prefer a clean turn boundary so environment_context grows strictly
  // append-only across turns (preserving KV-cache prefixes).
  if (hasImages) {
    const imgAt = prompt.lastIndexOf("[Image #1]")
    const hit = imgAt > 0 ? tryCut(prompt.lastIndexOf("\n\n", imgAt)) : null
    if (hit) return hit
  }
  const trimmedEnd = prompt.trimEnd()
  // Prefer the start of the last turn block (so multi-paragraph latest user
  // messages stay whole), falling back to the last paragraph boundary.
  const turnMatches = [...trimmedEnd.matchAll(/\n\n(?=(?:User:|Assistant:|Tool result \())/g)]
  if (turnMatches.length) {
    const hit = tryCut(turnMatches.at(-1).index)
    if (hit) return hit
  }
  const hit = tryCut(trimmedEnd.lastIndexOf("\n\n"))
  if (hit) return hit
  // Single block (or image tail) itself exceeds limit: split cleanly on UTF-8
  // code-point boundary so user_message stays <= limit and zero text is lost.
  const tail = tailByBytes(prompt, safeTailBudget)
  const head = prompt.slice(0, prompt.length - tail.length)
  if (!head) return { envText: "", userText: tail }
  const userText = tail.trim() ? SPLIT_CONT_NOTE + tail : SPLIT_FALLBACK_USER
  return { envText: ENV_OPEN + head + ENV_CLOSE, userText }
}

function extractToolResultPayload(m, sees) {
  const rawParts = m?.content == null ? [] : typeof m.content === "string" ? [m.content] : Array.isArray(m.content) ? m.content : [m.content]
  const texts = []
  const images = []
  let imageBytes = 0
  let ok = true
  for (const p of rawParts) {
    if (typeof p === "string") {
      if (p) texts.push(p)
      continue
    }
    if (!p || typeof p !== "object") continue
    const desc = extractImageDescriptor(p)
    if (desc) {
      if (!sees) {
        texts.push(UNSEEN_IMAGE)
      } else if (desc.kind === "data") {
        images.push({ url: desc.dataUrl })
        imageBytes += Buffer.byteLength(desc.dataUrl, "utf8")
      } else {
        ok = false
        break
      }
      continue
    }
    if (["text", "input_text", "output_text"].includes(p.type) || (!p.type && "text" in p)) {
      const s = String(p.text ?? p.content ?? "")
      if (s) texts.push(s)
    }
  }
  const text = texts.join("\n").trim()
  return { ok, text, images, imageBytes }
}

// Plan whether a V5 request can reuse an existing cloud session via
// `tool_results` (same turn) or `user_followup` (new user turn with
// `history_id_list`), or must start `fresh` (full prompt + light in-turn
// reasoning replay). Pure in-memory check with zero network I/O.
export function planV5Stateful(req, {
  store = null,
  accountKey = "",
  cfg = "",
  fn = "",
  modeType = v5DefaultModeType(),
  sees = true,
  effort = "",
  forceFresh = false,
  umsgMaxBytes = V5_UMSG_MAX_BYTES,
  toolImageMaxBytes = V5_TOOL_IMAGE_MAX_BYTES,
} = {}) {
  const offered = offeredOf(req ?? {})
  const tools = declaredTools(req)
  const visionHint = v5VisionHint(tools, sees)
  const visionHintHash = sha256(visionHint)
  const effortLevel = levelOf(effort)
  const toolsSig = toolsSignature(req, offered)
  const hashed = hashMessages(req?.messages)
  if (hashed.unsupported) return { mode: "fresh", meta: null }

  const bucket = accountKey ? `${accountKey}|${cfg}|${fn}|${modeType}|${sees ? 1 : 0}` : ""
  const meta = bucket
    ? { bucket, sysHash: hashed.sysHash, reqPrefixHash: hashed.endHash, toolsSig, effort: effortLevel, visionHintHash }
    : null
  if (!v5StatefulEnabled() || !store || !bucket || forceFresh) {
    return { mode: "fresh", meta }
  }

  const { nonSys, prefixHashes } = hashed
  const n = nonSys.length
  if (n < 3) return { mode: "fresh", meta }

  // Case 1: Same-turn `tool_results` continuation (with optional trailing
  // `<system-reminder>` user messages folded into the last tool result).
  let remStart = n
  while (remStart > 0 && isSystemReminderUserMsg(nonSys[remStart - 1])) remStart--
  let toolStart = remStart
  while (toolStart > 0 && ["tool", "function"].includes(String(nonSys[toolStart - 1]?.role ?? "").toLowerCase())) toolStart--
  const toolAsstIdx = toolStart - 1
  if (toolStart < remStart && toolAsstIdx >= 1 && String(nonSys[toolAsstIdx]?.role ?? "").toLowerCase() === "assistant") {
    const cp = store.get(bucket, prefixHashes[toolAsstIdx])
    if (
      cp &&
      cp.pendingCalls instanceof Map &&
      cp.pendingCalls.size > 0 &&
      cp.contextId &&
      cp.turn &&
      Array.isArray(cp.historyIds) &&
      cp.historyIds.length > 0 &&
      cp.historyIds.length < V5_MAX_HISTORY_IDS &&
      cp.toolsSig === toolsSig &&
      cp.effort === effortLevel
    ) {
      const trailingTools = nonSys.slice(toolStart, remStart)
      if (trailingTools.length === cp.pendingCalls.size) {
        const byId = new Map()
        let idsValid = true
        for (const m of trailingTools) {
          const tid = String(m.tool_call_id ?? "").trim()
          if (!tid || byId.has(tid) || !cp.pendingCalls.has(tid)) {
            idsValid = false
            break
          }
          byId.set(tid, m)
        }
        if (idsValid && byId.size === cp.pendingCalls.size) {
          const results = []
          let totalImageBytes = 0
          let payloadsOk = true
          for (const [tid, spec] of cp.pendingCalls) {
            const m = byId.get(tid)
            const parsed = extractToolResultPayload(m, sees)
            if (!parsed.ok) {
              payloadsOk = false
              break
            }
            totalImageBytes += parsed.imageBytes
            const isErr = m.is_error === true || m.status === "error"
            const content = parsed.text || (parsed.images.length ? "[Image]" : "")
            const entry = {
              tool_call_id: tid,
              tool_name: spec.rawName,
              status: isErr ? "error" : "success",
              content,
              is_truncated: false,
            }
            if (parsed.images.length) entry.images = parsed.images
            results.push(entry)
          }
          if (payloadsOk && results.length) {
            const remText = nonSys
              .slice(remStart)
              .map((m) => extractMessageText(m.content).trim())
              .filter(Boolean)
              .join("\n\n")
            if (remText) {
              const last = results[results.length - 1]
              last.content = last.content ? `${last.content}\n\n${remText}` : remText
            }
            const serializedBytes = Buffer.byteLength(JSON.stringify(results), "utf8")
            if (totalImageBytes <= toolImageMaxBytes && serializedBytes <= umsgMaxBytes) {
              return { mode: "tool_results", cp, results, meta }
            }
          }
        }
      }
    }
  }

  // Case 2: Cross-turn `user_followup` (new user turn on existing
  // `history_id_list` + `conversation_id`, fresh `user_message_id` and
  // updated `run_context`, omitting `context_id`).
  let userStart = n
  while (userStart > 0 && String(nonSys[userStart - 1]?.role ?? "").toLowerCase() === "user") userStart--
  const userAsstIdx = userStart - 1
  if (userStart < n && userAsstIdx >= 1 && String(nonSys[userAsstIdx]?.role ?? "").toLowerCase() === "assistant") {
    const cp = store.get(bucket, prefixHashes[userAsstIdx])
    if (
      cp &&
      (!cp.pendingCalls || cp.pendingCalls.size === 0) &&
      !cp.hasEnvContext &&
      cp.conversationId &&
      Array.isArray(cp.historyIds) &&
      cp.historyIds.length > 0 &&
      cp.historyIds.length < V5_MAX_HISTORY_IDS &&
      cp.sysHash === hashed.sysHash &&
      cp.visionHintHash === visionHintHash
    ) {
      const trailingUsers = nonSys.slice(userStart)
      const flatFollow = flatten(trailingUsers, { sees })
      if (flatFollow && flatFollow.prompt.trim() && Buffer.byteLength(flatFollow.prompt, "utf8") <= umsgMaxBytes) {
        return { mode: "user_followup", cp, trailingUsers, hasImages: flatFollow.images.length > 0, meta }
      }
    }
  }

  return { mode: "fresh", meta }
}

function populateV5Template(t, { a, cfg, fn, modeType, effort, umid, convId, userText, imageIds, envText, tools, historyIds }) {
  t.turn = {
    user_message_id: umid,
    conversation_id: convId,
    agent_run_id: "arun_" + randomBytes(10).toString("hex"),
  }
  const agent = t.run_context.agent
  agent.model_name = cfg
  agent.config_name = cfg
  agent.mode_type = modeType
  const fnName = String(fn || "").trim()
  if (fnName) {
    agent.agent_type = fnName
    agent.agent_id = fnName
    agent.function = fnName
    agent.agent_name = fnName === "solo_agent" ? "Agent" : fnName
  }
  t.options.reasoning_effort_level = levelOf(effort)
  const um = t.input.user_message
  um.messages = [{ type: "text", text_content: userText }, ...imageIds.map((image_id) => ({ type: "image", image_id }))]
  um.skill_list_changed = false
  um.materials.chat_memory_context = { user_profile: null, project_memory: null, recent_topics: [] }
  um.materials.session_initial_items = null
  t.history_id_list = [...historyIds]

  const rc = t.run_context.base_render_context.render_context
  const v = JSON.parse(rc.variables)
  const clock = beijingClock()
  Object.assign(v, {
    // V5 reads user_message.messages[0].text_content and
    // variables.environment_context (verified on solo_agent and chat_v3);
    // keeping input/raw_input empty trims redundant body size.
    input: "", raw_input: "", conversation_name: "New chat",
    date: clock.date, current_time: clock.stamp,
    unique_user_id: String(a.deviceId || a.uid || ""),
    external_memory_context: JSON.stringify({ schemaVersion: 1, requestId: umid, settingsRevision: 0, enabled: false, status: "disabled", text: "" }),
    workspace_folder: "", workspace_folders: "", workspace_path: "", workspace_id: "",
    project_name: "", project_id_for_chat_memory: "", project_chat_memory_folder: "",
    chat_memory_folder: "", user_data_dir: "", upload_dir: "", home_dir: "/root",
    global_rule: "", workspace_rule: "", environment_context: envText, runtime_environment_context: "",
  })
  rc.variables = JSON.stringify(v)

  const cap = t.run_context.capabilities
  if (tools.size) {
    cap.available_tool_list = ["ToolSearch", "DeferExecuteTool"]
    cap.mcp_tool_names = { client: [...tools.keys()] }
    cap.mcp_tools = [{
      server_name: "client", server_label: null, description: null, defer_loading_server_name: "client",
      tools: [...tools.values()].map((fnTool) => ({
        name: fnTool.name, label: null, full_label: fnTool.name, description: fnTool.description,
        input_schema: typeof fnTool.parameters === "string" ? fnTool.parameters : JSON.stringify(fnTool.parameters),
      })),
    }]
  } else {
    cap.available_tool_list = []
    cap.mcp_tool_names = {}
    cap.mcp_tools = []
  }
}

// v5Request builds a sealed v5/generate request (in `tool_results`,
// `user_followup`, or `fresh` mode), or returns:
//   * null when the site has no billing host or the conversation is empty;
//   * { overflow: true, bytes, maxBytes } when overflow mode is "error" and
//     a `fresh` prompt exceeds maxBytes (so the caller replies 400
//     context_length_exceeded without touching legacy chat).
export function v5Request(req, a, site, model, {
  effort = "", sees = true, imageIds = null, log = null, fn = "",
  modeType = v5DefaultModeType(),
  overflowMode = v5OverflowMode(),
  maxBytes = v5MaxBytes(),
  maxTokens = v5InputTokens(),
  umsgMaxBytes = V5_UMSG_MAX_BYTES,
  store = null,
  accountKey = "",
  forceFresh = false,
  plan = null,
} = {}) {
  if (!site?.hosts?.billing) return null
  const raw = String(model ?? req?.model ?? "").trim().replace(/^trae-cn\//i, "")
  const cfg = V5_ALIAS[raw] ?? raw
  if (!cfg) return null

  const tools = declaredTools(req)
  const activePlan = plan ?? planV5Stateful(req, {
    store, accountKey, cfg, fn, modeType, sees, effort, forceFresh, umsgMaxBytes,
  })
  const url = String(site.hosts.billing).replace(/\/+$/, "") + V5_PATH

  // Stateful Case 1: Same-turn `tool_results` continuation
  if (activePlan.mode === "tool_results" && activePlan.cp) {
    const cp = activePlan.cp
    const meta = cp.templateMeta
    const obj = {
      context_id: cp.contextId,
      history_id_list: [...cp.historyIds],
      input: {
        tool_results: {
          results: activePlan.results,
          materials: { goal: { reason: 4 }, session_initial_items: null },
        },
      },
      turn_context: structuredClone(meta.turnContext),
      options: structuredClone(meta.options),
      render_state: structuredClone(meta.renderState),
      turn: structuredClone(cp.turn),
      biz_context: structuredClone(meta.bizContext),
      compaction_capabilities: structuredClone(meta.compaction),
      output_length_recovery_supported: true,
      trustlayer_context: {},
    }
    const sealed = sealV5(JSON.stringify(obj))
    return {
      url,
      headers: v5Headers(a, site, sealed),
      body: sealed.body,
      obj,
      cfg,
      modeType,
      tools: [...tools.keys()],
      statefulMode: "tool_results",
      conversationId: cp.conversationId,
      hasEnvContext: !!cp.hasEnvContext,
      freshBilling: false,
      stateful: !!activePlan.meta,
      stateMeta: activePlan.meta,
    }
  }

  // Stateful Case 2: Cross-turn `user_followup` (no `context_id`, new `user_message_id`)
  if (activePlan.mode === "user_followup" && activePlan.cp) {
    const askedFollow = readV5(activePlan.trailingUsers, sees, imageIds)
    const followText = askedFollow.prompt
    if (followText.trim() && (!activePlan.hasImages || askedFollow.ids.length > 0)) {
      const cp = activePlan.cp
      const t = JSON.parse(TEMPLATE_TEXT)
      const umid = randomBytes(12).toString("hex")
      populateV5Template(t, {
        a, cfg, fn, modeType, effort, umid,
        convId: cp.conversationId,
        userText: followText,
        imageIds: askedFollow.ids,
        envText: "",
        tools,
        historyIds: cp.historyIds,
      })
      const sealed = sealV5(JSON.stringify(t))
      return {
        url,
        headers: v5Headers(a, site, sealed),
        body: sealed.body,
        obj: t,
        cfg,
        modeType,
        tools: [...tools.keys()],
        statefulMode: "user_followup",
        conversationId: cp.conversationId,
        hasEnvContext: false,
        freshBilling: true,
        stateful: !!activePlan.meta,
        stateMeta: activePlan.meta,
      }
    }
  }

  // Case 3: Fresh V5 session (stateless bootstrap + bounded active-turn reasoning replay)
  const preparedMsgs = prepareV5Messages(req?.messages)
  const visionHint = v5VisionHint(tools, sees)
  const effectiveTokens = maxTokens > 0 ? maxTokens : modeType === 0 ? 180_000 : 0
  const asked = overflowMode === "clip"
    ? fitV5(preparedMsgs, sees, imageIds, tools, { maxBytes, maxTokens: effectiveTokens, hint: visionHint })
    : withSystemHint(readV5(preparedMsgs, sees, imageIds), visionHint)
  const prompt = wholeOf(asked)
  if (!prompt.trim()) return null
  const bytes = Buffer.byteLength(prompt, "utf8")
  if (overflowMode !== "clip" && bytes > maxBytes) {
    return { overflow: true, bytes, maxBytes }
  }
  const { envText, userText } = splitV5Prompt(prompt, {
    umsgMaxBytes: Math.min(umsgMaxBytes, maxBytes),
    hasImages: asked.ids.length > 0,
  })

  const t = JSON.parse(TEMPLATE_TEXT)
  const umid = randomBytes(12).toString("hex")
  const convId = randomUUID().replace(/-/g, "")
  populateV5Template(t, {
    a, cfg, fn, modeType, effort, umid, convId, userText,
    imageIds: asked.ids,
    envText,
    tools,
    historyIds: [],
  })

  const sealed = sealV5(JSON.stringify(t))
  return {
    url,
    headers: v5Headers(a, site, sealed),
    body: sealed.body,
    obj: t,
    cfg,
    modeType,
    tools: [...tools.keys()],
    statefulMode: "fresh",
    conversationId: convId,
    hasEnvContext: !!envText,
    freshBilling: true,
    stateful: !!activePlan.meta,
    stateMeta: activePlan.meta,
  }
}

// Buffered prefix deduper for v5 reasoning retries: requires at least
// MIN_MATCH matching characters (or full exhaustion of a short previous
// reasoning) before swallowing, so new reasoning sharing only 1-3 leading
// characters ("好", "Let") is flushed intact instead of corrupted.
const REASONING_MIN_MATCH = 16
export function v5ReasoningDeduper() {
  let sent = ""
  let skip = ""
  let hold = ""
  let confirmed = false
  return {
    retry() {
      skip = sent
      hold = ""
      confirmed = false
    },
    take(chunk) {
      if (!chunk) return ""
      if (!skip) {
        sent += chunk
        return chunk
      }
      let out = ""
      for (let i = 0; i < chunk.length; i++) {
        const ch = chunk[i]
        if (skip && ch === skip[0]) {
          skip = skip.slice(1)
          if (!confirmed) {
            hold += ch
            if (hold.length >= REASONING_MIN_MATCH || !skip) {
              confirmed = true
              hold = ""
            }
          }
          continue
        }
        // Diverged from previous reasoning
        const rest = chunk.slice(i)
        skip = ""
        if (!confirmed && hold) {
          out = hold + rest
          hold = ""
        } else {
          out = rest
        }
        sent += out
        return out
      }
      return ""
    },
    flush() {
      if (!hold) return ""
      const out = hold
      hold = ""
      skip = ""
      sent += out
      return out
    },
  }
}

// Hardened SSE reader with 4 MB UTF-8 line/event cap, non-blocking cancel on
// stall/abort, EOF TextDecoder flush, and tight remaining-deadline timer.
async function* readSSE(stream, { idleMs = 0, getDeadline = null, maxBytes = SSE_LINE_MAX, signal = null } = {}) {
  const reader = stream.getReader()
  const dec = new TextDecoder()
  let buf = ""
  let event = ""
  let data = []
  let dataBytes = 0
  const addData = (piece) => {
    dataBytes += Buffer.byteLength(piece, "utf8") + (data.length ? 1 : 0)
    if (dataBytes > maxBytes) throw new Error("Trae's v5 event stream sent an oversized event")
    data.push(piece)
  }
  const flush = () => {
    if (!data.length) {
      event = ""
      dataBytes = 0
      return null
    }
    const raw = data.join("\n")
    data = []
    dataBytes = 0
    if (Buffer.byteLength(raw, "utf8") > maxBytes) throw new Error("Trae's v5 event stream sent an oversized event")
    let v = raw
    try { v = JSON.parse(raw) } catch {}
    const out = { event: event || (v && typeof v === "object" ? String(v.event ?? v.type ?? "") : ""), data: v }
    event = ""
    return out
  }
  try {
    for (;;) {
      if (signal?.aborted) {
        const e = new Error("aborted")
        e.name = "AbortError"
        throw e
      }
      let timer = null
      let onAbort = null
      const waitMs = getDeadline ? Math.max(1, getDeadline() - Date.now()) : idleMs
      const racers = [reader.read()]
      if (waitMs > 0) {
        racers.push(new Promise((_, reject) => {
          timer = setTimeout(() => { const e = new Error("idle"); e.stall = true; reject(e) }, waitMs)
          timer.unref?.()
        }))
      }
      if (signal) {
        racers.push(new Promise((_, reject) => {
          onAbort = () => { const e = new Error("aborted"); e.name = "AbortError"; reject(e) }
          signal.addEventListener("abort", onAbort, { once: true })
        }))
      }
      const { value, done } = await (racers.length > 1
        ? Promise.race(racers).finally(() => {
            if (timer) clearTimeout(timer)
            if (signal && onAbort) signal.removeEventListener("abort", onAbort)
          })
        : racers[0])
      if (done) break
      buf += dec.decode(value, { stream: true })
      let i
      while ((i = buf.indexOf("\n")) >= 0) {
        let line = buf.slice(0, i)
        buf = buf.slice(i + 1)
        if (line.endsWith("\r")) line = line.slice(0, -1)
        if (Buffer.byteLength(line, "utf8") > maxBytes) throw new Error("Trae's v5 event stream sent an oversized line")
        if (!line) {
          const e = flush()
          if (e) yield e
          continue
        }
        if (line.startsWith(":")) continue
        if (line.startsWith("event:")) {
          const e = flush()
          if (e) yield e
          event = line.slice(6).trim()
          continue
        }
        if (line.startsWith("data:")) {
          addData(line.slice(5).replace(/^ /, ""))
          continue
        }
      }
      if (Buffer.byteLength(buf, "utf8") > maxBytes) throw new Error("Trae's v5 event stream sent an oversized line")
    }
    buf += dec.decode()
    if (buf.trim()) {
      const line = buf.replace(/\r$/, "")
      if (Buffer.byteLength(line, "utf8") > maxBytes) throw new Error("Trae's v5 event stream sent an oversized line")
      if (line.startsWith("data:")) addData(line.slice(5).replace(/^ /, ""))
      else if (line.startsWith("event:")) {
        const e = flush()
        if (e) yield e
        event = line.slice(6).trim()
      }
    }
    const e = flush()
    if (e) yield e
  } finally {
    // Non-blocking cancel: awaiting reader.cancel() on a hung socket stalls
    // the generator before V5_STALL can be yielded.
    try { reader.cancel?.().catch(() => {}) } catch {}
    try { reader.releaseLock?.() } catch {}
  }
}

const normName = (s) => {
  const l = String(s ?? "").toLowerCase()
  return /[a-z0-9]/.test(l) ? l.replace(/[^\p{L}\p{M}\p{N}]/gu, "") : ""
}
function resolveDeclared(tools, raw, { loose = false } = {}) {
  const key = String(raw ?? "").trim()
  if (!key) return null
  const all = [...tools.values()]
  if (tools.has(key)) return tools.get(key)
  const k = key.toLowerCase(), n = normName(key)
  const hit = all.find((x) => x.name.toLowerCase() === k)
    ?? (n ? all.find((x) => normName(x.name) === n) : null)
  if (hit) return hit
  if (loose && n.length >= 2) {
    const near = all.filter((x) => { const xn = normName(x.name); return xn.includes(n) || n.includes(xn) })
    if (near.length === 1) return near[0]
  }
  return null
}

function toolSearchText(names, tools) {
  const all = [...tools.values()]
  const items = []
  const seen = new Set()
  const add = (fn) => {
    if (!fn || seen.has(fn.name)) return
    seen.add(fn.name)
    let schema = fn.parameters
    if (typeof schema !== "string") { try { schema = JSON.stringify(schema, null, 2) } catch { schema = "{}" } }
    items.push(`## ${fn.name}\n${fn.description || ""}\n\nParameters:\n\`\`\`json\n${schema}\n\`\`\``)
  }
  const list = Array.isArray(names) ? names : [names]
  for (const n of list) add(resolveDeclared(tools, n, { loose: true }))
  // Keyword substring fallback across name + description for >40 tool sets
  if (!items.length) {
    const queries = list.map((x) => String(x ?? "").trim().toLowerCase()).filter((q) => q.length >= 2)
    if (queries.length) {
      for (const fn of all) {
        const hay = `${fn.name} ${fn.description}`.toLowerCase()
        if (queries.some((q) => hay.includes(q))) {
          add(fn)
          if (items.length >= 40) break
        }
      }
    }
  }
  if (!items.length) {
    for (const fn of all.slice(0, 40)) add(fn)
  }
  if (!items.length) return "No tools are available to this client."
  return `Found ${items.length} tool(s). Use DeferExecuteTool to invoke them.\n\n` + items.join("\n\n")
}

function readUsage(raw) {
  const u = raw?.usage && typeof raw.usage === "object" ? raw.usage : raw
  if (!u || typeof u !== "object") return null
  const p = Number(u.prompt_tokens) || 0
  const c = Number(u.completion_tokens) || 0
  if (!p && !c) return null
  const r = Number(u.reasoning_tokens ?? u.completion_tokens_details?.reasoning_tokens) || 0
  const cr = Number(u.cache_read_input_tokens ?? u.prompt_tokens_details?.cached_tokens) || 0
  const cw = Number(u.cache_creation_input_tokens) || 0
  return { prompt_tokens: p, completion_tokens: c, total_tokens: p + c, cache_read_input_tokens: cr, cache_creation_input_tokens: cw, reasoning_tokens: r }
}

// Within a single round, duplicate token_usage events with the same
// prompt_tokens represent interim/final updates for the same LLM call:
// replace rather than double-count.
function mergeRoundUsage(cur, raw) {
  const next = readUsage(raw)
  if (!next) return cur
  if (!cur || cur.prompt_tokens === next.prompt_tokens) {
    return {
      prompt_tokens: next.prompt_tokens,
      completion_tokens: Math.max(cur?.completion_tokens ?? 0, next.completion_tokens),
      total_tokens: next.prompt_tokens + Math.max(cur?.completion_tokens ?? 0, next.completion_tokens),
      cache_read_input_tokens: Math.max(cur?.cache_read_input_tokens ?? 0, next.cache_read_input_tokens),
      cache_creation_input_tokens: Math.max(cur?.cache_creation_input_tokens ?? 0, next.cache_creation_input_tokens),
      reasoning_tokens: Math.max(cur?.reasoning_tokens ?? 0, next.reasoning_tokens),
    }
  }
  return sumUsage(cur, next)
}

function sumUsage(acc, raw) {
  const u = readUsage(raw)
  if (!u) return acc
  if (!acc) return { ...u }
  acc.completion_tokens += u.completion_tokens
  acc.total_tokens = acc.prompt_tokens + acc.completion_tokens
  acc.reasoning_tokens += u.reasoning_tokens
  acc.cache_read_input_tokens = Math.min(acc.prompt_tokens, Math.max(acc.cache_read_input_tokens, u.cache_read_input_tokens))
  acc.cache_creation_input_tokens = Math.max(acc.cache_creation_input_tokens, u.cache_creation_input_tokens)
  return acc
}

function cleanUsage(u) {
  if (!u) return null
  const out = { prompt_tokens: u.prompt_tokens, completion_tokens: u.completion_tokens, total_tokens: u.total_tokens }
  if (u.cache_read_input_tokens) out.cache_read_input_tokens = u.cache_read_input_tokens
  if (u.cache_creation_input_tokens) out.cache_creation_input_tokens = u.cache_creation_input_tokens
  if (u.reasoning_tokens) out.reasoning_tokens = u.reasoning_tokens
  return out
}

// Deep-merge nested tool_call_delta fragments while blocking prototype
// pollution. Treat `v.startsWith(cur)` as a cumulative snapshot only for
// top-level wrapper identifier keys (toolName/name) or once cur has >= 8
// chars, so repeated short deltas ("\n" + "\n", " " + " ") are appended.
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"])
export function mergeV5Value(dst, src, depth = 0) {
  for (const [k, v] of Object.entries(src)) {
    if (UNSAFE_KEYS.has(k)) continue
    const cur = Object.hasOwn(dst, k) ? dst[k] : undefined
    if (typeof v === "string") {
      if (typeof cur === "string" && cur) {
        const cumulative = depth === 0 && WRAPPER_ID_KEYS.has(k)
          ? (v === cur || v.startsWith(cur))
          : (cur.length >= 8 && v.startsWith(cur))
        dst[k] = cumulative ? v : cur + v
      } else {
        dst[k] = v
      }
    } else if (v && typeof v === "object" && !Array.isArray(v)) {
      dst[k] = mergeV5Value(cur && typeof cur === "object" && !Array.isArray(cur) ? cur : {}, v, depth + 1)
    } else {
      dst[k] = v
    }
  }
  return dst
}

export function mergeV5Args(pieces) {
  try {
    const whole = JSON.parse(pieces.join(""))
    if (whole && typeof whole === "object" && !Array.isArray(whole)) return whole
  } catch {}
  let out = {}
  for (const p of pieces) {
    let o = p
    if (typeof o === "string") {
      try { o = JSON.parse(o) } catch { continue }
    }
    if (!o || typeof o !== "object" || Array.isArray(o)) continue
    out = mergeV5Value(out, o)
  }
  return out
}

function parseV5ErrorText(text, status) {
  let code = null
  let message = String(text ?? "").trim().slice(0, 300)
  try {
    const j = JSON.parse(text)
    const e = j?.error && typeof j.error === "object" ? j.error : j
    code = e?.code ?? j?.code ?? null
    message = String(e?.message ?? e?.msg ?? j?.message ?? j?.msg ?? message)
  } catch {}
  return { code, message: message || `HTTP ${status}` }
}

function writeV5Diag(entry) {
  try {
    const root = process.env.XDG_CONFIG_HOME || join(homedir(), ".config")
    const dir = join(root, "trae-oauth")
    mkdirSync(dir, { recursive: true })
    appendFileSync(join(dir, "diag.jsonl"), JSON.stringify({ t: new Date().toISOString(), channel: "v5", ...entry }) + "\n")
  } catch {}
}

export function parseV5HistArgs(rawArgs) {
  if (rawArgs == null || rawArgs === "") return { ok: true, args: {} }
  if (typeof rawArgs === "object" && !Array.isArray(rawArgs)) return { ok: true, args: rawArgs }
  if (typeof rawArgs !== "string") return { ok: false, args: {} }
  const trimmed = rawArgs.trim()
  if (!trimmed) return { ok: true, args: {} }
  try {
    const parsed = JSON.parse(trimmed)
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return { ok: true, args: parsed }
  } catch {}
  return { ok: false, args: {} }
}

// Parse one V5 `event: history` payload into raw assistant tool_calls and
// server-side tool results (including synthetic "Tool's name X is not
// available in given tool list" rejections when the model calls a deferred
// client tool directly instead of wrapping it in DeferExecuteTool).
export function parseV5History(historyObj) {
  const out = { assistantTurns: [], toolResults: [] }
  if (!historyObj || typeof historyObj !== "object") return out
  let msgs = historyObj.messages
  if (typeof msgs === "string") {
    try { msgs = JSON.parse(msgs) } catch { return out }
  }
  const raws = Array.isArray(msgs?.raw_messages) ? msgs.raw_messages : []
  for (const m of raws) {
    if (!m || typeof m !== "object") continue
    const role = String(m.role ?? "").toLowerCase()
    if (role === "assistant") {
      const calls = []
      for (const tc of Array.isArray(m.tool_calls) ? m.tool_calls : []) {
        if (!tc || typeof tc !== "object") continue
        const fc = tc.function_call && typeof tc.function_call === "object"
          ? tc.function_call
          : tc.function && typeof tc.function === "object"
            ? tc.function
            : tc
        const id = String(tc.id ?? tc.tool_call_id ?? "").trim()
        const name = String(fc.name ?? tc.tool_name ?? tc.name ?? "").trim()
        const rawArgs = fc.arguments ?? tc.arguments ?? ""
        calls.push({ id, name, rawArgs })
      }
      out.assistantTurns.push({ calls })
    } else if (role === "tool") {
      const id = String(m.tool_call_id ?? "").trim()
      const name = String(m.name ?? "").trim()
      const text = Array.isArray(m.content)
        ? m.content.map((p) => (typeof p === "string" ? p : String(p?.text ?? ""))).join("\n")
        : String(m.content ?? "")
      out.toolResults.push({ id, name, text, rejected: TOOL_NOT_AVAILABLE_RE.test(text) })
    }
  }
  return out
}

const FLATTEN_LEAK_MARKER = "[Assistant called tool "
const FLATTEN_LEAK_MAX_CHARS = 256_000
const FLATTEN_LEAK_HEAD_RE = /^\[Assistant called tool ([A-Za-z0-9_.:-]+)(?:\]\s*\([^)\n]*\)\s*|\s*(?:\([^)\n]*\)\s*)?(?:with arguments:\s*)?)\{/i
const DSML_CORRUPT_RE = /^([A-Za-z0-9_.:-]+)["']?\s*>\s*<[｜|]+DSML[｜|]+/i
const DSML_ANY_RE = /<[｜|]+DSML[｜|]+/i

function scanJsonObjectEnd(str, openIdx) {
  if (openIdx < 0 || str[openIdx] !== "{") return -1
  let depth = 0
  let inStr = false
  let esc = false
  for (let i = openIdx; i < str.length; i++) {
    const ch = str[i]
    if (inStr) {
      if (esc) esc = false
      else if (ch === "\\") esc = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') { inStr = true; continue }
    if (ch === "{") depth++
    else if (ch === "}") {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

// Streaming hold-back filter that intercepts unquoted `[Assistant called tool `
// text leaks (when a model imitates flattened cold-start history instead of
// calling DeferExecuteTool) with zero buffering on normal prose and full
// preservation inside markdown code fences or inline backticks.
export function createFlattenLeakGuard(active = true) {
  let pending = ""
  let inFence = false
  let inInline = false
  let backtickRun = 0
  let suppressed = false
  let leaked = ""

  const trackCode = (ch) => {
    if (ch === "`") {
      backtickRun++
      return
    }
    if (backtickRun > 0) {
      if (backtickRun >= 3) {
        inFence = !inFence
        if (inFence) inInline = false
      } else if (!inFence) {
        inInline = !inInline
      }
      backtickRun = 0
    }
    if (ch === "\n" && !inFence) inInline = false
  }
  const flushBackticks = () => {
    if (backtickRun > 0) {
      if (backtickRun >= 3) {
        inFence = !inFence
        if (inFence) inInline = false
      } else if (!inFence) {
        inInline = !inInline
      }
      backtickRun = 0
    }
  }

  return {
    get suppressed() { return suppressed },
    get leaked() { return leaked },
    push(chunk) {
      if (!chunk) return ""
      if (!active) return chunk
      if (suppressed) {
        if (leaked.length < FLATTEN_LEAK_MAX_CHARS) {
          leaked += chunk.slice(0, FLATTEN_LEAK_MAX_CHARS - leaked.length)
        }
        return ""
      }
      pending += chunk
      let out = ""
      let i = 0
      while (i < pending.length) {
        const idx = pending.indexOf("[", i)
        if (idx < 0) {
          for (let j = i; j < pending.length; j++) trackCode(pending[j])
          out += pending.slice(i)
          pending = ""
          return out
        }
        for (let j = i; j < idx; j++) trackCode(pending[j])
        flushBackticks()
        out += pending.slice(i, idx)
        if (inFence || inInline) {
          out += "["
          i = idx + 1
          continue
        }
        const rest = pending.slice(idx)
        if (rest.startsWith(FLATTEN_LEAK_MARKER)) {
          suppressed = true
          leaked = rest.slice(0, FLATTEN_LEAK_MAX_CHARS)
          pending = ""
          return out
        }
        if (FLATTEN_LEAK_MARKER.startsWith(rest)) {
          pending = rest
          return out
        }
        out += "["
        i = idx + 1
      }
      pending = ""
      return out
    },
    flush() {
      if (!active || suppressed || !pending) {
        pending = ""
        return ""
      }
      const out = pending
      pending = ""
      return out
    },
  }
}

export function parseLeakedFlattenCall(leaked, tools, declared, offered) {
  if (!leaked) return null
  const m = FLATTEN_LEAK_HEAD_RE.exec(leaked)
  if (!m) return null
  const rawName = m[1]
  const openBrace = m[0].length - 1
  const fakeResultBefore = leaked.indexOf("Tool result (")
  if (fakeResultBefore >= 0 && fakeResultBefore < openBrace) return null
  const closeBrace = scanJsonObjectEnd(leaked, openBrace)
  if (closeBrace < 0) return null
  let parsedArgs
  try {
    parsedArgs = JSON.parse(leaked.slice(openBrace, closeBrace + 1))
  } catch {
    return null
  }
  if (!parsedArgs || typeof parsedArgs !== "object" || Array.isArray(parsedArgs)) return null
  const resolved = unwrapV5Call(rawName, parsedArgs, tools, declared, offered)
  if (!resolved.call) return null
  return { name: resolved.call.name, args: resolved.call.args, rawName }
}

function unwrapV5Call(rawName, rawArgs, tools, declared, offered) {
  let name = String(rawName ?? "").trim()
  let args = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? rawArgs : {}
  if (name === "DeferExecuteTool") {
    const tn = String(args.toolName ?? args.tool_name ?? args.name ?? "").trim()
    if (!tn) return { dropped: "defer-no-toolname" }
    let params = args.params ?? args.arguments ?? args.input ?? args.args ?? {}
    if (typeof params === "string") { try { params = JSON.parse(params) } catch { params = { input: params } } }
    if (!params || typeof params !== "object" || Array.isArray(params)) params = {}
    name = tn
    args = params
  }
  // Exact/case-insensitive declared match first, then client_ prefix strip
  // (only when the unprefixed name is declared), then declaredCall
  // (punctuation normalization + Trae Task -> unique client sub-agent tool).
  const direct = resolveDeclared(tools, name, { loose: false })
    ?? (/^client(?:__|[_:])/.test(name) ? resolveDeclared(tools, name.replace(/^client(?:__|[_:])/, ""), { loose: false }) : null)
  if (direct) return { call: { name: direct.name, args } }
  const mapped = declaredCall({ name, args }, declared, offered)
  if (mapped.name && declared.has(mapped.name)) return { call: { name: mapped.name, args: mapped.args } }
  // Repair DSML-corrupted DeferExecuteTool toolName (e.g. `Bash">\n<｜｜DSML｜｜ parameter name="params" ...>{...}`)
  // when the leading name resolves cleanly and embedded JSON parses; otherwise
  // classify as dropped so tool-call recovery retries instead of hard-failing.
  const dsmlMatch = DSML_CORRUPT_RE.exec(name)
  if (dsmlMatch) {
    const cand = dsmlMatch[1]
    const resolvedCand = resolveDeclared(tools, cand, { loose: false })
      ?? (/^client(?:__|[_:])/.test(cand) ? resolveDeclared(tools, cand.replace(/^client(?:__|[_:])/, ""), { loose: false }) : null)
    if (resolvedCand) {
      let repairedArgs = Object.keys(args).length ? args : null
      if (!repairedArgs) {
        const paramTag = name.slice(dsmlMatch[0].length)
        const gt = paramTag.indexOf(">")
        const openBrace = gt >= 0 ? paramTag.indexOf("{", gt + 1) : -1
        const closeBrace = openBrace >= 0 ? scanJsonObjectEnd(paramTag, openBrace) : -1
        if (closeBrace > openBrace) {
          try {
            const parsed = JSON.parse(paramTag.slice(openBrace, closeBrace + 1))
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) repairedArgs = parsed
          } catch {}
        }
      }
      if (repairedArgs) return { call: { name: resolvedCand.name, args: repairedArgs }, repaired: true }
    }
    return { dropped: "dsml-corrupt-toolname" }
  }
  if (DSML_ANY_RE.test(name)) return { dropped: "dsml-corrupt-toolname" }
  return { undeclared: name, taskUnavailable: TRAE_SUBAGENT_NAMES.has(plainName(name)) }
}

export async function* v5Events(body, { dev, site, v5, req, tools: reqTools = [], signal = null, log = null, stallMs = v5StallMs(), stateOut = null } = {}) {
  const offered = offeredOf({ tools: reqTools, tool_choice: req?.tool_choice })
  const tools = new Map(offered.map((fn) => [fn.name, {
    name: fn.name, description: String(fn.description ?? ""), parameters: fn.parameters ?? { type: "object", properties: {} },
  }]))
  const declared = new Set(tools.keys())
  const turn = v5.obj.turn
  const turnContext = v5.obj.turn_context
  const options = v5.obj.options
  const renderState = v5.obj.render_state
  const bizContext = v5.obj.biz_context
  const compaction = v5.obj.compaction_capabilities
  const say = (m) => { if (log) { try { log(m) } catch {} } }
  // Seed ctxState & seenHistIds from the outgoing request so stateful
  // continuations keep all earlier history IDs and context_id even when Trae
  // only emits incremental `event: history` entries on Hop 2+.
  const initHist = Array.isArray(v5.obj.history_id_list) ? v5.obj.history_id_list.map(String).filter(Boolean) : []
  const ctxState = { ctx: v5.obj.context_id ? String(v5.obj.context_id) : "", hist: [...initHist] }
  const seenHistIds = new Set(initHist)
  const markInvalidate = () => {
    if (stateOut) {
      stateOut.canCommit = false
      stateOut.invalidate = true
      stateOut.conversationId = v5.conversationId || turn?.conversation_id || ""
    }
  }
  let resp = { body, status: 200 }
  let disposeResp = null
  let agg = null
  const MAX_ROUNDS = 12
  const THOUGHT_ROUNDS = 3
  const TOOL_RECOVER_ROUNDS = 2
  const THINK_ON = "Your previous reply ended after reasoning only, before you wrote any answer or made any tool call. Do not start your reasoning over: keep it short and write the answer or make the tool call directly now."
  const TOOL_RECOVER = "Your previous tool call was rejected by the tool router or could not be parsed as an executable tool call. Do not repeat text you already wrote. Call ToolSearch or DeferExecuteTool with an exact declared tool name and valid JSON parameters now, or answer directly if no tool is needed."
  const FLATTEN_LEAK_RECOVER = "Your previous reply wrote a plain-text '[Assistant called tool ...]' block instead of executing a real tool call. Do not repeat text you already wrote and never write '[Assistant called tool ...]' or 'Tool result (...)' as plain text. Call ToolSearch or DeferExecuteTool with an exact declared tool name and valid JSON parameters now, or answer the user directly."
  const FINISH_NORM = { max_tokens: "length", sensitive: "content_filter", end_turn: "stop", tool_use: "tool_calls" }
  let saidText = false
  let totalTextChars = 0
  let thinkRounds = 0
  let toolRecoverRounds = 0
  let hadFlattenLeak = false
  const reasoning = v5ReasoningDeduper()

  // Unified continuation POST (shared by ToolSearch, continueTurn, and
  // rejected-tool recovery). Keeps header timeout active across error-body
  // reads and keeps caller abort listener active for the lifetime of the
  // streaming continuation socket until the round finishes.
  const postContinuation = async (payload, label) => {
    if (signal?.aborted) return { aborted: true }
    const sealed = sealV5(JSON.stringify(payload))
    const ac = new AbortController()
    let timedOut = false
    let disposed = false
    const onAbort = () => ac.abort()
    signal?.addEventListener("abort", onAbort, { once: true })
    let timer = stallMs > 0 ? setTimeout(() => { timedOut = true; ac.abort() }, stallMs) : null
    timer?.unref?.()
    const clearTimer = () => {
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
    }
    const dispose = () => {
      clearTimer()
      if (!disposed) {
        disposed = true
        signal?.removeEventListener("abort", onAbort)
      }
    }
    let res
    try {
      res = await fetch(v5.url, { method: "POST", headers: v5Headers(dev, site, sealed), body: sealed.body, signal: ac.signal })
    } catch (e) {
      dispose()
      if (signal?.aborted) return { aborted: true }
      if (timedOut) return { error: { code: "V5_STALL", message: `Trae CN v5 ${label} timed out after ${Math.round(stallMs / 1000)}s (model ${v5.cfg ?? ""})` } }
      return { error: { code: null, message: `Trae CN v5 ${label} failed: ${e?.message ?? e}` } }
    }
    const readErrorBody = async () => {
      try {
        const text = await res.text()
        dispose()
        return { error: parseV5ErrorText(text, res.status) }
      } catch (e) {
        dispose()
        if (signal?.aborted) return { aborted: true }
        if (timedOut) return { error: { code: "V5_STALL", message: `Trae CN v5 ${label} timed out reading error body after ${Math.round(stallMs / 1000)}s (model ${v5.cfg ?? ""})` } }
        return { error: { code: null, message: `Trae CN v5 ${label} failed (${res.status}): ${e?.message ?? e}` } }
      }
    }
    if (!res.ok) return readErrorBody()
    const ct = res.headers?.get?.("content-type") ?? ""
    if (!ct.includes("event-stream") && ct.includes("json")) return readErrorBody()
    if (!res.body) {
      dispose()
      return { error: { code: null, message: `Trae CN v5 ${label} returned an empty response body` } }
    }
    clearTimer()
    if (signal?.aborted) {
      try { res.body.cancel?.().catch(() => {}) } catch {}
      dispose()
      return { aborted: true }
    }
    return { res, dispose }
  }

  try {
  for (let round = 0; round < MAX_ROUNDS; round++) {
    let finish = ""
    let status = "completed"
    let usage = null
    let streamErr = null
    const calls = new Map()
    const byIndex = new Map()
    let lastHistAsstCalls = []
    const histCallsById = new Map()
    const histToolResults = new Map()
    const histRejectedIds = new Set()
    let stalled = false
    let lastProgress = Date.now()
    const leakGuard = createFlattenLeakGuard(tools.size > 0)
    const getDeadline = stallMs > 0 ? () => lastProgress + stallMs : null
    try {
      for await (const { event, data } of readSSE(resp.body, { idleMs: stallMs, getDeadline, signal })) {
        const d = data && typeof data === "object" ? data : {}
        const now = Date.now()
        if (PROGRESS.has(event)) lastProgress = now
        else if (stallMs > 0 && now - lastProgress > stallMs) { stalled = true; break }
        if (event === "error") {
          const e = d.error && typeof d.error === "object" ? d.error : d
          streamErr = { code: e.code ?? d.code ?? null, message: String(e.message ?? e.msg ?? d.message ?? d.msg ?? "Trae CN v5 returned an error") }
          break
        }
        if (d.parent_agent_run_id && event !== "token_usage") continue
        if (event === "context_config") {
          if (d.context_id) ctxState.ctx = String(d.context_id)
          continue
        }
        if (event === "history") {
          const hid = d.history?.history_id ? String(d.history.history_id) : ""
          const isNew = !hid || !seenHistIds.has(hid)
          if (hid && isNew) {
            seenHistIds.add(hid)
            ctxState.hist.push(hid)
          }
          if (isNew && d.history) {
            const parsedHist = parseV5History(d.history)
            for (const turnMsg of parsedHist.assistantTurns) {
              // Keep only the latest assistant turn of this round so an
              // earlier internal step cannot be replayed after a later answer.
              lastHistAsstCalls = turnMsg.calls
              for (const tc of turnMsg.calls) {
                if (tc.id) histCallsById.set(tc.id, tc)
              }
            }
            for (const tr of parsedHist.toolResults) {
              if (tr.id) {
                histToolResults.set(tr.id, tr)
                if (tr.rejected) histRejectedIds.add(tr.id)
              }
            }
          }
          continue
        }
        if (event === "reasoning_delta") {
          if (typeof d.delta === "string" && d.delta) {
            const out = reasoning.take(d.delta)
            if (out) yield { event: "output", data: { reasoning_content: out } }
          }
          continue
        }
        if (event === "output_text_delta") {
          if (typeof d.delta === "string" && d.delta) {
            const flushed = reasoning.flush()
            if (flushed) yield { event: "output", data: { reasoning_content: flushed } }
            const cleanDelta = leakGuard.push(d.delta)
            if (cleanDelta) {
              if (cleanDelta.trim()) saidText = true
              totalTextChars += cleanDelta.length
              yield { event: "output", data: { response: cleanDelta } }
            }
          }
          continue
        }
        if (event === "tool_call_delta") {
          const callId = String(d.tool_call_id || d.id || "")
          const idxKey = d.index != null ? `idx_${d.index}` : ""
          const key = callId || (idxKey && byIndex.get(idxKey)) || idxKey
          const c = calls.get(key) ?? { id: callId, name: "", pieces: [], target: "" }
          calls.set(key, c)
          if (idxKey && key) byIndex.set(idxKey, key)
          if (callId && !c.id) c.id = callId
          if (d.tool_name) c.name = String(d.tool_name)
          if (d.execution_target) c.target = String(d.execution_target)
          if (typeof d.arguments_delta === "string" && d.arguments_delta) c.pieces.push(d.arguments_delta)
          continue
        }
        if (event === "token_usage") {
          usage = mergeRoundUsage(usage, d)
          continue
        }
        if (event === "request_completion") {
          status = String(d.status ?? status)
          if (status === "failed" || status === "error" || d.error) {
            const e = d.error && typeof d.error === "object" ? d.error : d
            streamErr = { code: e.code ?? d.code ?? null, message: String(e.message ?? e.msg ?? d.message ?? d.msg ?? "Trae CN v5 request failed") }
            break
          }
          const rawFinish = String(d.finish_reason ?? d.stop_reason ?? "").trim().toLowerCase()
          finish = FINISH_NORM[rawFinish] ?? rawFinish
          if (!finish && status === "completed") finish = "stop"
          break
        }
      }
    } catch (e) {
      if (signal?.aborted) {
        markInvalidate()
        return
      }
      if (e?.stall) stalled = true
      else throw e
    } finally {
      disposeResp?.()
      disposeResp = null
    }
    const tailReasoning = reasoning.flush()
    if (tailReasoning) yield { event: "output", data: { reasoning_content: tailReasoning } }
    const tailText = leakGuard.flush()
    if (tailText) {
      if (tailText.trim()) saidText = true
      totalTextChars += tailText.length
      yield { event: "output", data: { response: tailText } }
    }
    const roundLeakedText = leakGuard.suppressed ? leakGuard.leaked : ""
    if (roundLeakedText) hadFlattenLeak = true

    if (stalled) {
      markInvalidate()
      yield { event: "error", data: { code: "V5_STALL", message: `Trae CN v5 made no progress for ${Math.round(stallMs / 1000)}s (model ${v5.cfg ?? ""})` } }
      return
    }
    if (streamErr) {
      markInvalidate()
      yield { event: "error", data: { code: streamErr.code, message: streamErr.message } }
      return
    }
    if (!finish) {
      markInvalidate()
      yield { event: "error", data: { code: null, message: "Trae's v5 stream ended before its turn did" } }
      return
    }
    agg = sumUsage(agg, usage)

    const dropped = []
    const parsed = []
    for (const c of calls.values()) {
      let name = c.name
      if (!name && c.id && histCallsById.has(c.id)) name = histCallsById.get(c.id).name
      if (!name) {
        dropped.push({ why: "unnamed-delta", id: c.id, pieces: c.pieces.length })
        continue
      }
      parsed.push({ id: c.id, name, target: c.target, args: mergeV5Args(c.pieces) })
    }
    const searches = parsed.filter((c) => c.name === "ToolSearch")
    const real = []
    const undeclared = []
    let taskUnavailable = false

    for (const c of parsed) {
      if (c.name === "ToolSearch") continue
      let args = c.args && typeof c.args === "object" && !Array.isArray(c.args) ? c.args : {}
      // If streaming arguments_delta fragmentation left DeferExecuteTool
      // without toolName, fall back to the server-assembled history arguments.
      if (c.name === "DeferExecuteTool" && !String(args.toolName ?? args.tool_name ?? args.name ?? "").trim()) {
        const hc = c.id ? histCallsById.get(c.id) : null
        if (hc) {
          const fb = parseV5HistArgs(hc.rawArgs)
          if (fb.ok && String(fb.args.toolName ?? fb.args.tool_name ?? fb.args.name ?? "").trim()) args = fb.args
        }
      }
      const res = unwrapV5Call(c.name, args, tools, declared, offered)
      if (res.call) {
        real.push({ id: c.id, name: res.call.name, args: res.call.args, serverDefer: c.name === "DeferExecuteTool" && !!c.id && !res.repaired, rawName: c.name })
      } else if (res.dropped) {
        dropped.push({ why: res.dropped, id: c.id, name: c.name })
      } else if (res.undeclared) {
        if (res.taskUnavailable) taskUnavailable = true
        undeclared.push(res.undeclared)
      }
    }

    // Direct zero-RTT recovery from `event: history`: when the model calls a
    // declared client tool directly (e.g. `Bash(...)` instead of wrapping it
    // in `DeferExecuteTool`), Trae V5 suppresses `tool_call_delta`, records
    // the full tool call in the assistant `history` event, appends a synthetic
    // `"Tool's name X is not available in given tool list"` tool-error history
    // event, and ends with `finish_reason: "tool_calls"`. Recover any declared
    // client call directly from the round's final assistant history message
    // without spending an extra round-trip.
    const histUndeclared = []
    let histTaskUnavailable = false
    let usedHistoryRecovery = false
    if (lastHistAsstCalls.length && (finish === "tool_calls" || histRejectedIds.size > 0)) {
      const seenCallIds = new Set(parsed.map((c) => c.id).filter(Boolean))
      for (const hc of lastHistAsstCalls) {
        if (!hc.name || hc.name === "ToolSearch") continue
        if (hc.id && seenCallIds.has(hc.id)) continue
        if (!hc.id && parsed.length > 0) continue
        // Never replay a tool call that Trae's server executed normally.
        const wasRejected = hc.id ? histRejectedIds.has(hc.id) : false
        const hadNormalResult = hc.id ? (histToolResults.has(hc.id) && !wasRejected) : false
        if (hadNormalResult) continue
        if (!wasRejected && finish !== "tool_calls") continue
        const parsedArgs = parseV5HistArgs(hc.rawArgs)
        if (!parsedArgs.ok) {
          dropped.push({ why: "hist-bad-json", id: hc.id, name: hc.name })
          continue
        }
        const res = unwrapV5Call(hc.name, parsedArgs.args, tools, declared, offered)
        if (res.call) {
          say(`round ${round + 1}: recovered direct tool call ${res.call.name} from history (${wasRejected ? "router-rejected" : "suppressed-delta"})`)
          usedHistoryRecovery = true
          real.push({ id: hc.id, name: res.call.name, args: res.call.args, serverDefer: false, rawName: hc.name })
        } else if (res.dropped) {
          dropped.push({ why: `hist-${res.dropped}`, id: hc.id, name: hc.name })
        } else if (res.undeclared) {
          if (res.taskUnavailable) histTaskUnavailable = true
          histUndeclared.push(res.undeclared)
        }
      }
    }

    // Answer ToolSearch rounds even when models omit finish_reason="tool_calls".
    if (searches.length && !real.length && finish !== "length") {
      const results = searches.map((c) => {
        const a = c.args && typeof c.args === "object" ? c.args : {}
        const names = Array.isArray(a.tool_names) ? a.tool_names : Array.isArray(a.names) ? a.names : a.tool_name ? [a.tool_name] : a.query ? [a.query] : []
        return {
          tool_call_id: c.id || "call_" + randomBytes(8).toString("hex"),
          tool_name: "ToolSearch", status: "success",
          content: toolSearchText(names, tools), is_truncated: false,
        }
      })
      say(`round ${round + 1}: ToolSearch ${searches.map((c) => c.name).join(",")} -> ${results.length} result(s)`)
      if (!ctxState.ctx) {
        markInvalidate()
        yield { event: "error", data: { code: null, message: "Trae's v5 stream gave no context_id for its continuation" } }
        return
      }
      const payload = {
        context_id: ctxState.ctx,
        history_id_list: [...ctxState.hist],
        input: { tool_results: { results, materials: { goal: { reason: 4 }, session_initial_items: null } } },
        turn_context: turnContext, options, render_state: renderState, turn, biz_context: bizContext,
        compaction_capabilities: compaction, output_length_recovery_supported: true, trustlayer_context: {},
      }
      const next = await postContinuation(payload, "ToolSearch continuation")
      if (next.aborted) {
        markInvalidate()
        return
      }
      if (next.error) {
        markInvalidate()
        yield { event: "error", data: next.error }
        return
      }
      saidText = false
      resp = next.res
      disposeResp = next.dispose
      continue
    }

    if (undeclared.length && !real.length) {
      markInvalidate()
      writeV5Diag({ model: v5.cfg ?? null, kind: taskUnavailable ? "task-unavailable" : "undeclared-tool", undeclared })
      if (taskUnavailable) {
        yield { event: "error", data: { code: "trae_task_unavailable", message: `Trae CN v5 called its built-in Task/Agent tool (${undeclared.join(", ")}), and this client has no sub-agent tool to answer it` } }
        return
      }
      yield { event: "error", data: { code: null, message: `Trae CN v5 called a tool this client did not declare: ${undeclared.join(", ")}` } }
      return
    }

    // Recover from a flattened-history imitation leak (`[Assistant called tool ...]`
    // emitted in plain text with zero real tool calls): if the leaked block starts
    // with a complete, valid declared JSON call, extract it directly (0 extra RTT);
    // otherwise route into same-context tool-call recovery so truncated/garbled
    // pseudo-tool dumps never end as a fake `stop`.
    let flattenLeakUnparsed = false
    if (roundLeakedText && !real.length && !searches.length) {
      const recovered = parseLeakedFlattenCall(roundLeakedText, tools, declared, offered)
      if (recovered) {
        say(`round ${round + 1}: recovered leaked flattened tool call ${recovered.name}`)
        writeV5Diag({ model: v5.cfg ?? null, kind: "flatten-leak-recovered", tool: recovered.name })
        real.push({ id: "call_" + randomBytes(8).toString("hex"), name: recovered.name, args: recovered.args, serverDefer: false, rawName: recovered.rawName })
      } else {
        flattenLeakUnparsed = true
      }
    }

    // Rejected or unparseable tool call with zero recovered calls (e.g., model
    // called an undeclared tool directly and Trae V5 appended a synthetic tool
    // error to history, or DeferExecuteTool arguments broke, or stream ended
    // with finish_reason="tool_calls" and no calls, or plain text leaked a
    // truncated `[Assistant called tool ...]` block): ask the same server-side
    // context to retry using ToolSearch/DeferExecuteTool rather than silently
    // turning finish_reason="tool_calls" into "stop".
    const lostToolCall = !real.length && (finish === "tool_calls" || histRejectedIds.size > 0 || histUndeclared.length > 0 || dropped.length > 0 || flattenLeakUnparsed)
    if (lostToolCall && finish !== "content_filter" && finish !== "length") {
      if (ctxState.ctx && toolRecoverRounds < TOOL_RECOVER_ROUNDS) {
        toolRecoverRounds++
        reasoning.retry()
        const note = !tools.size
          ? "No tools are available in this session. Do not call any tool and do not repeat text you already wrote; answer the user directly."
          : flattenLeakUnparsed
            ? FLATTEN_LEAK_RECOVER
            : histTaskUnavailable
              ? "No sub-agent or Task tool is available in this session. Do not repeat text you already wrote. Use ToolSearch or DeferExecuteTool with an exact declared tool name, or answer directly."
              : TOOL_RECOVER
        const payload = {
          context_id: ctxState.ctx,
          history_id_list: [...ctxState.hist],
          input: {
            user_message: {
              messages: [{ type: "text", text_content: note }],
              materials: { goal: { reason: 4 }, session_initial_items: null },
              skill_list_changed: false,
            },
          },
          turn_context: turnContext, options, render_state: renderState, turn, biz_context: bizContext,
          compaction_capabilities: compaction, output_length_recovery_supported: true, trustlayer_context: {},
        }
        const next = await postContinuation(payload, "tool-call recovery")
        if (next.aborted) {
          markInvalidate()
          return
        }
        if (next.error) {
          markInvalidate()
          yield { event: "error", data: next.error }
          return
        }
        say(`round ${round + 1}: unrecoverable tool call (finish=${finish}, rejected=${histRejectedIds.size}, dropped=${dropped.length}, histUndeclared=${histUndeclared.join(",")}), retrying (${toolRecoverRounds}/${TOOL_RECOVER_ROUNDS})`)
        saidText = false
        resp = next.res
        disposeResp = next.dispose
        continue
      }
      markInvalidate()
      writeV5Diag({
        model: v5.cfg ?? null,
        kind: histTaskUnavailable ? "task-unavailable" : "tool-call-lost",
        finish,
        rounds: toolRecoverRounds,
        textChars: totalTextChars,
        dropped: dropped.slice(0, 10),
        histUndeclared: histUndeclared.slice(0, 10),
        rejectedCount: histRejectedIds.size,
      })
      if (histTaskUnavailable) {
        yield { event: "error", data: { code: "trae_task_unavailable", message: `Trae CN v5 called its built-in Task/Agent tool (${histUndeclared.join(", ")}), and this client has no sub-agent tool to answer it` } }
        return
      }
      yield { event: "error", data: { code: "v5_tool_call_lost", message: `Trae CN v5 ended with no executable tool call after ${toolRecoverRounds} recovery attempt(s) (finish=${finish}${histUndeclared.length ? `, rejected=${histUndeclared.join(",")}` : ""})` } }
      return
    }

    // Reasoning-only turn (no answer text and no real tool calls): ask the
    // same server-side context to continue with THINK_ON (PR #3035), avoiding
    // content_filter stops and propagating fatal continuation errors/aborts.
    if (!real.length && !saidText && finish !== "content_filter" && ctxState.ctx && thinkRounds < THOUGHT_ROUNDS) {
      thinkRounds++
      reasoning.retry()
      const payload = {
        context_id: ctxState.ctx,
        history_id_list: [...ctxState.hist],
        input: {
          user_message: {
            messages: [{ type: "text", text_content: THINK_ON }],
            materials: { goal: { reason: 4 }, session_initial_items: null },
            skill_list_changed: false,
          },
        },
        turn_context: turnContext, options, render_state: renderState, turn, biz_context: bizContext,
        compaction_capabilities: compaction, output_length_recovery_supported: true, trustlayer_context: {},
      }
      const next = await postContinuation(payload, "reasoning continuation")
      if (next.aborted) {
        markInvalidate()
        return
      }
      if (next.error) {
        markInvalidate()
        yield { event: "error", data: next.error }
        return
      }
      say(`round ${round + 1}: reasoning only, asking again (${thinkRounds}/${THOUGHT_ROUNDS})`)
      resp = next.res
      disposeResp = next.dispose
      continue
    }

    if (real.length) {
      const tcs = real.map((c, i) => ({
        index: i,
        id: c.id || "call_" + randomBytes(8).toString("hex"),
        type: "function",
        function: { name: c.name, arguments: JSON.stringify(c.args) },
      }))
      if (stateOut) {
        const pendingCalls = new Map()
        for (let i = 0; i < real.length; i++) {
          if (real[i].serverDefer) pendingCalls.set(tcs[i].id, { rawName: real[i].rawName, clientName: real[i].name })
        }
        const noOrphanServerCalls = !lastHistAsstCalls.length || lastHistAsstCalls.every((hc) => {
          if (!hc.name) return true
          if (hc.id && histToolResults.has(hc.id)) return true
          return !!hc.id && pendingCalls.has(hc.id)
        })
        const cleanDefer = !usedHistoryRecovery &&
          !hadFlattenLeak &&
          searches.length === 0 &&
          undeclared.length === 0 &&
          dropped.length === 0 &&
          histUndeclared.length === 0 &&
          !!ctxState.ctx &&
          ctxState.hist.length > initHist.length &&
          real.every((c) => c.serverDefer) &&
          pendingCalls.size === real.length &&
          noOrphanServerCalls
        if (cleanDefer && v5.stateMeta) {
          Object.assign(stateOut, {
            kind: "tool_calls",
            canCommit: true,
            invalidate: false,
            conversationId: v5.conversationId || turn?.conversation_id || "",
            hasEnvContext: !!v5.hasEnvContext,
            contextId: ctxState.ctx,
            turn: structuredClone(turn),
            historyIds: [...ctxState.hist],
            pendingCalls,
            templateMeta: structuredClone({ turnContext, options, renderState, bizContext, compaction }),
            meta: v5.stateMeta,
          })
        } else {
          markInvalidate()
        }
      }
      yield { event: "output", data: { tool_calls: tcs } }
      const cu = cleanUsage(agg)
      if (cu) yield { event: "token_usage", data: cu }
      yield { event: "done", data: { finish_reason: "tool_calls" } }
      return
    }

    if (!saidText && thinkRounds >= THOUGHT_ROUNDS) {
      writeV5Diag({ model: v5.cfg ?? null, kind: "reasoning-only-exhausted", rounds: thinkRounds, finish })
    } else if (totalTextChars > 0) {
      const nonReason = agg ? (Number(agg.completion_tokens) || 0) - (Number(agg.reasoning_tokens) || 0) : 0
      if (nonReason > totalTextChars * 2 + 200 || dropped.length > 0) {
        writeV5Diag({
          model: v5.cfg ?? null,
          kind: "text-only-gap",
          finish,
          textChars: totalTextChars,
          nonReason,
          out: agg?.completion_tokens ?? 0,
          reasoning: agg?.reasoning_tokens ?? 0,
          dropped: dropped.slice(0, 10),
          histCalls: lastHistAsstCalls.map((c) => c.name).slice(0, 10),
        })
      }
    }
    const finalFinish = finish || "stop"
    if (stateOut) {
      const noUnansweredCalls = !lastHistAsstCalls.length || lastHistAsstCalls.every((hc) => !hc.id || histToolResults.has(hc.id))
      const cleanStop = finalFinish === "stop" &&
        !hadFlattenLeak &&
        (saidText || totalTextChars > 0) &&
        searches.length === 0 &&
        undeclared.length === 0 &&
        dropped.length === 0 &&
        histUndeclared.length === 0 &&
        noUnansweredCalls &&
        ctxState.hist.length > initHist.length
      if (cleanStop && v5.stateMeta) {
        Object.assign(stateOut, {
          kind: "stop",
          canCommit: true,
          invalidate: false,
          conversationId: v5.conversationId || turn?.conversation_id || "",
          hasEnvContext: !!v5.hasEnvContext,
          contextId: ctxState.ctx,
          turn: structuredClone(turn),
          historyIds: [...ctxState.hist],
          pendingCalls: new Map(),
          templateMeta: structuredClone({ turnContext, options, renderState, bizContext, compaction }),
          meta: v5.stateMeta,
        })
      } else {
        markInvalidate()
      }
    }
    const cu = cleanUsage(agg)
    if (cu) yield { event: "token_usage", data: cu }
    yield { event: "done", data: { finish_reason: finalFinish } }
    return
  }
  markInvalidate()
  yield { event: "error", data: { code: null, message: "Trae CN v5 took too many tool-discovery rounds" } }
  } finally {
    disposeResp?.()
    disposeResp = null
  }
}

// Commit or invalidate a V5 stateful checkpoint ONLY after `parts()` and
// `ending()` finalize the exact OpenAI assistant message delivered to the
// client (preventing TextTools/NativeCalls divergence or failed-turn commits).
export function finalizeV5Session(store, stateOut, { failed = false, text = "", calls = [], finish = "", dropped = false } = {}) {
  if (!store || !stateOut) return false
  const convId = stateOut.conversationId || ""
  if (failed || dropped || stateOut.invalidate || !stateOut.canCommit) {
    if (convId) store.invalidateConversation(convId)
    return false
  }
  if (!stateOut.meta?.bucket || !stateOut.historyIds?.length || !convId) {
    return false
  }
  const deliveredCalls = Array.isArray(calls) ? calls : []
  if (stateOut.kind === "tool_calls") {
    if (finish !== "tool_calls" || deliveredCalls.length !== stateOut.pendingCalls.size) {
      store.invalidateConversation(convId)
      return false
    }
    for (const c of deliveredCalls) {
      if (!c?.id || !stateOut.pendingCalls.has(c.id)) {
        store.invalidateConversation(convId)
        return false
      }
    }
  } else if (stateOut.kind === "stop") {
    if (finish !== "stop" || deliveredCalls.length > 0) {
      store.invalidateConversation(convId)
      return false
    }
  } else {
    return false
  }
  const deliveredAsst = {
    role: "assistant",
    content: text || "",
    ...(deliveredCalls.length
      ? { tool_calls: deliveredCalls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: c.arguments } })) }
      : {}),
  }
  const postPrefixHash = extendPrefixHash(stateOut.meta.reqPrefixHash, deliveredAsst)
  if (!postPrefixHash) return false
  store.put({
    bucket: stateOut.meta.bucket,
    postPrefixHash,
    sysHash: stateOut.meta.sysHash,
    toolsSig: stateOut.meta.toolsSig,
    effort: stateOut.meta.effort,
    visionHintHash: stateOut.meta.visionHintHash,
    conversationId: convId,
    hasEnvContext: !!stateOut.hasEnvContext,
    contextId: stateOut.contextId,
    turn: stateOut.turn,
    historyIds: stateOut.historyIds,
    pendingCalls: stateOut.pendingCalls,
    templateMeta: stateOut.templateMeta,
  })
  return true
}
