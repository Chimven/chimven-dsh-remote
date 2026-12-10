// bridge/lib/cert.js — 局域网 HTTPS 自签证书（零依赖，Node 内置 crypto）
//
// 为什么需要：浏览器的 crypto.subtle 只在安全上下文可用，局域网 HTTP 无法配对。
// 证书必须包含局域网 IP 的 SAN（Subject Alternative Name），否则现代浏览器拒绝。
// 证书按 IP 集合生成并持久化到 ~/.dsh/remote-bridge/，IP 变了才重新生成。

import { generateKeyPairSync, createHash, sign, randomBytes, X509Certificate } from 'node:crypto'
import { readFileSync, writeFileSync, existsSync, mkdirSync, chmodSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { networkInterfaces } from 'node:os'
import { STORE_DIR } from './store.js'

const KEY_FILE = join(STORE_DIR, 'lan-key.pem')
const CERT_FILE = join(STORE_DIR, 'lan-cert.pem')
const META_FILE = join(STORE_DIR, 'lan-cert-meta.json')

// 虚拟网卡名特征：开关虚拟机/WSL/Docker 会导致 IP 列表变化，
// 若把它们写进证书 SAN 会频繁触发证书重建、用户要反复信任（M6）。
const VIRTUAL_NIC = /vmware|hyper-v|vethernet|wsl|docker|virtualbox|vbox|tap|tun|loopback|蓝牙|bluetooth/i

/** 获取本机物理网卡的非内部 IPv4 地址（排除虚拟网卡与 169.254 自动配置） */
export function lanAddresses() {
  const out = []
  for (const [name, addrs] of Object.entries(networkInterfaces())) {
    if (VIRTUAL_NIC.test(name)) continue
    for (const a of addrs || []) {
      if (a.family !== 'IPv4' || a.internal) continue
      if (a.address.startsWith('169.254.')) continue
      out.push(a.address)
    }
  }
  return [...new Set(out)].sort()
}

// ---- 最小 DER 编码器 ----
function derLen(n) {
  if (n < 128) return Buffer.from([n])
  const b = []
  let x = n
  while (x > 0) { b.unshift(x & 0xff); x >>= 8 }
  return Buffer.from([0x80 | b.length, ...b])
}
function tlv(tag, content) {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content])
}
function seq(...items) { return tlv(0x30, Buffer.concat(items)) }
function setOf(...items) { return tlv(0x31, Buffer.concat(items)) }
function int(n) {
  let x = BigInt(n), b = []
  while (x > 0n) { b.unshift(Number(x & 0xffn)); x >>= 8n }
  if (!b.length) b = [0]
  if (b[0] & 0x80) b.unshift(0)
  return tlv(0x02, Buffer.from(b))
}
function oid(dotted) {
  const p = dotted.split('.').map(Number)
  const b = [p[0] * 40 + p[1]]
  for (const v of p.slice(2)) {
    let x = v, part = [x & 0x7f]; x >>= 7
    while (x > 0) { part.unshift((x & 0x7f) | 0x80); x >>= 7 }
    b.push(...part)
  }
  return tlv(0x06, Buffer.from(b))
}
const NULL = Buffer.from([0x05, 0x00])
const bool = (v) => tlv(0x01, Buffer.from([v ? 0xff : 0x00]))
const bitStr = (data, unused = 0) => tlv(0x03, Buffer.concat([Buffer.from([unused]), data]))
const octet = (data) => tlv(0x04, data)
const utf8 = (s) => tlv(0x0c, Buffer.from(s, 'utf8'))
const ia5 = (s) => tlv(0x16, Buffer.from(s, 'ascii'))
// X.509: 2050 年前用 UTCTime (tag 0x17, YYMMDDHHMMSSZ)，之后用 GeneralizedTime
const time = (d) => {
  const iso = d.toISOString()
  if (d.getUTCFullYear() < 2050) {
    const stamp = iso.slice(0, 19).replace(/[-:T]/g, '').slice(2) + 'Z'  // YYMMDDHHMMSSZ
    return tlv(0x17, Buffer.from(stamp, 'ascii'))
  }
  return tlv(0x18, Buffer.from(iso.replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z'), 'ascii'))
}

const OID = {
  cn: '2.5.4.3',
  rsaEnc: '1.2.840.113549.1.1.1',
  sha256Rsa: '1.2.840.113549.1.1.11',
  basicConstraints: '2.5.29.19',
  keyUsage: '2.5.29.15',
  extKeyUsage: '2.5.29.37',
  san: '2.5.29.17',
  serverAuth: '1.3.6.1.5.5.7.3.1',
}
const algId = (o) => seq(oid(o), NULL)
const name = (cn) => seq(setOf(seq(oid(OID.cn), utf8(cn))))

function ext(o, value, critical = false) {
  const parts = [oid(o)]
  if (critical) parts.push(bool(true))
  parts.push(octet(value))
  return seq(...parts)
}

function ipToBuf(ip) {
  return Buffer.from(ip.split('.').map(Number))
}

/** 生成自签证书，返回 { key, cert, addresses } */
function generate(ips) {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const spki = publicKey.export({ type: 'spki', format: 'der' })

  const notBefore = new Date(Date.now() - 3600e3)
  const notAfter = new Date(Date.now() + 365 * 24 * 3600e3)
  const serial = randomBytes(16).readBigUInt64BE()

  const cn = ips[0] || 'dsh-remote-bridge'
  const sanEntries = [ia5('localhost'), ...ips.map((ip) => tlv(0x87, ipToBuf(ip)))]
  const extensions = seq(
    ext(OID.basicConstraints, seq()),                       // CA:FALSE
    ext(OID.keyUsage, bitStr(Buffer.from([0xa0]), 5), true), // digitalSignature + keyEncipherment
    ext(OID.extKeyUsage, seq(oid(OID.serverAuth))),
    ext(OID.san, seq(...sanEntries)),
  )

  const tbs = seq(
    tlv(0xa0, int(2)),               // version v3
    int(serial),
    algId(OID.sha256Rsa),
    name(cn),                        // issuer = self
    seq(time(notBefore), time(notAfter)),
    name(cn),                        // subject
    spki,
    tlv(0xa3, extensions),
  )

  const signature = sign('sha256', tbs, privateKey)
  const certDer = seq(tbs, algId(OID.sha256Rsa), bitStr(signature))

  const pem = (buf, label) => {
    const b64 = buf.toString('base64').match(/.{1,64}/g).join('\n')
    return `-----BEGIN ${label}-----\n${b64}\n-----END ${label}-----\n`
  }
  return {
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    cert: pem(certDer, 'CERTIFICATE'),
    addresses: ips,
  }
}

function writeSecure(file, data) {
  writeFileSync(file, data, 'utf8')
  try { chmodSync(file, 0o600) } catch { /* Windows 忽略 */ }
}

/** 加载或生成局域网证书；IP 变了自动重建 */
export function ensureLanCert() {
  try { mkdirSync(STORE_DIR, { recursive: true }) } catch { /* ignore */ }
  const ips = lanAddresses()
  if (!ips.length) return null

  try {
    if (existsSync(KEY_FILE) && existsSync(CERT_FILE) && existsSync(META_FILE)) {
      const meta = JSON.parse(readFileSync(META_FILE, 'utf8'))
      if (meta.addresses && JSON.stringify(meta.addresses) === JSON.stringify(ips)) {
        const certPem = readFileSync(CERT_FILE, 'utf8')
        // H4：证书剩余有效期 <30 天就重建，避免一年后静默失效
        const x509 = new X509Certificate(certPem)
        const daysLeft = (new Date(x509.validTo).getTime() - Date.now()) / 86400000
        if (daysLeft > 30) {
          return { key: readFileSync(KEY_FILE, 'utf8'), cert: certPem, addresses: ips }
        }
      }
    }
  } catch { /* 重新生成 */ }

  const result = generate(ips)
  writeSecure(KEY_FILE, result.key)
  writeSecure(CERT_FILE, result.cert)
  writeSecure(META_FILE, JSON.stringify({ addresses: ips, createdAt: Date.now() }, null, 2))
  return result
}

export const CERT_PATHS = { KEY_FILE, CERT_FILE, META_FILE }
