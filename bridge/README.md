# dsh-remote-bridge

> 用手机浏览器远程控制你电脑上的 **DeepSeek Harness（dsh）**。
> 查看/管理历史对话、切换工作区、选择模型、收发流式消息——全程端到端加密，隧道只看得到密文。

这是一个 dsh 插件（Cordis bundle），装上后 dsh 启动时会自动：
1. 在本机 `127.0.0.1:37891` 起一个内嵌 HTTP/WebSocket 网关
2. 拉起一条公网隧道（localhost.run / cloudflare / ngrok 自动降级）
3. 生成一次性配对凭证与二维码（凭证由页面自动获取，用户不接触）
4. **自己托管手机页面**（页面已打进本包，无需 GitHub Pages）
5. 在 dsh 左侧栏注入「远程连接」面板：二维码、电脑地址（可复制）、红黄绿状态灯、**隧道开关**

安装重启后，直接在 dsh 左侧栏点「远程连接」即可扫码配对；隧道开不了时面板会显示具体原因。

---

## 一、它是怎么工作的

```
手机浏览器 ──WSS（密文）──> 公网隧道 ──> 本机网关 ──> dsh 内部 API
  (页面由网关托管)           [只见密文]     [解密 + 白名单]    sessionController…
```

**为什么必须走隧道**：家用/校园网电脑通常在 NAT 之后，没有公网地址，手机无法直接连。插件作为 **SSH/WS 客户端主动出站**，把本机端口反向暴露到公网，因此不需要路由器端口映射。

**为什么隧道看不到内容**：配对时手机与电脑通过 ECDH（P-256）协商出一把 AES-256-GCM 会话密钥，只存在两端。之后每条消息都是密文信封 `{v, iv, ct, tag}`，网关和隧道只负责转发。

---

## 二、安装

### 方式 A：从 tgz 安装（推荐，插件自包含）

```bash
dsh plugin --profile desktop add "file:/绝对路径/dsh-remote-bridge-0.1.0.tgz"
```

然后把插件加入 bundle 列表（dsh 只加载这里列出的插件）：

```bash
# macOS / Linux
node -e "const fs=require('fs'),os=require('os'),p=os.homedir()+'/.dsh/profiles/desktop/package.json';const j=JSON.parse(fs.readFileSync(p));j.dsh.profile.bundles.includes('dsh-remote-bridge')||(j.dsh.profile.bundles.push('dsh-remote-bridge'),fs.writeFileSync(p,JSON.stringify(j,null,2)))"
```

```powershell
# Windows PowerShell
node -e "const fs=require('fs'),p=process.env.USERPROFILE+'/.dsh/profiles/desktop/package.json';const j=JSON.parse(fs.readFileSync(p));j.dsh.profile.bundles.includes('dsh-remote-bridge')||(j.dsh.profile.bundles.push('dsh-remote-bridge'),fs.writeFileSync(p,JSON.stringify(j,null,2)))"
```

重启 dsh。

### 方式 B：从源码安装

```bash
git clone <repo> && cd <repo>/bridge
node bin/install.mjs                 # 复制 + 登记 dependencies/bundles + 建软链
node bin/uninstall.mjs               # 卸载
```

---

## 三、配对与使用

1. 启动 dsh 后，配对信息会写到 **`~/.dsh/remote-bridge/pair.json`**：

   ```json
   {
     "code": "937247",
     "url": "https://xxxx.app.lhr.life/?h=xxxx.app.lhr.life&p=937247&k=<电脑公钥>",
     "publicUrl": "https://xxxx.app.lhr.life",
     "provider": "localhost-run",
     "note": "免费 SSH 隧道（localhost.run），地址在进程重启后变化"
   }
   ```

2. 手机浏览器打开 `url`（或输入 `publicUrl` 后填 6 位 `code`）。
3. 配对成功后进入聊天界面；一次性凭证用掉后插件会自动换新，用户全程无需输入。

**验证网关是否在跑**：`curl http://127.0.0.1:37891/api/health` → `{"ok":true,...}`

---

## 四、配置

在 `~/.dsh/profiles/desktop/cordis.patch.yml` 里覆盖（或改本包的 `cordis.patch.yml`）：

| 配置项 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 是否启用 |
| `port` | `37891` | 本机网关端口（只绑 127.0.0.1） |
| `transport` | `auto` | `auto` / `localhost-run` / `cloudflare` / `ngrok` / `custom` / `none` |
| `publicUrl` | `''` | `custom` 时的公网地址（自有域名/固定隧道） |
| `pagesUrl` | `''` | 手机页面地址；留空则用隧道地址（网关自带页面） |
| `canExecuteCommands` | `false` | 保持 false：不开放任何 shell 执行 |
| `maxPromptBytes` | `262144` | 单条消息上限 |
| `maxHistoryMessages` | `300` | 历史条数上限 |

