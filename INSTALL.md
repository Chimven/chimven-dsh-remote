# dsh-remote-bridge 完整安装指南

> 用手机浏览器远程控制电脑上的 **DeepSeek Harness（dsh）**：查看历史对话、切换工作区、选择模型、收发流式消息。全程端到端加密，中继节点只转发密文。
>
> 本文档面向**从未接触过本项目的用户**，按步骤做即可完成安装。技术原理见 [README.zh-CN.md](README.zh-CN.md)，安全设计见 [docs/SECURITY.md](docs/SECURITY.md)。

---

## 0. 先理解一件事（30 秒）

你的电脑通常在路由器后面，没有公网地址，手机从外网没法直接连。插件会按情况自动选最快的通路：

```
① 同一 WiFi   手机 ──HTTPS──> 电脑        最快，无需公网，需在手机信任一次证书
② P2P 直连    手机 ──WebRTC(UDP)──> 电脑  点对点，仅信令走一次中继，需网络允许 UDP
③ 公网连接    手机 ──WSS(密文)──> 公网隧道 ──> 本机网关 ──> dsh   外出兜底
```

三条路径承载同一套加密内容：两端用 ECDH 协商出密钥，所有消息都是 AES-256-GCM 密文，中继节点只能看到密文。切换路径不影响配对与功能，只影响速度。

**因此不需要**路由器端口映射、公网 IP 或账号注册。外出时用③，在家用①，网络允许 UDP 时自动走②。

---

## 1. 前置条件

安装前请确认：

| 条件 | 说明 | 怎么确认 |
|---|---|---|
| **dsh 已安装且能启动** | 这是 DeepSeek Harness 插件，不能脱离 dsh 单独跑 | 能打开 dsh 并进入主界面 |
| **Node.js ≥ 22.13** | 只用于跑安装脚本；dsh 自带运行时不受此限 | `node -v` 应显示 v22.13+ |
| **Git for Windows（Windows 用户强烈建议）** | 提供 OpenSSH 10.3，隧道需要它 | `C:\Program Files\Git\usr\bin\ssh.exe` 存在 |
| **能访问 localhost.run** | 默认免费隧道服务 | 浏览器打开 `https://localhost.run/` 能返回页面 |
| **手机与电脑能访问同一隧道** | 手机用流量即可，无需和电脑同网 | — |
| **家用宽带或手机热点（推荐）** | P2P 直连需要 UDP 出站；校园网/企业网通常封锁 | 见下方说明 |

> ⚠️ **网络限制**：配对后插件会尝试 WebRTC P2P 直连（UDP），速度最快。**校园网、企业网、公司内网、公共 WiFi 通常封 UDP，P2P 会失败**——此时自动回退到隧道，功能正常但速度受限。同一 WiFi 下走局域网 HTTPS 直连，不需要 UDP。想要最快体验，请用家用宽带或手机热点。

> ⚠️ **Windows 上的隐藏坑**：系统自带的 OpenSSH 是 9.5p2，能连上隧道服务但**不会返回地址**，隧道建不起来。Git 自带的 10.3p1 正常。程序会优先找 Git 的 ssh；如果没装 Git，请装一个，或改用 `custom` 隧道方案（见第 7 节）。

---

## 2. 安装插件

### 方式 A：从 tgz 安装（推荐）

插件包是自包含的：手机页面、字体、所有模块都打进去了，**不需要本项目源码，也不需要 GitHub Pages**。

```bash
# 1) 拿到安装包 dsh-remote-bridge-0.1.0.tgz（约 600KB），放到一个固定目录，例如：
#     Windows: C:\Users\<你的用户名>\Downloads\
#     macOS/Linux: ~/Downloads/

# 2) 安装（把路径换成实际位置）
dsh plugin --profile desktop add "file:C:/Users/<你的用户名>/Downloads/dsh-remote-bridge-0.1.0.tgz"

# 3) 加入 bundle 列表 —— dsh 只加载这里列出的插件
#    Windows PowerShell:
node -e "const fs=require('fs'),p=process.env.USERPROFILE+'/.dsh/profiles/desktop/package.json';const j=JSON.parse(fs.readFileSync(p));j.dsh.profile.bundles.includes('dsh-remote-bridge')||(j.dsh.profile.bundles.push('dsh-remote-bridge'),fs.writeFileSync(p,JSON.stringify(j,null,2)))"

#    macOS / Linux:
node -e "const fs=require('fs'),os=require('os'),p=os.homedir()+'/.dsh/profiles/desktop/package.json';const j=JSON.parse(fs.readFileSync(p));j.dsh.profile.bundles.includes('dsh-remote-bridge')||(j.dsh.profile.bundles.push('dsh-remote-bridge'),fs.writeFileSync(p,JSON.stringify(j,null,2)))"
```

