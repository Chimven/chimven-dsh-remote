#!/usr/bin/env node
// 卸载 dsh-remote-bridge：移除依赖登记、bundles 条目、node_modules 软链与旧 patch 块
import { existsSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

const DS_HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
const profile = process.argv.includes('--web') ? 'web' : 'desktop'
const profileDir = join(DS_HOME, 'profiles', profile)
const patchPath = join(profileDir, 'cordis.patch.yml')
const pkgPath = join(profileDir, 'package.json')

console.log('[dsh-remote-bridge] 开始卸载')

// 1) package.json：移除 dependencies 与 bundles 登记
if (existsSync(pkgPath)) {
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
    let changed = false
    if (pkg.dependencies && pkg.dependencies['dsh-remote-bridge']) {
      delete pkg.dependencies['dsh-remote-bridge']
      changed = true
      console.log('已从 dependencies 移除')
    }
    const bundles = pkg.dsh?.profile?.bundles
    if (Array.isArray(bundles)) {
      const i = bundles.indexOf('dsh-remote-bridge')
      if (i >= 0) { bundles.splice(i, 1); changed = true; console.log('已从 bundles 移除') }
    }
    if (changed) writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8')
  } catch (e) {
    console.warn('更新 package.json 失败:', e.message)
  }
}

// 2) 清理旧版安装器写入 cordis.patch.yml 的 insert 块
if (existsSync(patchPath)) {
  const text = readFileSync(patchPath, 'utf8')
  const cleaned = text.replace(/\n?# dsh-remote-bridge[^\n]*\n- insert:\n(?:[ \t]+[^\n]*\n)*/g, '\n')
  if (cleaned !== text) {
    writeFileSync(patchPath, cleaned, 'utf8')
    console.log(`已清理 ${patchPath}`)
  }
}

// 3) 删除 node_modules 软链（只删链接本身，不动项目目录）
const installed = join(profileDir, 'node_modules', 'dsh-remote-bridge')
if (existsSync(installed)) {
  try {
    rmSync(installed, { recursive: true, force: true })
    console.log(`已删除 ${installed}`)
  } catch (e) {
    console.warn('删除软链失败:', e.message)
  }
}

console.log('注意：~/.dsh/remote-bridge/ 下的设备密钥未删除（如需彻底清除请手动移除）。')
