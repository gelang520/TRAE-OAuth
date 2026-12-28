import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  createFlattenLeakGuard,
  extractReasoning,
  finalizeV5Session,
  isV5Overflow,
  mergeV5Args,
  mergeV5Value,
  parseLeakedFlattenCall,
  parseV5HistArgs,
  parseV5History,
  planV5Stateful,
  prepareV5Messages,
  sealV5,
  splitV5Prompt,
  unsealV5,
  v5Events,
  v5Headers,
  v5ImageReadTools,
  v5Images,
  v5PromptBytes,
  v5ReasoningDeduper,
  v5Request,
  v5Status,
  v5VisionHint,
  V5_PATH,
} from "./v5bridge.mjs"
import {
  V5SessionStore,
  canonicalJsonArgs,
  canonicalMsg,
  extendPrefixHash,
  extractImageDescriptor,
  hashMessages,
  isSystemReminderUserMsg,
  stableStringify,
  toolsSignature,
} from "./v5session.mjs"
import { TraeCNAuthPlugin, TraeGlobalAuthPlugin, _internal } from "./index.mjs"
import * as opencodeEntry from "./opencode.mjs"
import { unseal } from "./agentv3.mjs"

const A = { token: "jwt_test_token", uid: "uid_123", deviceId: "123456789012345", machineId: "a".repeat(64) }
const HI = [{ role: "user", content: "say hi" }]
const ONE_PX_PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
const ORIG_BILLING = _internal.SITES["trae-cn"].hosts.billing
const ORIG_API = _internal.SITES["trae-cn"].hosts.api
const ORIG_CONSOLE = _internal.SITES["trae-cn"].hosts.console
const ORIG_ENV = { ...process.env }
const TEST_CONFIG_DIR = mkdtempSync(join(tmpdir(), "trae-oauth-test-"))
process.env.XDG_CONFIG_HOME = TEST_CONFIG_DIR

afterAll(() => {
  if (ORIG_ENV.XDG_CONFIG_HOME === undefined) delete process.env.XDG_CONFIG_HOME
  else process.env.XDG_CONFIG_HOME = ORIG_ENV.XDG_CONFIG_HOME
  try { rmSync(TEST_CONFIG_DIR, { recursive: true, force: true }) } catch {}
})

let server = null
afterEach(async () => {
  if (server) {
    server.closeAllConnections?.()
    await new Promise((r) => server.close(r))
    server = null
  }
  _internal.SITES["trae-cn"].hosts.billing = ORIG_BILLING
  _internal.SITES["trae-cn"].hosts.api = ORIG_API
  _internal.SITES["trae-cn"].hosts.console = ORIG_CONSOLE
  for (const k of ["TRAE_TRANSPORT", "TRAE_V5_OVERFLOW", "TRAE_V5_MODE_TYPE", "TRAE_V5_VISION_HINT", "TRAE_V5_STATEFUL", "TRAE_V5_REASONING_REPLAY", "TRAE_V5_REASONING_MAX_CHARS", "MAGPIE_TRAE_V5_MAX_BYTES", "MAGPIE_TRAE_V5_INPUT_TOKENS", "MAGPIE_TRAE_V5_STALL_MS"]) {
    if (ORIG_ENV[k] === undefined) delete process.env[k]
    else process.env[k] = ORIG_ENV[k]
  }
})

function v5sse(events) {
  const chunks = events.map(([ev, data]) => `event: ${ev}\ndata: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`).join("")
  return new Response(chunks, { status: 200, headers: { "content-type": "text/event-stream" } })
}

function makeStream(events) {
  const txt = events.map(([ev, data]) => `event: ${ev}\ndata: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`).join("")
  return new ReadableStream({
    start(ctl) {
      ctl.enqueue(new TextEncoder().encode(txt))
      ctl.close()
    },
  })
}

async function collect(stream, v5, opts = {}) {
  const out = []
  for await (const ev of v5Events(stream, { dev: A, site: opts.site ?? _internal.SITES["trae-cn"], v5, req: opts.req ?? { messages: HI }, tools: opts.tools ?? [], signal: opts.signal ?? null, stallMs: opts.stallMs ?? 5000 })) {
    out.push(ev)
  }
  return out
}

async function startFakeTrae(handler) {
  const seen = []
  server = createServer(async (req, res) => {
    const bufs = []
    for await (const c of req) bufs.push(c)
    const raw = Buffer.concat(bufs).toString("utf8")
    let json = null
    try { json = JSON.parse(raw) } catch {}
    const pin = req.headers["x-request-pin"]
    const at = req.headers["x-requested-at"]
    let decrypted = null
    if (pin && at && raw) {
      try { decrypted = JSON.parse(unsealV5(raw, String(pin), String(at))) } catch {}
      if (!decrypted) {
        try { decrypted = JSON.parse(unseal(raw, String(pin), String(at))) } catch {}
      }
    }
    const rec = { method: req.method, path: req.url, headers: req.headers, raw, json, decrypted }
    seen.push(rec)
    const out = await handler(rec, res)
    if (res.writableEnded || res.headersSent) return
    if (out instanceof Response) {
      res.writeHead(out.status, Object.fromEntries(out.headers.entries()))
      const body = await out.text()
      res.end(body)
    } else if (out && typeof out === "object") {
      res.writeHead(out.status ?? 200, { "content-type": out.contentType ?? "application/json", ...(out.headers ?? {}) })
      res.end(typeof out.body === "string" ? out.body : JSON.stringify(out.body))
    } else {
      res.writeHead(404, { "content-type": "application/json" })
      res.end(JSON.stringify({ code: 404, message: "not found" }))
    }
  })
  await new Promise((r) => server.listen(0, "127.0.0.1", r))
  const { port } = server.address()
  const origin = `http://127.0.0.1:${port}`
  return { origin, seen }
}

