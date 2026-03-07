const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { URL } = require('url');

const PORT = process.env.PORT || 4173;
const JWT_SECRET = process.env.JWT_SECRET || 'troque-este-segredo-em-producao';
const DB_PATH = path.join(__dirname, 'data', 'db.json');
const PUBLIC_DIR = path.join(__dirname, 'public');
const UPLOAD_DIR = path.join(__dirname, 'uploads');

const SLA_QUEUE_MIN = Number(process.env.SLA_QUEUE_MIN || 30);
const SLA_DOCK_MIN = Number(process.env.SLA_DOCK_MIN || 120);
const SLA_YARD_MIN = Number(process.env.SLA_YARD_MIN || 360);

const clients = new Set();
const statuses = ['Não liberado', 'Em carregamento', 'Liberado', 'Bloqueado'];

function nowIso() { return new Date().toISOString(); }
function todayIso() {
  const now = new Date();
  const tz = now.getTimezoneOffset() * 60000;
  return new Date(now.getTime() - tz).toISOString().slice(0, 10);
}
function normDate(raw, fallback = todayIso()) {
  const v = String(raw || '').slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : fallback;
}

function isValidIsoDate(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(value || ''));
}

function requireValidOperationDate(raw) {
  const value = String(raw || '').slice(0, 10);
  if (!isValidIsoDate(value)) {
    return null;
  }
  return value;
}


function normDateTime(raw, fallback = null) {
  if (!raw) return fallback;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return fallback;
  return parsed.toISOString();
}

function normDriverId(raw) {
  return String(raw || '').trim().toUpperCase();
}

function linkedDriverNameById(records, driverId) {
  const id = normDriverId(driverId);
  if (!id) return '';
  const hit = (records || []).find((r) => normDriverId(r.driverId) === id && String(r.driverName || '').trim());
  return hit ? String(hit.driverName || '').trim() : '';
}

function normStatus(raw, fallback = 'Não liberado') {
  const v = String(raw || '').trim();
  if (statuses.includes(v)) return v;
  if (['Aguardando triagem', 'No pátio'].includes(v)) return 'Não liberado';
  return fallback;
}
function roleOf(user) { return user?.role === 'admin' ? 'admin' : 'conferente'; }

function hashPassword(password) {
  return crypto.createHash('sha256').update(password).digest('hex');
}
function base64url(input) {
  return Buffer.from(input).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}
