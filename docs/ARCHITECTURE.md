# 架构说明

## 三端模型

```
┌─────────────────┐         ┌──────────────────┐         ┌─────────────────────────┐
│  手机浏览器      │  WSS    │   公网隧道        │   WS    │  PC dsh-remote-bridge   │
│  (Pages 静态页)  │◄───────►│ (localhost.run /  │◄───────►│  内嵌 Node HTTP/WS 网关  │
│                 │  密文   │  cloudflare / 自定)│  密文   │  + Cordis 插件          │
└─────────────────┘         └──────────────────┘         └───────────┬─────────────┘
                                                                      │ ctx.get / ctx.on
                                                                      ▼
                                                          ┌─────────────────────────┐
                                                          │  dsh desktop host        │
                                                          │  sessionController /     │
                                                          │  workspaceRegistry /     │
                                                          │  agent events            │
                                                          └─────────────────────────┘
```

**没有第三方应用服务器**。GitHub Pages 只托管静态 HTML；隧道只做 TCP/WS 透传；业务逻辑与 dsh 访问全在用户自己的 PC 上。

### 传输路径（三选一，自动选择）

| 路径 | 条件 | 数据通道 | 说明 |
|---|---|---|---|
| **局域网直连** | 手机与 PC 同一 WiFi，且已信任自签证书 | HTTPS + WS | 最快，走 `0.0.0.0:37892`，绕过隧道 |
| **WebRTC P2P** | 双方 UDP 出站可用（家用宽带/4G），已配对 | DataChannel (UDP) | 业务数据点对点，仅 SDP/ICE 信令走隧道一次；失败自动回退 |
| **公网隧道** | 以上都不可用 | WSS over localhost.run | 兜底，受免费隧道限速影响 |

三条路径承载的都是同一套 AES-256-GCM 加密信封 `{v,iv,ct,tag}`，网关统一经 `handleClientMessage` 解密后调用方法白名单，回包经 `sendToClient`（P2P 优先、WS 兜底）发回。P2P 不可用时不影响功能，只影响速度。

## 数据流

### 配对
1. 插件启动 → 生成一次性 6 位配对码（5 分钟 TTL）→ 拼出二维码 URL（含隧道地址 + 配对码 + PC 公钥）
2. 手机扫码 → WebCrypto 生成 ECDH P-256 密钥对 → `POST /api/pair {code, clientPublic, clientId}`
3. PC 校验配对码 → 用 PC 私钥 + 手机公钥做 ECDH → HKDF 派生 AES-256 会话密钥 → 返回 PC 公钥
4. 两端各自派生出相同会话密钥（实测逐字节一致）

### 请求 / 响应
所有 WS 帧都是信封 `{v:1, iv, ct, tag}`：
- 手机 seal → 隧道透传 → PC open → 白名单校验 → 调 dsh → seal 结果 → 回传 → 手机 open
- 请求用 `id` 关联：`{v:1, type:'req', id, method, params}` ↔ `{v:1, type:'res', id, ok, result}`

### 流式消息
- PC 订阅 `agent/assistant-stream` 与 `session/event`，按 `agent.session.id` 过滤
- 文本按 30ms 合并，发 `{v:1,type:'stream',id,frame:{kind:'text.delta',text}}`
- `turn/end` 时发 usage 帧与最终 res
- 手机把 delta 追加到最后一条 assistant 气泡，渲染闪烁光标

## 模块划分

| 层 | 模块 | 职责 |
|---|---|---|
| 入口 | `index.js` | 装配配置/服务/方法/网关/隧道，管理生命周期 |
| 传输 | `tunnel.js` | 多方案隧道，自动降级，返回 publicUrl |
| 通信 | `gateway.js` | HTTP 配对 + WS 密文路由 + 心跳 |
| 安全 | `crypto.js` | ECDH/HKDF/AES-GCM 信封，配对码生成 |
| 能力 | `methods.js` | 11 个白名单方法，唯一触达 dsh 内部 |
| 流式 | `stream.js` | dsh 事件 → 手机帧 |
| 历史 | `history.js` | 三级回退读取 + 系统消息过滤 |
| 适配 | `services.js` / `policy.js` / `store.js` | 服务门面 / 校验 / 持久化 |
| 前端 | `app/index.html` | 单文件，Claude 风格 UI + WebCrypto |

## 为什么这样设计

1. **PC 主动出站**：用户 PC 在 CGNAT 后无公网 IP，主动连隧道服务可穿透 NAT，无需端口映射。
2. **E2E 在应用层**：即使隧道服务商不可信，也拿不到对话内容。这比"信任一个中转服务器"更适合开源分发。
3. **单文件前端**：手机上无需安装 App，GitHub Pages 零成本托管，改一行 HTML 即更新。
4. **方法白名单**：桥接层是唯一能调用 dsh 内部服务的入口，默认禁用命令执行，把远程控制限制在"聊天与会话管理"范围。
5. **传输可插拔**：实测发现 Cloudflare Quick Tunnel 在部分网络不可用，因此隧道层抽象成接口，`auto` 多方案降级，`custom` 支持自有域名固定地址。
