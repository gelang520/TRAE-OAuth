# trae-oauth 架构与维护说明（0.4.1）

包名 `trae-oauth`，版本 `0.4.1`，MIT 协议。

## 本地修复记录（2026-12-30）

- fix3（agentv3.mjs，2026-12-30，实测通过）：通过 Frida hook Trae CN NativeExtensionService 的 masticate 加密函数（harness.dll+0xE9653B0）确认抓到的 key 与插件 BASE_KEY 完全一致（6195f24c…b955），4011 与密钥无关。根因是 agent-v3 请求形状与官方 Trae CN 3.4.46（code 20261224）不一致：V3_CLIENT 升级为 { version: "3.4.46", code: "20261224" }；v3Headers() 重写为对齐官方 45 个请求头（移除 X-Helios / X-Medusa / X-Neptune / X-Cloudide-Token / X-Uid / X-Plugin-Channel / X-Ss-Dp / Request-Traffic-Type / X-Tt-Trace-Id；X-Device-Brand 不再 encodeURIComponent；X-OS-Version 改为 Windows 10 IoT Enterprise LTSC 2021；Accept 改为 */*；补齐 x-lgw-req-sdk-type / x-net-sdk-domain-dispatch / x-ttnet-bypass-decompression / x-ttnet-bypass-cookie / package-type / app-version / x-app-version-code / x-ide-version-code / x-requested-at-ms / sec-fetch-*）；seal() 新增 atMs = at*1000 + randomInt(0,900) 并随 X-Requested-At-Ms 下发。上线后 deepseek-v4.1-flash-1214-max（7.5s）、glm-5.3-max（4.2s）、DeepSeek-V4-Pro-Official-max（6.6s）、kimi-k3.2-flash-max（3.3s）全部 HTTP 200 返回正常，12 分钟日志内 4011/access_rejected 计数为 0。
- fix1（`trae-oauth-0.4.1-fix1.tgz`）：`oldShape` 改为只把 15 位 deviceId 视为旧形状、64 位 hex machineId 视为新形状，修复 38 个 trae-cn 账号中 `(32,32)/(16,64)/(16,36)/(15,64)` 四种形状全部判不出、4011 后从不切 `chatDevice` 的问题。
- fix2（`trae-oauth-0.4.1-fix2.tgz`）：`shouldFallbackV3` 去掉第三个分支的 `accessRejected` 正则门槛，v5 返回 4011 的两种措辞（`access_rejected [U002]` 与 `We're sorry, your requests have exceeded the rate limit...`）都会回退 agent-v3；此前 23:44-23:48 那批 429 正是第二种措辞未命中正则、插件直接抛 `refusedApp` 造成。

## 加载方式

Magpie 以本地目录路径或 GitHub 仓库加载本插件，provider id 为 `trae-cn` 与 `trae-global`，沿用 `~/.config/magpie/plugin-auth.json` 中的现有账号。安装本插件前需移除 npm 版 `@magpie-community/opencode-trae-auth`，避免 provider 冲突。

## 模块分工

- `v5session.mjs`：有状态 V5 会话规范化哈希与检查点缓存模块（零网络依赖）。
  - `canonicalMsg` / `hashMessages` / `extendPrefixHash`：按换行归一化、保留代码缩进、忽略 `reasoning_content`/思考块并涵盖文本/图片 SHA-256 与规范化 `tool_calls` 参数；`isSystemReminderUserMsg` 严格匹配平衡 `<system-reminder>` 块；`toolsSignature` 覆盖 `tool_choice` 与完整工具 schema。
  - `V5SessionStore`：按 `${bucket}|${postPrefixHash}` 索引不可变检查点（LRU 上限 1024，2 小时活跃 TTL），支持并行子代理隔离、原生 `history_id_list` 回滚以及按 `conversationId` 批量作废。
- `v5bridge.mjs` + `v5template.json`：Trae CN 个人账号主通道（`POST https://api5-normal.mchost.guru/api/agent/v5/generate`）。
  - `planV5Stateful` + `v5Request`：三模式混合引擎（`tool_results` 同回合增量续传 / `user_followup` 跨回合复用 `history_id_list` 与新 `user_message_id` / `fresh` 全量重建）；`tool_results` 支持并行多工具、≤1 MB `ToolResult.images` 内联传图与尾部 `<system-reminder>` 折叠；`fresh` 路径经 `prepareV5Messages` 回传受 `TRAE_V5_REASONING_MAX_CHARS`（默认 48,000 字符）限制的当前活跃回合思考。
  - `v5Events` + `finalizeV5Session`：入口从 `v5.obj` 预置 `ctxState`/`seenHistIds`；仅在 `openai()` 经 `parts()`/`ending()` 最终化且无直调恢复、无孤立工具调用时提交检查点，并在发送 `finish_reason` 之前完成落盘。
  - AES-256-GCM 加密封装，版本头 `3.4.44 / 20261222`，`/api/agent/v5/generate` 不发送 `X-Helios` / `X-Medusa` / `X-Neptune`（带图回合的图片上传沿用 `agentv3.mjs:uploadImage`）。
  - 默认 `mode_type = 2`，`variables.input` 与 `variables.raw_input` 置空，`current_time` 锚定北京时间当日 `00:00:00` 保证 KV-Cache 前缀稳定。
  - 提示词 ≤ `1,450,000` UTF-8 字节直接走 `user_message.messages[0].text_content`；超过 `1,450,000` 字节时经 `splitV5Prompt` 自动将历史前缀分流到 `variables.environment_context`、当前最新轮（含本轮图片）留在 `user_message`，总上限 `3,800,000` 字节（实测覆盖中英文 ~650K+ tokens）。
  - 默认 `TRAE_V5_OVERFLOW=error`：超 `3,800,000` 字节或服务端返回 `4026`/`4044` 时返 `400 context_length_exceeded`；设为 `clip` 时按 UTF-8 字节与可选 token 预算裁剪。
  - 统一 `postContinuation` 管理 `ToolSearch`、被路由拦截/损坏工具调用的同上下文续传恢复（最多 2 轮）与只思考无正文续问（最多 3 轮），具备 `STALL_MS` 响应头与流空闲超时、abort 透传与 `200 application/json` 错误识别。
  - `parseV5History` 解析当轮新增 `event: history`，当模型直接调用客户端已声明工具被 Trae V5 路由静默拦截（无 `tool_call_delta`、仅 `history` 写入拒绝记录）时零往返直接恢复原工具调用，并在 `DeferExecuteTool` 增量分片损坏时回退读取服务端组装参数；`createFlattenLeakGuard` / `parseLeakedFlattenCall` 流式拦截正文未加引号的 `[Assistant called tool ...]` 伪调用泄露（保留 Markdown 代码块与行内反引号内容），完整 JSON 直接零往返恢复、截断泄露转入同上下文纠偏；`unwrapV5Call` 修复残缺 DSML `toolName`（无法解析时自动走纠偏续跑）；杜绝将 `finish_reason: "tool_calls"` 静默降级为 `"stop"`，异常空转与文本-输出 token 缺口均记录至 `~/.config/trae-oauth/diag.jsonl`。
  - 内置 4 MB UTF-8 字节 SSE 保护、非阻塞流取消、嵌套参数深合并（保留短重复增量）、带 16 字符确认缓冲的 `v5ReasoningDeduper`、`Task` 子代理映射与 `trae_task_unavailable` 拦截、以及同轮图片 SHA-256 去重上传。
  - `v5ImageReadTools` / `v5VisionHint` 在 `sees === true` 且客户端声明内置本地读图工具（如支持图片的 `Read`/`read_file` 或 `view_image`，自动排除 `mcp__*` 外部工具与纯文本读取工具）时，于系统前缀附带一行固定能力提示，弥补 V5 延迟加载隐藏工具说明的问题，保持跨轮 KV-Cache 前缀稳定（可通过 `TRAE_V5_VISION_HINT=0` 关闭）。
- `index.mjs`：插件入口、OAuth 认证与刷新、模型目录管理（含 `TRAE_CN_INTERNAL` 隐藏非对话条目过滤）、企业席位与 Trae Global 隔离路由。
  - 仅消费级 Trae CN 预设模型启用 V5；企业席位与企业内置模型保持原有控制台/直连路径（直连仅允许 `https:` 或本机回环）。
  - 维护按 `(cfg, fn)` 分桶、1 小时 TTL、上限 256 项的 `v5Mode0` 降级缓存与 `v5FnMiss` 跳过缓存。
  - 服务端 `4026`/`4044` 经 `v5Status` 与 `failure()`/`openai()` 统一映射为 HTTP `400` + `code: "context_length_exceeded"`（优先级高于 `429` 限流判定）。
  - V5 回合按 `turn.user_message_id` 调用 `turnBilling`（同键异步串行 + `keepBaseline` + `continuation` 差分防护）回填真实 `credits` 与 `prompt_tokens_details.cached_tokens`，避免同回合多跳 `tool_results` 重复计费；`withBilling` 仅在 `cacheRead > 0` 时写入 `cached_tokens` 并清除 `magpie_cache_unknown`，当 Trae 账单返回 `cache_read_token: 0` 时保留 `magpie_cache_unknown: true`，避免误报 0% 缓存命中。
  - 开流前遇有状态会话失效（`5100013` / `4001` / `4026` / `4044` / `5900000` 等，排除鉴权/限流/超时/`trae_task_unavailable`/`v5_tool_call_lost`）优先作废会话并透明降级 `fresh` 重试，防止污染 `v5Mode0` 与 `v5FnMiss` 缓存。
  - OAuth 成功页在 `$XDG_CONFIG_HOME` / `~/.config/trae-oauth/.star-hinted` 写入一次性标记（`wx` 原子创建）。
- `agentv3.mjs`：保留加固版 agent-v3 任务通道（支持 `TRAE_TRANSPORT=v3` 强制切换或 V5 返回 404 时应急回退），支持 3.8 MB 提示词上限与 `Task` 子代理映射。
- `v5bridge.test.mjs`：核心协议、溢出、降级缓存、工具调用、企业隔离与结算回填单元测试（不打包进 npm `files`）。

## 校验命令

```sh
node --check v5session.mjs v5bridge.mjs agentv3.mjs index.mjs opencode.mjs opencode2.mjs
bun test v5bridge.test.mjs
```