function signJwt(payload) {
  const head = base64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = base64url(JSON.stringify(payload));
  const data = `${head}.${body}`;
  const sig = crypto.createHmac('sha256', JWT_SECRET).update(data).digest('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
  return `${data}.${sig}`;
}
function verifyJwt(token) {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [h, p, s] = parts;
  const sig = crypto.createHmac('sha256', JWT_SECRET).update(`${h}.${p}`).digest('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
  if (sig !== s) return null;
  try {
    const parsed = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
    if (parsed.exp && Date.now() > parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}

function ensureInfra() {
  if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  if (!fs.existsSync(DB_PATH)) {
    const initial = {
      users: [
        { id: 'seed-admin-id', name: 'Administrador', username: 'admin', passwordHash: hashPassword('admin123'), role: 'admin', createdAt: nowIso() },
        { id: 'seed-conf-1', name: 'Conferente 1', username: 'conferente1', passwordHash: hashPassword('conf12345'), role: 'conferente', createdAt: nowIso() },
        { id: 'seed-conf-2', name: 'Conferente 2', username: 'conferente2', passwordHash: hashPassword('conf22345'), role: 'conferente', createdAt: nowIso() },
        { id: 'seed-conf-3', name: 'Conferente 3', username: 'conferente3', passwordHash: hashPassword('conf32345'), role: 'conferente', createdAt: nowIso() },
      ],
      records: [],
      gateLogs: [],
      calls: [],
      messages: [],
      templates: [
        { id: 'tpl-doca', title: 'Dirija-se à doca', text: 'Caminhão {{plate}}, dirija-se à doca {{dock}}.' },
        { id: 'tpl-fila', title: 'Aguarde na fila', text: 'Caminhão {{plate}}, aguarde na fila de chamada.' },
        { id: 'tpl-doc', title: 'Documento pendente', text: 'Documento pendente para cliente {{client}}. Favor regularizar.' },
      ],
      incidents: [],
      visitors: [],
      clients: [{ id: crypto.randomUUID(), name: 'Cliente Exemplo' }],
      carriers: [{ id: crypto.randomUUID(), name: 'Transportadora Exemplo' }],
      settings: {
        docks: [
          { id: crypto.randomUUID(), name: 'Doca 1', priority: 1, maxDockMinutes: SLA_DOCK_MIN, shift: '1º turno' },
          { id: crypto.randomUUID(), name: 'Doca 2', priority: 2, maxDockMinutes: SLA_DOCK_MIN, shift: '2º turno' },
        ],
        sla: { queueMin: SLA_QUEUE_MIN, dockMin: SLA_DOCK_MIN, yardMin: SLA_YARD_MIN },
      },
      exceptionActions: [],
    };
    fs.writeFileSync(DB_PATH, JSON.stringify(initial, null, 2));
  }
}
function loadDb() {
  ensureInfra();
  const db = JSON.parse(fs.readFileSync(DB_PATH, 'utf8'));
  db.records ||= [];
  db.gateLogs ||= [];
  db.calls ||= [];
  db.messages ||= [];
  db.templates ||= [];
  db.incidents ||= [];
  db.visitors ||= [];
  db.clients ||= [];
  db.carriers ||= [];
  db.settings ||= { docks: [], sla: { queueMin: SLA_QUEUE_MIN, dockMin: SLA_DOCK_MIN, yardMin: SLA_YARD_MIN } };
  db.settings.docks ||= [];
  db.settings.sla ||= { queueMin: SLA_QUEUE_MIN, dockMin: SLA_DOCK_MIN, yardMin: SLA_YARD_MIN };
  db.exceptionActions ||= [];
  return db;
}
function saveDb(db) { fs.writeFileSync(DB_PATH, JSON.stringify(db, null, 2)); }

function sendJson(res, code, data) {
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
  });
  res.end(JSON.stringify(data));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (c) => {
      body += c;
      if (body.length > 20e6) {
        reject(new Error('Payload muito grande'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try { resolve(body ? JSON.parse(body) : {}); } catch { reject(new Error('JSON inválido')); }
    });
    req.on('error', reject);
  });
}
function getUser(req) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  return verifyJwt(token);
}
function requireAdmin(user, res) {
  if (roleOf(user) !== 'admin') {
    sendJson(res, 403, { error: 'Somente administrador.' });
    return false;
  }
  return true;
}

function broadcast(event, payload) {
  for (const c of clients) {
    c.write(`event: ${event}\n`);
    c.write(`data: ${JSON.stringify(payload)}\n\n`);
  }
}

function pushRecordHistory(record, user, action, changes = []) {
  record.history ||= [];
  record.history.unshift({ id: crypto.randomUUID(), at: nowIso(), user: user.username, role: roleOf(user), action, changes });
}

function computeTurn(isoDate) {
  const h = new Date(isoDate).getHours();
  if (h >= 6 && h < 14) return 'Manhã';
  if (h >= 14 && h < 22) return 'Tarde';
  return 'Noite';
}

function hydrateRecord(r) {
  return {
    ...r,
    operationDate: normDate(r.operationDate, String(r.arrivalTime || '').slice(0, 10) || todayIso()),
    status: normStatus(r.status),
    dock: String(r.dock || r.destination || '').trim(),
    team: String(r.team || '').trim(),
    trailerPlate: String(r.trailerPlate || '').trim().toUpperCase(),
    driverId: normDriverId(r.driverId),
    history: Array.isArray(r.history) ? r.history : [],
    attachments: Array.isArray(r.attachments) ? r.attachments : [],
    checklist: typeof r.checklist === 'object' && r.checklist ? r.checklist : { docOk: false, epiOk: false, nfOk: false, lacreOk: false, tipoCarga: '' },
    delayReason: String(r.delayReason || '').trim(),
    stageTimes: typeof r.stageTimes === 'object' && r.stageTimes ? r.stageTimes : { triagemAt: null, dockAt: null, outAt: null },
    exitTime: normDateTime(r.exitTime, null),
    invoiceNumber: String(r.invoiceNumber || '').trim(),
    sealNumber: String(r.sealNumber || '').trim(),
    createdByRole: r.createdByRole === 'admin' ? 'admin' : 'conferente',
  };
}

function createRecord(input, user) {
  const t = nowIso();
  const status = normStatus(input.status);
  const rec = {
    id: crypto.randomUUID(),
    operationDate: normDate(input.operationDate),
    driverId: normDriverId(input.driverId),
    driverName: String(input.driverName || '').trim(),
    plate: String(input.plate || '').trim().toUpperCase(),
    trailerPlate: String(input.trailerPlate || '').trim().toUpperCase(),
    dock: String(input.dock || '').trim(),
    team: String(input.team || '').trim(),
    carrier: String(input.carrier || '').trim(),
    client: String(input.client || '').trim(),
    document: String(input.document || '').trim(),
    invoiceNumber: String(input.invoiceNumber || '').trim(),
    sealNumber: String(input.sealNumber || '').trim(),
    status,
    notes: String(input.notes || '').trim(),
    createdBy: user.username,
    createdByRole: roleOf(user),
    arrivalTime: normDateTime(input.arrivalTime, t),
    loadingStartedAt: normDateTime(input.loadingStartedAt, status === 'Em carregamento' ? t : null),
    releasedAt: normDateTime(input.releasedAt, status === 'Liberado' ? t : null),
    exitTime: normDateTime(input.exitTime, null),
    checklist: {
      docOk: Boolean(input.checklist?.docOk),
      epiOk: Boolean(input.checklist?.epiOk),
      nfOk: Boolean(input.checklist?.nfOk),
      lacreOk: Boolean(input.checklist?.lacreOk),
      tipoCarga: String(input.checklist?.tipoCarga || ''),
    },
    delayReason: String(input.delayReason || ''),
    stageTimes: {
      triagemAt: input.stageTimes?.triagemAt || null,
      dockAt: input.stageTimes?.dockAt || null,
      outAt: input.stageTimes?.outAt || null,
    },
    attachments: [],
    history: [],
    updatedAt: t,
  };
  pushRecordHistory(rec, user, 'created', [
    { field: 'driverId', to: rec.driverId },
    { field: 'driverName', to: rec.driverName },
    { field: 'plate', to: rec.plate },
    { field: 'trailerPlate', to: rec.trailerPlate },
    { field: 'dock', to: rec.dock },
    { field: 'status', to: rec.status },
  ]);
  return rec;
}

function patchRecord(input, current, user) {
  const next = { ...current };
  const changes = [];
  const touch = (field, value) => {
    const before = next[field];
    if (String(before ?? '') !== String(value ?? '')) {
      next[field] = value;
      changes.push({ field, from: before, to: value });
    }
  };

  touch('driverId', normDriverId(input.driverId ?? next.driverId));
  touch('driverName', String(input.driverName ?? next.driverName).trim());
  touch('plate', String(input.plate ?? next.plate).trim().toUpperCase());
  touch('trailerPlate', String(input.trailerPlate ?? next.trailerPlate).trim().toUpperCase());
  touch('dock', String(input.dock ?? next.dock).trim());
  touch('team', String(input.team ?? next.team).trim());
  touch('status', normStatus(input.status ?? next.status));
  touch('operationDate', normDate(input.operationDate, next.operationDate));
  touch('invoiceNumber', String(input.invoiceNumber ?? next.invoiceNumber).trim());
  touch('sealNumber', String(input.sealNumber ?? next.sealNumber).trim());
  touch('arrivalTime', normDateTime(input.arrivalTime, next.arrivalTime));
  touch('loadingStartedAt', normDateTime(input.loadingStartedAt, next.loadingStartedAt));
  touch('releasedAt', normDateTime(input.releasedAt, next.releasedAt));
  touch('exitTime', normDateTime(input.exitTime, next.exitTime));

  if (roleOf(user) === 'admin') {
    touch('carrier', String(input.carrier ?? next.carrier).trim());
    touch('client', String(input.client ?? next.client).trim());
    touch('document', String(input.document ?? next.document).trim());
    touch('notes', String(input.notes ?? next.notes).trim());
    touch('delayReason', String(input.delayReason ?? next.delayReason).trim());
    if (input.checklist) {
      const checklist = {
        docOk: Boolean(input.checklist.docOk ?? next.checklist?.docOk),
        epiOk: Boolean(input.checklist.epiOk ?? next.checklist?.epiOk),
        nfOk: Boolean(input.checklist.nfOk ?? next.checklist?.nfOk),
        lacreOk: Boolean(input.checklist.lacreOk ?? next.checklist?.lacreOk),
        tipoCarga: String((input.checklist.tipoCarga ?? next.checklist?.tipoCarga) || ''),
      };
      touch('checklist', checklist);
    }
    if (input.stageTimes) {
      touch('stageTimes', {
        triagemAt: input.stageTimes.triagemAt ?? next.stageTimes?.triagemAt ?? null,
        dockAt: input.stageTimes.dockAt ?? next.stageTimes?.dockAt ?? null,
        outAt: input.stageTimes.outAt ?? next.stageTimes?.outAt ?? null,
      });
    }
  }

  if (next.status === 'Em carregamento' && !next.loadingStartedAt) next.loadingStartedAt = nowIso();
  if (next.status === 'Liberado' && !next.releasedAt) next.releasedAt = nowIso();

  next.updatedAt = nowIso();
  if (changes.length) pushRecordHistory(next, user, 'updated', changes);
  return next;
}

function saveAttachment(dataUrl, fileName) {
  const m = String(dataUrl || '').match(/^data:(.+);base64,(.+)$/);
  if (!m) throw new Error('Arquivo inválido.');
  const mime = m[1];
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > 8 * 1024 * 1024) throw new Error('Arquivo > 8MB.');
  const ext = (path.extname(fileName || '') || (mime.includes('pdf') ? '.pdf' : '.bin')).replace('.', '');
  const base = path.basename(fileName || 'arquivo', path.extname(fileName || '')).replace(/[^a-zA-Z0-9-_]/g, '_').slice(0, 40) || 'arquivo';
  const outName = `${Date.now()}-${crypto.randomUUID().slice(0, 8)}-${base}.${ext}`;
  fs.writeFileSync(path.join(UPLOAD_DIR, outName), buf);
  return { fileName: outName, url: `/uploads/${outName}`, mime, size: buf.length };
}

