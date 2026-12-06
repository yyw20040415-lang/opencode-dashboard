'use strict';
// auth.js - 零依赖的登录支持：scrypt 密码哈希 + HMAC 签名会话 + 登录节流。
//
// 用法（生成配置值）：
//   node auth.js hash '你的密码'   -> DASHBOARD_PASSWORD_HASH
//   node auth.js secret           -> DASHBOARD_SESSION_SECRET

const crypto = require('crypto');

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;

const DEFAULT_SESSION_HOURS = 12;
const MIN_SESSION_HOURS = 1 / 60;   // 1 分钟，便于测试
const MAX_SESSION_HOURS = 168;      // 7 天

const COOKIE_NAME = 'ocd_sess';

function b64url(input) {
  return Buffer.from(input).toString('base64url');
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(password), salt, 64, {
    N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: SCRYPT_MAXMEM,
  });
  return ['scrypt', SCRYPT_N, SCRYPT_R, SCRYPT_P, b64url(salt), b64url(hash)].join('$');
}

function verifyPassword(password, stored) {
  try {
    const parts = String(stored || '').trim().split('$');
    if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
    const N = Number(parts[1]) | 0;
    const r = Number(parts[2]) | 0;
    const p = Number(parts[3]) | 0;
    if (!N || !r || !p) return false;
    const salt = Buffer.from(parts[4], 'base64url');
    const expected = Buffer.from(parts[5], 'base64url');
    if (!salt.length || !expected.length) return false;
    const actual = crypto.scryptSync(String(password == null ? '' : password), salt, expected.length, {
      N, r, p, maxmem: SCRYPT_MAXMEM,
    });
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  } catch (e) {
    return false;
  }
}

// 未显式配置 DASHBOARD_SESSION_SECRET 时，用账号 + 哈希派生一个稳定密钥。
// 这样重启不会踢人；改密码或轮换 secret 即全体失效。
function deriveSecret(user, hash) {
  return crypto.createHash('sha256').update('ocd-session-v1:' + String(user) + ':' + String(hash)).digest('hex');
}

function clampHours(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_SESSION_HOURS;
  const hours = Math.min(MAX_SESSION_HOURS, Math.max(MIN_SESSION_HOURS, n));
  return Math.round(hours * 1000) / 1000;
}

function issueSession(options) {
  const opts = options || {};
  const ttlMs = Math.max(1000, Number(opts.ttlMs) || DEFAULT_SESSION_HOURS * 3600 * 1000);
  const now = Date.now();
  const payload = {
    sub: String(opts.user || ''),
    iat: now,
    exp: now + ttlMs,
    jti: crypto.randomBytes(9).toString('hex'),
  };
  const body = b64url(JSON.stringify(payload));
  const sig = b64url(crypto.createHmac('sha256', String(opts.secret || '')).update(body).digest());
  return { token: body + '.' + sig, payload };
}

function readSession(token, secret) {
  if (!token || typeof token !== 'string') return null;
  const dot = token.indexOf('.');
  if (dot <= 0 || dot === token.length - 1) return null;
  const body = token.slice(0, dot);
  const given = token.slice(dot + 1);
  const want = b64url(crypto.createHmac('sha256', String(secret || '')).update(body).digest());
  const a = Buffer.from(given);
  const b = Buffer.from(want);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  let payload;
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch (e) {
    return null;
  }
  if (!payload || typeof payload.exp !== 'number' || payload.exp <= Date.now()) return null;
  return payload;
}

function parseCookies(header) {
  const out = {};
  for (const piece of String(header || '').split(';')) {
    const idx = piece.indexOf('=');
    if (idx <= 0) continue;
    const name = piece.slice(0, idx).trim();
    if (!name) continue;
    const value = piece.slice(idx + 1).trim();
    try { out[name] = decodeURIComponent(value); } catch (e) { out[name] = value; }
  }
  return out;
}

function serializeCookie(name, value, options) {
  const opts = options || {};
  const parts = [name + '=' + encodeURIComponent(String(value == null ? '' : value))];
  if (opts.maxAge != null) parts.push('Max-Age=' + Math.max(0, Math.floor(opts.maxAge)));
  parts.push('Path=' + (opts.path || '/'));
  if (opts.httpOnly !== false) parts.push('HttpOnly');
  if (opts.secure) parts.push('Secure');
  parts.push('SameSite=' + (opts.sameSite || 'Strict'));
  return parts.join('; ');
}

class Throttle {
  constructor(options) {
    const opts = options || {};
    this.maxFailures = Number(opts.maxFailures) > 0 ? Math.floor(Number(opts.maxFailures)) : 5;
    this.windowMs = Number(opts.windowMs) > 0 ? Number(opts.windowMs) : 10 * 60 * 1000;
    this.lockMs = Number(opts.lockMs) > 0 ? Number(opts.lockMs) : 10 * 60 * 1000;
    this.entries = new Map();
  }

  retryAfter(key) {
    const id = String(key || 'unknown');
    const entry = this.entries.get(id);
    if (!entry) return 0;
    const now = Date.now();
    if (entry.lockedUntil && entry.lockedUntil > now) return Math.ceil((entry.lockedUntil - now) / 1000);
    if (entry.lockedUntil && entry.lockedUntil <= now) { this.entries.delete(id); return 0; }
    if (now - entry.firstAt > this.windowMs) { this.entries.delete(id); return 0; }
    return 0;
  }

  fail(key) {
    const id = String(key || 'unknown');
    const now = Date.now();
    this.prune(now);
    const entry = this.entries.get(id);
    if (!entry || now - entry.firstAt > this.windowMs) {
      this.entries.set(id, { count: 1, firstAt: now, lockedUntil: 0 });
      return 0;
    }
    entry.count += 1;
    if (entry.count >= this.maxFailures) {
      entry.lockedUntil = now + this.lockMs;
      return Math.ceil(this.lockMs / 1000);
    }
    return 0;
  }

  succeed(key) {
    this.entries.delete(String(key || 'unknown'));
  }

  prune(now) {
    if (this.entries.size < 512) return;
    const at = now || Date.now();
    for (const [key, entry] of this.entries) {
      const expired = entry.lockedUntil ? entry.lockedUntil <= at : (at - entry.firstAt > this.windowMs);
      if (expired) this.entries.delete(key);
    }
  }
}

module.exports = {
  COOKIE_NAME,
  DEFAULT_SESSION_HOURS,
  MAX_SESSION_HOURS,
  hashPassword,
  verifyPassword,
  deriveSecret,
  clampHours,
  issueSession,
  readSession,
  parseCookies,
  serializeCookie,
  Throttle,
};

if (require.main === module) {
  const cmd = process.argv[2];
  if (cmd === 'hash') {
    const password = process.argv[3];
    if (!password) {
      console.error('用法: node auth.js hash "<密码>"');
      process.exit(1);
    }
    console.log(hashPassword(password));
  } else if (cmd === 'secret') {
    console.log(crypto.randomBytes(32).toString('hex'));
  } else {
    console.log([
      '用法:',
      '  node auth.js hash "<密码>"   生成 DASHBOARD_PASSWORD_HASH',
      '  node auth.js secret          生成 DASHBOARD_SESSION_SECRET',
    ].join('\n'));
  }
}
