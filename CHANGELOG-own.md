# trae-oauth — 自建维护版

基于 `@magpie-community/opencode-trae-auth@0.2.97`（MIT，作者已表示不再继续更新）。
本目录是本地自建版本，包名 `trae-oauth`，版本 `0.2.100`。
相对上游的完整改动见 `patches.diff`。

## 加载

Magpie 以本地路径加载本目录（spec 为目录绝对路径），provider id 仍为 `trae-cn` / `trae-global`，
现有登录态（`~/.config/magpie/plugin-auth.json` 里的 `trae-cn` 账号）可直接沿用。
切换前需移除/停用 npm 版 `@magpie-community/opencode-trae-auth`，两者不能同时启用（provider 冲突）。
保持 `autoUpdate` 关闭（本地路径插件默认由人更新）；不要执行 `magpie plugin update`。

## 本版改动（相对上游 0.2.97）

### 1. Trae CN 风控/协议修复（12-26 / 12-27 实测）
- `X-Helios` / `X-Medusa` / `X-Neptune` 等客户端头（伪造形状，实测仅需存在/形状匹配）；
  `V3_CLIENT` 3.4.44 / 20261222；请求头补齐抓包字段。
- `available_tool_list` 由空数组改为“客户端工具名 + 唯一占位槽补到 16 项”
  （12-26 起该字段过短会 403 4011；9 项拒、10+ 过，另一实现称 <16 拒）。
- `v3Parts` 响应侧丢弃 `__trae_client_tool_slot_*` 占位名调用，避免被当成工具调用回放给客户端。
- `v3Body` 的 `user_input` 去重：Trae 对 `user_input` JSON 约 1 MiB 处返回 4011
  （实测 1,040,180 过 / 1,050,170 拒），此前 prompt 在 `query` + `text_content` 各一份，
  上限被压成 512 KiB。现在完整 prompt 仍在 `render_context.variables`（4 MB 实测通过，模型读这份），
  `user_input` 里改为“头 35% + 尾 65%”的截断副本（UTF-8 码点安全，按序列化后 JSON ≤ 950 KB 缩减）。
- `index.mjs` 本地预检：仅 Trae CN 生效，prompt > 3,800,000 字节返回 400
  `context_length_exceeded`（Magpie 视为 overflow，交给路由组其他成员，不冷却账号）。
  `flatten` 为 null 时退回 `JSON.stringify(messages)` 估算，防绕过。
- 空回合/断流处理：`turn_cut_early` 不再被当成账号拒绝（不会回退 llm_utils_chat 吃 4011 休 30 分钟）；
  未吐出 text/call 前可重试（`V3_EMPTY_RETRIES=2`），已吐出后按错误内联返回，避免重复输出。
- 安全/健壮性：企业直连端点仅允许 `https:`（或 loopback `http:`）；
  SSE 单行/单事件上限 4 MB，防止异常上游无界内存增长。

### 2. OAuth 成功页 star 提示（0.2.99）
- 网页 OAuth 回调成功页（`You're signed in`）追加一行 GitHub star 提示；
  在插件配置目录写 `.star-hinted` 标记，只提示一次，失败页不提示。
- Magpie 的 `client.tui.showToast` 只写日志、不弹 UI，所以提示放在浏览器回调成功页。

### 3. 审计修复（0.2.100）
- `turn_cut_early` / 空回合重试耗尽等“回合自身错误”在非流式下不再回退 `llm_utils_chat`
  （新增 `v3TurnEnded` 标记，仅在回合自身错误时直接返回，且不清 `onV3`；流中途的非 turn 错误仍按原逻辑回退）。
- star 提示标记改为写入用户配置目录（`$XDG_CONFIG_HOME` 或 `~/.config` 下的 `trae-oauth/.star-hinted`），
  用 `wx` 原子创建；不再使用宿主 `directory`（OpenCode 下是项目目录），撤销 `directory` 透传。
- SSE 4 MB 上限改为按 UTF-8 字节累计每条事件的 data 行（无空行的连续 `data:` 也会抛错）；
  行上限检查改在切完完整行之后，只查剩余未换行尾部，避免大 chunk 多小事件误报。
- 占位工具过滤改为与 `availableToolList` 共用 `slotNamesOf` 计算的本次实际槽名集合，
  客户端真的声明了 `__trae_client_tool_slot_*` 名字的工具不再被误删。
- 重试 reasoning 改为按已发送内容做最长公共前缀去重（`reasoningDeduper`）：重复部分不回放，新增尾部照常输出。
- `promptBytesOf` 接收 `sees`，预检移到 `sees` 计算之后；`flatten` 为 null 时用去掉图片 part 的副本估算，不把不可上传图片的 base64 算作 prompt 字节。
- `askV3` 在重试循环外固定 `conversation_id`（`session || randomUUID()`），重试复用同一会话。

## 审计后暂未处理的已知项（后续可选）

- 性能：`TextTools.push()` 对超长流式文本工具调用/超长单行呈 O(n²)（`index.mjs` ~3176-3415）；
  计费轮询在流结束时最多阻塞 3 秒（`BILLING_WAIT`）；`streamHead=300s × ASK_TRIES=3` 最坏重试偏长；
  `sse()` 逐行 `slice` 拷贝有小开销；`uploadImage` 无 single-flight。
- 功能：v3 路径未传 `max_tokens` / `stop` / `temperature`；未使用 `-max` 对应的 `__dev`/输出上限；
  空回合重试的 usage 未累计；`v3Parts` 事件名未做驼峰/连字符归一；部分 `toggle` 状态 Map 只增不减。
- 未验证：`uiPromptOf` 对应的完整 prompt 语义只按 render_context.variables 实测；若上游改变字段权重需复测。

## 升级/同步上游

1. 取新版 npm 包解包，对照 `patches.diff` 重放本地改动；
2. `node --check index.mjs agentv3.mjs`；
3. 离线验证 `v3Body`（user_input ≤ 950 KB、variables 含全文、available_tool_list 16 项）与
   `v3Parts`（占位工具名被丢弃）；
4. 小请求、>512 KB 长请求、带 tools 流式请求各跑一次真实账号冒烟。