function calcReports(records) {
  const byTurn = { Manhã: 0, Tarde: 0, Noite: 0 };
  const byCarrier = {};
  const byDockShift = {};
  const delayReasons = {};
  let totalA = 0, countA = 0;
  let totalB = 0, countB = 0;

  for (const r of records) {
    byTurn[computeTurn(r.arrivalTime || nowIso())] += 1;
    const car = r.carrier || 'Não informado';
    byCarrier[car] = (byCarrier[car] || 0) + 1;

    const dock = r.dock || 'Sem doca';
    const turn = computeTurn(r.arrivalTime || nowIso());
    const key = `${dock} · ${turn}`;
    if (!byDockShift[key]) byDockShift[key] = { key, total: 0, totalMin: 0 };
    byDockShift[key].total += 1;

    if (r.loadingStartedAt && r.arrivalTime) {
      const min = Math.max(0, Math.round((new Date(r.loadingStartedAt) - new Date(r.arrivalTime)) / 60000));
      totalA += min; countA += 1;
    }
    if (r.releasedAt && r.loadingStartedAt) {
      const min = Math.max(0, Math.round((new Date(r.releasedAt) - new Date(r.loadingStartedAt)) / 60000));
      totalB += min; countB += 1;
      byDockShift[key].totalMin += min;
    }

    if (r.delayReason) delayReasons[r.delayReason] = (delayReasons[r.delayReason] || 0) + 1;
  }

  const productivity = Object.values(byDockShift)
    .map((x) => ({ key: x.key, atendimentos: x.total, tempoMedioMin: x.total ? Math.round(x.totalMin / x.total) : 0 }))
    .sort((a, b) => b.atendimentos - a.atendimentos);

  const topDelay = Object.entries(delayReasons).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([reason, qty]) => ({ reason, qty }));

  return {
    byTurn,
    byCarrier: Object.entries(byCarrier).sort((a, b) => b[1] - a[1]).map(([name, qty]) => ({ name, qty })),
    avgQueueToLoadMin: countA ? Math.round(totalA / countA) : 0,
    avgLoadDurationMin: countB ? Math.round(totalB / countB) : 0,
    productivity,
    topDelay,
  };
}