async function makeSender(origin, authOverride = {}) {
  _internal.SITES["trae-cn"].hosts.billing = origin
  _internal.SITES["trae-cn"].hosts.api = origin
  _internal.SITES["trae-cn"].hosts.console = origin
  const plugin = await TraeCNAuthPlugin({ client: {} })
  const auth = {
    type: "oauth",
    access: A.token,
    refresh: "ref_tok",
    expires: Date.now() + 3600_000,
    uid: A.uid,
    deviceId: A.deviceId,
    machineId: A.machineId,
    ...authOverride,
  }
  const loaded = await plugin.auth.loader(async () => auth)
  return (body, extraHeaders = {}) =>
    loaded.fetch(`${origin}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", ...extraHeaders },
      body: JSON.stringify(body),
    })
}

describe("v5bridge core", () => {
  test("sealV5/unsealV5 round-trip and headers omit X-Helios/X-Medusa", () => {
    const sealed = sealV5(JSON.stringify({ hello: "world" }))
    const headers = v5Headers(A, _internal.SITES["trae-cn"], sealed)
    expect(headers["x-helios"]).toBeUndefined()
    expect(headers["x-medusa"]).toBeUndefined()
    expect(headers["X-Helios"]).toBeUndefined()
    expect(headers["X-Medusa"]).toBeUndefined()
    expect(headers["x-app-version"]).toBe("3.4.44")
    expect(headers["x-app-version-code"]).toBe("20261222")
    expect(JSON.parse(unsealV5(sealed.body, headers["x-request-pin"], headers["x-requested-at"]))).toEqual({ hello: "world" })
  })

  test("v5Request defaults to mode_type=2, deduplicates variables.input/raw_input, and guards missing billing host", () => {
    const siteNoBilling = { ..._internal.SITES["trae-global"] }
    expect(v5Request({ model: "deepseek-v4.1-flash", messages: HI }, A, siteNoBilling, "deepseek-v4.1-flash")).toBeNull()

    const req = v5Request({ model: "deepseek-v4.1-flash", messages: HI }, A, _internal.SITES["trae-cn"], "deepseek-v4.1-flash")
    expect(req.obj.run_context.agent.mode_type).toBe(2)
    expect(req.obj.input.user_message.messages[0].text_content).toContain("say hi")
    const vars = JSON.parse(req.obj.run_context.base_render_context.render_context.variables)
    expect(vars.input).toBe("")
    expect(vars.raw_input).toBe("")
    expect(vars.environment_context).toBe("")
    expect(vars.current_time).toMatch(/^\d{8} 00:00:00, /)

    // V5_ALIAS mapping
    const aliased = v5Request({ model: "Doubao_1_6", messages: HI }, A, _internal.SITES["trae-cn"], "Doubao_1_6")
    expect(aliased.cfg).toBe("Doubao-Seed-Code")
    expect(aliased.obj.run_context.agent.config_name).toBe("Doubao-Seed-Code")
  })

  test("splitV5Prompt offloads >umsgMaxBytes prefix to environment_context cleanly, preserves images and UTF-8 boundaries", () => {
    // Under budget -> untouched
    expect(splitV5Prompt("short text", { umsgMaxBytes: 500 })).toEqual({ envText: "", userText: "short text" })

    // Multi-turn over umsgMaxBytes -> earlier turns go to environment_context, whole multi-paragraph latest turn stays in user_message
    const multi = "System rules\n\nUser: " + "a".repeat(600) + "\n\nAssistant: ok\n\nUser: para1\n\npara2"
    const s1 = splitV5Prompt(multi, { umsgMaxBytes: 400 })
    expect(s1.envText).toContain("<conversation_context>")
    expect(s1.envText).toContain("System rules")
    expect(s1.userText).toBe("User: para1\n\npara2")
    expect(Buffer.byteLength(s1.userText, "utf8")).toBeLessThanOrEqual(400)

    // With images -> uses active [Image #1] near the end, ignoring literal "[Image #" text in earlier history
    const withImg = "System\n\nUser: literal [Image #0] mention " + "b".repeat(600) + "\n\nUser: see [Image #1]\n\nAssistant: tool\n\nTool result (call_id=1): done"
    const sImg = splitV5Prompt(withImg, { umsgMaxBytes: 400, hasImages: true })
    expect(sImg.userText).toContain("[Image #1]")
    expect(sImg.userText).toContain("Tool result (call_id=1): done")
    expect(Buffer.byteLength(sImg.userText, "utf8")).toBeLessThanOrEqual(400)

    // Single giant message with 4-byte emoji -> code-point safe split, zero replacement chars, zero text lost
    const giant = "START_" + "😀".repeat(300) + "_END"
    const sGiant = splitV5Prompt(giant, { umsgMaxBytes: 400 })
    expect(Buffer.byteLength(sGiant.userText, "utf8")).toBeLessThanOrEqual(400)
    expect(sGiant.envText).toContain("START_")
    expect(sGiant.userText).toContain("_END")
    expect(sGiant.envText.includes("\ufffd")).toBe(false)
    expect(sGiant.userText.includes("\ufffd")).toBe(false)

    // End-to-end inside v5Request with custom umsgMaxBytes
    const reqSplit = v5Request(
      { model: "deepseek-v4.1-flash-1214", messages: [{ role: "system", content: "SYS" }, { role: "user", content: "h".repeat(700) }, { role: "assistant", content: "ack" }, { role: "user", content: "final ask" }] },
      A,
      _internal.SITES["trae-cn"],
      "deepseek-v4.1-flash-1214",
      { maxBytes: 5000, umsgMaxBytes: 400 },
    )
    const vars2 = JSON.parse(reqSplit.obj.run_context.base_render_context.render_context.variables)
    expect(vars2.environment_context).toContain("SYS")
    expect(reqSplit.obj.input.user_message.messages[0].text_content).toBe("User: final ask")
  })

  test("overflow mode defaults to error (no silent truncation) and clip mode respects UTF-8 byte ceiling + preserves fresh images", () => {
    const big = "你".repeat(500) // 1500 UTF-8 bytes
    const msgs = [{ role: "user", content: big }]
    const ov = v5Request({ model: "deepseek-v4.1-flash", messages: msgs }, A, _internal.SITES["trae-cn"], "deepseek-v4.1-flash", { maxBytes: 1000 })
    expect(ov).toEqual({ overflow: true, bytes: v5PromptBytes(msgs, true), maxBytes: 1000 })

    // Clip mode clips by UTF-8 bytes safely without cutting surrogate pairs / multi-byte chars
    const emojiMsgs = [{ role: "system", content: "SYS" }, { role: "user", content: "😀".repeat(400) + "TAIL" }]
    const clipped = v5Request({ model: "deepseek-v4.1-flash", messages: emojiMsgs }, A, _internal.SITES["trae-cn"], "deepseek-v4.1-flash", {
      overflowMode: "clip",
      maxBytes: 1200,
      maxTokens: 0,
    })
    const text = clipped.obj.input.user_message.messages[0].text_content
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(1200)
    expect(text).toContain("SYS")
    expect(text).toContain("TAIL")
    expect(text.includes("\ufffd")).toBe(false)

    // Dropping intermediate assistant turns does not wipe fresh images due to an old un-uploaded image
    const freshMsgs = [
      { role: "user", content: [{ type: "text", text: "first task" }, { type: "image_url", image_url: { url: ONE_PX_PNG } }] },
      { role: "assistant", content: "x".repeat(2000) },
      { role: "user", content: [{ type: "text", text: "latest" }, { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEklEQVR42mNk+M9QzwAEjDAGACCKAoH8T2uUAAAAAElFTkSuQmCC" } }] },
    ]
    const idsPromise = v5Images(freshMsgs, async () => "img_fresh_1")
    return idsPromise.then((ids) => {
      const clippedWithImg = v5Request({ model: "Doubao-Seed-2.1-Turbo", messages: freshMsgs }, A, _internal.SITES["trae-cn"], "Doubao-Seed-2.1-Turbo", {
        overflowMode: "clip",
        maxBytes: 1200,
        imageIds: ids,
      })
      const um = clippedWithImg.obj.input.user_message.messages
      expect(um.some((p) => p.type === "image" && p.image_id === "img_fresh_1")).toBe(true)
    })
  })

  test("v5Images deduplicates identical images in one turn", async () => {
    let calls = 0
    const msgs = [
      { role: "user", content: [{ type: "image_url", image_url: { url: ONE_PX_PNG } }, { type: "image_url", image_url: { url: ONE_PX_PNG } }] },
    ]
    const ids = await v5Images(msgs, async () => { calls++; return "id_1" })
    expect(calls).toBe(1)
    expect(ids.size).toBe(1)
  })

  test("mergeV5Value preserves repeated short deltas and blocks prototype pollution", () => {
    const merged = mergeV5Args([
      JSON.stringify({ toolName: "bash", params: { command: "echo a" } }),
      JSON.stringify({ toolName: "bash", params: { command: "\n" } }),
      JSON.stringify({ toolName: "bash", params: { command: "\n" } }),
      JSON.stringify({ toolName: "bash", params: { command: " " } }),
      JSON.stringify({ toolName: "bash", params: { command: " " } }),
      JSON.stringify({ toolName: "bash", params: { command: "echo b" } }),
    ])
    expect(merged).toEqual({ toolName: "bash", params: { command: "echo a\n\n  echo b" } })
    expect(mergeV5Value({ toolName: "bash" }, { toolName: "bash" })).toEqual({ toolName: "bash" })

    // Nested user parameter named "name" is not treated as a top-level wrapper key
    expect(mergeV5Args(['{"toolName":"create","params":{"name":"a"}}', '{"params":{"name":"a"}}'])).toEqual({
      toolName: "create",
      params: { name: "aa" },
    })

    // Prototype pollution blocked
    const safe = mergeV5Args(['{"a":1}', '{"__proto__":{"polluted":"YES"},"constructor":{"prototype":{"polluted2":"YES"}}}'])
    expect(safe).toEqual({ a: 1 })
    expect(({}).polluted).toBeUndefined()
    expect(({}).polluted2).toBeUndefined()
  })

  test("v5ReasoningDeduper preserves new reasoning sharing 1-3 leading chars and deduplicates real >=16 char repeats", () => {
    const d = v5ReasoningDeduper()
    expect(d.take("好，我来仔细分析一下这个架构问题并给出方案")).toBe("好，我来仔细分析一下这个架构问题并给出方案")
    d.retry()
    // Diverges after 1 char ("好") -> must flush "好" intact, not corrupt to "的，直接给答案"
    expect(d.take("好")).toBe("")
    expect(d.take("的，直接给答案")).toBe("好的，直接给答案")
    expect(d.flush()).toBe("")

    // Real repetition >= 16 chars is deduplicated cleanly
    const d2 = v5ReasoningDeduper()
    expect(d2.take("Let me carefully inspect the request flow first.")).toBe("Let me carefully inspect the request flow first.")
    d2.retry()
    expect(d2.take("Let me carefully inspect ")).toBe("")
    expect(d2.take("the request flow first. Now answer.")).toBe(" Now answer.")
    expect(d2.flush()).toBe("")
  })

  test("v5Events handles ToolSearch without finish_reason, index-only follow-up deltas, Task mapping/blocking, and same-round usage dedup", async () => {
    const fake = await startFakeTrae(async (rec) => {
      if (rec.path === V5_PATH) {
        return v5sse([
          ["tool_call_delta", { index: 0, tool_call_id: "c2", tool_name: "DeferExecuteTool", arguments_delta: '{"toolName":"Task","params":' }],
          ["tool_call_delta", { index: 0, arguments_delta: '{"query":"audit code","description":"audit"}}' }],
          ["token_usage", { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 }],
          ["token_usage", { prompt_tokens: 100, completion_tokens: 15, total_tokens: 115 }],
          ["request_completion", { status: "completed", finish_reason: "tool_calls" }],
        ])
      }
      return { status: 404, body: {} }
    })
    const site = { ..._internal.SITES["trae-cn"], hosts: { ..._internal.SITES["trae-cn"].hosts, billing: fake.origin } }
    const codexTools = [{
      type: "function",
      function: {
        name: "multi_agent_v1__spawn_agent",
        description: "Spawn a sub-agent",
        parameters: { type: "object", properties: { message: { type: "string" } }, required: ["message"] },
      },
    }]
    const v5 = v5Request({ model: "deepseek-v4.1-flash", messages: HI, tools: codexTools }, A, site, "deepseek-v4.1-flash")
    // Round 1 emits ToolSearch WITHOUT finish_reason (status: completed only)
    const ev = await collect(makeStream([
      ["context_config", { context_id: "ctx_abc" }],
      ["history", { history: { history_id: "h1" } }],
      ["tool_call_delta", { tool_call_id: "c1", tool_name: "ToolSearch", arguments_delta: JSON.stringify({ query: "spawn" }) }],
      ["request_completion", { status: "completed" }],
    ]), v5, { site, req: { messages: HI, tools: codexTools }, tools: codexTools })
    const tc = ev.find((e) => e.event === "output" && e.data?.tool_calls)?.data?.tool_calls
    expect(tc).toHaveLength(1)
    expect(tc[0].function.name).toBe("multi_agent_v1__spawn_agent")
    expect(JSON.parse(tc[0].function.arguments)).toEqual({ message: "audit code" })
    // Duplicate same-prompt token_usage in one round is NOT double-counted (15, not 25)
    expect(ev.find((e) => e.event === "token_usage")?.data.completion_tokens).toBe(15)

    // Without a subagent tool, Task is blocked with trae_task_unavailable instead of leaking raw Task
    const v5NoSub = v5Request({ model: "deepseek-v4.1-flash", messages: HI, tools: [{ type: "function", function: { name: "bash", parameters: { type: "object", properties: {} } } }] }, A, site, "deepseek-v4.1-flash")
    const evBlocked = await collect(makeStream([
      ["tool_call_delta", { tool_call_id: "c3", tool_name: "DeferExecuteTool", arguments_delta: JSON.stringify({ toolName: "Task", params: { query: "delegate" } }) }],
      ["request_completion", { status: "completed", finish_reason: "tool_calls" }],
    ]), v5NoSub, { site, tools: [{ type: "function", function: { name: "bash", parameters: { type: "object", properties: {} } } }] })
    expect(evBlocked.find((e) => e.event === "error")?.data.code).toBe("trae_task_unavailable")

    // request_completion with status: "failed" surfaces real error code/message
    const evFail = await collect(makeStream([
      ["request_completion", { status: "failed", code: 4044, message: "too long" }],
    ]), v5NoSub, { site })
    expect(evFail.find((e) => e.event === "error")?.data).toEqual({ code: 4044, message: "too long" })
  })

  test("continueTurn sends materials, propagates 4044 errors, skips content_filter/sensitive, and aborts streaming continuation cleanly", async () => {
    let call = 0
    const fake = await startFakeTrae(async (rec, rawRes) => {
      call++
      if (call === 1) {
        expect(rec.decrypted.input.user_message.materials).toBeDefined()
        expect(rec.decrypted.input.user_message.skill_list_changed).toBe(false)
        return { status: 400, body: { code: 4044, message: "too long on continue" } }
      }
      if (call === 2) {
        // Streaming continuation that stays open until caller aborts
        rawRes.writeHead(200, { "content-type": "text/event-stream" })
        rawRes.write(`event: output_text_delta\ndata: ${JSON.stringify({ delta: "part1" })}\n\n`)
        return
      }
      return v5sse([["output_text_delta", { delta: "ok" }], ["request_completion", { status: "completed", finish_reason: "stop" }]])
    })
    const site = { ..._internal.SITES["trae-cn"], hosts: { ..._internal.SITES["trae-cn"].hosts, billing: fake.origin } }
    const v5 = v5Request({ model: "deepseek-v4.1-flash", messages: HI }, A, site, "deepseek-v4.1-flash")
    const ev = await collect(makeStream([
      ["context_config", { context_id: "ctx_1" }],
      ["history", { history: { history_id: "h1" } }],
      ["reasoning_delta", { delta: "thinking..." }],
      ["request_completion", { status: "completed", finish_reason: "stop" }],
    ]), v5, { site })
    expect(ev.find((e) => e.event === "error")?.data.code).toBe(4044)
    expect(ev.some((e) => e.event === "done")).toBe(false)

    // Mid-stream abort on continuation must break out promptly without yielding an error
    const ac = new AbortController()
    const got = []
    const t0 = Date.now()
    for await (const e of v5Events(makeStream([
      ["context_config", { context_id: "ctx_abort" }],
      ["history", { history: { history_id: "h1" } }],
      ["reasoning_delta", { delta: "thinking..." }],
      ["request_completion", { status: "completed", finish_reason: "stop" }],
    ]), { dev: A, site, v5, req: { messages: HI }, tools: [], signal: ac.signal, stallMs: 10_000 })) {
      got.push(e)
      if (e.event === "output" && e.data?.response === "part1") ac.abort()
    }
    expect(Date.now() - t0).toBeLessThan(2000)
    expect(got.some((e) => e.event === "error")).toBe(false)

    // content_filter and sensitive must NOT trigger continueTurn
    const prevCalls = call
    const evCF = await collect(makeStream([
      ["context_config", { context_id: "ctx_2" }],
      ["reasoning_delta", { delta: "filtered" }],
      ["request_completion", { status: "completed", finish_reason: "sensitive" }],
    ]), v5, { site })
    expect(call).toBe(prevCalls)
    expect(evCF.at(-1)).toEqual({ event: "done", data: { finish_reason: "content_filter" } })
  })

  test("readSSE rejects oversized >4MB lines and stalls fast without blocking", async () => {
    const site = _internal.SITES["trae-cn"]
    const v5 = v5Request({ model: "deepseek-v4.1-flash", messages: HI }, A, site, "deepseek-v4.1-flash")
    const hugeLine = new ReadableStream({
      start(ctl) {
        ctl.enqueue(new TextEncoder().encode(": " + "x".repeat(4 * 1024 * 1024 + 10) + "\n"))
        ctl.close()
      },
    })
    let threw = ""
    try {
      await collect(hugeLine, v5, { site })
    } catch (e) {
      threw = e.message
    }
    expect(threw).toMatch(/oversized/)

    // Non-blocking stall: a stream that never closes or answers yields V5_STALL promptly
    const hanging = new ReadableStream({
      start() {},
      cancel() { return new Promise(() => {}) }, // would hang forever if awaited!
    })
    const t0 = Date.now()
    const evStall = await collect(hanging, v5, { site, stallMs: 80 })
    expect(Date.now() - t0).toBeLessThan(1000)
    expect(evStall.find((e) => e.event === "error")?.data.code).toBe("V5_STALL")
  })

  test("v5Events recovers router-rejected direct client tool calls from history (zero-RTT), handles mixed batches, and never replays normal cloud steps", async () => {
    const tools = [
      { type: "function", function: { name: "Bash", description: "Run shell", parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } } },
      { type: "function", function: { name: "Read", description: "Read file", parameters: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"] } } },
    ]
    const site = _internal.SITES["trae-cn"]
    const v5 = v5Request({ model: "deepseek-v4.1-flash", messages: HI, tools }, A, site, "deepseek-v4.1-flash")

    // 1. Exact Turn-30 / Trial-3 shape: preamble text + 0 tool_call_delta + 2 direct Bash calls rejected by router into history
    const histAsst = {
      raw_messages: [{
        role: "assistant",
        content: [{ type: "text", text: "我先检查引擎支持情况和显存余量。" }],
        tool_calls: [
          { index: 0, id: "call_00_bash", type: "function", function_call: { name: "Bash", arguments: JSON.stringify({ command: "grep -a disagg seppia.exe" }) } },
          { index: 1, id: "call_01_bash", type: "function", function_call: { name: "client_Bash", arguments: JSON.stringify({ command: "nvidia-smi" }) } },
        ],
      }],
    }
    const histErr = (id, name) => ({
      raw_messages: [{
        role: "tool",
        name,
        tool_call_id: id,
        content: [{ type: "text", text: `error: \n\nTool's name ${name} is not available in given tool list. Can model try again with the right toolcall?` }],
      }],
    })
    const evDirect = await collect(makeStream([
      ["context_config", { context_id: "ctx_direct" }],
      ["output_text_delta", { delta: "我先检查引擎支持情况和显存余量。" }],
      ["history", { history: { history_id: "h_asst", messages: JSON.stringify(histAsst) } }],
      ["history", { history: { history_id: "h_err0", messages: JSON.stringify(histErr("call_00_bash", "Bash")) } }],
      ["history", { history: { history_id: "h_err1", messages: JSON.stringify(histErr("call_01_bash", "client_Bash")) } }],
      ["request_completion", { status: "completed", finish_reason: "tool_calls" }],
    ]), v5, { site, req: { messages: HI, tools }, tools })
    const tcsDirect = evDirect.find((e) => e.event === "output" && e.data?.tool_calls)?.data?.tool_calls
    expect(tcsDirect).toHaveLength(2)
    expect(tcsDirect[0]).toMatchObject({ id: "call_00_bash", function: { name: "Bash", arguments: JSON.stringify({ command: "grep -a disagg seppia.exe" }) } })
    expect(tcsDirect[1]).toMatchObject({ id: "call_01_bash", function: { name: "Bash", arguments: JSON.stringify({ command: "nvidia-smi" }) } })
    expect(evDirect.at(-1)).toEqual({ event: "done", data: { finish_reason: "tool_calls" } })

    // 2. Mixed batch: Call 0 streamed via tool_call_delta (DeferExecuteTool -> Read) + Call 1 rejected in history (Bash) -> both emitted, Call 0 not duplicated
    const mixedHist = {
      raw_messages: [{
        role: "assistant",
        content: [],
        tool_calls: [
          { index: 0, id: "call_00_read", type: "function", function_call: { name: "DeferExecuteTool", arguments: JSON.stringify({ toolName: "Read", params: { file_path: "a.txt" } }) } },
          { index: 1, id: "call_01_bash", type: "function", function_call: { name: "Bash", arguments: JSON.stringify({ command: "ls" }) } },
        ],
      }],
    }
    const evMixed = await collect(makeStream([
      ["tool_call_delta", { index: 0, tool_call_id: "call_00_read", tool_name: "DeferExecuteTool", arguments_delta: JSON.stringify({ toolName: "Read", params: { file_path: "a.txt" } }) }],
      ["history", { history: { history_id: "h_mix", messages: JSON.stringify(mixedHist) } }],
      ["history", { history: { history_id: "h_mix_err", messages: JSON.stringify(histErr("call_01_bash", "Bash")) } }],
      ["request_completion", { status: "completed", finish_reason: "tool_calls" }],
    ]), v5, { site, req: { messages: HI, tools }, tools })
    const tcsMixed = evMixed.find((e) => e.event === "output" && e.data?.tool_calls)?.data?.tool_calls
    expect(tcsMixed).toHaveLength(2)
    expect(tcsMixed.map((c) => c.function.name)).toEqual(["Read", "Bash"])

    // 3. Broken DeferExecuteTool arguments_delta falls back to server-assembled history JSON
    const evFallback = await collect(makeStream([
      ["tool_call_delta", { index: 0, tool_call_id: "call_broken", tool_name: "DeferExecuteTool", arguments_delta: '{"toolName": "Ba' }],
      ["history", { history: { history_id: "h_fb", messages: JSON.stringify({ raw_messages: [{ role: "assistant", content: [], tool_calls: [{ id: "call_broken", function_call: { name: "DeferExecuteTool", arguments: JSON.stringify({ toolName: "Bash", params: { command: "echo ok" } }) } }] }] }) } }],
      ["request_completion", { status: "completed", finish_reason: "tool_calls" }],
    ]), v5, { site, req: { messages: HI, tools }, tools })
    const tcsFb = evFallback.find((e) => e.event === "output" && e.data?.tool_calls)?.data?.tool_calls
    expect(tcsFb).toHaveLength(1)
    expect(tcsFb[0].function).toEqual({ name: "Bash", arguments: JSON.stringify({ command: "echo ok" }) })

    // 4. Internal server-executed cloud step followed by final text answer is NEVER replayed
    const evCloud = await collect(makeStream([
      ["history", { history: { history_id: "h_c1", messages: JSON.stringify({ raw_messages: [{ role: "assistant", content: [], tool_calls: [{ id: "call_internal", function_call: { name: "Bash", arguments: '{"command":"internal"}' } }] }] }) } }],
      ["history", { history: { history_id: "h_c2", messages: JSON.stringify({ raw_messages: [{ role: "tool", name: "Bash", tool_call_id: "call_internal", content: [{ type: "text", text: "ok output" }] }] }) } }],
      ["output_text_delta", { delta: "All done." }],
      ["history", { history: { history_id: "h_c3", messages: JSON.stringify({ raw_messages: [{ role: "assistant", content: [{ type: "text", text: "All done." }], tool_calls: [] }] }) } }],
      ["request_completion", { status: "completed", finish_reason: "stop" }],
    ]), v5, { site, req: { messages: HI, tools }, tools })
    expect(evCloud.some((e) => e.data?.tool_calls)).toBe(false)
    expect(evCloud.at(-1)).toEqual({ event: "done", data: { finish_reason: "stop" } })

    // Direct helper checks
    expect(parseV5HistArgs("")).toEqual({ ok: true, args: {} })
    expect(parseV5HistArgs("{bad json")).toEqual({ ok: false, args: {} })
    expect(parseV5History({ messages: JSON.stringify(histAsst) }).assistantTurns[0].calls).toHaveLength(2)
  })

  test("v5Events continues on router-rejected undeclared tools and errors cleanly instead of faking stop when recovery exhausts", async () => {
    const tools = [{ type: "function", function: { name: "ShellExec", description: "Run shell", parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } } }]
    let mode = "recover"
    let calls = 0
    const fake = await startFakeTrae(async (rec) => {
      if (rec.path !== V5_PATH) return { status: 404, body: {} }
      calls++
      if (mode === "recover") {
        expect(rec.decrypted.history_id_list).toContain("h_rej_err")
        return v5sse([
          ["tool_call_delta", { index: 0, tool_call_id: "c_ok", tool_name: "DeferExecuteTool", arguments_delta: JSON.stringify({ toolName: "ShellExec", params: { command: "uname" } }) }],
          ["request_completion", { status: "completed", finish_reason: "tool_calls" }],
        ])
      }
      // Exhaustion mode: keep returning empty finish_reason="tool_calls"
      return v5sse([["request_completion", { status: "completed", finish_reason: "tool_calls" }]])
    })
    const site = { ..._internal.SITES["trae-cn"], hosts: { ..._internal.SITES["trae-cn"].hosts, billing: fake.origin } }
    const v5 = v5Request({ model: "deepseek-v4.1-flash", messages: HI, tools }, A, site, "deepseek-v4.1-flash")

    const rejStream = () => makeStream([
      ["context_config", { context_id: "ctx_rej" }],
      ["output_text_delta", { delta: "先执行命令。" }],
      ["history", { history: { history_id: "h_rej_asst", messages: JSON.stringify({ raw_messages: [{ role: "assistant", content: [{ type: "text", text: "先执行命令。" }], tool_calls: [{ id: "c_bad", function_call: { name: "run_shell", arguments: '{"cmd":"uname"}' } }] }] }) } }],
      ["history", { history: { history_id: "h_rej_err", messages: JSON.stringify({ raw_messages: [{ role: "tool", name: "run_shell", tool_call_id: "c_bad", content: [{ type: "text", text: "error: Tool's name run_shell is not available in given tool list." }] }] }) } }],
      ["request_completion", { status: "completed", finish_reason: "tool_calls" }],
    ])

    const evOk = await collect(rejStream(), v5, { site, req: { messages: HI, tools }, tools })
    const tcs = evOk.find((e) => e.event === "output" && e.data?.tool_calls)?.data?.tool_calls
    expect(tcs).toHaveLength(1)
    expect(tcs[0].function).toEqual({ name: "ShellExec", arguments: JSON.stringify({ command: "uname" }) })
    expect(calls).toBe(1)

    // Exhausted recovery must yield v5_tool_call_lost error rather than fake finish_reason="stop"
    mode = "exhaust"
    calls = 0
    const evLost = await collect(rejStream(), v5, { site, req: { messages: HI, tools }, tools })
    expect(calls).toBe(2)
    expect(evLost.find((e) => e.event === "error")?.data.code).toBe("v5_tool_call_lost")
    expect(evLost.some((e) => e.event === "done")).toBe(false)
  })
})