**预期结果**：`dsh plugin list` 能看到 `dsh-remote-bridge`，profile 的 `package.json` 里 `dependencies` 和 `dsh.profile.bundles` 都出现了它。

### 方式 B：从源码安装（开发者）

```bash
git clone <本仓库> && cd 远程连接dsh
cd bridge && npm install && cd ..
node bin/install.mjs --pages https://<你的用户名>.github.io/<仓库名>/
node scripts/update-plugin.mjs   # 把 app/index.html 同步进包
```

方式 B 会建一个 junction 软链，改代码后重启 dsh 即生效，不用重新打包。

---

## 3. 首次启动与验证

**重启 dsh**（完全退出再打开，不是刷新窗口）。

启动后做三个检查：

**① 左侧栏出现「远程连接」图标**（链环图标）。点进去应该看到二维码、电脑地址、局域网地址（可复制）、状态灯和公网连接开关。

**② 本机网关活着**：

```bash
curl http://127.0.0.1:37891/api/health
# 预期: {"ok":true,"service":"dsh-remote-bridge","clients":0}
```

**③ 公网连接状态**（外出兜底通路，在面板里看，或命令行）：

```bash
curl http://127.0.0.1:37891/api/tunnel/status
# 预期: {"ok":true,"enabled":true,"reachable":true,"publicUrl":"https://xxxx.app.lhr.life",...}
```

如果 `enabled:false`，点面板里的「开启公网连接」。等几秒，灯变绿即成功。**注意**：同一 WiFi 下用局域网地址即可，不需要开公网连接；网络允许 UDP 时会自动走 P2P 直连。

**公网连接状态灯含义**：

| 颜色 | 状态 | 含义 |
|---|---|---|
| 🟢 绿 | 外出可连 | 手机在外面时能连上 |
| 🟡 黄 | 开启中/不可达 | 稍等，或检查网络 |
| 🔴 红 | 已关闭 | 外出时连不上，点「开启公网连接」；同 WiFi/P2P 不受影响 |

---

## 4. 手机配对

1. 手机打开相机，扫面板上的二维码
2. 浏览器会自动打开配对页面，**配对信息已自动从电脑获取**（二维码本身不含配对码——它实时从电脑取，所以旧二维码也能用）
3. 点「连接」
4. 成功后自动进入聊天界面

**如果扫码打不开摄像头**：必须用 **https** 页面访问（浏览器安全限制）。面板里的公网地址和局域网地址都是 https，没问题；不要手动改成 `http://`（http 下浏览器不提供加密所需的 API）。

**如果不想扫码**：手机浏览器打开二维码链接（地址+公钥都在链接里）；或打开页面后填「电脑地址」——就是面板上显示的 `https://xxxx.app.lhr.life`。页面会自动向电脑获取配对信息，**不需要输入任何码**。

**如果配对失败**：确认电脑上的 dsh 还开着，然后检查手机填的地址是否与面板显示的一致（同 WiFi 用局域网地址，外出用公网地址），重新打开页面再试。外出时还需要公网状态灯是绿的。

---

## 5. 日常使用

配对成功后，手机会记住会话密钥（localStorage 只存密钥和地址，**不存聊天内容**）。下次打开页面自动重连，不用重新扫码。

面板上可以做：

- **复制电脑地址** —— 把 `https://xxxx.app.lhr.life` 复制到手机，手动配对时填入即可
- **复制手机链接** —— 扫码失败时手动发到手机
- **开关公网连接** —— 关掉后外出时手机连不上，但同一 WiFi 局域网直连和 P2P 直连不受影响；关闭状态会被记住，下次启动 dsh 不会偷偷又开
- **看连接状态** —— 已连接几台设备、当前公网地址

---

## 6. 配置参考

插件配置在 dsh 的 profile 里（`~/.dsh/profiles/desktop/cordis.patch.yml` 或插件 patch 块）：

| 配置项 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 是否启用插件 |
| `port` | `37891` | 本机网关端口 |
| `host` | `127.0.0.1` | 只监听回环，不开外部端口 |
| `transport` | `auto` | 隧道方案，见下 |
| `publicUrl` | 空 | `transport: custom` 时填你的固定 https 地址 |
| `pairCodeTtlMs` | `300000` | 内部一次性凭证有效期（5 分钟），用户不可见 |
| `maxHistoryMessages` | `300` | 单次历史读取上限 |
| `canExecuteCommands` | `false` | 永远不允许手机执行命令 |

**隧道方案**：

