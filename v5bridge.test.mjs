import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  isV5Overflow,
  mergeV5Args,
  mergeV5Value,
  parseV5HistArgs,
  parseV5History,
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
  for (const k of ["TRAE_TRANSPORT", "TRAE_V5_OVERFLOW", "TRAE_V5_MODE_TYPE", "TRAE_V5_VISION_HINT", "MAGPIE_TRAE_V5_MAX_BYTES", "MAGPIE_TRAE_V5_INPUT_TOKENS", "MAGPIE_TRAE_V5_STALL_MS"]) {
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