function calcBottlenecks(records) {
  const stages = { portaria: 0, fila: 0, docas: 0, conferencia: 0 };
  for (const r of records) {
    const queue = r.loadingStartedAt && r.arrivalTime ? (new Date(r.loadingStartedAt) - new Date(r.arrivalTime)) / 60000 : 0;
    const dock = r.releasedAt && r.loadingStartedAt ? (new Date(r.releasedAt) - new Date(r.loadingStartedAt)) / 60000 : 0;
    if (queue > 30) stages.fila += 1;
    if (dock > 120) stages.docas += 1;
    if (!r.checklist?.docOk || !r.checklist?.nfOk) stages.portaria += 1;
    if (r.delayReason.toLowerCase().includes('confer')) stages.conferencia += 1;
  }
  return Object.entries(stages).sort((a, b) => b[1] - a[1]).map(([name, qty]) => ({ name, qty }));
}

function calcAlerts(records, slaCfg) {
  const now = Date.now();
  const items = [];
  for (const r of records) {
    if (r.status === 'Liberado') continue;
    const queueMin = r.arrivalTime ? Math.floor((now - new Date(r.arrivalTime).getTime()) / 60000) : 0;
    if (queueMin >= slaCfg.queueMin) items.push({ type: 'fila', recordId: r.id, message: `${r.driverName} > ${slaCfg.queueMin}min na fila`, waitingMin: queueMin });

    if (r.loadingStartedAt) {
      const dockMin = Math.floor((now - new Date(r.loadingStartedAt).getTime()) / 60000);
      if (dockMin >= slaCfg.dockMin) items.push({ type: 'doca', recordId: r.id, message: `${r.driverName} > ${slaCfg.dockMin}min em doca`, waitingMin: dockMin });
    }

    const yardMin = r.arrivalTime ? Math.floor((now - new Date(r.arrivalTime).getTime()) / 60000) : 0;
    if (yardMin >= slaCfg.yardMin) items.push({ type: 'patio', recordId: r.id, message: `${r.driverName} > ${slaCfg.yardMin}min no pátio`, waitingMin: yardMin });
  }
  return items.sort((a, b) => b.waitingMin - a.waitingMin);
}

function calcDockBoard(records) {
  const map = {};
  for (const r of records) {
    const dock = r.dock || 'Sem doca';
    if (!map[dock]) map[dock] = { dock, total: 0, semMovimento: 0, fila: 0, equipes: {} };
    map[dock].total += 1;
    if (r.status === 'Não liberado') map[dock].fila += 1;
    if (!r.loadingStartedAt) map[dock].semMovimento += 1;
    const t = r.team || 'Sem equipe';
    map[dock].equipes[t] = (map[dock].equipes[t] || 0) + 1;
  }
  return Object.values(map).map((d) => ({ ...d, equipes: Object.entries(d.equipes).map(([name, qty]) => ({ name, qty })) }));
}

function buildCsv(records) {
  const headers = ['operationDate', 'driverId', 'driverName', 'plate', 'trailerPlate', 'dock', 'team', 'status', 'carrier', 'client', 'arrivalTime', 'loadingStartedAt', 'releasedAt', 'delayReason'];
  const lines = [headers.join(',')];
  for (const r of records) {
    lines.push(headers.map((h) => `"${String(r[h] ?? '').replace(/"/g, '""')}"`).join(','));
  }
  return lines.join('\n');
}

function buildExcelLike(records) {
  const headers = ['Data', 'ID Motorista', 'Motorista', 'Placa Cavalo', 'Placa Carreta', 'Doca', 'Equipe', 'Status', 'Transportadora', 'Cliente', 'Chegada', 'Início Carga', 'Finalização', 'Saída'];
  const lines = [headers.join('\t')];
  for (const r of records) {
    const row = [
      r.operationDate,
      r.driverId,
      r.driverName,
      r.plate,
      r.trailerPlate,
      r.dock,
      r.team,
      r.status,
      r.carrier,
      r.client,
      r.arrivalTime,
      r.loadingStartedAt,
      r.releasedAt,
      r.exitTime,
    ].map((v) => String(v ?? '').replace(/[\t\n\r]/g, ' '));
    lines.push(row.join('\t'));
  }
  return lines.join('\n');
}