describe("index.mjs V5 integration", () => {
  test("overflow 4026/4044 emits HTTP 400 context_length_exceeded across precheck, HTTP error, 200-JSON, held SSE, prior plan refusal, and 403-quotaWords", async () => {
    // Direct failure() check against 403 + quotaWords trap
    const f403 = _internal.failure(_internal.SITES["trae-cn"], 403, 4026, "prompt exceeded limit")
    expect(f403.status).toBe(400)
    expect((await f403.json()).error).toMatchObject({ type: "invalid_request_error", code: "context_length_exceeded" })

    // Local precheck overflow (no chat/v5 request sent upstream)
    process.env.MAGPIE_TRAE_V5_MAX_BYTES = "100"
    const fake = await startFakeTrae(async () => ({ status: 500, body: {} }))
    const send = await makeSender(fake.origin)
    const rPre = await send({ model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "a".repeat(200) }] })
    expect(rPre.status).toBe(400)
    expect((await rPre.json()).error).toMatchObject({ type: "invalid_request_error", code: "context_length_exceeded" })
    expect(fake.seen.some((r) => r.path.includes("/api/agent/"))).toBe(false)

    // Upstream 200-JSON 4044 and SSE held 4026 both return HTTP 400 context_length_exceeded without downgrade or v3 fallback
    delete process.env.MAGPIE_TRAE_V5_MAX_BYTES
    await new Promise((r) => server.close(r)); server = null
    let mode = "json4044"
    const fake2 = await startFakeTrae(async (rec) => {
      if (rec.path === V5_PATH) {
        if (mode === "json4044") return { status: 200, body: { code: 4044, message: "文字太长" } }
        return v5sse([["error", { code: 4026, message: "no consumed history prefix" }]])
      }
      return { status: 404, body: {} }
    })
    const send2 = await makeSender(fake2.origin)
    const rJson = await send2({ model: "deepseek-v4.1-flash", messages: HI })
    expect(rJson.status).toBe(400)
    expect((await rJson.json()).error).toMatchObject({ type: "invalid_request_error", code: "context_length_exceeded" })
    expect(fake2.seen.filter((r) => r.path === V5_PATH)).toHaveLength(1) // no mode_type=0 retry!
    expect(fake2.seen.some((r) => r.path.includes("create_agent_task"))).toBe(false)

    mode = "sse4026"
    const rSse = await send2({ model: "deepseek-v4.1-flash", messages: HI, stream: true })
    expect(rSse.status).toBe(400)
    expect((await rSse.json()).error).toMatchObject({ type: "invalid_request_error", code: "context_length_exceeded" })
    expect(fake2.seen.filter((r) => r.path === V5_PATH)).toHaveLength(2)

    // Prior function's 1005 plan refusal must NOT override a later function's 4026/4044 overflow
    await new Promise((r) => server.close(r)); server = null
    const fakePlan = await startFakeTrae(async (rec) => {
      if (rec.path === V5_PATH) {
        if (rec.decrypted.run_context.agent.function === "solo_agent") {
          return { status: 400, body: { code: 1005, message: "not on plan", extra: { plan: 2 } } }
        }
        return v5sse([["error", { code: 4044, message: "too long" }]])
      }
      return { status: 404, body: {} }
    })
    const sendPlan = await makeSender(fakePlan.origin)
    const rPlan = await sendPlan({ model: "deepseek-v4.1-flash", messages: HI })
    expect(rPlan.status).toBe(400)
    expect((await rPlan.json()).error).toMatchObject({ type: "invalid_request_error", code: "context_length_exceeded" })
  })

  test("TRAE_V5_OVERFLOW=clip skips error precheck and clips prompt cleanly to maxBytes", async () => {
    process.env.TRAE_V5_OVERFLOW = "clip"
    process.env.MAGPIE_TRAE_V5_MAX_BYTES = "400"
    let sentText = ""
    const fake = await startFakeTrae(async (rec) => {
      if (rec.path === V5_PATH) {
        sentText = rec.decrypted.input.user_message.messages[0].text_content
        return v5sse([["output_text_delta", { delta: "clipped ok" }], ["request_completion", { status: "completed", finish_reason: "stop" }]])
      }
      return { status: 404, body: {} }
    })
    const send = await makeSender(fake.origin)
    const res = await send({ model: "deepseek-v4.1-flash", messages: [{ role: "system", content: "SYS" }, { role: "user", content: "x".repeat(900) + "END" }] })
    expect(res.status).toBe(200)
    expect(Buffer.byteLength(sentText, "utf8")).toBeLessThanOrEqual(400)
    expect(sentText).toContain("SYS")
    expect(sentText).toContain("END")
  })

  test("mode_type=2 downgrades once to mode_type=0 on 5900000 and caches per (cfg, fn), plus billing settlement via user_message_id", async () => {
    let v5Calls = 0
    let lastUmid = ""
    const fake = await startFakeTrae(async (rec) => {
      if (rec.path === V5_PATH) {
        v5Calls++
        lastUmid = rec.decrypted.turn.user_message_id
        if (rec.decrypted.run_context.agent.mode_type === 2) {
          return { status: 500, body: { code: 5900000, message: "V5 request failed" } }
        }
        return v5sse([
          ["output_text_delta", { delta: "hello v5" }],
          ["token_usage", { prompt_tokens: 2000, completion_tokens: 5, total_tokens: 2005, cache_read_input_tokens: 0 }],
          ["request_completion", { status: "completed", finish_reason: "stop" }],
        ])
      }
      if (rec.path === "/api/v1/commercial/get_session_usage") {
        const hit = rec.json?.session_id === lastUmid
        return {
          status: 200,
          body: {
            code: 0,
            user_usage_group_by_session: {
              credits_float: hit ? 0.02 : 0,
              extra_info: hit ? { cache_read_token: 1800, input_token: 2000, output_token: 5 } : { cache_read_token: 0, input_token: 0, output_token: 0 },
              model_name: "DeepSeek-V4.1-Flash",
            },
          },
        }
      }
      return { status: 404, body: {} }
    })
    const send = await makeSender(fake.origin)
    const r1 = await send({ model: "deepseek-v4.1-flash", messages: HI })
    expect(r1.status).toBe(200)
    const j1 = await r1.json()
    expect(j1.choices[0].message.content).toBe("hello v5")
    expect(j1.usage.prompt_tokens_details).toEqual({ cached_tokens: 1800 })
    expect(j1.usage.credits).toBeCloseTo(0.02, 6)
    expect(j1.usage.credit).toBeCloseTo(0.02, 6)
    expect(v5Calls).toBe(2) // mode_type=2 failed, mode_type=0 succeeded

    // Second request uses cached mode_type=0 directly (1 v5 call, no extra 500)
    const r2 = await send({ model: "deepseek-v4.1-flash", messages: HI })
    expect(r2.status).toBe(200)
    expect(v5Calls).toBe(3)
  })

  test("enterprise Trae CN seat never hits consumer v5 and is not rejected by consumer v5 precheck", async () => {
    process.env.MAGPIE_TRAE_V5_MAX_BYTES = "50"
    const fake = await startFakeTrae(async (rec) => {
      if (rec.path === "/api/agent/v3/llm_utils_chat") {
        return v5sse([
          ["output", { response: "enterprise ok" }],
          ["done", { finish_reason: "stop" }],
        ])
      }
      return { status: 500, body: { code: 5900000, message: "should not hit v5" } }
    })
    const send = await makeSender(fake.origin, { host: "https://console.enterprise.trae.cn", api: "https://console.enterprise.trae.cn" })
    const res = await send({ model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "x".repeat(120) }] })
    expect(res.status).toBe(200)
    const j = await res.json()
    expect(j.choices[0].message.content).toBe("enterprise ok")
    expect(fake.seen.some((r) => r.path === V5_PATH)).toBe(false)
  })

  test("v5 ordinary 4011 rate limit and v5-404 + legacy-401 do not fall back to v3, while v5 5900000 caches fn miss and tries next fn", async () => {
    const fake = await startFakeTrae(async (rec) => {
      if (rec.path === V5_PATH) {
        const fn = rec.decrypted.run_context.agent.function
        if (fn === "solo_agent") return { status: 500, body: { code: 5900000, message: "V5 request failed" } }
        return v5sse([["output_text_delta", { delta: `answered by ${fn}` }], ["request_completion", { status: "completed", finish_reason: "stop" }]])
      }
      return { status: 404, body: {} }
    })
    const send = await makeSender(fake.origin)
    const r1 = await send({ model: "glm-5-turbo", messages: HI })
    expect(r1.status).toBe(200)
    // Must not skip chat_v3 when solo_agent is added to v5FnMiss mid-loop
    expect((await r1.json()).choices[0].message.content).toBe("answered by chat_v3")
    // First call tried solo_agent(m2) + solo_agent(m0) + chat_v3(m2) = 3 calls
    const c1 = fake.seen.filter((r) => r.path === V5_PATH).length
    expect(c1).toBe(3)
    // Second call skips cached solo_agent miss -> 1 call directly to chat_v3!
    const r2 = await send({ model: "glm-5-turbo", messages: HI })
    expect(r2.status).toBe(200)
    expect(fake.seen.filter((r) => r.path === V5_PATH).length - c1).toBe(1)

    // Ordinary 4011 rate limit on v5 must NOT touch create_agent_task
    await new Promise((r) => server.close(r)); server = null
    const fake4011 = await startFakeTrae(async (rec) => {
      if (rec.path === V5_PATH) return { status: 429, body: { code: 4011, message: "requests have exceeded the rate limit" } }
      return { status: 200, body: {} }
    })
    const send3 = await makeSender(fake4011.origin)
    const r4011 = await send3({ model: "deepseek-v4.1-flash", messages: HI })
    expect(r4011.status).toBe(429)
    expect(fake4011.seen.some((r) => r.path.includes("create_agent_task"))).toBe(false)

    // V5 404 + legacy 401 expired must return 401 without touching create_agent_task
    await new Promise((r) => server.close(r)); server = null
    const fake404 = await startFakeTrae(async (rec) => {
      if (rec.path === V5_PATH) return { status: 404, body: { code: 404, message: "not found" } }
      if (rec.path === "/api/agent/v3/llm_utils_chat") return { status: 401, body: { code: 1001, message: "expired" } }
      return { status: 200, body: {} }
    })
    const send4 = await makeSender(fake404.origin)
    const r401 = await send4({ model: "deepseek-v4.1-flash", messages: HI })
    expect(r401.status).toBe(401)
    expect(fake404.seen.some((r) => r.path.includes("create_agent_task"))).toBe(false)
  })

  test("TRAE_TRANSPORT=v3 goes straight to create_agent_task without hitting llm_utils_chat or v5", async () => {
    process.env.TRAE_TRANSPORT = "v3"
    const fake = await startFakeTrae(async (rec) => {
      if (rec.path === "/api/agent/v3/create_agent_task") {
        return v5sse([
          ["thought", { thought: "v3 forced ok" }],
          ["turn_completion", { task_completion: true, finish_reason: "stop" }],
        ])
      }
      return { status: 403, body: { code: 4011, message: "access_rejected [U002]" } }
    })
    const send = await makeSender(fake.origin)
    const res = await send({ model: "deepseek-v4.1-flash", messages: HI })
    expect(res.status).toBe(200)
    const j = await res.json()
    expect(j.choices[0].message.content).toBe("v3 forced ok")
    expect(fake.seen.map((r) => r.path)).not.toContain(V5_PATH)
    expect(fake.seen.map((r) => r.path)).not.toContain("/api/agent/v3/llm_utils_chat")
  })

  test("v5VisionHint surfaces deferred image-capable local file readers cleanly without false positives", () => {
    const kimiTools = [
      { type: "function", function: { name: "Read", description: "Read a UTF-8 or UTF-16 text file, an image, or a video file from the active environment's filesystem.", parameters: { type: "object", properties: { path: { type: "string" } } } } },
      { type: "function", function: { name: "Bash", description: "Run shell commands", parameters: { type: "object", properties: { command: { type: "string" } } } } },
      { type: "function", function: { name: "mcp__minimax-plugin2__describe_images", description: "Vision Q&A on images using an HTTPS url.", parameters: { type: "object", properties: {} } } },
      { type: "function", function: { name: "generate_image", description: "Generate an image from a prompt.", parameters: { type: "object", properties: {} } } },
    ]
    expect(v5ImageReadTools({ tools: kimiTools })).toEqual(["Read"])

    // Direct image viewer tools (e.g. Codex view_image) are recognized even with minimal descriptions
    const codexTools = [
      { type: "function", function: { name: "view_image", description: "View local image", parameters: { type: "object", properties: {} } } },
      { type: "function", function: { name: "read_file", description: "Read a UTF-8 text file from disk.", parameters: { type: "object", properties: {} } } },
    ]
    expect(v5ImageReadTools({ tools: codexTools })).toEqual(["view_image"])

    // Text-only or explicitly non-image file readers must NOT trigger the hint
    const textOnlyTools = [
      { type: "function", function: { name: "Read", description: "Read a UTF-8 text file. Cannot read images or binary files.", parameters: { type: "object", properties: {} } } },
      { type: "function", function: { name: "read_file", description: "读取纯文本文件，不支持图片或二进制文件。", parameters: { type: "object", properties: {} } } },
      { type: "function", function: { name: "describe_images", description: "External vision model for image Q&A.", parameters: { type: "object", properties: {} } } },
    ]
    expect(v5ImageReadTools({ tools: textOnlyTools })).toEqual([])
    expect(v5VisionHint({ tools: textOnlyTools }, true)).toBe("")

    // Disabled when sees=false or TRAE_V5_VISION_HINT=0
    expect(v5VisionHint({ tools: kimiTools }, false)).toBe("")
    process.env.TRAE_V5_VISION_HINT = "0"
    expect(v5VisionHint({ tools: kimiTools }, true)).toBe("")
    delete process.env.TRAE_V5_VISION_HINT

    // Attached inside system prefix (before User:), deterministic across turns, and byte-aligned with v5PromptBytes
    const turn1 = { model: "deepseek-v4.1-flash-1214", messages: [{ role: "system", content: "SYS" }, { role: "user", content: "check map.png" }], tools: kimiTools }
    const turn2 = { model: "deepseek-v4.1-flash-1214", messages: [{ role: "system", content: "SYS" }, { role: "user", content: "check map.png" }, { role: "assistant", content: "ok" }, { role: "user", content: "next" }], tools: kimiTools }
    const r1 = v5Request(turn1, A, _internal.SITES["trae-cn"], "deepseek-v4.1-flash-1214", { sees: true })
    const r2 = v5Request(turn2, A, _internal.SITES["trae-cn"], "deepseek-v4.1-flash-1214", { sees: true })
    const t1 = r1.obj.input.user_message.messages[0].text_content
    const t2 = r2.obj.input.user_message.messages[0].text_content
    expect(t1).toContain("Deferred tool `Read` supports reading local image files directly")
    expect(t1.indexOf("[Capability note:")).toBeGreaterThan(t1.indexOf("SYS"))
    expect(t1.indexOf("[Capability note:")).toBeLessThan(t1.indexOf("User: check map.png"))
    expect(t2.startsWith(t1)).toBe(true) // 100% stable KV-cache prefix across turns
    expect(Buffer.byteLength(t1, "utf8")).toBe(v5PromptBytes(turn1.messages, true, null, turn1))

    // Clip mode accounts for hint bytes and never exceeds maxBytes
    const clipped = v5Request(
      { model: "deepseek-v4.1-flash-1214", messages: [{ role: "system", content: "SYS" }, { role: "user", content: "x".repeat(900) }], tools: kimiTools },
      A,
      _internal.SITES["trae-cn"],
      "deepseek-v4.1-flash-1214",
      { sees: true, overflowMode: "clip", maxBytes: 700, maxTokens: 0 },
    )
    expect(Buffer.byteLength(clipped.obj.input.user_message.messages[0].text_content, "utf8")).toBeLessThanOrEqual(700)
  })

  test("chatModel hides TRAE_CN_INTERNAL entries and opencode.mjs exports only plugins", () => {
    expect(_internal.chatModel({ config_name: "sagitta", is_invisible_to_user: true }, _internal.SITES["trae-cn"])).toBe(false)
    expect(_internal.chatModel({ config_name: "deepseek-v4.1-flash", is_invisible_to_user: false }, _internal.SITES["trae-cn"])).toBe(true)
    expect(Object.keys(opencodeEntry).sort()).toEqual(["TraeCNAuthPlugin", "TraeGlobalAuthPlugin"])
  })
})

