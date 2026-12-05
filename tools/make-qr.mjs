/**
 * 生成手机扫码页面。
 *
 * 关键：二维码里只放公网地址 + 电脑公钥，不放配对码。
 * 因为手机页面打开时会自动 GET /api/pair/code 取当前有效码，
 * 所以二维码长期稳定，不会因配对码过期而失效。
 *
 * 用法：node tools/make-qr.mjs
 * 输出：tools/remote-qr.html（用浏览器打开，手机扫码）
 */
import { createRequire } from 'node:module'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const require = createRequire(import.meta.url)
// 依次尝试：项目依赖 → dsh profile 的 node_modules。换机器也能找到。
function loadQRCode() {
  const candidates = [
    join(ROOT, 'bridge', 'node_modules', 'qrcode', 'lib', 'index.js'),
    join(homedir(), '.dsh', 'profiles', 'desktop', 'node_modules', 'qrcode', 'lib', 'index.js'),
  ]
  for (const p of candidates) {
    try { return require(p) } catch { /* 继续找 */ }
  }
  throw new Error('找不到 qrcode 库。请在 bridge/ 下执行 npm install qrcode')
}
const QRCode = loadQRCode()

// DSH_HOME 可覆盖；默认 ~/.dsh，跨 Windows/macOS/Linux
const DS = join(process.env.DSH_HOME || homedir(), '.dsh', 'remote-bridge')
const tunnelPath = join(DS, 'tunnel.json')
const pairPath = join(DS, 'pair.json')

if (!existsSync(tunnelPath)) {
  console.error('找不到 tunnel.json —— 请先启动隧道守护进程：node tools/tunnel-daemon.mjs')
  process.exit(1)
}

const tunnel = JSON.parse(readFileSync(tunnelPath, 'utf8'))
const pair = JSON.parse(readFileSync(pairPath, 'utf8'))
const host = new URL(tunnel.publicUrl).host
const key = new URL(pair.url).searchParams.get('k')

// 不含配对码：手机页面会自己取最新码
// v 参数用于绕过 localhost.run 的页面缓存（换版时改这个值）
const link = `https://${host}/?h=${encodeURIComponent(host)}&k=${key}&v=2`
const svg = await QRCode.toString(link, { type: 'svg', margin: 2, width: 320, color: { dark: '#211F1C', light: '#FFFFFF' } })

const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>扫码连接 dsh</title>
<style>
  :root{--bg:#FBFAF8;--text:#211F1C;--soft:#605C55;--mute:#9B968C;--line:rgba(0,0,0,.08);--accent:#C4633F}
  *{box-sizing:border-box}
  body{margin:0;min-height:100vh;background:var(--bg);color:var(--text);
    font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;
    display:flex;align-items:center;justify-content:center;padding:24px;
    -webkit-font-smoothing:antialiased}
  .card{background:rgba(255,255,255,.82);backdrop-filter:blur(24px) saturate(160%);
    -webkit-backdrop-filter:blur(24px) saturate(160%);
    border:1px solid rgba(255,255,255,.85);border-radius:24px;
    box-shadow:0 16px 48px rgba(72,58,40,.1),inset 0 1px 0 rgba(255,255,255,.95);
    padding:36px 32px;max-width:420px;width:100%;text-align:center}
  h1{font-family:Georgia,"Songti SC",serif;font-size:22px;margin:0 0 6px;font-weight:600}
  .sub{color:var(--soft);font-size:13px;margin:0 0 24px;line-height:1.6}
  .qr{background:#fff;border-radius:16px;padding:16px;display:inline-block;
    box-shadow:0 2px 12px rgba(0,0,0,.06)}
  .qr svg{display:block;width:240px;height:240px}
  .hint{color:var(--mute);font-size:12px;margin:20px 0 16px;line-height:1.7}
  .link{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:11px;color:var(--mute);
    word-break:break-all;background:rgba(127,127,127,.07);border-radius:10px;padding:10px 12px;margin-bottom:16px}
  button{font:inherit;font-size:13px;color:var(--text);cursor:pointer;
    background:rgba(255,255,255,.9);border:1px solid var(--line);border-radius:12px;
    padding:10px 20px;transition:.18s}
  button:hover{background:#fff;transform:translateY(-1px)}
  .ok{color:var(--accent)}
  @media (prefers-color-scheme:dark){
    :root{--bg:#191817;--text:#ECE8E1;--soft:#A9A49B;--mute:#7C776F;--line:rgba(255,255,255,.12)}
    .card{background:rgba(48,46,43,.8);border-color:rgba(255,255,255,.11)}
    .link{background:rgba(255,255,255,.05)}
    button{background:rgba(255,255,255,.06)}
  }
</style>
</head>
<body>
  <div class="card">
    <h1>扫码连接 dsh</h1>
    <p class="sub">用手机相机扫描下方二维码<br>打开后会自动获取最新配对码</p>
    <div class="qr">${svg}</div>
    <p class="hint">二维码长期有效 · 配对码每次打开自动更新<br>需保持电脑上的 dsh 与隧道守护进程运行</p>
    <div class="link" id="linkText">${link.replace(/&/g, '&amp;')}</div>
    <button id="copyBtn">复制链接</button>
  </div>
<script>
document.getElementById('copyBtn').onclick=async()=>{
  const url=${JSON.stringify(link)};
  try{
    await navigator.clipboard.writeText(url);
    const b=document.getElementById('copyBtn');
    b.textContent='已复制';b.classList.add('ok');
    setTimeout(()=>{b.textContent='复制链接';b.classList.remove('ok')},1600);
  }catch{
    prompt('手动复制：',url);
  }
};
</script>
</body>
</html>`

const out = join(HERE, 'remote-qr.html')
writeFileSync(out, html, 'utf8')
console.log('✅ 已生成:', out)
console.log('   地址:', link)
console.log('   隧道:', tunnel.publicUrl)
