// bridge/lib/store.js — 本地状态持久化（原子写）

import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, chmodSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { generateIdentity } from './crypto.js'

const DS_HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
export const STORE_DIR = join(DS_HOME, 'remote-bridge')
const DEVICE_FILE = join(STORE_DIR, 'device.json')
const STATE_FILE = join(STORE_DIR, 'state.json')

function ensureDir() {
  if (!existsSync(STORE_DIR)) mkdirSync(STORE_DIR, { recursive: true })
}

function readJson(file, fallback) {
  try {
    if (!existsSync(file)) return fallback
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

function atomicWrite(file, data) {
  ensureDir()
  const tmp = file + '.tmp'
  writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8')
  try { chmodSync(tmp, 0o600) } catch { /* Windows 忽略 */ }
  renameSync(tmp, file)
}

/** 加载或创建设备身份（持久 X25519 密钥对） */
export function loadDevice() {
  let dev = readJson(DEVICE_FILE, null)
  if (!dev || !dev.privateKey || !dev.publicKey || !dev.deviceId) {
    const keys = generateIdentity()
    dev = {
      deviceId: 'dev-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10),
      ...keys,
      createdAt: new Date().toISOString(),
    }
    atomicWrite(DEVICE_FILE, dev)
  }
  return dev
}

/** 读取运行状态（活动工作区等） */
export function loadState() {
  return readJson(STATE_FILE, { activeWorkspaceId: null, pairedClients: [] })
}

export function saveState(state) {
  atomicWrite(STATE_FILE, state)
}

// 内存缓存：session.list 等方法每次都要读 activeWorkspaceId，
// 而 state.json 只在 switch 时变，没必要每次同步 readFileSync+JSON.parse。
let activeWsCache = null
let activeWsMtime = 0
export function setActiveWorkspace(workspaceId) {
  const s = loadState()
  s.activeWorkspaceId = workspaceId || null
  saveState(s)
  activeWsCache = s.activeWorkspaceId
  try { activeWsMtime = statSync(STATE_FILE).mtimeMs } catch { activeWsMtime = 0 }
}

export function getActiveWorkspace() {
  try {
    const mtime = statSync(STATE_FILE).mtimeMs
    if (activeWsCache !== null && mtime === activeWsMtime) return activeWsCache
    activeWsMtime = mtime
  } catch { /* 文件不存在时回退读取 */ }
  activeWsCache = loadState().activeWorkspaceId
  return activeWsCache
}

export function getStoreInfo() {
  return { storeDir: STORE_DIR, deviceFile: DEVICE_FILE, stateFile: STATE_FILE }
}