---

## 五、安全边界

- **端到端加密**：ECDH P-256 + HKDF-SHA256 + AES-256-GCM，密钥不上网；隧道与网关都解不开内容。
- **配对防护**：6 位码、5 分钟过期、一次性、用后自动换新；二维码内含电脑公钥，手机可比对防中间人。
- **方法白名单**：只暴露 11 个方法（status、会话列表/历史/新建/归档/发送/取消、工作区列表/切换、模型列表/选择）。**没有** shell、PTY、任意文件读写。
- **只监听回环**：网关绑 `127.0.0.1`，公网可达完全依赖出站隧道，电脑本身不开放入站端口。
- **路径脱敏**：工作区只回末级目录名，不泄露完整路径。
- **不落盘对话**：手机端只在 localStorage 存密钥与会话 id，正文每次从电脑拉取。

---

## 六、常见问题

**① 网关起来了但手机打不开**
看 `pair.json` 的 `publicUrl` 是否是 `*.app.lhr.life`。若出现 `admin.localhost.run`，说明是老版本的地址解析 bug（应匹配 `lhr.life`，并排除管理面板域名）。

**② 隧道反复断开，日志 `connect_to localhost port ... failed`**
Windows 上 SSH 会把 `localhost` 解析成 IPv6 `::1`，而网关只监听 IPv4。必须写成 `-R 80:127.0.0.1:<port>`（当前代码已修正）。

**③ 端口被占用（EADDRINUSE）**
`netstat -ano | grep :37891` 找占用进程，或把 `port` 改成别的值。

**④ 手机提示无法加密 / 配对失败**
浏览器的 `crypto.subtle` **只在 HTTPS 或 localhost 下可用**。手机必须通过隧道（https）访问；用局域网 http 地址是不行的。

**⑤ 隧道地址每次重启都变**
免费隧道（localhost.run / cloudflare / ngrok）都是临时域名。要固定地址，用 `transport: custom` + 自有域名或 Cloudflare 命名隧道。

**⑥ dsh 的插件面板里看不到这个插件**
插件必须同时登记在 `package.json` 的 `dependencies` 和 `dsh.profile.bundles` 里。用上面的 `dsh plugin ... add` 命令安装会自动登记 dependencies。

**⑦ 侧边栏开关点了没反应 / 隧道开不起来**
先看 `~/.dsh/remote-bridge/tunnel-debug.log` 里的 `sshBin=`：
- 如果是 `C:\Windows\System32\OpenSSH\ssh.exe`（9.5p2），它连上 localhost.run 却**不返回地址**——装 Git for Windows，程序会优先用 Git 的 10.3；
- 如果日志只有 connection id 没有 URL，是 localhost.run 免费服务**限流**（短时间连太多次），等几分钟再开。

**⑧ 从别的面板切回来，状态先显示"未连接"**
已修复：状态缓存在模块级并常驻轮询，切回来会立即显示最新状态。首次打开需要拉一次数据，会短暂显示灰色"读取中…"。

---

## 七、卸载

```bash
node bin/uninstall.mjs
```

会移除 dependencies 登记、bundles 条目和 node_modules 副本。

设备密钥保留在 `~/.dsh/remote-bridge/`，需要彻底清除请手动删除该目录。

---

## 八、目录结构

```
dsh-remote-bridge/
├── index.js              # 插件入口 apply(ctx, config)，任何异常都不会阻止 dsh 启动
├── cordis.patch.yml      # bundle 层：以相对路径插入 ./index.js
├── lib/
│   ├── config.js         # 配置默认值与校验
│   ├── crypto.js         # ECDH P-256 + HKDF + AES-GCM 信封
│   ├── gateway.js        # HTTP/WS 网关、配对、密文路由、页面托管
│   ├── tunnel.js         # 可插拔隧道（localhost.run/cloudflare/ngrok/custom）
│   ├── methods.js        # 11 个白名单方法（唯一触达 dsh 内部的层）
│   ├── stream.js         # dsh 流式事件 → 手机帧
│   ├── history.js        # 历史三级回退（快照 → readSurface → fzstd）
│   ├── services.js       # dsh 内部服务惰性门面
│   ├── policy.js         # 白名单与输入校验
│   └── store.js          # 设备身份与状态原子写
├── public/index.html     # 手机端单文件页面（含 Claude 字体，打包时内嵌）
└── bin/
    ├── install.mjs       # 源码安装
    └── uninstall.mjs     # 卸载
```

---

MIT License