| 值 | 说明 |
|---|---|
| `auto` | 依次试 localhost-run → cloudflare → ngrok，取第一个成功的 |
| `localhost-run` | 免费 SSH 隧道，无需注册，国内通常可达；地址每次重启变化 |
| `custom` | 用你自己的域名/frp/Cloudflare 命名隧道，地址固定 |
| `none` | 不开隧道，仅本机测试 |

---

## 7. 遇到问题怎么办

按顺序排查，大部分问题都在前三条。

### 面板打不开 / 左侧栏没有「远程连接」

- 确认 dsh 是**完全重启**过（不是刷新窗口）
- 确认 bundle 列表里有 `dsh-remote-bridge`（第 2 步的命令）
- 看 dsh 日志有没有 `[dsh-remote-bridge]` 开头的行

### 隧道开不起来（红灯 / "开启失败"）

先点面板的开关重试一次。如果还不行，看诊断日志：

```bash
cat ~/.dsh/remote-bridge/tunnel-debug.log
```

重点看三个字段：

1. **`sshBin=`** —— 如果是 `C:\Windows\System32\OpenSSH\ssh.exe`（9.5p2），就是版本坑。**装 Git for Windows**，程序会自动改用 Git 的 10.3。
2. **有没有 `https://…lhr.life`** —— 只有 connection id 没有 URL，是 localhost.run **限流**（短时间连太多次）。等 3~5 分钟再开。
3. **`TIMEOUT`** —— 12 秒还没拿到地址，同上，多为限流或网络问题。

实在不行，用 `transport: custom` 配自己的隧道。

### 手机提示"无法加密"或配对失败

浏览器的 `crypto.subtle` **只在 HTTPS 或 localhost 下可用**。手机必须通过 https 访问——外出用面板的公网地址，同 WiFi 用面板的局域网地址（自签证书，需信任一次）；两者都是 https，不能手动改成 `http://`。

### 历史对话加载慢 / 显示空

已修复（空快照会回退到文件 + 目录索引缓存）。如果仍异常，确认 dsh 版本较新、会话文件在 `~/.dsh/sessions/` 下。

### 端口被占用

```bash
netstat -ano | grep :37891       # Windows
lsof -i :37891                   # macOS/Linux
```

找到占用进程，或把 `port` 改成别的值（记得同步改 client 的端口——面板默认连 37891，可用 `window.__DSH_BRIDGE_PORT__` 覆盖）。

### 从别的面板切回来，状态先显示"未连接"

已修复：状态缓存在模块级 + 常驻轮询，切回来立即显示最新值。首次打开会短暂显示灰色"读取中…"，属正常。

---

## 8. 安全说明

- **零明文上云**：会话密钥由 ECDH P-256 协商，只存在两端；中继节点和网关只转发密文信封
- **公钥固定**：二维码含电脑公钥，配对时手机会比对，不一致就警告（防中间人）
- **配对码**：6 位、5 分钟过期、一次性；允许多个未过期码并存（面板刷新不会作废旧码），配对成功后清理
- **方法白名单**：只开放 11 个只读/会话方法，**不允许手机执行命令、访问环境或任意文件**
- **主网关只监听 127.0.0.1**：外出可达靠出站公网连接；另开一个局域网 HTTPS 端口供同 WiFi 直连（可选，可在配置关闭）
- **路径脱敏**：工作区只返回末级目录名，不泄露电脑完整路径
- **手机不留聊天内容**：localStorage 只存密钥和地址，每次重新从电脑拉取对话

详见 [docs/SECURITY.md](docs/SECURITY.md)。

---

## 9. 卸载

```bash
# 方式 B（源码安装）:
node bin/uninstall.mjs

# 方式 A（tgz 安装）:
dsh plugin --profile desktop remove dsh-remote-bridge
# 然后手动从 dsh.profile.bundles 里删掉 'dsh-remote-bridge'
```

卸载会清理依赖登记、bundle 列表、软链和旧 patch 块。`~/.dsh/remote-bridge/` 下的设备密钥如需彻底清除，手动删除该目录（删掉后需重新配对）。

---

## 10. 文档导航

| 文档 | 内容 |
|---|---|
| **INSTALL.md**（本文） | 面向新用户的完整安装与使用 |
| [README.zh-CN.md](README.zh-CN.md) | 中文技术概览、原理、配置、验证状态 |
| [README.md](README.md) | English overview and design notes |
| [bridge/README.md](bridge/README.md) | 插件包内文档（随 tgz 分发） |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | 架构细节 |
| [docs/SECURITY.md](docs/SECURITY.md) | 安全模型 |
| [docs/dsh-api-notes.md](docs/dsh-api-notes.md) | 实测的 dsh API 与网络笔记 |

---

*版本 0.1.0 · MIT License*
