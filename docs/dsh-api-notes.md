# dsh 内部 API 与网络环境实测记录

> 实测日期：2026-11-25，环境：Windows，Node v22.22.2，dsh desktop 0.2.1-rc.5
> 本文记录实现过程中**实际验证过**的结论，供后续维护参考。

## 1. 会话文件与 fzstd 解压 ✅ 可用

- 会话文件位置：`~/.dsh/sessions/<工作区路径哈希>/session-<uuid>/session.v4.jsonl.zstd`
- 目录名有两种：`session-<uuid>` 和裸 `<uuid>`（如 `~/.dsh/im` 下的会话），读取时两种都要扫。
- fzstd 包位于 `~/.dsh/profiles/desktop/node_modules/fzstd`，**CJS 入口是 `lib/index.js`**（不是 index.js，也不是 esm/index.js 直接路径）。
- 解压一个 775981 字节的压缩文件 → 761 行 JSONL，事件结构：
  - 首行：`{type:'session', version, id, createdAt, cwd, isSeeded, delegationDepth, agentPreset}`
  - 后续：`{type, seq, time, data}`，如 `permission/preset`、`sandbox/mode`、`user/message`
- 用户消息内容在 `data.content[]`，形如 `{type:'text', text:'...'}`。

**重要**：dsh 每轮会注入系统消息，必须过滤，否则手机端会看到一长串 runtime context：
- `Current runtime context. ...`
- `Time sampled while preparing turn ...`
- `Browser time zone for this request: ...`

## 2. dsh 内部服务 API（来自 channel.js 实证）

| 能力 | 调用 |
|---|---|
| 会话列表 | `ctx.get('sessionController').list()` → `{items:[...]}`，item 含 `sessionId/projections.values.title/updatedAt/origin/parentSessionId` |
| 创建会话 | `sessionController.create({workspaceId?,cwd?})` → `{sessionId}` |
| 发消息 | `sessionController.prompt({sessionId, content:[{type:'text',text}], mode:'steer'|'queue', requestId}, signal)` |
| 取消 | `sessionController.cancel({sessionId})` |
| 工作区 | `ctx.get('workspaceRegistry').list()` → `[{id,path,title,sessionIds,updatedAt}]` |
| 归档 | `ctx.get('workspaceController').archiveSession({sessionId})` |
| 运行态 | `ctx.get('agents').get(sessionId)?.status === 'running'`，`.options.{provider,model}` |
| 历史快照 | `ctx.sessions.get(id).snapshotEvents()` 或 `ctx.get('sessionQuery').readSurface(id)` |
| 流式帧 | `ctx.on('agent/assistant-stream', ({agent,frame}), {global:true})`，`frame.chunk.type ∈ {reasoning-delta, text-delta, usage, end}` |
| 生命周期 | `ctx.on('session/event', (session,event))`，`event.type ∈ {step/start, assistant/message, turn/end, session/title}` |

channel.js 的常量参考：`FLUSH_MS=30`（文本合并）、`HEARTBEAT_MS=15000`、`timingSafeEqual` 定长比较。

## 3. 模型接口 ⚠️ 部分确认

- **清单读取**：✅ 已实现并实测。`cordis.patch.yml` 中 `llm-pi-ai → providers → nvidia → models`，每个模型以 `- defaultEffort: high` 开头，后跟 `id:`（含 `/`）与 `name:`。实测解析出 8 个模型（deepseek-v4.1-flash / kimi-k2.6 / kimi-k3 / glm-5.3 / glm-5.3-flash / kimi-k3.1-pro / minimax-m3.1-flash / step-5-preview）。
- **当前模型**：✅ `ctx.get('agentDefaultModel').currentSelection()` 返回如 `moonshotai/kimi-k3.1-pro`。
- **切换写接口**：⚠️ 未确认。压缩插件代码无法静态定位 setter 名。实现里尝试 `set/select/setModel/update/choose` 常见名，都不可用则返回 `via:'manual'` 提示用户在 dsh 本机切换。**待真实 dsh 运行时反射确认**。

## 4. E2E 加密互通 ✅ 全部通过

实测脚本 `.cache/test-e2e.mjs` / `.cache/test-gateway.mjs` 结果：

- **X25519 不可用**：Node 22 的 WebCrypto 不支持 `namedCurve:'X25519'`（浏览器支持），两端会不一致。
- **改用 ECDH P-256 + raw 公钥**：Node `createECDH('prime256v1')` 输出 65 字节 `04||X||Y`，与 WebCrypto `exportKey('jwk')` 手工拼出的 raw 公钥完全一致；HKDF-SHA256 派生密钥两端逐字节相同。✅
- **AES-GCM 关键差异**：WebCrypto 的 `decrypt()` **不接受单独的 `tag` 参数**，且 `data` 必须是 `ct || tag` 拼接（不含 iv）。Node 的 `createDecipheriv` 则相反——`setAuthTag()` + 纯 ct。**两端信封格式统一为 `{v,iv,ct,tag}`（各字段标准 base64），手机端解密前手动拼接 ct+tag**。✅
- 中文与 emoji（你好😀）双向无损。✅

## 5. 网络环境 ⚠️ Cloudflare Quick Tunnel 不可用

- 本机 WLAN：`10.18.90.133`，网关 `10.18.0.1` → CGNAT/大内网，无公网 IPv4。
- 公网出口：`124.160.39.42`（杭州联通），与本机地址不同；无公网 IPv6（只有 fe80::）。
- `cloudflared.exe` 下载成功（55MB），但 **`api.trycloudflare.com` 直连与代理均超时**（`http=000`），Quick Tunnel 注册失败。
- 结论：本机网络下 Cloudflare 免费隧道不可用。因此传输层做了多方案可插拔：
  - `auto` 顺序：`localhost-run`（SSH，国内通常可达）→ `cloudflare` → `ngrok`
  - `custom`：用户提供自己的公网地址
  - `none`：仅本机（测试用）
- 注意：这是**当前执行环境**的网络限制，不代表用户真实 PC 一定不可用；代码保留全部方案并自动降级。

## 6. 端到端通信闭环 ✅ 通过

`.cache/test-gateway.mjs` 用 mock dsh services 跑通完整链路：
配对（HTTP `/api/pair`）→ 派生相同会话密钥 → WS 连接 → E2E 加密请求 → `session.list` 返回会话与工作区 → `session.prompt` 收到 3 个流式帧（2×text.delta + usage）→ `model.list` 返回 8 个模型。
