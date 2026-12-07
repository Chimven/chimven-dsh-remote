#!/usr/bin/env node
// dsh-remote-bridge 安装器
// 用法：node install.mjs [--profile desktop|web] [--gateway none] [--port 37891]
//       node install.mjs --qr   （仅生成二维码，不安装）

import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, readdirSync, statSync, lstatSync, rmSync, symlinkSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join, dirname, resolve } from 'node:path'
import { homedir } from 'node:os'
import { createRequire } from 'node:module'
import { spawnSync } from 'node:child_process'
import { loadDevice } from '../lib/store.js'
import { pairingUrl } from '../lib/tunnel.js'

const DS_HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
const args = process.argv.slice(2)
const getArg = (name, def) => {
  const i = args.indexOf(name)
  return i >= 0 && args[i + 1] ? args[i + 1] : def
}
const has = (name) => args.includes(name)

const profile = getArg('--profile', 'desktop')
const port = Number(getArg('--port', '37891'))
const transport = getArg('--transport', 'auto')
const pagesUrl = getArg('--pages', 'https://chimven.github.io/chimven-dsh-remote/')

function log(...a) { console.log('[dsh-remote-bridge]', ...a) }

async function main() {
  const qrOnly = has('--qr')
  log(qrOnly ? '生成示例二维码（不修改 dsh 配置）' : '开始安装 dsh-remote-bridge')

  // 1. 设备身份
  const device = loadDevice()
  log(`设备 ID: ${device.deviceId}`)
  log(`公钥: ${device.publicKey.slice(0, 24)}...`)

  if (!qrOnly) {
    // 2. 安装到 dsh profile 的 node_modules
    const profileDir = join(DS_HOME, 'profiles', profile)
    if (!existsSync(profileDir)) {
      log(`警告：profile 目录不存在 ${profileDir}，只做本地安装`)
    } else {
      const targetDir = join(profileDir, 'node_modules', 'dsh-remote-bridge')
      mkdirSync(targetDir, { recursive: true })
      const srcDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
      // 把手机页面复制进插件，保证插件自包含（网关会从 public/ 托管页面）
      try {
        const appHtml = resolve(srcDir, '../app/index.html')
        if (existsSync(appHtml)) {
          mkdirSync(join(srcDir, 'public'), { recursive: true })
          copyFileSync(appHtml, join(srcDir, 'public', 'index.html'))
        }
      } catch { /* ignore */ }
      for (const item of ['index.js', 'package.json', 'cordis.patch.yml', 'icon.svg', 'README.md', 'INSTALL.md', 'client', 'lib', 'public']) {
        const s = join(srcDir, item)
        const d = join(targetDir, item)
        if (!existsSync(s)) continue
        if (item === 'lib' || item === 'client' || item === 'public') copyDir(s, d)
        else copyFileSync(s, d)
      }
      log(`已安装到 ${targetDir}`)

      // 3. 注册到 profile 的 bundle 列表（DSH 只加载 bundles 里的插件）
      registerBundle(profileDir)
      // 4. 清理旧版安装器写入的 profile patch 块（避免重复插入同一 id）
      cleanupLegacyPatch(join(profileDir, 'cordis.patch.yml'))
    }
  }

  // 4. 生成配对二维码
  const code = qrOnly ? '000000' : (await import('../lib/crypto.js')).generatePairCode()
  const url = pairingUrl(`http://127.0.0.1:${port}`, code, device.publicKey, pagesUrl)
  log(qrOnly ? '二维码链接（示例，实际地址以插件启动日志为准）:' : '二维码链接（本地示例）:')
  log(url)
  log('提示：插件启动后会打印真实的公网地址与配对码，以那个为准扫码。')

  if (qrOnly) {
    log('（--qr 模式未修改任何 dsh 配置）')
    return
  }
  log('安装完成。请重启 dsh，插件会自动启动网关与公网隧道。')
  log('配对信息在插件启动日志中，或访问面板路由 /dsh-remote-bridge/status')
}

function copyDir(src, dst) {
  mkdirSync(dst, { recursive: true })
  for (const name of readdirSync(src)) {
    const s = join(src, name)
    const d = join(dst, name)
    if (statSync(s).isDirectory()) copyDir(s, d)
    else copyFileSync(s, d)
  }
}

/**
 * 注册插件，两处都要写：
 *   1) dependencies —— dsh 的插件面板靠这里列出插件；用 link: 指向本项目，改动即时生效
 *   2) dsh.profile.bundles —— dsh 实际加载插件的入口
 * 并在 node_modules 建 junction（Windows 下不需要管理员权限）
 */
function registerBundle(profileDir) {
  const pkgPath = join(profileDir, 'package.json')
  if (!existsSync(pkgPath)) { log('警告：profile package.json 不存在，跳过注册'); return }
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
  pkg.dsh = pkg.dsh || {}
  pkg.dsh.profile = pkg.dsh.profile || {}
  const bundles = pkg.dsh.profile.bundles
  if (!Array.isArray(bundles)) { log('警告：dsh.profile.bundles 不是数组，跳过注册'); return }

  const srcDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  let changed = false

  // 1) dependencies 登记（插件面板可见）
  pkg.dependencies = pkg.dependencies || {}
  if (!pkg.dependencies['dsh-remote-bridge']) {
    pkg.dependencies['dsh-remote-bridge'] = 'link:' + srcDir.replace(/\\/g, '/')
    changed = true
    log('已登记到 dependencies（link）')
  }

  // 2) bundles 登记（实际加载）
  if (!bundles.includes('dsh-remote-bridge')) {
    bundles.push('dsh-remote-bridge')
    changed = true
    log('已注册到 bundles 列表')
  }

  if (changed) writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8')

  // 3) node_modules 软链（junction）
  const targetDir = join(profileDir, 'node_modules', 'dsh-remote-bridge')
  try {
    const st = lstatSync(targetDir)
    if (st.isSymbolicLink()) {
      log('node_modules 已是链接，跳过')
    } else {
      rmSync(targetDir, { recursive: true, force: true })
      symlinkSync(srcDir, targetDir, 'junction')
      log('已创建 node_modules 符号链接')
    }
  } catch {
    try {
      symlinkSync(srcDir, targetDir, 'junction')
      log('已创建 node_modules 符号链接')
    } catch (e) {
      log(`创建符号链接失败（可手动执行 dsh plugin --profile ${profile} add "link:${srcDir}"）: ${e.message}`)
    }
  }
}

/** 清理旧版安装器写入 profile cordis.patch.yml 的 insert 块（会造成重复注册） */
function cleanupLegacyPatch(patchPath) {
  if (!existsSync(patchPath)) return
  const content = readFileSync(patchPath, 'utf8')
  if (!content.includes('id: dsh-remote-bridge')) return
  // 删除从注释行到该 insert 块结束
  const cleaned = content.replace(/\n?# dsh-remote-bridge[^\n]*\n- insert:\n(?:[ \t]+[^\n]*\n)*/g, '\n')
  if (cleaned !== content) {
    writeFileSync(patchPath, cleaned, 'utf8')
    log('已清理 profile patch 中的旧 insert 块（改用 bundles 注册）')
  }
}

main().catch((e) => {
  console.error('[dsh-remote-bridge] 安装失败:', e?.stack || e)
  process.exit(1)
})
