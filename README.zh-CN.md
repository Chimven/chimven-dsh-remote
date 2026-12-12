# Dsh Remote

> 用手机浏览器端到端加密远程控制你电脑上的 [DeepSeek Harness（dsh）](https://github.com/deepseek-ai)。
> 查看和管理历史对话、切换工作区、选择模型、收发流式消息——中继节点只能看到密文。

![license](https://img.shields.io/badge/license-MIT-blue) ![node](https://img.shields.io/badge/node-%3E%3D22.13-green)

> 配套文章：[远程控制你的 DeepSeek Harness](https://chimven.github.io/post.html?slug=dsh-remote-control) —— 安装、配对、配置、排障完整教程。
> 在线手机页：[https://chimven.github.io/chimven-dsh-remote/](https://chimven.github.io/chimven-dsh-remote/) （GitHub Pages 托管，固定不变）
> [English README](README.md) — the English version of this document.

## 为什么做这个

dsh 自带 Web 界面，但默认只监听 `127.0.0.1`，手机无法从互联网访问；官方 IM 插件走的是消息转发，不是完整聊天体验。
Dsh Remote 的思路是：**让 PC 上的 dsh 插件自己当服务器**，手机浏览器直连它。无论走哪条路径，中间节点都只能看到 AES-256-GCM 密文——密钥是配对时由两端通过 ECDH 协商出来的，从不上网。

连接路径按优先级自动选择，公网连接只是外出时的兜底：

```
① 同一 WiFi   手机 ──HTTPS(自签证书)──> PC 插件网关 ──> dsh       最快，无需公网
② P2P 直连    手机 ──WebRTC DataChannel(UDP)──> PC 插件网关 ──> dsh   点对点，仅信令走一次中继
③ 公网连接    手机 ──WSS(密文)──> 公网隧道 ──WS(loopback)──> PC 插件网关 ──> dsh   外出兜底
                                    [只见密文]   [解密+白名单]        ctx.get/ctx.on
```

三条路径承载同一套加密信封，切换路径不影响配对与功能，只影响速度。详见 [架构文档](docs/ARCHITECTURE.md)。

## 功能

- **历史对话**：按工作区分组列出会话，查看完整历史消息（自动过滤 dsh 系统注入消息）
- **工作区切换**：切换活动工作区，新建会话落在正确工作区
- **模型选择**：读取 dsh 配置中的模型清单，选择模型（切换写接口视 dsh 版本而定）
- **思考等级**：给每个模型单独选思考档位（写入 dsh 配置的 defaultEffort，需重启 dsh 生效）
- **完整聊天**：流式收发消息，支持思考过程折叠、token 用量显示、Markdown/代码块渲染
- **产物文件**：会话里 present 过的文件以文件名 + 说明列出，点开即看
- **连接状态**：实时显示已直连（局域网/P2P）/ 已连接（公网）/ 重连中 / 电脑离线，指数退避自动重连
- **端到端加密**：ECDH P-256 + HKDF-SHA256 + AES-256-GCM，一次性配对凭证由页面自动获取，用户无需输入
- **应用内扫码**：手机页面可直接调摄像头扫配对二维码（按需加载 jsQR，兼容页面 CSP）
- **dsh 侧边栏面板**：左侧栏出现「远程连接」面板，显示二维码、**电脑地址**（可一键复制）、局域网地址、红黄绿状态灯和**公网连接开关**（外出兜底用）。状态在模块级缓存 + 15 秒后台轮询，切换面板不会闪现「未连接」

## 界面与素材

手机端是一个零依赖的单文件 `app/index.html`（约 945KB，其中约 748KB 是内嵌字体），视觉语言借鉴 Claude app：

- **字体**：Anthropic Sans / Anthropic Serif（woff2，拉丁字符）+ 子集化的思源宋体 Noto Serif SC / Noto Sans SC（覆盖页面中文）共四个字体，全部 base64 内嵌。全部零联网加载。
- **图标**：DeepSeek 官方鲸鱼 logo（取自 `download.deepseek.com/favicon.svg`），统一渲染为黑色。
- **品牌名**：界面使用标准全称 "DeepSeek Harness"。
- **扫描功能**：内置 jsQR（约 130KB），仅在点击扫码时按需执行；二维码只含电脑地址与公钥，配对码实时从网关获取。

## 项目结构

```
远程连接dsh/
├── bridge/                      # PC 端 dsh 插件 = Node 网关 + 桥接
│   ├── index.js                 # 插件入口 apply(ctx, config)，装配各模块
│   ├── cordis.patch.yml         # dsh bundle patch
│   ├── lib/
│   │   ├── config.js            # 配置校验
│   │   ├── crypto.js            # E2E：ECDH P-256 + HKDF + AES-GCM
│   │   ├── gateway.js           # 内嵌 HTTP/WS 网关，配对 + 密文路由
│   │   ├── tunnel.js            # 可插拔公网隧道（多方案自动降级）
│   │   ├── methods.js           # dsh 能力白名单方法（唯一触达 dsh 内部的层）
│   │   ├── stream.js            # dsh 流式事件 -> 手机帧
│   │   ├── history.js           # 历史读取三级回退（快照 -> readSurface -> fzstd）
│   │   ├── services.js          # dsh 内部服务惰性门面
│   │   ├── policy.js            # 白名单与输入校验
│   │   └── store.js             # 设备身份与状态原子写
│   └── bin/
│       ├── install.mjs          # 安装器
│       └── uninstall.mjs        # 卸载器
├── app/
│   └── index.html               # 手机端单文件 HTML（放 GitHub Pages）
├── docs/
│   ├── dsh-api-notes.md         # dsh API 与网络环境实测记录
│   ├── ARCHITECTURE.md          # 架构说明
│   └── SECURITY.md              # 安全设计
└── .cache/                      # 测试脚本与临时产物（不提交）
```

## 本地先跑起来（不需要 dsh）

想先看看界面和交互，用内置的演示服务器，连 mock 数据：

```bash
cd bridge && npm install && cd ..
node scripts/dev-server.mjs --port 37891
```

打开 `http://127.0.0.1:37891/`，页面会自动获取配对信息，直接点「连接」即可。
演示模式提供 2 个工作区、3 个会话和模拟的流式回复；配对、E2E 加密、会话切换、消息收发都是真实链路。

> 注意：浏览器的 `crypto.subtle` 只在 **HTTPS** 或 **localhost** 下可用。
> 所以本地只能用 `127.0.0.1/localhost` 访问；手机通过局域网 IP（http）访问会无法加密。
> 插件现在会**自动生成含局域网 IP SAN 的自签证书**，在 `37892` 端口提供 HTTPS。
> 同一 WiFi 下手机扫码会优先探测并直连该地址（绕过公网隧道限速）；未信任证书时自动回退隧道。
> 首次使用需在手机浏览器信任证书一次——面板「局域网直连」卡片里有地址和说明。

### 网络要求（重要）

配对成功后，插件会尝试建立 **WebRTC P2P 数据通道**（UDP 直连），对话消息直接走手机↔电脑，不经过公网隧道——这是最快路径。SDP/ICE 信令只走一次隧道（几百字节）。

**P2P 依赖 UDP 出站，以下网络无法使用：**

- ❌ **校园网、企业网、公司内网**（通常封 UDP 或限制 P2P）
- ❌ **部分公共 WiFi**（酒店、机场、咖啡厅的 guest 网络）
- ❌ 严格防火墙/代理后的网络

**推荐网络：** 家用宽带、手机 4G/5G 热点。判断方法：电脑能正常访问 Google STUN（`stun:stun.l.google.com:19302`）的 UDP 即支持。

P2P 不可用时**自动回退到 WebSocket（走公网隧道）**——功能不受影响，只是速度受隧道限制。同一 WiFi 下则优先走局域网 HTTPS 直连（见上文），也不需要 UDP P2P。

## 快速开始

### 前置条件

- dsh desktop（已安装并能启动）
- Node.js ≥ 22.13（dsh 自带运行时满足）
- 一个 GitHub 仓库用于托管手机页面（GitHub Pages）

### 1. 安装桥接插件

```bash
cd bridge
node bin/install.mjs --pages https://<你的用户名>.github.io/<仓库名>/
```

安装器会：
1. 在 `~/.dsh/remote-bridge/device.json` 生成设备和 ECDH 密钥
2. 在 profile 的 `package.json` 里登记 `dependencies`（`link:` 指向本项目）—— **dsh 插件面板靠这一项列出插件**
3. 追加到 `dsh.profile.bundles` —— dsh 实际加载插件的入口
4. 在 `node_modules` 建 junction 软链（改动即时生效）
5. 打印示例二维码链接

> 因为用的是 `link:`，插件面板里能看到 `dsh-remote-bridge`，且修改项目代码无需重新安装。
> 等价的手动命令：`dsh plugin --profile desktop add "link:<项目>/bridge"`，然后自己补 bundles。

卸载：`node bin/uninstall.mjs`（会移除依赖登记、bundles 条目和软链）

### 换一台电脑安装

插件包是**自包含**的（手机页面、字体、全部模块都在里面，tgz 约 600KB / 解压后约 1MB），新电脑不需要本项目源码，也不需要 GitHub Pages。前提：已安装 dsh、Node ≥ 22，且系统能连到隧道服务。

```bash
# 1) 把 .cache/dsh-remote-bridge-0.1.0.tgz 拷到新电脑
# 2) 在新电脑上执行（dsh 已安装）
dsh plugin --profile desktop add "file:/path/to/dsh-remote-bridge-0.1.0.tgz"

# 3) 把插件加入 bundle 列表（dsh 只加载这里列出的插件）
node -e "const fs=require('fs'),p=process.env.USERPROFILE+'/.dsh/profiles/desktop/package.json';const j=JSON.parse(fs.readFileSync(p));j.dsh.profile.bundles.includes('dsh-remote-bridge')||(j.dsh.profile.bundles.push('dsh-remote-bridge'),fs.writeFileSync(p,JSON.stringify(j,null,2)))"

# 4) 重启 dsh
```

改完代码后重新发布到本机：`node scripts/update-plugin.mjs`。

> 待发布到 npm 后，可简化为 `dsh plugin --profile desktop add dsh-remote-bridge`。

### 2. 重启 dsh

插件会自动启动网关、局域网 HTTPS 和公网连接（外出兜底）。在 dsh 日志里找这几行：

```
[dsh-remote-bridge] [gateway] 本机监听 http://127.0.0.1:37891
[dsh-remote-bridge] [tunnel] 方案=localhost-run 地址=https://xxxx.app.lhr.life
[dsh-remote-bridge] [pair] 配对码=123456（5 分钟内有效）
[dsh-remote-bridge] [pair] 扫码链接: https://<pages>/?h=<隧道>&k=<公钥>&v=2
```

注意二维码**不含配对码**：手机上打开后会自动向网关 `GET /api/pair/code` 取当前有效码，所以旧二维码也能用。

也可以访问 dsh Web UI 左侧栏的「远程连接」面板查看二维码、局域网地址、状态灯和公网连接开关；面板路由 `/dsh-remote-bridge/status` 仍可用。公网连接排障日志在 `~/.dsh/remote-bridge/tunnel-debug.log`。

### 3. 部署手机页面

本项目页面部署在 **https://chimven.github.io/chimven-dsh-remote/** （仓库 `Chimven/chimven-dsh-remote`：Settings → Pages → Deploy from a branch → `main` → `/(root)`；仓库根目录的 `index.html` 即 `app/index.html` 的副本，专供 Pages 托管，改动请改 `app/` 下的原件再同步）。自己部署时同理：把 `app/index.html` 提交到任意 GitHub 仓库并开启 Pages，安装时用 `node bin/install.mjs --pages https://<你的用户名>.github.io/<仓库名>/`，二维码即固定指向该地址。

### 4. 手机配对

用手机扫面板/日志里的二维码（或复制链接到手机打开）。配对成功后自动进入聊天界面。

**手动连接**：如果无法扫码/打开链接，在手机页面填「电脑地址」即可（面板上显示的 `https://xxxx.app.lhr.life`，裸域名也行）。页面会自动向该电脑获取配对信息，**无需输入任何码**。

## 配置

在 `cordis.patch.yml` 的 `dsh-remote-bridge` 配置段可调整：

| 配置项 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 是否启用插件 |
| `port` | `37891` | 本机网关监听端口（仅回环） |
| `lanEnabled` | `true` | 局域网 HTTPS 直连开关 |
| `lanPort` | `37892` | 局域网 HTTPS 端口 |
| `transport` | `auto` | 隧道方案：`auto` / `localhost-run` / `cloudflare` / `ngrok` / `custom` / `none` |
| `publicUrl` | `''` | `transport=custom` 时的公网地址 |
| `pagesUrl` | `''` | 手机页面地址（写进二维码） |
| `canExecuteCommands` | `false` | 是否允许命令执行（保持 false） |
| `maxPromptBytes` | `262144` | 单条消息最大字节数 |
| `maxHistoryMessages` | `300` | 历史消息条数上限 |

### 隧道方案说明（重要）

`auto` 会按顺序尝试 `localhost-run` → `cloudflare` → `ngrok`，任一拿到 https 地址即用。

- **localhost-run**：免费 SSH 反向隧道，无需注册，国内通常可达
- **cloudflare**：Cloudflare Quick Tunnel，免费但 `api.trycloudflare.com` 在部分国内网络超时
- **ngrok**：免费版地址每次重启变化
- **custom**：你有自己的域名/隧道服务，填 `publicUrl`（如 frp、Cloudflare 固定隧道）
- **none**：仅本机，用于局域网测试

所有临时隧道的**地址在 PC 重启后会变化**，需要重新扫码配对。想要固定地址，建议用 `custom` + 自有域名。

**Windows / OpenSSH 版本坑（实测）**：Windows 自带的 OpenSSH **9.5p2** 能连上 localhost.run，但**始终不打印分配到的 `https://…lhr.life` 地址**，隧道等于没建起来；Git 自带的 OpenSSH **10.3p1** 正常。程序会优先找 `C:\Program Files\Git\usr\bin\ssh.exe`，找不到才回退系统版本。如果都不行，请安装 Git for Windows，或改用 `transport: custom`。

**频率限制**：localhost.run 免费无密钥服务在短时间内反复连接后会停止分配地址（ssh 连上但无 URL）。插件已改为 3 分钟 × 5 次的退避重试；若面板提示"限流"，等几分钟再开即可。

公网连接可以在左侧栏面板一键开关；点「关闭公网连接」后偏好会被记住，下次启动 dsh 不会自动重开。同 WiFi 的局域网直连和 P2P 直连不依赖这个开关。

## 安全

- **零明文上云**：ECDH 协商的会话密钥只存在两端内存/本地，隧道和网关只转发密文信封
- **公钥校验**：二维码里包含 PC 公钥，手机配对时可比对，防中间人替换
- **配对码防护**：6 位、5 分钟过期、一次性；面板与手机共享同一个「当前码」，轮询不会换码（避免手动输入时码失效），只有点「刷新配对码」或配对成功后才换新
- **方法白名单**：桥接只暴露 11 个白名单方法（status + session/workspace/model 共 10 个具体方法），任何 shell/pty/文件系统操作直接拒绝
- **本机回环**：网关只监听 `127.0.0.1`，公网可达完全依赖出站隧道，PC 无公网入站
- **路径脱敏**：工作区只回末级目录名，不泄露 PC 完整路径

详见 [docs/SECURITY.md](docs/SECURITY.md)。

## 验证状态

实现过程中做了如下实测（详见 [docs/dsh-api-notes.md](docs/dsh-api-notes.md)）：

- ✅ E2E 加密 Node/浏览器互通（ECDH P-256、HKDF、AES-GCM、中文 emoji）
- ✅ 会话文件 fzstd 解压与消息投影
- ✅ 网关端到端闭环（配对 → 加密 → 会话列表 → 流式消息 → 模型列表）
- ✅ 插件 apply() 完整装配
- ✅ 手机页面移动端渲染（Claude 风格）
- ⚠️ 模型切换写接口待真实 dsh 运行时确认（当前降级为提示用户本机切换）
- ⚠️ Cloudflare Quick Tunnel 在当前网络不可用（已做多方案降级）

## License

MIT
