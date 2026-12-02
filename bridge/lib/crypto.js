// bridge/lib/crypto.js — E2E 加密核心
// ECDH P-256 (raw uncompressed 公钥) + HKDF-SHA256 + AES-256-GCM
// 选 P-256 而非 X25519：Node 22 WebCrypto 不支持 X25519，而 P-256 两端原生互通。

import {
  createECDH,
  createHash,
  hkdfSync,
  randomBytes,
  createCipheriv,
  createDecipheriv,
  timingSafeEqual,
} from 'node:crypto'

const CURVE = 'prime256v1'
const HKDF_INFO = Buffer.from('dsh-remote-bridge-e2e-v1', 'utf8')
const NONCE_BYTES = 12
const TAG_BYTES = 16

/** 生成持久 ECDH P-256 密钥对，raw base64url（与 WebCrypto 完全互通） */
export function generateIdentity() {
  const ecdh = createECDH(CURVE)
  ecdh.generateKeys()
  return {
    // 65 字节未压缩公钥 04||X||Y
    publicKey: ecdh.getPublicKey('base64url'),
    // 32 字节私钥标量
    privateKey: ecdh.getPrivateKey('base64url'),
  }
}

/**
 * ECDH + HKDF 派生 32 字节 AES-256 会话密钥
 * @param {string} localPrivate 我方私钥 base64url (32B)
 * @param {string} remotePublic 对方公钥 base64url (65B, 04||X||Y)
 */
export function deriveSessionKey(localPrivate, remotePublic) {
  const ecdh = createECDH(CURVE)
  ecdh.setPrivateKey(Buffer.from(localPrivate, 'base64url'))
  const shared = ecdh.computeSecret(Buffer.from(remotePublic, 'base64url'))
  // Node hkdfSync：摘要名小写；salt 空 buffer 与 WebCrypto 空 salt 等价
  const derived = hkdfSync('sha256', shared, Buffer.alloc(0), HKDF_INFO, 32)
  return Buffer.from(derived)
}

/** 加密 JSON 对象 -> 信封（iv/ct/tag 为标准 base64，与手机端一致） */
export function seal(sessionKey, payload) {
  const iv = randomBytes(NONCE_BYTES)
  const cipher = createCipheriv('aes-256-gcm', sessionKey, iv)
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8')
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()])
  const tag = cipher.getAuthTag()
  return { v: 1, iv: iv.toString('base64'), ct: ct.toString('base64'), tag: tag.toString('base64') }
}

/** 解密信封；认证失败抛错（不泄露细节） */
export function open(sessionKey, envelope) {
  if (!envelope || envelope.v !== 1) throw new Error('E bad envelope version')
  const iv = Buffer.from(envelope.iv, 'base64')
  const tag = Buffer.from(envelope.tag, 'base64')
  const ct = Buffer.from(envelope.ct, 'base64')
  if (iv.length !== NONCE_BYTES || tag.length !== TAG_BYTES) throw new Error('E bad envelope size')
  const decipher = createDecipheriv('aes-256-gcm', sessionKey, iv)
  decipher.setAuthTag(tag)
  const plaintext = Buffer.concat([decipher.update(ct), decipher.final()])
  return JSON.parse(plaintext.toString('utf8'))
}

/** 常量时间比较 */
export function safeEqual(a, b) {
  const ba = Buffer.from(String(a))
  const bb = Buffer.from(String(b))
  if (ba.length !== bb.length) return false
  return timingSafeEqual(ba, bb)
}

/** 6 位数字配对码 */
export function generatePairCode() {
  return String(randomBytes(4).readUInt32BE(0) % 1000000).padStart(6, '0')
}

/** 32 字节随机会话 id */
export function randomId() {
  return randomBytes(16).toString('hex')
}

/** SHA-256 前缀（日志脱敏） */
export function hashPrefix(value) {
  return createHash('sha256').update(String(value)).digest('hex').slice(0, 8)
}