function buildSimplePdf(text) {
  const safe = text.replace(/[()\\]/g, '');
  const content = `BT /F1 10 Tf 40 780 Td (${safe.slice(0, 3000)}) Tj ET`;
  const objects = [];
  const addObj = (body) => { objects.push(body); return objects.length; };
  const o1 = addObj('<< /Type /Catalog /Pages 2 0 R >>');
  const o2 = addObj('<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
  const o3 = addObj('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>');
  const o4 = addObj(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  const o5 = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (let i = 0; i < objects.length; i += 1) {
    offsets.push(pdf.length);
    pdf += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xrefStart = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i += 1) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root ${o1} 0 R >>\nstartxref\n${xrefStart}\n%%EOF`;
  return Buffer.from(pdf, 'binary');
}

function serveStatic(req, res, pathname) {
  const safePath = pathname === '/' ? '/index.html' : pathname;
  const filePath = path.join(PUBLIC_DIR, safePath);
  if (!filePath.startsWith(PUBLIC_DIR)) { res.writeHead(403); res.end('Forbidden'); return; }
  fs.readFile(filePath, (err, content) => {
    if (err) { res.writeHead(404); res.end('Not found'); return; }
    const ext = path.extname(filePath);
    const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json; charset=utf-8', '.svg': 'image/svg+xml' };
    res.writeHead(200, { 'Content-Type': types[ext] || 'text/plain; charset=utf-8' });
    res.end(content);
  });
}
function serveUpload(pathname, res) {
  const filePath = path.join(__dirname, pathname);
  if (!filePath.startsWith(UPLOAD_DIR)) { res.writeHead(403); res.end('Forbidden'); return; }
  fs.readFile(filePath, (err, content) => {
    if (err) { res.writeHead(404); res.end('Not found'); return; }
    const ext = path.extname(filePath).toLowerCase();
    const types = { '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg' };
    res.writeHead(200, { 'Content-Type': types[ext] || 'application/octet-stream' });
    res.end(content);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const { pathname } = url;

  if (req.method === 'OPTIONS') return sendJson(res, 200, { ok: true });
  if (pathname === '/api/health' && req.method === 'GET') return sendJson(res, 200, { ok: true, now: nowIso() });

  if (pathname === '/api/register' && req.method === 'POST') {
    try {
      const body = await readBody(req);
      const db = loadDb();
      const name = String(body.name || '').trim();
      const username = String(body.username || '').trim().toLowerCase();
      const password = String(body.password || '');
      if (!name || !username || password.length < 8) return sendJson(res, 400, { error: 'Senha mínima de 8 caracteres.' });
      if (db.users.some((u) => u.username === username)) return sendJson(res, 409, { error: 'Usuário já existe.' });
      db.users.push({ id: crypto.randomUUID(), name, username, passwordHash: hashPassword(password), role: body.role === 'admin' ? 'admin' : 'conferente', createdAt: nowIso() });
      saveDb(db);
      return sendJson(res, 201, { message: 'Usuário criado.' });
    } catch (error) { return sendJson(res, 400, { error: error.message }); }
  }

  if (pathname === '/api/login' && req.method === 'POST') {
    try {
      const body = await readBody(req);
      const db = loadDb();
      const username = String(body.username || '').trim().toLowerCase();
      const password = String(body.password || '');
      if (!username || !password) return sendJson(res, 400, { error: 'Informe usuário e senha para acessar.' });
      const u = db.users.find((x) => x.username === username);
      if (!u || u.passwordHash !== hashPassword(password)) return sendJson(res, 401, { error: 'Credenciais inválidas.' });
      const normalizedRole = u.role === 'admin' ? 'admin' : 'conferente';
      const selectedRole = body.selectedRole === 'admin' ? 'admin' : 'conferente';
      if (normalizedRole !== selectedRole) return sendJson(res, 403, { error: `Este usuário não pertence ao perfil ${selectedRole}.` });
      const token = signJwt({ sub: u.id, username: u.username, name: u.name, role: normalizedRole, exp: Date.now() + 1000 * 60 * 60 * 12 });
      return sendJson(res, 200, { token, user: { id: u.id, name: u.name, username: u.username, role: normalizedRole } });
    } catch (error) { return sendJson(res, 400, { error: error.message }); }
  }

  if (pathname === '/api/events' && req.method === 'GET') {
    const user = getUser(req) || verifyJwt(url.searchParams.get('token'));
    if (!user) return sendJson(res, 401, { error: 'Não autorizado.' });
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'Access-Control-Allow-Origin': '*' });
    res.write('retry: 3000\n\n');
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return;
  }

  const user = getUser(req);
  if (pathname.startsWith('/api/') && !['/api/login', '/api/register', '/api/health'].includes(pathname) && !user) return sendJson(res, 401, { error: 'Não autorizado.' });

  const db = loadDb();

  // Records
  if (pathname === '/api/records' && req.method === 'GET') {
    const d = normDate(url.searchParams.get('date'), '');
    const list = db.records.map(hydrateRecord).map((r) => ({
      ...r,
      lockedForConferente: roleOf(user) !== 'admin' && r.createdByRole === 'admin',
    }));
    return sendJson(res, 200, d ? list.filter((r) => r.operationDate === d) : list);
  }
  if (pathname === '/api/records' && req.method === 'POST') {
    const body = await readBody(req);
    const validDate = requireValidOperationDate(body.operationDate);
    if (!validDate) return sendJson(res, 400, { error: 'Informe uma data válida no formato YYYY-MM-DD.' });
    body.operationDate = validDate;
    body.driverId = normDriverId(body.driverId);
    const linkedName = linkedDriverNameById(db.records, body.driverId);
    if (linkedName) body.driverName = linkedName;
    const rec = createRecord(body, user);
    if (!rec.driverId || !rec.driverName || !rec.plate || !rec.trailerPlate || !rec.dock) return sendJson(res, 400, { error: 'Preencha ID do motorista, motorista, placa do cavalo, placa da carreta e doca.' });
    if (roleOf(user) !== 'admin') {
      rec.carrier = '';
      rec.client = '';
      rec.document = '';
      rec.notes = '';
      rec.delayReason = '';
    }
    db.records.unshift(rec);
    saveDb(db);
    broadcast('recordsUpdated', { by: user.username });
    return sendJson(res, 201, hydrateRecord(rec));
  }
  const recMatch = pathname.match(/^\/api\/records\/([a-f0-9-]+)$/i);
  if (recMatch && req.method === 'PATCH') {
    const i = db.records.findIndex((r) => r.id === recMatch[1]);
    if (i < 0) return sendJson(res, 404, { error: 'Registro não encontrado.' });
    const patchBody = await readBody(req);
    if (Object.prototype.hasOwnProperty.call(patchBody, 'driverId')) {
      patchBody.driverId = normDriverId(patchBody.driverId);
      const linkedName = linkedDriverNameById(db.records, patchBody.driverId);
      if (linkedName) patchBody.driverName = linkedName;
    }
    const current = hydrateRecord(db.records[i]);
    if (roleOf(user) !== 'admin' && current.createdByRole === 'admin') {
      const allowedTimingFields = ['loadingStartedAt', 'releasedAt', 'arrivalTime', 'exitTime'];
      const keys = Object.keys(patchBody || {});
      const onlyTimingUpdate = keys.length > 0 && keys.every((k) => allowedTimingFields.includes(k));
      if (!onlyTimingUpdate) {
        return sendJson(res, 403, { error: 'Conferente não pode alterar lançamentos feitos por administrador.' });
      }
    }
    if (Object.prototype.hasOwnProperty.call(patchBody, 'operationDate')) {
      const validDate = requireValidOperationDate(patchBody.operationDate);
      if (!validDate) return sendJson(res, 400, { error: 'Data inválida para atualização (use YYYY-MM-DD).' });
      patchBody.operationDate = validDate;
    }
    const next = patchRecord(patchBody, current, user);
    db.records[i] = next;
    saveDb(db);
    broadcast('recordsUpdated', { by: user.username });
    return sendJson(res, 200, hydrateRecord(next));
  }
  if (recMatch && req.method === 'DELETE') {
    if (!requireAdmin(user, res)) return;
    const before = db.records.length;
    db.records = db.records.filter((r) => r.id !== recMatch[1]);
    if (db.records.length === before) return sendJson(res, 404, { error: 'Registro não encontrado.' });
    saveDb(db);
    broadcast('recordsUpdated', { by: user.username });
    return sendJson(res, 200, { ok: true });
  }

  const histMatch = pathname.match(/^\/api\/records\/([a-f0-9-]+)\/history$/i);
  if (histMatch && req.method === 'GET') {
    const rec = db.records.map(hydrateRecord).find((r) => r.id === histMatch[1]);
    return rec ? sendJson(res, 200, rec.history || []) : sendJson(res, 404, { error: 'Registro não encontrado.' });
  }
  const attMatch = pathname.match(/^\/api\/records\/([a-f0-9-]+)\/attachments$/i);
  if (attMatch && req.method === 'POST') {
    const i = db.records.findIndex((r) => r.id === attMatch[1]);
    if (i < 0) return sendJson(res, 404, { error: 'Registro não encontrado.' });
    const record = hydrateRecord(db.records[i]);
    if (roleOf(user) !== 'admin' && record.createdByRole === 'admin') {
      return sendJson(res, 403, { error: 'Conferente não pode alterar lançamento feito por administrador.' });
    }
    const body = await readBody(req);
    const file = saveAttachment(body.dataUrl, body.fileName || 'anexo');
    const rec = record;
    rec.attachments.unshift({ id: crypto.randomUUID(), ...file, uploadedBy: user.username, uploadedAt: nowIso() });
    pushRecordHistory(rec, user, 'attachment_uploaded', [{ field: 'attachment', to: file.fileName }]);
    rec.updatedAt = nowIso();
    db.records[i] = rec;
    saveDb(db);
    broadcast('recordsUpdated', { by: user.username });
    return sendJson(res, 201, rec.attachments[0]);
  }

  // Portaria
  if (pathname === '/api/gate-logs' && req.method === 'GET') {
    const date = normDate(url.searchParams.get('date'), todayIso());
    return sendJson(res, 200, db.gateLogs.filter((g) => normDate(g.date, g.entryAt?.slice(0, 10) || todayIso()) === date));
  }
  if (pathname === '/api/gate-logs' && req.method === 'POST') {
    const body = await readBody(req);
    const log = {
      id: crypto.randomUUID(),
      date: normDate(body.date),
      truckOrder: Number(body.truckOrder || db.gateLogs.length + 1),
      plate: String(body.plate || '').trim().toUpperCase(),
      driverName: String(body.driverName || '').trim(),
      responsible: String(body.responsible || user.username).trim(),
      entryAt: nowIso(),
      exitAt: null,
      status: 'Em portaria',
    };
    db.gateLogs.unshift(log);
    saveDb(db);
    broadcast('gateUpdated', { by: user.username });
    return sendJson(res, 201, log);
  }
  const gateMatch = pathname.match(/^\/api\/gate-logs\/([a-f0-9-]+)$/i);
  if (gateMatch && req.method === 'PATCH') {
    const i = db.gateLogs.findIndex((g) => g.id === gateMatch[1]);
    if (i < 0) return sendJson(res, 404, { error: 'Registro de portaria não encontrado.' });
    const body = await readBody(req);
    db.gateLogs[i] = { ...db.gateLogs[i], ...body, exitAt: body.exitAt || db.gateLogs[i].exitAt || null };
    saveDb(db);
    broadcast('gateUpdated', { by: user.username });
    return sendJson(res, 200, db.gateLogs[i]);
  }

  // Comunicação
  if (pathname === '/api/messages/templates' && req.method === 'GET') return sendJson(res, 200, db.templates);
  if (pathname === '/api/messages' && req.method === 'GET') return sendJson(res, 200, db.messages.slice(0, 60));
  if (pathname === '/api/messages' && req.method === 'POST') {
    const body = await readBody(req);
    const msg = { id: crypto.randomUUID(), text: String(body.text || '').trim(), createdAt: nowIso(), createdBy: user.username };
    if (!msg.text) return sendJson(res, 400, { error: 'Mensagem vazia.' });
    db.messages.unshift(msg);
    saveDb(db);
    broadcast('messagesUpdated', { by: user.username });
    return sendJson(res, 201, msg);
  }

  // Painel de chamadas
  if (pathname === '/api/calls' && req.method === 'GET') return sendJson(res, 200, db.calls.slice(0, 120));
  if (pathname === '/api/calls' && req.method === 'POST') {
    const body = await readBody(req);
    const call = { id: crypto.randomUUID(), order: Number(body.order || db.calls.length + 1), plate: String(body.plate || '').trim().toUpperCase(), status: String(body.status || 'Aguardando').trim(), createdAt: nowIso(), updatedAt: nowIso() };
    db.calls.unshift(call);
    saveDb(db);
    broadcast('callsUpdated', { by: user.username });
    return sendJson(res, 201, call);
  }
  const callMatch = pathname.match(/^\/api\/calls\/([a-f0-9-]+)$/i);
  if (callMatch && req.method === 'PATCH') {
    const i = db.calls.findIndex((c) => c.id === callMatch[1]);
    if (i < 0) return sendJson(res, 404, { error: 'Chamada não encontrada.' });
    const body = await readBody(req);
    db.calls[i] = { ...db.calls[i], ...body, updatedAt: nowIso() };
    saveDb(db);
    broadcast('callsUpdated', { by: user.username });
    return sendJson(res, 200, db.calls[i]);
  }

  // Ocorrências e visitantes
  if (pathname === '/api/incidents' && req.method === 'GET') return sendJson(res, 200, db.incidents.slice(0, 200).map((i) => ({ ...i, trailerPlate: String(i.trailerPlate || '').trim().toUpperCase(), repeatCount: Number(i.repeatCount || 1), photos: Array.isArray(i.photos) ? i.photos : [] })));
  if (pathname === '/api/incidents' && req.method === 'POST') {
    const body = await readBody(req);
    const type = String(body.type || 'ocorrencia').trim();
    const description = String(body.description || '').trim();
    const trailerPlate = String(body.trailerPlate || '').trim().toUpperCase();
    if (type.toLowerCase() === 'carreta recusada') {
      const now = Date.now();
      const windowMs = 1000 * 60 * 20;
      const existingIndex = db.incidents.findIndex((x) => {
        if (String(x.type || '').toLowerCase() !== 'carreta recusada') return false;
        const samePlate = String(x.trailerPlate || '').trim().toUpperCase() === trailerPlate;
        const sameDesc = String(x.description || '').trim().toLowerCase() === description.toLowerCase();
        const recent = x.createdAt && (now - new Date(x.createdAt).getTime()) <= windowMs;
        return recent && (samePlate || sameDesc);
      });
      if (existingIndex >= 0) {
        const existing = db.incidents[existingIndex];
        existing.repeatCount = Number(existing.repeatCount || 1) + 1;
        existing.updatedAt = nowIso();
        if (description) existing.description = description;
        if (trailerPlate) existing.trailerPlate = trailerPlate;
        db.incidents[existingIndex] = existing;
        saveDb(db);
        broadcast('incidentsUpdated', { by: user.username });
        return sendJson(res, 200, existing);
      }
    }
    const incident = {
      id: crypto.randomUUID(),
      type,
      description,
      trailerPlate,
      severity: String(body.severity || 'baixa').trim(),
      createdAt: nowIso(),
      updatedAt: nowIso(),
      createdBy: user.username,
      status: 'aberta',
      repeatCount: 1,
      photos: [],
    };
    db.incidents.unshift(incident);
    saveDb(db);
    broadcast('incidentsUpdated', { by: user.username });
    return sendJson(res, 201, incident);
  }

  const incidentPhotoMatch = pathname.match(/^\/api\/incidents\/([a-f0-9-]+)\/photos$/i);
  if (incidentPhotoMatch && req.method === 'POST') {
    const i = db.incidents.findIndex((x) => x.id === incidentPhotoMatch[1]);
    if (i < 0) return sendJson(res, 404, { error: 'Ocorrência não encontrada.' });
    const body = await readBody(req);
    const file = saveAttachment(body.dataUrl, body.fileName || 'ocorrencia');
    db.incidents[i].photos ||= [];
    db.incidents[i].photos.unshift({ id: crypto.randomUUID(), ...file, uploadedBy: user.username, uploadedAt: nowIso() });
    saveDb(db);
    broadcast('incidentsUpdated', { by: user.username });
    return sendJson(res, 201, db.incidents[i].photos[0]);
  }

  if (pathname === '/api/visitors' && req.method === 'GET') return sendJson(res, 200, db.visitors.slice(0, 200));
  if (pathname === '/api/visitors' && req.method === 'POST') {
    const body = await readBody(req);
    const v = { id: crypto.randomUUID(), name: String(body.name || '').trim(), company: String(body.company || '').trim(), reason: String(body.reason || '').trim(), inAt: nowIso(), outAt: null, createdBy: user.username };
    db.visitors.unshift(v);
    saveDb(db);
    broadcast('visitorsUpdated', { by: user.username });
    return sendJson(res, 201, v);
  }

  // Admin
  if (pathname === '/api/admin/users' && req.method === 'GET') {
    if (!requireAdmin(user, res)) return;
    return sendJson(res, 200, db.users.map((u) => ({ id: u.id, name: u.name, username: u.username, role: u.role, createdAt: u.createdAt })));
  }
  const adminUserMatch = pathname.match(/^\/api\/admin\/users\/([a-f0-9-]+)$/i);
  if (adminUserMatch && req.method === 'PATCH') {
    if (!requireAdmin(user, res)) return;
    const i = db.users.findIndex((u) => u.id === adminUserMatch[1]);
    if (i < 0) return sendJson(res, 404, { error: 'Usuário não encontrado.' });
    const body = await readBody(req);
    db.users[i] = { ...db.users[i], name: body.name ?? db.users[i].name, role: body.role === 'admin' ? 'admin' : 'conferente' };
    saveDb(db);
    return sendJson(res, 200, { ok: true });
  }

  if (pathname === '/api/admin/settings' && req.method === 'GET') {
    if (!requireAdmin(user, res)) return;
    return sendJson(res, 200, db.settings);
  }
  if (pathname === '/api/admin/settings' && req.method === 'PATCH') {
    if (!requireAdmin(user, res)) return;
    const body = await readBody(req);
    db.settings = { ...db.settings, ...body, sla: { ...db.settings.sla, ...(body.sla || {}) } };
    saveDb(db);
    return sendJson(res, 200, db.settings);
  }

  if (pathname === '/api/admin/clients' && req.method === 'GET') {
    if (!requireAdmin(user, res)) return;
    return sendJson(res, 200, db.clients);
  }
  if (pathname === '/api/admin/clients' && req.method === 'POST') {
    if (!requireAdmin(user, res)) return;
    const body = await readBody(req);
    const c = { id: crypto.randomUUID(), name: String(body.name || '').trim() };
    db.clients.push(c); saveDb(db); return sendJson(res, 201, c);
  }
  if (pathname === '/api/admin/carriers' && req.method === 'GET') {
    if (!requireAdmin(user, res)) return;
    return sendJson(res, 200, db.carriers);
  }
  if (pathname === '/api/admin/carriers' && req.method === 'POST') {
    if (!requireAdmin(user, res)) return;
    const body = await readBody(req);
    const c = { id: crypto.randomUUID(), name: String(body.name || '').trim() };
    db.carriers.push(c); saveDb(db); return sendJson(res, 201, c);
  }

  // Reports + export + exceções
  if (pathname === '/api/reports' && req.method === 'GET') {
    const d = normDate(url.searchParams.get('date'), todayIso());
    const list = db.records.map(hydrateRecord).filter((r) => r.operationDate === d);
    return sendJson(res, 200, calcReports(list));
  }
  if (pathname === '/api/reports/bottlenecks' && req.method === 'GET') {
    const d = normDate(url.searchParams.get('date'), todayIso());
    const list = db.records.map(hydrateRecord).filter((r) => r.operationDate === d);
    return sendJson(res, 200, calcBottlenecks(list));
  }
  if (pathname === '/api/docks' && req.method === 'GET') {
    const d = normDate(url.searchParams.get('date'), todayIso());
    const list = db.records.map(hydrateRecord).filter((r) => r.operationDate === d);
    return sendJson(res, 200, calcDockBoard(list));
  }
  if (pathname === '/api/alerts' && req.method === 'GET') {
    const d = normDate(url.searchParams.get('date'), todayIso());
    const list = db.records.map(hydrateRecord).filter((r) => r.operationDate === d);
    return sendJson(res, 200, { sla: db.settings.sla, items: calcAlerts(list, db.settings.sla) });
  }
  if (pathname === '/api/exceptions' && req.method === 'GET') {
    const d = normDate(url.searchParams.get('date'), todayIso());
    const list = db.records.map(hydrateRecord).filter((r) => r.operationDate === d);
    const alerts = calcAlerts(list, db.settings.sla);
    const incidents = db.incidents.filter((i) => String(i.createdAt || '').startsWith(d));
    const dockBoard = calcDockBoard(list).filter((dck) => dck.semMovimento > 0 || dck.fila > 0);
    return sendJson(res, 200, {
      alerts,
      incidents,
      dockExceptions: dockBoard,
      actions: db.exceptionActions.slice(0, 100),
    });
  }
  const exActionMatch = pathname.match(/^\/api\/exceptions\/action$/i);
  if (exActionMatch && req.method === 'POST') {
    const body = await readBody(req);
    const action = {
      id: crypto.randomUUID(),
      when: nowIso(),
      actor: user.username,
      targetType: String(body.targetType || 'geral'),
      targetId: String(body.targetId || ''),
      action: String(body.action || 'chamar'),
      notes: String(body.notes || ''),
    };
    db.exceptionActions.unshift(action);
    saveDb(db);
    return sendJson(res, 201, action);
  }

  if (pathname === '/api/export' && req.method === 'GET') {
    const d = normDate(url.searchParams.get('date'), todayIso());
    const format = String(url.searchParams.get('format') || 'csv').toLowerCase();
    const list = db.records.map(hydrateRecord).filter((r) => r.operationDate === d);
    if (format === 'csv') {
      const csv = buildCsv(list);
      res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="patio-${d}.csv"` });
      return res.end(csv);
    }
    if (format === 'xls' || format === 'excel') {
      const excel = buildExcelLike(list);
      res.writeHead(200, { 'Content-Type': 'application/vnd.ms-excel; charset=utf-8', 'Content-Disposition': `attachment; filename="patio-${d}.xls"` });
      return res.end(excel);
    }
    if (format === 'pdf') {
      const text = `Relatório Pátio ${d}\nTotal: ${list.length}\nLiberados: ${list.filter((r)=>r.status==='Liberado').length}\nEm carregamento: ${list.filter((r)=>r.status==='Em carregamento').length}`;
      const pdf = buildSimplePdf(text);
      res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="patio-${d}.pdf"` });
      return res.end(pdf);
    }
    return sendJson(res, 400, { error: 'Formato inválido. Use csv, xls ou pdf.' });
  }

  if (pathname === '/api/export-all' && req.method === 'GET') {
    const format = String(url.searchParams.get('format') || 'xls').toLowerCase();
    const list = db.records.map(hydrateRecord);
    if (format === 'xls' || format === 'excel') {
      const excel = buildExcelLike(list);
      res.writeHead(200, { 'Content-Type': 'application/vnd.ms-excel; charset=utf-8', 'Content-Disposition': 'attachment; filename="patio-todos-dias.xls"' });
      return res.end(excel);
    }
    if (format === 'pdf') {
      const byDate = {};
      for (const r of list) byDate[r.operationDate] = (byDate[r.operationDate] || 0) + 1;
      const top = Object.entries(byDate).sort((a, b) => b[0].localeCompare(a[0])).slice(0, 25).map(([d, q]) => `${d}: ${q}`).join(' | ');
      const text = `Relatório geral de todos os dias
Total de registros: ${list.length}
Dias com lançamentos: ${Object.keys(byDate).length}
Resumo por data: ${top || 'Sem dados'}`;
      const pdf = buildSimplePdf(text);
      res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Disposition': 'attachment; filename="patio-todos-dias.pdf"' });
      return res.end(pdf);
    }
    return sendJson(res, 400, { error: 'Formato inválido. Use xls ou pdf.' });
  }

  if (pathname.startsWith('/uploads/')) return serveUpload(pathname, res);
  return serveStatic(req, res, pathname);
});

ensureInfra();
server.listen(PORT, () => console.log(`Servidor rodando em http://localhost:${PORT}`));
