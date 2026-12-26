# opencode-trae-auth-own

**Trae CN / Trae Global provider plugin for [Magpie](https://github.com/yetone/magpie) and OpenCode** — a self-maintained fork of [`@magpie-community/opencode-trae-auth`](https://github.com/magpie-community/plugins/tree/main/packages/trae) 0.2.97 with fixes for the issues that broke Trae CN after 2026-12-26.

> Unofficial fork, MIT licensed, not reviewed by magpie's maintainers. Trae CN's server checks change often; expect to update.

## What's fixed compared to upstream 0.2.97

| Problem | Symptom | Fix in this fork |
|---|---|---|
| `create_agent_task` gate on tool list | `403 4011 access_rejected [U002]` on every task | `available_tool_list` padded with unique placeholder slots to 16, while placeholder-name tool calls are filtered out of responses so they never reach the client |
| `user_input` ~1 MiB JSON gate | prompts > 512 KiB hit 4011 (the real ceiling is 1,048,576 bytes on `user_input` JSON, not the model window) | full prompt stays in `render_context.variables` (which the model reads, tested to 4 MB); `user_input` carries a head+tail, UTF-8-safe excerpt sized to stay under 950 KB |
| Huge requests / overflow | long context requests killed accounts for 30 min | local preflight returns OpenAI `400 context_length_exceeded` above 3.8 MB prompt bytes (trae-cn only), so Magpie treats it as overflow and fails over to another group member without resting the account |
| Agent-v3 client identity | 4011 without client headers | `X-Helios` / `X-Medusa` / `X-Neptune` etc. client-shaped headers, client version 3.4.44 |
| Empty / cut turns | empty turns retried poorly, `turn_cut_early` treated as account refusal | retries up to 2 times when nothing was emitted yet; never mistaken for an account refusal |
| Robustness | unbounded SSE / HTTP enterprise endpoint | 4 MB SSE line cap; enterprise direct endpoint limited to https (or loopback http) |

Full detail, audit notes and known deferred items: [`CHANGELOG-own.md`](CHANGELOG-own.md) · exact diff against 0.2.97: [`patches.diff`](patches.diff) · upstream docs: [`UPSTREAM-README.md`](UPSTREAM-README.md).

## Install

Requires a recent Magpie (tested on 0.1.7771).

```sh
# from npm (once published)
magpie plugin add opencode-trae-auth-own

# or straight from GitHub
magpie plugin add github:mojingjing-git/opencode-trae-auth-own

# or from a local folder
magpie plugin add /path/to/opencode-trae-auth-own
```

If the community package is installed, remove or disable it first — both provide the same provider ids (`trae-cn`, `trae-global`):

```sh
magpie plugin rm @magpie-community/opencode-trae-auth@latest
magpie plugin add opencode-trae-auth-own
```

Existing sign-ins in `~/.config/magpie/plugin-auth.json` (keys `trae-cn` / `trae-global`) are reused as-is; no need to log in again. Keep `magpie plugin autoupdate` in mind for npm installs: this fork has no maintainer auto-sync with upstream.

Then in Magpie's provider settings for **Trae CN**, tick the models you want (e.g. `deepseek-v4.1-flash-1214-max`) and use `trae-cn/<model>` or include it in a routing group.

## Notes

- Trae CN's `create_agent_task` task request carries the prompt in `render_context.variables` (full text) and a clipped copy in `user_input`; this relies on observed behaviour (2026-12-27) and may change when Trae updates its client.
- This fork contains protocol compatibility patches (client-shaped `X-Helios`/`X-Medusa` headers and the `user_input` size workaround). Some maintainers consider those signature-forgery territory — see upstream issue #2998. Use at your own discretion and according to your Trae account's terms.
- Not affiliated with ByteDance / Trae or magpie's maintainers.

## Credits & license

MIT. Based on [`magpie-community/plugins` `packages/trae`](https://github.com/magpie-community/plugins) (MIT, © 2026 magpie-community contributors), which itself ports parts of [`shuishuipingan/trae2api-hub`](https://github.com/shuishuipingan/trae2api-hub) (MIT). See [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) and [`LICENSE`](LICENSE).

---

## 中文说明

**Magpie / OpenCode 的 Trae CN（以及 Trae Global）供应商插件**，基于社区版 `@magpie-community/opencode-trae-auth@0.2.97` 的自维护版本，修好了 2026-12-26 之后 Trae CN 不可用的问题：

- `create_agent_task` 的 `available_tool_list` 过短就 4011 → 自动补足到 16 个占位槽，并在响应侧过滤占位工具名（避免把不存在的工具调用回放给 Codex）。
- `user_input` JSON 约 1 MiB 就 4011 → 完整 prompt 保留在模型实际读取的 `render_context.variables`，`user_input` 仅放头尾截断副本（UTF-8 安全，序列化后 ≤ 950 KB），长上下文可用，不再被压成 512 KiB。
- 超长请求（> 3.8 MB 提示词）本地直接返回 OpenAI `400 context_length_exceeded`，让 Magpie 按 overflow 切到同组其他供应商，不再把 trae-cn 账号按 4011 冷却 30 分钟。
- 补全 `X-Helios` / `X-Medusa` 等客户端头，修复空回合/断流重试，SSE 缓冲上限等健壮性问题。

**安装**：先移除社区版（`magpie plugin rm @magpie-community/opencode-trae-auth@latest`），再 `magpie plugin add github:mojingjing-git/opencode-trae-auth-own`（npm 发布后也可 `magpie plugin add opencode-trae-auth-own`）。已有登录态直接沿用，无需重新登录；之后重启 Magpie 生效。

**注意**：这是非官方自维护版本，magpie 不审阅；其中的客户端头填充与 `user_input` 截断属于协议兼容变通，可能随 Trae 客户端更新失效，是否使用请自行判断并遵守 Trae 的使用条款。详细改动见 [`CHANGELOG-own.md`](CHANGELOG-own.md) 与 [`patches.diff`](patches.diff)。
