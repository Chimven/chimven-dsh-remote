# 安全设计

## 威胁模型

我们假设：公网中继的运营者（外出兜底路径）、同一 WiFi 的攻击者（局域网路径）、P2P 路径上的网络中间人、拿到二维码链接的人，都可能试图读取或篡改通信。目标是让他们**既读不到对话内容，也无法伪造请求**。三条路径承载同一套 E2E 加密，安全属性与具体通路无关。

## 端到端加密

- **密钥交换**：ECDH P-256。配对时两端各生成临时/持久密钥对，交换公钥，算出相同 shared secret。
- **密钥派生**：HKDF-SHA256，info = `dsh-remote-bridge-e2e-v1`，输出 32 字节 AES-256 密钥。
- **消息加密**：AES-256-GCM，每条消息独立随机 12 字节 IV，附 16 字节认证标签。改任何一个字节都会解密失败。
- **密钥存储**：PC 端私钥在 `~/.dsh/remote-bridge/device.json`（权限 600 / Windows ACL）；手机端 JWK 在 localStorage，**会话正文不落盘**。
- **实测**：Node `createECDH('prime256v1')` 与 WebCrypto `ECDH P-256` 派生密钥逐字节一致；中文/emoji 双向无损。见 `dsh-api-notes.md`。

## 配对安全

- 配对码 6 位数字，5 分钟过期，**一次性消费**（用后即删）。
- 单实例同一时刻只保留一个有效配对码，新码覆盖旧码。
- 二维码含 PC 公钥：手机配对后可比对服务端返回的公钥，不一致则警告，防中间人替换。
- `clientId` 由手机随机生成（UUID），服务端以它为键绑定会话密钥。

## 权限边界

- **方法白名单**：`methods.js` 只实现 11 个方法（status + session.list/history/new/archive/prompt/cancel + workspace.list/switch + model.list/select）。没有 shell、pty、文件系统、环境变量读取接口。
- **命令执行默认关闭**：`canExecuteCommands:false`，与 dsh-im 插件的 `defaultCanExecuteCommands:false` 策略一致。
- **输入校验**：sessionId / workspaceId 走正则白名单；prompt 体积上限 256KB；历史条数上限 300。
- **路径脱敏**：工作区只回末级目录名，不泄露 PC 完整路径；日志中 token/配对码只记 SHA-256 前 8 位。
- **本机回环**：主 HTTP/WS 网关只监听 `127.0.0.1`，公网可达依赖**出站**隧道，PC 没有公网入站端口。
- **局域网 HTTPS（可选）**：另开 `0.0.0.0:37892` 的 HTTPS 服务供同 WiFi 直连（自签证书 + E2E 加密）。**注意**：同一 WiFi 下的任何设备都能访问该端口并尝试配对——信任边界是「你的 WiFi」。公共 WiFi / 不可信局域网请关闭 `lanEnabled`，只用隧道。配对仍受一次性配对码 + 公钥固定保护，但配对码接口本身在该端口无额外鉴权。

## 已知限制

1. **临时隧道地址不稳定**：免费方案（localhost.run / cloudflare / ngrok）地址在 PC 重启后变化，每次要重新扫码。生产使用建议 `transport=custom` + 自有域名固定隧道。
2. **模型切换能力受限**：dsh 是否提供可编程的模型切换写接口待确认；不可用时返回明确提示，不静默失败。
3. **GitHub Pages 的 CSP**：Pages 不能自定义响应头，页面用 `<meta http-equiv="Content-Security-Policy">` 替代，且脚本全部内联无第三方 CDN，避免 XSS 窃取 localStorage 密钥。
4. **配对码强度**：6 位码理论上有 10⁶ 种组合，5 分钟 + 一次性已大幅降低爆破风险；若部署在公网长期运行，建议改用自有隧道 + 更长的配对码。
5. **localStorage 密钥**：若手机中毒或页面被 XSS，密钥可能泄露。CSP + 无外部脚本 + HTTPS 是现有缓解措施。

## 建议

- 不要把二维码截图发到公开渠道（含配对码与公钥）。
- 不用时可在手机端点「断开」清除本地密钥。
- 定期在 PC 上 `node bin/uninstall.mjs` 卸载（注意它会保留设备密钥，需手动删 `~/.dsh/remote-bridge/`）。