describe("v5session canonicalization, LRU store, and light reasoning replay", () => {
  test("canonicalMsg preserves indentation, normalizes newlines, ignores reasoning, and declines legacy function_call", () => {
    const codeA = { role: "user", content: "```py\r\n    x = 1\r\n        y = 2\r\n```" }
    const codeB = { role: "user", content: "```py\n    x = 1\n        y = 2\n```" }
    const codeNoIndent = { role: "user", content: "```py\nx = 1\ny = 2\n```" }
    expect(stableStringify(canonicalMsg(codeA))).toBe(stableStringify(canonicalMsg(codeB)))
    expect(stableStringify(canonicalMsg(codeA))).not.toBe(stableStringify(canonicalMsg(codeNoIndent)))

    const asstPlain = {
      role: "assistant",
      content: "done",
      tool_calls: [{ id: "tc_1", type: "function", function: { name: "Read", arguments: '{"b":2,"a":1}' } }],
    }
    const asstWithReason = {
      role: "assistant",
      reasoning_content: "long hidden thought",
      reasoning: "alt reasoning",
      content: [
        { type: "thinking", thinking: "anthropic thought" },
        { type: "reasoning", text: "openai reasoning part" },
        { type: "text", text: "done" },
      ],
      tool_calls: [{ id: "tc_1", type: "function", function: { name: "Read", arguments: '{"a":1, "b":2}' } }],
    }
    expect(stableStringify(canonicalMsg(asstPlain))).toBe(stableStringify(canonicalMsg(asstWithReason)))
    expect(canonicalJsonArgs('{"z":1,"a":{"d":4,"c":3}}')).toBe('{"a":{"c":3,"d":4},"z":1}')

    // Legacy function_call declines cleanly
    const legacy = { role: "assistant", content: null, function_call: { name: "Read", arguments: "{}" } }
    expect(canonicalMsg(legacy)).toBeNull()
    expect(hashMessages([{ role: "user", content: "hi" }, legacy]).unsupported).toBe(true)
  })

  test("isSystemReminderUserMsg strictly matches balanced reminder-only user messages", () => {
    expect(isSystemReminderUserMsg({ role: "user", content: "<system-reminder>step 1</system-reminder>" })).toBe(true)
    expect(isSystemReminderUserMsg({ role: "user", content: "  <system-reminder>a</system-reminder>\n<system-reminder>b</system-reminder>  " })).toBe(true)
    // Interstitial real user text, nested/unclosed tags, images, or non-user roles must be rejected
    expect(isSystemReminderUserMsg({ role: "user", content: "<system-reminder>a</system-reminder> real user reply <system-reminder>b</system-reminder>" })).toBe(false)
    expect(isSystemReminderUserMsg({ role: "user", content: "<system-reminder>unclosed" })).toBe(false)
    expect(isSystemReminderUserMsg({ role: "user", content: [{ type: "text", text: "<system-reminder>a</system-reminder>" }, { type: "image_url", image_url: { url: ONE_PX_PNG } }] })).toBe(false)
    expect(isSystemReminderUserMsg({ role: "assistant", content: "<system-reminder>a</system-reminder>" })).toBe(false)
  })

  test("toolsSignature covers tool_choice, names, descriptions, and canonical parameter schemas", () => {
    const t1 = [{ name: "Read", description: "Read file", parameters: { type: "object", properties: { b: { type: "string" }, a: { type: "number" } } } }]
    const t1Reordered = [{ name: "Read", description: "Read file", parameters: { properties: { a: { type: "number" }, b: { type: "string" } }, type: "object" } }]
    const t2Desc = [{ name: "Read", description: "Read file v2", parameters: t1[0].parameters }]
    const t2Schema = [{ name: "Read", description: "Read file", parameters: { type: "object", properties: { a: { type: "string" } } } }]
    expect(toolsSignature({ tool_choice: "auto" }, t1)).toBe(toolsSignature({}, t1Reordered))
    expect(toolsSignature({ tool_choice: "auto" }, t1)).not.toBe(toolsSignature({ tool_choice: "required" }, t1))
    expect(toolsSignature({ tool_choice: { type: "function", function: { name: "Read" } } }, t1)).not.toBe(toolsSignature({ tool_choice: "auto" }, t1))
    expect(toolsSignature({}, t1)).not.toBe(toolsSignature({}, t2Desc))
    expect(toolsSignature({}, t1)).not.toBe(toolsSignature({}, t2Schema))
  })

  test("V5SessionStore enforces LRU eviction, monotonic idle TTL refresh, and conversation-scoped invalidation", () => {
    const store = new V5SessionStore({ maxCheckpoints: 2, ttlMs: 1000 })
    const mk = (postPrefixHash, conversationId, now) => ({
      bucket: "b1",
      postPrefixHash,
      sysHash: "s1",
      toolsSig: "t1",
      effort: "high",
      visionHintHash: "v1",
      conversationId,
      contextId: "ctx_" + postPrefixHash,
      turn: { user_message_id: "u_" + postPrefixHash, conversation_id: conversationId, agent_run_id: "r1" },
      historyIds: ["h1"],
      pendingCalls: new Map(),
      templateMeta: {},
      now,
    })
    store.put(mk("p1", "convA", 100), 100)
    store.put(mk("p2", "convB", 200), 200)
    expect(store.size).toBe(2)
    // Touch p1 at t=300 so p2 becomes LRU; adding p3 evicts p2, keeping p1
    expect(store.get("b1", "p1", 300)?.conversationId).toBe("convA")
    store.put(mk("p3", "convA", 400), 400)
    expect(store.get("b1", "p2", 450)).toBeNull()
    expect(store.get("b1", "p1", 450)?.conversationId).toBe("convA")
    expect(store.get("b1", "p3", 450)?.conversationId).toBe("convA")

    // Invalidating convA removes both p1 and p3 without affecting sibling convC
    store.put(mk("p4", "convC", 500), 500) // evicts p1 (LRU), leaves p3(convA) + p4(convC)
    store.invalidateConversation("convA")
    expect(store.get("b1", "p3", 550)).toBeNull()
    expect(store.get("b1", "p4", 550)?.conversationId).toBe("convC")

    // TTL expiration: p4 updated at 550 expires after 1551
    expect(store.get("b1", "p4", 1549)?.conversationId).toBe("convC") // refreshes to 1549
    expect(store.get("b1", "p4", 2548)?.conversationId).toBe("convC") // monotonic refresh worked
    expect(store.get("b1", "p4", 3550)).toBeNull()
  })

  test("prepareV5Messages replays only active-turn reasoning with priority fallback, safe truncation, and exact byte parity", () => {
    // Priority fallback: reasoning_content > reasoning > thinking/reasoning parts (never concatenates)
    expect(extractReasoning({ reasoning_content: "R1", reasoning: "R2", content: [{ type: "thinking", thinking: "R3" }] })).toBe("R1")
    expect(extractReasoning({ reasoning: "R2", content: [{ type: "thinking", thinking: "R3" }] })).toBe("R2")
    expect(extractReasoning({ content: [{ type: "thinking", thinking: "R3" }, { type: "text", text: "ans" }] })).toBe("R3")

    // Active turn only: older user turn reasoning is dropped; <system-reminder> does NOT reset active turn
    const msgs = [
      { role: "system", content: "SYS" },
      { role: "user", content: "old user turn" },
      { role: "assistant", reasoning_content: "OLD_THOUGHT_MUST_DROP", content: "old answer" },
      { role: "user", content: "active user turn" },
      { role: "assistant", reasoning_content: "STEP1_THOUGHT", content: "", tool_calls: [{ id: "tc1", type: "function", function: { name: "Read", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "tc1", name: "Read", content: "file content" },
      { role: "user", content: "<system-reminder>keep going</system-reminder>" },
      { role: "assistant", reasoning_content: "STEP2_THOUGHT", content: "checking", tool_calls: [{ id: "tc2", type: "function", function: { name: "Bash", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "tc2", name: "Bash", content: "ok" },
    ]
    const prep = prepareV5Messages(msgs)
    expect(prep[2].content).toBe("old answer")
    expect(prep[4].content).toContain("[Assistant prior reasoning]:\nSTEP1_THOUGHT")
    expect(prep[7].content).toContain("[Assistant prior reasoning]:\nSTEP2_THOUGHT")
    expect(prep[7].content).toContain("checking")

    // Exact byte parity between v5PromptBytes and v5Request fresh text_content
    const r = v5Request({ model: "deepseek-v4.1-flash-1214", messages: msgs }, A, _internal.SITES["trae-cn"], "deepseek-v4.1-flash-1214", { sees: true, forceFresh: true })
    const sentText = r.obj.input.user_message.messages[0].text_content
    expect(sentText).not.toContain("OLD_THOUGHT_MUST_DROP")
    expect(sentText).toContain("STEP1_THOUGHT")
    expect(sentText).toContain("STEP2_THOUGHT")
    expect(Buffer.byteLength(sentText, "utf8")).toBe(v5PromptBytes(msgs, true, null, { messages: msgs }))

    // Surrogate-pair-safe truncation + newest-first allocation
    const emojiReason = "A".repeat(100) + "😀".repeat(200)
    const truncMsgs = [
      { role: "user", content: "go" },
      { role: "assistant", reasoning_content: "OLDER_REASON_" + "X".repeat(300), content: "" },
      { role: "tool", tool_call_id: "t1", content: "r1" },
      { role: "assistant", reasoning_content: emojiReason, content: "" },
      { role: "tool", tool_call_id: "t2", content: "r2" },
    ]
    const tPrep = prepareV5Messages(truncMsgs, { maxChars: 300 })
    expect(tPrep[1].content).toBe("") // budget exhausted by newest step
    expect(tPrep[3].content).toContain("[Earlier reasoning truncated]")
    // Verify zero lone UTF-16 surrogates in truncated string
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(tPrep[3].content)).toBe(false)

    // No-real-user guard & TRAE_V5_REASONING_REPLAY=0
    const noUser = [{ role: "system", content: "SYS" }, { role: "assistant", reasoning_content: "NO_USER", content: "hi" }]
    expect(prepareV5Messages(noUser)).toBe(noUser)
    process.env.TRAE_V5_REASONING_REPLAY = "0"
    expect(prepareV5Messages(msgs)).toBe(msgs)
    delete process.env.TRAE_V5_REASONING_REPLAY

    // Clip mode respects maxBytes even with replayed reasoning
    const clipped = v5Request(
      { model: "deepseek-v4.1-flash-1214", messages: truncMsgs },
      A,
      _internal.SITES["trae-cn"],
      "deepseek-v4.1-flash-1214",
      { sees: true, forceFresh: true, overflowMode: "clip", maxBytes: 400, maxTokens: 0 },
    )
    expect(Buffer.byteLength(clipped.obj.input.user_message.messages[0].text_content, "utf8")).toBeLessThanOrEqual(400)
  })
})

describe("stateful V5 multi-hop, followup, rollback, recovery, and billing", () => {
  test("full stateful E2E cycle: fresh -> parallel tool_results (+image +reminder) -> stop -> user_followup -> rollback", async () => {
    const tools = [
      { type: "function", function: { name: "Read", description: "Read local file or image", parameters: { type: "object", properties: { path: { type: "string" } } } } },
      { type: "function", function: { name: "Calc", description: "Calculate math", parameters: { type: "object", properties: { expr: { type: "string" } } } } },
    ]
    let v5Call = 0
    const seenV5 = []
    let uploads = 0
    const { origin, seen } = await startFakeTrae((rec) => {
      if (rec.path.includes("upload_image")) {
        uploads++
        return { status: 200, body: { code: 0, data: { image_id: "img_up_" + uploads } } }
      }
      if (rec.path === V5_PATH) {
        v5Call++
        seenV5.push(rec.decrypted)
        if (v5Call === 1) {
          // Turn 1 Hop 1 (fresh): emit parallel DeferExecuteTool calls
          return v5sse([
            ["context_config", { context_id: "ctx_t1", model_name: "deepseek-v4.1-flash-1214" }],
            ["tool_call_delta", { index: 0, tool_call_id: "tc_1", tool_name: "DeferExecuteTool", arguments_delta: JSON.stringify({ tool_name: "Read", arguments: { path: "a.png" } }) }],
            ["tool_call_delta", { index: 1, tool_call_id: "tc_2", tool_name: "DeferExecuteTool", arguments_delta: JSON.stringify({ tool_name: "Calc", arguments: { expr: "2+2" } }) }],
            ["history", { history: { history_id: "h1" } }],
            ["token_usage", { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 }],
            ["request_completion", { status: "completed", finish_reason: "tool_calls" }],
          ])
        }
        if (v5Call === 2) {
          // Turn 1 Hop 2 (tool_results): emit final answer + incremental history_id h2
          return v5sse([
            ["output_text_delta", { delta: "Image is red and 2+2=4." }],
            ["history", { history: { history_id: "h2" } }],
            ["token_usage", { prompt_tokens: 140, completion_tokens: 15, total_tokens: 155 }],
            ["request_completion", { status: "completed", finish_reason: "stop" }],
          ])
        }
        if (v5Call === 3) {
          // Turn 2 (user_followup): emit Turn 2 reply
          return v5sse([
            ["context_config", { context_id: "ctx_t2", model_name: "deepseek-v4.1-flash-1214" }],
            ["output_text_delta", { delta: "Turn 2 answer." }],
            ["history", { history: { history_id: "h3" } }],
            ["token_usage", { prompt_tokens: 180, completion_tokens: 10, total_tokens: 190 }],
            ["request_completion", { status: "completed", finish_reason: "stop" }],
          ])
        }
        // Turn 4 (rollback to Turn 1 stop checkpoint!):
        return v5sse([
          ["context_config", { context_id: "ctx_t2_alt", model_name: "deepseek-v4.1-flash-1214" }],
          ["output_text_delta", { delta: "Branched answer." }],
          ["history", { history: { history_id: "h3_alt" } }],
          ["token_usage", { prompt_tokens: 175, completion_tokens: 10, total_tokens: 185 }],
          ["request_completion", { status: "completed", finish_reason: "stop" }],
        ])
      }
      if (rec.path.includes("get_session_usage")) {
        // Hop 1 (v5Call=1) & Hop 2 (v5Call=2) share user_message_id (cumulative); Turn 2 (v5Call=3) & Rollback (v5Call=4) each have fresh user_message_id
        const isHop1 = v5Call === 1
        const isHop2 = v5Call === 2
        const credits = isHop1 ? 0.01 : isHop2 ? 0.03 : 0.02
        const cache = isHop1 ? 20 : isHop2 ? 120 : 150
        const inp = isHop1 ? 100 : isHop2 ? 240 : 180
        return {
          status: 200,
          body: {
            code: 0,
            user_usage_group_by_session: {
              credits_float: credits,
              extra_info: { cache_read_token: cache, input_token: inp, output_token: 20 },
              model_name: "DeepSeek-V4.1-Flash",
            },
          },
        }
      }
      return { status: 404, body: { code: 404 } }
    })

    const send = await makeSender(origin)
    const baseMsgs = [{ role: "system", content: "SYS" }, { role: "user", content: "check a.png and 2+2" }]

    // 1. Fresh Turn 1 Hop 1 (non-streaming)
    const r1 = await send({ model: "deepseek-v4.1-flash-1214", stream: false, tools, messages: baseMsgs })
    expect(r1.status).toBe(200)
    const j1 = await r1.json()
    expect(j1.choices[0].finish_reason).toBe("tool_calls")
    expect(j1.choices[0].message.tool_calls.map((c) => c.id)).toEqual(["tc_1", "tc_2"])
    expect(seenV5[0].context_id).toBeUndefined()
    expect(seenV5[0].input.user_message).toBeDefined()

    // 2. Turn 1 Hop 2 (tool_results): send out-of-order tool results + inline image (image/jpg normalized) + trailing <system-reminder>, streaming!
    const jpgDataUrl = ONE_PX_PNG.replace("image/png", "image/jpg")
    const hop2Msgs = [
      ...baseMsgs,
      { role: "assistant", content: null, tool_calls: j1.choices[0].message.tool_calls },
      { role: "tool", tool_call_id: "tc_2", name: "Calc", content: "4", is_error: "false" },
      { role: "tool", tool_call_id: "tc_1", name: "Read", content: [{ type: "text", text: "loaded a.png" }, { type: "image_url", image_url: { url: jpgDataUrl } }] },
      { role: "user", content: "<system-reminder>be concise</system-reminder>" },
    ]
    const r2 = await send({ model: "deepseek-v4.1-flash-1214", stream: true, tools, messages: hop2Msgs })
    expect(r2.status).toBe(200)
    const sse2 = await r2.text()
    expect(sse2).toContain("Image is red and 2+2=4.")
    expect(uploads).toBe(0) // inline tool_results image never hits upload_image
    expect(seenV5[1].context_id).toBe("ctx_t1")
    expect(seenV5[1].history_id_list).toEqual(["h1"])
    expect(seenV5[1].turn.user_message_id).toBe(seenV5[0].turn.user_message_id)
    expect(seenV5[1].input.user_message).toBeUndefined()
    const sentResults = seenV5[1].input.tool_results.results
    expect(sentResults.map((x) => x.tool_call_id)).toEqual(["tc_1", "tc_2"]) // reordered to pendingCalls order!
    expect(sentResults[0].images).toEqual([{ url: ONE_PX_PNG.replace("image/png", "image/jpeg") }])
    expect(sentResults[1].status).toBe("success") // strict boolean: string "false" is not an error
    expect(sentResults[1].content).toContain("4")
    expect(sentResults[1].content).toContain("<system-reminder>be concise</system-reminder>")

    // 3. Turn 2 (user_followup): add a new tool and change effort; verify no context_id, new user_message_id, same conversation_id, history_id_list=["h1","h2"]
    const toolsV2 = [...tools, { type: "function", function: { name: "Extra", description: "Extra tool", parameters: { type: "object", properties: {} } } }]
    const turn2Msgs = [
      ...hop2Msgs,
      { role: "assistant", content: "Image is red and 2+2=4." },
      { role: "user", content: "now tell me more" },
    ]
    const r3 = await send({ model: "deepseek-v4.1-flash-1214", stream: false, tools: toolsV2, reasoning_effort: "high", messages: turn2Msgs })
    expect(r3.status).toBe(200)
    const j3 = await r3.json()
    expect(j3.choices[0].message.content).toBe("Turn 2 answer.")
    expect(seenV5[2].context_id).toBeUndefined()
    expect(seenV5[2].history_id_list).toEqual(["h1", "h2"])
    expect(seenV5[2].turn.conversation_id).toBe(seenV5[0].turn.conversation_id)
    expect(seenV5[2].turn.user_message_id).not.toBe(seenV5[0].turn.user_message_id)
    expect(seenV5[2].run_context.capabilities.mcp_tool_names.client).toContain("Extra")
    expect(seenV5[2].input.user_message.messages[0].text_content).toContain("now tell me more")

    // 4. Native Rollback: rewind to Turn 1's stop checkpoint with an alternate Turn 2 prompt
    const rollbackMsgs = [
      ...hop2Msgs,
      { role: "assistant", content: "Image is red and 2+2=4." },
      { role: "user", content: "actually ask something else" },
    ]
    const r4 = await send({ model: "deepseek-v4.1-flash-1214", stream: false, tools, messages: rollbackMsgs })
    expect(r4.status).toBe(200)
    expect((await r4.json()).choices[0].message.content).toBe("Branched answer.")
    expect(seenV5[3].context_id).toBeUndefined()
    expect(seenV5[3].history_id_list).toEqual(["h1", "h2"])
    expect(seenV5[3].turn.conversation_id).toBe(seenV5[0].turn.conversation_id)
    expect(seen.some((x) => x.path.includes("llm_utils_chat"))).toBe(false)
  })

  test("ToolResult.images enforces 1MB ceiling and remote-URL fallback to fresh", () => {
    const store = new V5SessionStore()
    const baseMsgs = [{ role: "user", content: "read img" }]
    const asst = { role: "assistant", content: "", tool_calls: [{ id: "tc_img", type: "function", function: { name: "Read", arguments: "{}" } }] }
    const req1 = { model: "deepseek-v4.1-flash-1214", messages: baseMsgs, tools: [{ type: "function", function: { name: "Read", description: "Read", parameters: {} } }] }
    const plan1 = planV5Stateful(req1, { store, accountKey: "u1|d1", cfg: "deepseek-v4.1-flash-1214", fn: "solo_agent", modeType: 2, sees: true, effort: "" })
    const postHash = extendPrefixHash(plan1.meta.reqPrefixHash, asst)
    store.put({
      ...plan1.meta,
      postPrefixHash: postHash,
      conversationId: "conv1",
      contextId: "ctx1",
      turn: { user_message_id: "u1", conversation_id: "conv1", agent_run_id: "a1" },
      historyIds: ["h1"],
      pendingCalls: new Map([["tc_img", { rawName: "Read", clientName: "Read" }]]),
      templateMeta: { turnContext: {}, options: {}, renderState: {}, bizContext: {}, compaction: {} },
    })

    // Small inline image succeeds as tool_results + is_error:true sets status:"error"
    const okPlan = planV5Stateful(
      { ...req1, messages: [...baseMsgs, asst, { role: "tool", tool_call_id: "tc_img", name: "Read", is_error: true, content: [{ type: "image_url", image_url: { url: ONE_PX_PNG } }] }] },
      { store, accountKey: "u1|d1", cfg: "deepseek-v4.1-flash-1214", fn: "solo_agent", modeType: 2, sees: true, effort: "" },
    )
    expect(okPlan.mode).toBe("tool_results")
    expect(okPlan.results[0].status).toBe("error")
    expect(okPlan.results[0].images).toEqual([{ url: ONE_PX_PNG }])

    // Oversized image (> toolImageMaxBytes) falls back to fresh
    const bigPlan = planV5Stateful(
      { ...req1, messages: [...baseMsgs, asst, { role: "tool", tool_call_id: "tc_img", name: "Read", content: [{ type: "image_url", image_url: { url: ONE_PX_PNG } }] }] },
      { store, accountKey: "u1|d1", cfg: "deepseek-v4.1-flash-1214", fn: "solo_agent", modeType: 2, sees: true, effort: "", toolImageMaxBytes: 32 },
    )
    expect(bigPlan.mode).toBe("fresh")

    // Remote URL image inside tool result falls back to fresh
    const urlPlan = planV5Stateful(
      { ...req1, messages: [...baseMsgs, asst, { role: "tool", tool_call_id: "tc_img", name: "Read", content: [{ type: "image_url", image_url: { url: "https://example.com/a.png" } }] }] },
      { store, accountKey: "u1|d1", cfg: "deepseek-v4.1-flash-1214", fn: "solo_agent", modeType: 2, sees: true, effort: "" },
    )
    expect(urlPlan.mode).toBe("fresh")
    expect(extractImageDescriptor({ type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } }).kind).toBe("data")
    expect(extractImageDescriptor({ type: "image", source: { type: "base64", media_type: "image/png", data: "!!!" } }).kind).toBe("invalid")
  })

  test("stateful self-healing retries fresh transparently on 5100013/5900000/4044 without poisoning v5Mode0 or v5FnMiss, and skips non-recoverable codes", async () => {
    const tools = [{ type: "function", function: { name: "Read", description: "Read", parameters: {} } }]
    let mode = "5100013"
    const v5Calls = []
    const { origin } = await startFakeTrae((rec) => {
      if (rec.path !== V5_PATH) return { status: 200, body: { code: 0, user_usage_group_by_session: { credits_float: 0, extra_info: {} } } }
      const d = rec.decrypted
      v5Calls.push(d)
      // Initial fresh turn returns DeferExecuteTool so a checkpoint is saved
      if (!d.context_id && d.input?.user_message && !d.input.user_message.messages[0].text_content.includes("Tool result")) {
        return v5sse([
          ["context_config", { context_id: "ctx_heal", model_name: "deepseek-v4.1-flash-1214" }],
          ["tool_call_delta", { index: 0, tool_call_id: "tc_h", tool_name: "DeferExecuteTool", arguments_delta: JSON.stringify({ tool_name: "Read", arguments: {} }) }],
          ["history", { history: { history_id: "h1" } }],
          ["request_completion", { status: "completed", finish_reason: "tool_calls" }],
        ])
      }
      // Stateful tool_results fails with configurable error code
      if (d.context_id) {
        if (mode === "5100013") return { status: 400, body: { code: 5100013, message: "context scope does not match the request" } }
        if (mode === "5900000") return { status: 200, body: { code: 5900000, message: "stale session" } }
        if (mode === "4044") return v5sse([["error", { code: 4044, message: "server context overflow" }]])
        if (mode === "429") return { status: 429, body: { code: 4011, message: "rate limited" } }
      }
      // Fresh retry succeeds
      return v5sse([
        ["output_text_delta", { delta: "healed:" + mode }],
        ["history", { history: { history_id: "h_fresh" } }],
        ["request_completion", { status: "completed", finish_reason: "stop" }],
      ])
    })

    const send = await makeSender(origin)
    for (const errMode of ["5100013", "5900000", "4044"]) {
      mode = errMode
      const m1 = [{ role: "user", content: "trigger " + errMode }]
      const r1 = await send({ model: "deepseek-v4.1-flash-1214", stream: false, tools, messages: m1 })
      const j1 = await r1.json()
      const m2 = [...m1, { role: "assistant", content: null, tool_calls: j1.choices[0].message.tool_calls }, { role: "tool", tool_call_id: "tc_h", name: "Read", content: "ok" }]
      const beforeCount = v5Calls.length
      const r2 = await send({ model: "deepseek-v4.1-flash-1214", stream: false, tools, messages: m2 })
      expect(r2.status).toBe(200)
      expect((await r2.json()).choices[0].message.content).toBe("healed:" + errMode)
      // Attempt 1 was stateful (context_id), Attempt 2 was fresh retry with mode_type=2 and solo_agent intact!
      expect(v5Calls[beforeCount].context_id).toBe("ctx_heal")
      expect(v5Calls[beforeCount + 1].context_id).toBeUndefined()
      expect(v5Calls[beforeCount + 1].run_context.agent.mode_type).toBe(2)
      expect(v5Calls[beforeCount + 1].run_context.agent.function).toBe("solo_agent")
    }

    // 429 must NOT trigger stateful fresh retry
    mode = "429"
    const m429 = [{ role: "user", content: "trigger 429" }]
    const r429a = await send({ model: "deepseek-v4.1-flash-1214", stream: false, tools, messages: m429 })
    const j429a = await r429a.json()
    const before429 = v5Calls.length
    const r429b = await send({
      model: "deepseek-v4.1-flash-1214",
      stream: false,
      tools,
      messages: [...m429, { role: "assistant", content: null, tool_calls: j429a.choices[0].message.tool_calls }, { role: "tool", tool_call_id: "tc_h", name: "Read", content: "ok" }],
    })
    expect(r429b.status).toBe(429)
    expect(v5Calls.length - before429).toBe(1) // no fresh retry on 429
  })

  test("dirty turns (history recovery, TextTools fallback, aborted stream) invalidate checkpoints instead of committing", async () => {
    const store = new V5SessionStore()
    const tools = [{ type: "function", function: { name: "Read", description: "Read", parameters: {} } }]
    const req = { model: "deepseek-v4.1-flash-1214", messages: [{ role: "user", content: "run read" }], tools }
    const plan = planV5Stateful(req, { store, accountKey: "u1|d1", cfg: "deepseek-v4.1-flash-1214", fn: "solo_agent", modeType: 2, sees: true, effort: "" })
    const v5 = v5Request(req, A, _internal.SITES["trae-cn"], "deepseek-v4.1-flash-1214", { plan })

    // 1. Router-rejected direct call recovered from history sets invalidate=true (not canCommit)
    const stateHist = { conversationId: v5.conversationId, statefulMode: v5.statefulMode }
    const histAsst = {
      raw_messages: [{
        role: "assistant",
        tool_calls: [{ index: 0, id: "tc_raw", type: "function", function_call: { name: "Read", arguments: '{"path":"a.txt"}' } }],
      }],
    }
    const histErr = {
      raw_messages: [{
        role: "tool",
        name: "Read",
        tool_call_id: "tc_raw",
        content: [{ type: "text", text: "error: Tool's name Read is not available in given tool list." }],
      }],
    }
    const histStream = makeStream([
      ["context_config", { context_id: "ctx_dirty" }],
      ["history", { history: { history_id: "h1", messages: JSON.stringify(histAsst) } }],
      ["history", { history: { history_id: "h2", messages: JSON.stringify(histErr) } }],
      ["request_completion", { status: "completed", finish_reason: "tool_calls" }],
    ])
    for await (const _ of v5Events(histStream, { dev: A, site: _internal.SITES["trae-cn"], v5, req, tools, stateOut: stateHist })) {}
    expect(stateHist.canCommit).toBeFalsy()
    expect(stateHist.invalidate).toBe(true)
    expect(finalizeV5Session(store, stateHist, { failed: false, text: "", calls: [{ id: "tc_raw", name: "Read", arguments: '{"path":"a.txt"}' }], finish: "tool_calls" })).toBe(false)
    expect(store.size).toBe(0)

    // 2. TextTools-parsed call on a "stop" stateOut diverges from kind:"stop" -> invalidates instead of committing
    const stateStop = {
      kind: "stop",
      canCommit: true,
      invalidate: false,
      conversationId: "conv_tt",
      contextId: "ctx_tt",
      turn: v5.obj.turn,
      historyIds: ["h1"],
      pendingCalls: new Map(),
      templateMeta: {},
      meta: plan.meta,
    }
    expect(finalizeV5Session(store, stateStop, { failed: false, text: "", calls: [{ id: "call_txt", name: "Read", arguments: "{}" }], finish: "tool_calls" })).toBe(false)
    expect(store.size).toBe(0)

    // 3. Aborted/failed stream invalidates an existing conversation immediately
    store.put({
      ...plan.meta,
      postPrefixHash: "existing_hash",
      conversationId: "conv_abort",
      contextId: "ctx_abort",
      turn: v5.obj.turn,
      historyIds: ["h1"],
      pendingCalls: new Map(),
      templateMeta: {},
    })
    expect(store.size).toBe(1)
    expect(finalizeV5Session(store, { conversationId: "conv_abort", statefulMode: "tool_results" }, { failed: true })).toBe(false)
    expect(store.size).toBe(0)
  })

  test("turnBilling computes exact per-hop deltas, guards unbaselined continuations, scales deltaCache, and serializes concurrent hops", async () => {
    let stage = 0
    const mkUsage = (input, output, cache, credits) => ({
      status: 200,
      body: {
        code: 0,
        user_usage_group_by_session: {
          credits_float: credits,
          extra_info: { cache_read_token: cache, input_token: input, output_token: output },
          model_name: "DeepSeek-V4.1-Flash",
        },
      },
    })
    const { origin } = await startFakeTrae((rec) => {
      if (rec.path.includes("get_session_usage")) {
        if (stage === 1) return mkUsage(1000, 100, 200, 0.1)
        if (stage === 2) return mkUsage(2500, 180, 1400, 0.25)
        if (stage === 3) return mkUsage(4500, 220, 3000, 0.4)
      }
      return { status: 404, body: { code: 404 } }
    })
    _internal.SITES["trae-cn"].hosts.billing = origin
    _internal.SITES["trae-cn"].hosts.api = origin

    const site = _internal.SITES["trae-cn"]
    const sid = "sess_delta_" + Date.now()

    // Hop 1 (fresh=true, keepBaseline=true): sets baseline and returns Hop 1 charge
    stage = 1
    const b1 = await _internal.turnBilling(A, site, sid, { usage: { prompt_tokens: 1000, completion_tokens: 100 }, wait: 500, fresh: true, keepBaseline: true, continuation: false })
    expect(b1).toEqual({ credits: 0.1, cacheRead: 200 })

    // Hop 2 (fresh=false, continuation=true): returns exact delta over Hop 1
    stage = 2
    const b2 = await _internal.turnBilling(A, site, sid, { usage: { prompt_tokens: 1500, completion_tokens: 80 }, wait: 500, fresh: false, keepBaseline: true, continuation: true })
    expect(b2.credits).toBeCloseTo(0.15, 6)
    expect(b2.cacheRead).toBe(1200)

    // Hop 3: deltaIn (2000) > asked (1000) scales deltaCache proportionally (1600 -> 800)
    stage = 3
    const b3 = await _internal.turnBilling(A, site, sid, { usage: { prompt_tokens: 1000, completion_tokens: 40 }, wait: 500, fresh: false, keepBaseline: true, continuation: true })
    expect(b3.credits).toBeCloseTo(0.15, 6)
    expect(b3.cacheRead).toBe(800)

    // Missing Hop 1 baseline on a continuation returns null (stores baseline, never attributes cumulative via ownCharge)
    const unbaselinedSid = "sess_nobase_" + Date.now()
    stage = 1
    const bNoBase = await _internal.turnBilling(A, site, unbaselinedSid, { usage: { prompt_tokens: 1000, completion_tokens: 100 }, wait: 500, fresh: false, keepBaseline: true, continuation: true })
    expect(bNoBase).toBeNull()
    // Subsequent hop after baseline was saved computes exact delta
    stage = 2
    const bAfter = await _internal.turnBilling(A, site, unbaselinedSid, { usage: { prompt_tokens: 1500, completion_tokens: 80 }, wait: 500, fresh: false, keepBaseline: true, continuation: true })
    expect(bAfter.credits).toBeCloseTo(0.15, 6)
    expect(bAfter.cacheRead).toBe(1200)

    // Concurrent Hop 1 + Hop 2 billing calls serialize without double-counting
    const raceSid = "sess_race_" + Date.now()
    let calls = 0
    server.closeAllConnections?.()
    await new Promise((r) => server.close(r))
    server = null
    const raceSrv = await startFakeTrae(async (rec) => {
      if (rec.path.includes("get_session_usage")) {
        calls++
        if (calls === 1) {
          await new Promise((r) => setTimeout(r, 40))
          return mkUsage(500, 50, 100, 0.05)
        }
        return mkUsage(1200, 120, 700, 0.12)
      }
      return { status: 404, body: { code: 404 } }
    })
    _internal.SITES["trae-cn"].hosts.billing = raceSrv.origin
    _internal.SITES["trae-cn"].hosts.api = raceSrv.origin
    const p1 = _internal.turnBilling(A, site, raceSid, { usage: { prompt_tokens: 500, completion_tokens: 50 }, wait: 1000, fresh: true, keepBaseline: true, continuation: false })
    const p2 = _internal.turnBilling(A, site, raceSid, { usage: { prompt_tokens: 700, completion_tokens: 70 }, wait: 1000, fresh: false, keepBaseline: true, continuation: true })
    const [rRace1, rRace2] = await Promise.all([p1, p2])
    expect(rRace1).toEqual({ credits: 0.05, cacheRead: 100 })
    expect(rRace2.credits).toBeCloseTo(0.07, 6)
    expect(rRace2.cacheRead).toBe(600)
  })

  test("stateful tool_results bypasses fresh byte precheck and TRAE_V5_STATEFUL=0 disables stateful reuse", async () => {
    const tools = [{ type: "function", function: { name: "Read", description: "Read", parameters: {} } }]
    const seenV5 = []
    const { origin } = await startFakeTrae((rec) => {
      if (rec.path !== V5_PATH) return { status: 200, body: { code: 0, user_usage_group_by_session: { credits_float: 0, extra_info: {} } } }
      seenV5.push(rec.decrypted)
      if (!rec.decrypted.context_id && !rec.decrypted.input?.user_message?.messages?.[0]?.text_content?.includes("Tool result")) {
        return v5sse([
          ["context_config", { context_id: "ctx_big" }],
          ["tool_call_delta", { index: 0, tool_call_id: "tc_big", tool_name: "DeferExecuteTool", arguments_delta: JSON.stringify({ tool_name: "Read", arguments: {} }) }],
          ["history", { history: { history_id: "h1" } }],
          ["request_completion", { status: "completed", finish_reason: "tool_calls" }],
        ])
      }
      return v5sse([
        ["output_text_delta", { delta: "ok_big" }],
        ["history", { history: { history_id: "h2" } }],
        ["request_completion", { status: "completed", finish_reason: "stop" }],
      ])
    })

    const send = await makeSender(origin)
    process.env.MAGPIE_TRAE_V5_MAX_BYTES = "200"
    const m1 = [{ role: "user", content: "x".repeat(120) }]
    const r1 = await send({ model: "deepseek-v4.1-flash-1214", stream: false, tools, messages: m1 })
    expect(r1.status).toBe(200)
    const j1 = await r1.json()

    // Full history now exceeds 200 bytes, yet stateful tool_results bypasses fresh precheck and succeeds!
    const m2 = [
      ...m1,
      { role: "assistant", content: null, tool_calls: j1.choices[0].message.tool_calls },
      { role: "tool", tool_call_id: "tc_big", name: "Read", content: "y".repeat(120) },
    ]
    const r2 = await send({ model: "deepseek-v4.1-flash-1214", stream: false, tools, messages: m2 })
    expect(r2.status).toBe(200)
    expect((await r2.json()).choices[0].message.content).toBe("ok_big")
    expect(seenV5[1].context_id).toBe("ctx_big")

    // With TRAE_V5_STATEFUL=0, the exact same m2 forces fresh mode -> hits 200-byte fresh precheck -> 400 context_length_exceeded!
    process.env.TRAE_V5_STATEFUL = "0"
    const r3 = await send({ model: "deepseek-v4.1-flash-1214", stream: false, tools, messages: m2 })
    expect(r3.status).toBe(400)
    expect((await r3.json()).error.code).toBe("context_length_exceeded")
  })

  test("adversarial review regressions: ReDoS immunity, split hasEnvContext guard, stale historyIds guard, sub-agent isolation, outer-abort invalidation, single-object content, and billingLock timeout safety", async () => {
    // 1. ReDoS immunity: 200 adjacent <system-reminder> blocks separated by spaces/newlines + trailing text must finish in < 50ms
    const t0 = Date.now()
    const evilReminder = Array(200).fill("<system-reminder>a</system-reminder>").join("  \n\n  ") + " trailing user text"
    expect(isSystemReminderUserMsg({ role: "user", content: evilReminder })).toBe(false)
    expect(Date.now() - t0).toBeLessThan(100)

    // 2. Single-object non-array m.content preserved in prepareV5Messages
    const objContentMsgs = [
      { role: "user", content: "hi" },
      { role: "assistant", reasoning_content: "thought", content: { type: "text", text: "kept object content" } },
      { role: "tool", tool_call_id: "t1", content: "ok" },
    ]
    const objPrep = prepareV5Messages(objContentMsgs)
    expect(Array.isArray(objPrep[1].content)).toBe(true)
    expect(objPrep[1].content).toHaveLength(2)
    expect(objPrep[1].content[1]).toEqual({ type: "text", text: "kept object content" })

    // 3. Split >umsgMaxBytes fresh turn marks hasEnvContext=true: tool_results succeeds, user_followup falls back to fresh so system prompt / earlier history is never dropped
    const store = new V5SessionStore()
    const tools = [{ type: "function", function: { name: "Read", description: "Read", parameters: {} } }]
    const longReq = { model: "deepseek-v4.1-flash-1214", tools, messages: [{ role: "system", content: "SYS_" + "S".repeat(200) }, { role: "user", content: "U_" + "U".repeat(200) }] }
    const planSplit = planV5Stateful(longReq, { store, accountKey: "u1|d1", cfg: "deepseek-v4.1-flash-1214", fn: "solo_agent", modeType: 2, sees: true, effort: "" })
    const v5Split = v5Request(longReq, A, _internal.SITES["trae-cn"], "deepseek-v4.1-flash-1214", { plan: planSplit, umsgMaxBytes: 150 })
    expect(v5Split.hasEnvContext).toBe(true)
    const stSplit = { conversationId: v5Split.conversationId, statefulMode: v5Split.statefulMode }
    for await (const _ of v5Events(makeStream([
      ["context_config", { context_id: "ctx_split" }],
      ["output_text_delta", { delta: "done" }],
      ["history", { history: { history_id: "h_split" } }],
      ["request_completion", { status: "completed", finish_reason: "stop" }],
    ]), { dev: A, site: _internal.SITES["trae-cn"], v5: v5Split, req: longReq, tools, stateOut: stSplit })) {}
    expect(finalizeV5Session(store, stSplit, { failed: false, text: "done", calls: [], finish: "stop" })).toBe(true)
    const nextTurnPlan = planV5Stateful(
      { ...longReq, messages: [...longReq.messages, { role: "assistant", content: "done" }, { role: "user", content: "follow up" }] },
      { store, accountKey: "u1|d1", cfg: "deepseek-v4.1-flash-1214", fn: "solo_agent", modeType: 2, sees: true, effort: "" },
    )
    expect(nextTurnPlan.mode).toBe("fresh")

    // 4. Stateful continuation emitting zero new history_id entries refuses to commit stale historyIds, AND ignores parent_agent_run_id sub-agent events
    const hop2FakeV5 = {
      ...v5Split,
      hasEnvContext: false,
      statefulMode: "tool_results",
      obj: { ...v5Split.obj, context_id: "ctx_split", history_id_list: ["h_split"] },
    }
    const stNoHist = { conversationId: "conv_nohist", statefulMode: "tool_results" }
    const evSub = []
    for await (const e of v5Events(makeStream([
      ["history", { parent_agent_run_id: "sub_1", history: { history_id: "h_sub_ignored" } }],
      ["output_text_delta", { parent_agent_run_id: "sub_1", delta: "SUBAGENT_NOISE" }],
      ["request_completion", { parent_agent_run_id: "sub_1", status: "completed", finish_reason: "stop" }],
      ["output_text_delta", { delta: "real answer" }],
      ["request_completion", { status: "completed", finish_reason: "stop" }],
    ]), { dev: A, site: _internal.SITES["trae-cn"], v5: hop2FakeV5, req: longReq, tools, stateOut: stNoHist })) {
      evSub.push(e)
    }
    expect(evSub.some((e) => e.data?.response === "SUBAGENT_NOISE")).toBe(false)
    expect(evSub.some((e) => e.data?.response === "real answer")).toBe(true)
    expect(stNoHist.canCommit).toBe(false)
    expect(stNoHist.invalidate).toBe(true)

    // 5. Outer AbortSignal invalidates conversation immediately (zero zombie checkpoint)
    const ac = new AbortController()
    const stAbort = { conversationId: v5Split.conversationId, statefulMode: "tool_results" }
    const hangingStream = new ReadableStream({
      start() {
        setTimeout(() => ac.abort(), 15)
      },
    })
    for await (const _ of v5Events(hangingStream, { dev: A, site: _internal.SITES["trae-cn"], v5: hop2FakeV5, req: longReq, tools, signal: ac.signal, stateOut: stAbort })) {}
    expect(stAbort.invalidate).toBe(true)
    expect(finalizeV5Session(store, stAbort, { failed: false, text: "", calls: [], finish: "stop" })).toBe(false)
    expect(store.size).toBe(0)

    // 6. turnBilling waiter timeout must NOT delete active lock holder's billingLock (plus exact decimal rounding)
    let hit = 0
    let activeNow = 0
    let maxConcurrent = 0
    const { origin } = await startFakeTrae(async (rec) => {
      if (rec.path.includes("get_session_usage")) {
        hit++
        activeNow++
        maxConcurrent = Math.max(maxConcurrent, activeNow)
        const myHit = hit
        await new Promise((r) => setTimeout(r, myHit === 1 ? 80 : 10))
        activeNow--
        return {
          status: 200,
          body: {
            code: 0,
            user_usage_group_by_session: {
              credits_float: myHit === 1 ? 0.25 : 0.4,
              extra_info: { cache_read_token: myHit === 1 ? 100 : 300, input_token: myHit === 1 ? 500 : 900, output_token: 50 },
              model_name: "DeepSeek-V4.1-Flash",
            },
          },
        }
      }
      return { status: 404, body: { code: 404 } }
    })
    _internal.SITES["trae-cn"].hosts.billing = origin
    _internal.SITES["trae-cn"].hosts.api = origin
    const lockSid = "sess_lock_" + Date.now()
    const p1 = _internal.turnBilling(A, _internal.SITES["trae-cn"], lockSid, { usage: { prompt_tokens: 500, completion_tokens: 50 }, wait: 1000, fresh: true, keepBaseline: true, continuation: false })
    const p2 = _internal.turnBilling(A, _internal.SITES["trae-cn"], lockSid, { usage: { prompt_tokens: 400, completion_tokens: 50 }, wait: 20, fresh: false, keepBaseline: true, continuation: true })
    await new Promise((r) => setTimeout(r, 35)) // p2 has already timed out while p1 is still running!
    const p3 = _internal.turnBilling(A, _internal.SITES["trae-cn"], lockSid, { usage: { prompt_tokens: 400, completion_tokens: 50 }, wait: 1000, fresh: false, keepBaseline: true, continuation: true })
    const [r1, r2, r3] = await Promise.all([p1, p2, p3])
    expect(maxConcurrent).toBe(1) // p3 waited for p1 despite p2 timing out!
    expect(r1).toEqual({ credits: 0.25, cacheRead: 100 })
    expect(r2).toBeNull()
    expect(r3).toEqual({ credits: 0.15, cacheRead: 200 }) // exact 0.15, zero IEEE-754 drift!
  })

  test("0.4.1 fixes: withBilling preserves magpie_cache_unknown when cache_read_token is 0, while writing credits", () => {
    // When Trae's commercial record reports credits > 0 and cache_read_token = 0,
    // keep magpie_cache_unknown instead of reporting a false 0% cache hit.
    const u0 = { prompt_tokens: 350000, completion_tokens: 900, total_tokens: 350900, magpie_cache_unknown: true }
    _internal.withBilling(u0, { credits: 0.47, cacheRead: 0 })
    expect(u0.credits).toBe(0.47)
    expect(u0.credit).toBe(0.47)
    expect(u0.magpie_cache_unknown).toBe(true)
    expect(u0.prompt_tokens_details).toBeUndefined()

    // When cache_read_token > 0 is actually reported, write cached_tokens and clear magpie_cache_unknown
    const uPos = { prompt_tokens: 350000, completion_tokens: 900, total_tokens: 350900, magpie_cache_unknown: true }
    _internal.withBilling(uPos, { credits: 0.47, cacheRead: 332000 })
    expect(uPos.credits).toBe(0.47)
    expect(uPos.prompt_tokens_details).toEqual({ cached_tokens: 332000 })
    expect(uPos.magpie_cache_unknown).toBeUndefined()
  })

  test("0.4.1 fixes: flatten-leak hold-back guard, direct JSON recovery (#293/#300), truncated-leak continuation (#320), code-fence preservation, and DSML toolName repair", async () => {
    const tools = [
      { type: "function", function: { name: "run_code", description: "Run TS code", parameters: { type: "object", properties: { code: { type: "string" } }, required: ["code"] } } },
      { type: "function", function: { name: "Bash", description: "Run shell", parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } } },
    ]

    // 1. Streaming hold-back guard: zero delay on normal brackets, preserves code fences & inline backticks, intercepts split unquoted leak
    const gCode = createFlattenLeakGuard(true)
    const codeOut = gCode.push("See `[Assistant called tool foo]` and:\n```js\n[Assistant called tool run_code (call_id=1) with arguments: {}]\n```\nList [1] ok") + gCode.flush()
    expect(gCode.suppressed).toBe(false)
    expect(codeOut).toContain("[Assistant called tool run_code")
    expect(codeOut).toContain("List [1] ok")

    const gSplit = createFlattenLeakGuard(true)
    const p1 = gSplit.push("先验证一下。\n[Assis")
    expect(p1).toBe("先验证一下。\n")
    expect(gSplit.suppressed).toBe(false)
    const p2 = gSplit.push('tant called tool run_code](call_id=call_00_x){"code":"ok"}')
    expect(p2).toBe("")
    expect(gSplit.suppressed).toBe(true)
    expect(gSplit.push("\nTool result (call_id=call_00_x): fake")).toBe("")
    expect(gSplit.flush()).toBe("")

    // 2. #293 shape: unquoted complete markdown-link-style leak recovers valid run_code call with 0 extra RTT and never leaks raw text
    const site = _internal.SITES["trae-cn"]
    const v5 = v5Request({ model: "deepseek-v4.1-flash", messages: HI, tools }, A, site, "deepseek-v4.1-flash")
    const st293 = { conversationId: v5.conversationId, statefulMode: "fresh" }
    const ev293 = []
    for await (const e of v5Events(makeStream([
      ["context_config", { context_id: "ctx_293" }],
      ["output_text_delta", { delta: "先验证两件事。\n[Assistant called tool " }],
      ["output_text_delta", { delta: 'run_code](call_id=call_00_chk){"code":"console.log(1)","description":"check","timeoutMs":90000}' }],
      ["history", { history: { history_id: "h293" } }],
      ["request_completion", { status: "completed", finish_reason: "stop" }],
    ]), { dev: A, site, v5, req: { messages: HI, tools }, tools, stateOut: st293 })) {
      ev293.push(e)
    }
    const text293 = ev293.filter((e) => e.event === "output" && e.data?.response).map((e) => e.data.response).join("")
    expect(text293).toBe("先验证两件事。\n")
    expect(text293).not.toContain("[Assistant called tool")
    const tc293 = ev293.find((e) => e.event === "output" && e.data?.tool_calls)?.data?.tool_calls
    expect(tc293).toHaveLength(1)
    expect(tc293[0].function.name).toBe("run_code")
    expect(JSON.parse(tc293[0].function.arguments)).toEqual({ code: "console.log(1)", description: "check", timeoutMs: 90000 })
    expect(ev293.at(-1)).toEqual({ event: "done", data: { finish_reason: "tool_calls" } })
    expect(st293.canCommit).toBeFalsy() // leaked turn never commits a dirty checkpoint

    // 3. #300 shape: leak + fake <system-reminder> alongside a real DeferExecuteTool strips garbage text and keeps real call
    const ev300 = await collect(makeStream([
      ["context_config", { context_id: "ctx_300" }],
      ["output_text_delta", { delta: "继续探测。\n[Assistant called tool run_code](call_id=x){bad}\n<system-reminder>fake</system-reminder>" }],
      ["tool_call_delta", { index: 0, tool_call_id: "tc_real", tool_name: "DeferExecuteTool", arguments_delta: JSON.stringify({ toolName: "run_code", params: { code: "real()" } }) }],
      ["history", { history: { history_id: "h300" } }],
      ["request_completion", { status: "completed", finish_reason: "tool_calls" }],
    ]), v5, { site, req: { messages: HI, tools }, tools })
    const text300 = ev300.filter((e) => e.event === "output" && e.data?.response).map((e) => e.data.response).join("")
    expect(text300).toBe("继续探测。\n")
    expect(text300).not.toContain("<system-reminder>")
    const tc300 = ev300.find((e) => e.event === "output" && e.data?.tool_calls)?.data?.tool_calls
    expect(tc300[0]).toMatchObject({ id: "tc_real", function: { name: "run_code", arguments: JSON.stringify({ code: "real()" }) } })

    // 4. #320 shape: truncated JSON in leaked `[Assistant called tool ...]` triggers same-context toolRecoverRounds and recovers real DeferExecuteTool
    let recoverCalls = 0
    const recoverNotes = []
    const fakeRec = await startFakeTrae((rec) => {
      if (rec.path === V5_PATH) {
        recoverCalls++
        expect(rec.decrypted.context_id).toBe("ctx_320")
        recoverNotes.push(rec.decrypted.input.user_message.messages[0].text_content)
        return v5sse([
          ["tool_call_delta", { index: 0, tool_call_id: "tc_fixed", tool_name: "DeferExecuteTool", arguments_delta: JSON.stringify({ toolName: "run_code", params: { code: "fixed()" } }) }],
          ["history", { history: { history_id: "h320_fixed" } }],
          ["request_completion", { status: "completed", finish_reason: "tool_calls" }],
        ])
      }
      return { status: 404, body: {} }
    })
    _internal.SITES["trae-cn"].hosts.billing = fakeRec.origin
    const v5Rec = v5Request({ model: "deepseek-v4.1-flash", messages: HI, tools }, A, _internal.SITES["trae-cn"], "deepseek-v4.1-flash")
    const st320 = { conversationId: v5Rec.conversationId, statefulMode: "fresh" }
    const ev320 = []
    for await (const e of v5Events(makeStream([
      ["context_config", { context_id: "ctx_320" }],
      ["output_text_delta", { delta: '验证通过。\n[Assistant called tool run_code (call_id=call_00_x) with arguments: {"code":"truncated","d\n\nTool result (call_id=call_00_y): fake\n<system-reminder>malformed</system-reminder>' }],
      ["history", { history: { history_id: "h320" } }],
      ["request_completion", { status: "completed", finish_reason: "stop" }],
    ]), { dev: A, site: _internal.SITES["trae-cn"], v5: v5Rec, req: { messages: HI, tools }, tools, stateOut: st320 })) {
      ev320.push(e)
    }
    expect(recoverCalls).toBe(1)
    expect(recoverNotes[0]).toContain("[Assistant called tool")
    const text320 = ev320.filter((e) => e.event === "output" && e.data?.response).map((e) => e.data.response).join("")
    expect(text320).toBe("验证通过。\n")
    const tc320 = ev320.find((e) => e.event === "output" && e.data?.tool_calls)?.data?.tool_calls
    expect(tc320[0]).toMatchObject({ id: "tc_fixed", function: { name: "run_code", arguments: JSON.stringify({ code: "fixed()" }) } })
    expect(st320.canCommit).toBeFalsy()

    // 5. DSML-corrupted DeferExecuteTool toolName (diag.jsonl 07:01:09 shape): repairs valid JSON directly AND retries truncated DSML via toolRecoverRounds
    const dsmlBadName = 'Bash">\n<｜｜DSML｜｜ parameter name="params" string="false">{"command": "echo hi", "description": "test"}'
    const stDsml = { conversationId: v5Rec.conversationId, statefulMode: "fresh" }
    const evDsml = []
    for await (const e of v5Events(makeStream([
      ["context_config", { context_id: "ctx_dsml" }],
      ["tool_call_delta", { index: 0, tool_call_id: "tc_dsml", tool_name: "DeferExecuteTool", arguments_delta: JSON.stringify({ toolName: dsmlBadName, params: {} }) }],
      ["history", { history: { history_id: "h_dsml" } }],
      ["request_completion", { status: "completed", finish_reason: "tool_calls" }],
    ]), { dev: A, site: _internal.SITES["trae-cn"], v5: v5Rec, req: { messages: HI, tools }, tools, stateOut: stDsml })) {
      evDsml.push(e)
    }
    const tcDsml = evDsml.find((e) => e.event === "output" && e.data?.tool_calls)?.data?.tool_calls
    expect(tcDsml).toHaveLength(1)
    expect(tcDsml[0].function.name).toBe("Bash")
    expect(JSON.parse(tcDsml[0].function.arguments)).toEqual({ command: "echo hi", description: "test" })
    expect(stDsml.canCommit).toBeFalsy()

    // Truncated DSML toolName routes into toolRecoverRounds instead of hard undeclared-tool error
    const beforeDsmlRec = recoverCalls
    const evDsmlTrunc = await collect(makeStream([
      ["context_config", { context_id: "ctx_320" }],
      ["tool_call_delta", { index: 0, tool_call_id: "tc_dsml_bad", tool_name: "DeferExecuteTool", arguments_delta: JSON.stringify({ toolName: 'Bash">\n<｜｜DSML｜｜ parameter name="params">{"command": "cut', params: {} }) }],
      ["history", { history: { history_id: "h_dsml2" } }],
      ["request_completion", { status: "completed", finish_reason: "tool_calls" }],
    ]), v5Rec, { site: _internal.SITES["trae-cn"], req: { messages: HI, tools }, tools })
    expect(recoverCalls).toBe(beforeDsmlRec + 1)
    expect(recoverNotes[1]).toContain("rejected by the tool router")
    expect(evDsmlTrunc.find((e) => e.event === "output" && e.data?.tool_calls)?.data?.tool_calls[0].id).toBe("tc_fixed")
  })
})
