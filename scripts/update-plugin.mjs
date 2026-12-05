#!/usr/bin/env node
// 打包当前 bridge/ 并安装到 dsh profile（真实副本，非软链接）
// 用法：node scripts/update-plugin.mjs [--profile desktop|web]
import { execFileSync, execSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync, mkdirSync, copyFileSync, rmSync, lstatSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DS_HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
const DSH_CLI = process.env.DSH_CLI || join(
  process.env.LOCALAPPDATA || '',
  'Programs', 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd'
)
const args = process.argv.slice(2)
const profile = args.includes('--web') ? 'web' : 'desktop'

function log(...a) { console.log('[update-plugin]', ...a) }

// 0) 把手机页面复制进插件，让包自包含（换电脑装上就能用，不依赖 GitHub Pages）
const appHtml = join(ROOT, 'app', 'index.html')
const publicDir = join(ROOT, 'bridge', 'public')
if (existsSync(appHtml)) {
  mkdirSync(publicDir, { recursive: true })
  copyFileSync(appHtml, join(publicDir, 'index.html'))
  log('已内嵌手机页面 → bridge/public/index.html')
} else {
  log('警告：未找到 app/index.html，插件将不自带页面')
}

// 1) 打包
const cacheDir = join(ROOT, '.cache')
mkdirSync(cacheDir, { recursive: true })
log('打包 bridge/ …')
const packOut = execFileSync('npm', ['pack', '--pack-destination', cacheDir], {
  cwd: join(ROOT, 'bridge'),
  encoding: 'utf8',
  shell: process.platform === 'win32',
})
const tgzName = packOut.trim().split('\n').pop()
const tgz = join(cacheDir, tgzName)
if (!existsSync(tgz)) throw new Error('打包失败: ' + tgzName)
log('已生成', tgzName)

// 2) 安装到 profile
if (!existsSync(DSH_CLI)) {
  log('找不到 dsh CLI，请手动执行：')
  log(`  dsh plugin --profile ${profile} add "file:${tgz}"`)
  process.exit(1)
}
log('安装到 profile:', profile)
const q = (s) => `"${s}"`

// 版本号不变时 pnpm 会认为已安装而跳过，必须先移除并清掉残留目录
try {
  execSync(`${q(DSH_CLI)} plugin --profile ${profile} remove dsh-remote-bridge`, { stdio: 'ignore' })
} catch { /* 未安装时忽略 */ }
try {
  const modDir = join(DS_HOME, 'profiles', profile, 'node_modules', 'dsh-remote-bridge')
  if (existsSync(modDir)) rmSync(modDir, { recursive: true, force: true })
} catch { /* ignore */ }

execSync(`${q(DSH_CLI)} plugin --profile ${profile} add ${q('file:' + tgz)}`, { stdio: 'inherit' })
// 校验是否装成真实副本
const modDir = join(DS_HOME, 'profiles', profile, 'node_modules', 'dsh-remote-bridge')
if (existsSync(modDir)) {
  const st = lstatSync(modDir)
  log(st.isSymbolicLink() ? '⚠ 安装成了符号链接' : '✅ 已装为真实副本')
  log('含页面:', existsSync(join(modDir, 'public', 'index.html')))
  log('含客户端面板:', existsSync(join(modDir, 'client', 'index.js')))
}

// 3) 确保 bundles 里有它（pnpm 不会动这个字段）
const pkgPath = join(DS_HOME, 'profiles', profile, 'package.json')
const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
pkg.dsh = pkg.dsh || {}
pkg.dsh.profile = pkg.dsh.profile || {}
const bundles = pkg.dsh.profile.bundles
if (Array.isArray(bundles) && !bundles.includes('dsh-remote-bridge')) {
  bundles.push('dsh-remote-bridge')
  writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8')
  log('已补登 bundles')
}

log('完成。重启 dsh 生效。')
