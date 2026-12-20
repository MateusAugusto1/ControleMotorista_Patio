const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { promisify } = require('util');

const scrypt = promisify(crypto.scrypt);

const COOKIE = 'patio_session';
const SESSION_SECONDS = 12 * 60 * 60;
const MIN_PASSWORD = 8;

// Perfil recomendado pela OWASP com 32 MB por cálculo, viável em servidores pequenos.
const SCRYPT = { N: 2 ** 15, r: 8, p: 3, keylen: 32 };

// Senhas publicadas em versões antigas do projeto: continuam entrando, mas exigem troca imediata.
const PUBLISHED_PASSWORDS = ['admin123', 'conf12345', 'conf22345', 'conf32345'];
const PUBLISHED_SECRET = 'troque-este-segredo-em-producao';

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const { N, r, p, keylen } = SCRYPT;
  const key = await scrypt(password, salt, keylen, { N, r, p, maxmem: 256 * N * r });
  return `scrypt$${N}$${r}$${p}$${salt.toString('base64url')}$${key.toString('base64url')}`;
}

async function verifyPassword(password, stored) {
  if (!String(stored).startsWith('scrypt$')) return safeEqual(sha256(password), stored);
  const [, N, r, p, salt, key] = stored.split('$');
  const expected = Buffer.from(key, 'base64url');
  const actual = await scrypt(password, Buffer.from(salt, 'base64url'), expected.length, { N: +N, r: +r, p: +p, maxmem: 256 * N * r });
  return crypto.timingSafeEqual(actual, expected);
}

const isLegacyHash = (stored) => !String(stored).startsWith('scrypt$');
const isPublishedPassword = (password) => PUBLISHED_PASSWORDS.includes(password);
const hasPublishedPassword = (user) => PUBLISHED_PASSWORDS.some((p) => sha256(p) === user.passwordHash);

/** Segredo das sessões: variável de ambiente ou um valor aleatório gerado e guardado em data/. */
function loadSecret(dataDir) {
  const fromEnv = process.env.JWT_SECRET;
  if (fromEnv && fromEnv !== PUBLISHED_SECRET) return fromEnv;
  const file = path.join(dataDir, 'session.key');
  if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8').trim();
  const secret = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(file, secret, { mode: 0o600 });
  return secret;
}

function createSessions(secret) {
  const sign = (data) => crypto.createHmac('sha256', secret).update(data).digest('base64url');
  return {
    issue(user) {
      const head = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
      const payload = { sub: user.id, ver: user.tokenVersion || 0, exp: Math.floor(Date.now() / 1000) + SESSION_SECONDS };
      const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
      return `${head}.${body}.${sign(`${head}.${body}`)}`;
    },
    /** Devolve o usuário atual do banco: perfil alterado ou acesso desativado valem na hora. */
    resolve(token, users) {
      const [head, body, signature] = String(token || '').split('.');
      if (!signature || !safeEqual(sign(`${head}.${body}`), signature)) return null;
      try {
        const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
        if (!(payload.exp > Date.now() / 1000)) return null;
        const user = users.find((u) => u.id === payload.sub);
        return user && user.active !== false && (user.tokenVersion || 0) === payload.ver ? user : null;
      } catch {
        return null;
      }
    },
  };
}

function readSessionCookie(req) {
  const hit = String(req.headers.cookie || '').split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`));
  return hit ? hit.slice(COOKIE.length + 1) : '';
}

function sessionCookie(req, token) {
  const https = req.socket.encrypted || String(req.headers['x-forwarded-proto'] || '').startsWith('https');
  return `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${token ? SESSION_SECONDS : 0}${https ? '; Secure' : ''}`;
}

/** Limite de tentativas em memória (janela fixa). */
function createRateLimiter(max, windowMs) {
  const hits = new Map();
  const current = (key) => {
    const entry = hits.get(key);
    if (entry && entry.resetAt > Date.now()) return entry;
    hits.delete(key);
    return null;
  };
  return {
    blocked: (key) => (current(key)?.count || 0) >= max,
    hit(key) {
      if (hits.size > 5000) for (const k of hits.keys()) current(k);
      const entry = current(key) || { count: 0, resetAt: Date.now() + windowMs };
      entry.count += 1;
      hits.set(key, entry);
    },
    clear: (key) => hits.delete(key),
  };
}

module.exports = {
  MIN_PASSWORD, hashPassword, verifyPassword, isLegacyHash, isPublishedPassword, hasPublishedPassword,
  loadSecret, createSessions, readSessionCookie, sessionCookie, createRateLimiter,
};
