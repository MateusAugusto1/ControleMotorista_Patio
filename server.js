const http = require('http');
const fs = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const auth = require('./lib/auth');
const { Store } = require('./lib/store');
const { HttpError } = require('./lib/errors');
const { nowIso, todayIso, addDays, normDate, isValidDate, zoned } = require('./lib/dates');
const rec = require('./lib/records');
const yard = require('./lib/yard');
const appointments = require('./lib/appointments');
const reports = require('./lib/reports');
const exporter = require('./lib/export');
const { createUploads } = require('./lib/uploads');
const { cleanRole, isViewer } = require('./lib/fields');
const { ROLES } = require('./public/rules');

const PUBLIC_DIR = path.join(__dirname, 'public');
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const MB = 1024 * 1024;
const UPLOAD_BODY = 12 * MB; // 8 MB de arquivo viram ~10,7 MB em base64
const REPLAY_DAYS = 7;
const MAX_PENDING_USERS = 50;

const DEFAULT_SLA = {
  queueMin: Number(process.env.SLA_QUEUE_MIN) || 30,
  dockMin: Number(process.env.SLA_DOCK_MIN) || 120,
  yardMin: Number(process.env.SLA_YARD_MIN) || 360,
  exitMin: Number(process.env.SLA_EXIT_MIN) || 60,
};

// checklist: 'bloquear' impede a etapa enquanto faltar algo; 'avisar' só mostra o que falta.
const DEFAULT_RULES = { checklist: 'bloquear', toleranceMin: 30, noShowMin: 60 };

// Valor por tonelada/hora do art. 11, § 5º, da Lei 11.442/2007, publicado pela ANTT a cada abril (Nota Técnica 4102/2026).
const ANTT_RATES = [{ since: '2025-04-14', value: 2.41 }, { since: '2026-04-14', value: 2.5 }];

const defaultSettings = () => ({ docks: [], sla: { ...DEFAULT_SLA }, rules: { ...DEFAULT_RULES }, detention: { rates: ANTT_RATES.map((r) => ({ ...r })) }, company: { name: '', document: '', address: '' } });

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob:; style-src 'self'; style-src-attr 'unsafe-inline'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
};

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

const lower = (text) => String(text || '').trim().toLowerCase();

function seedDb() {
  return {
    users: [],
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
    clients: [],
    carriers: [],
    appointments: [],
    settings: defaultSettings(),
    exceptionActions: [],
    yardControl: true,
  };
}

/**
 * Antes desta versão a saída quase nunca era registrada e podia ser só uma previsão. Para o pátio não
 * começar cheio de veículos que já foram embora, os registros antigos sem saída ficam fora do controle.
 */
function startYardControl(db) {
  const yesterday = addDays(todayIso(), -1);
  for (const r of db.records) {
    if (r.exitTime && new Date(r.exitTime) > new Date()) {
      rec.pushHistory(r, { username: 'sistema', role: 'admin' }, 'updated', [{ field: 'exitTime', from: r.exitTime, to: null }]);
      r.exitTime = null;
    }
    if (!r.exitTime && r.operationDate < yesterday) r.untracked = true;
  }
  db.yardControl = true;
}

/** Completa e normaliza bancos criados por versões anteriores. */
function upgradeDb(db) {
  for (const key of ['users', 'records', 'gateLogs', 'calls', 'messages', 'templates', 'incidents', 'visitors', 'clients', 'carriers', 'appointments', 'exceptionActions']) db[key] ||= [];
  const defaults = defaultSettings();
  db.settings = { ...defaults, ...db.settings };
  for (const key of ['sla', 'rules', 'detention', 'company']) db.settings[key] = { ...defaults[key], ...db.settings[key] };
  db.settings.docks = db.settings.docks.map((d) => ({ capacity: 1, blocked: false, blockedReason: '', ...d }));
  db.replays ||= {};
  db.records = db.records.map(rec.hydrateRecord);
  if (!db.yardControl) startYardControl(db);
  for (const user of db.users) {
    if (!Object.hasOwn(ROLES, user.role)) user.role = 'conferente';
    if (auth.hasPublishedPassword(user)) user.mustChangePassword = true;
  }
  return db;
}

async function createApp({ dataDir, uploadDir, adminPassword = process.env.ADMIN_PASSWORD }) {
  const store = new Store(path.join(dataDir, 'db.json'), seedDb);
  const db = upgradeDb(store.db);
  const sessions = auth.createSessions(auth.loadSecret(dataDir));
  const uploads = createUploads(uploadDir);
  const streams = new Map();
  const loginByUser = auth.createRateLimiter(8, 10 * 60 * 1000);
  const loginByIp = auth.createRateLimiter(60, 10 * 60 * 1000);
  const registerByIp = auth.createRateLimiter(10, 60 * 60 * 1000);
  const dummyHash = await auth.hashPassword(crypto.randomUUID());

  if (!db.users.some((u) => u.role === 'admin' && u.active !== false)) {
    const password = adminPassword || crypto.randomBytes(9).toString('base64url');
    let username = 'admin';
    while (db.users.some((u) => u.username === username)) username += '1';
    db.users.push({ id: crypto.randomUUID(), name: 'Administrador', username, passwordHash: await auth.hashPassword(password), role: 'admin', active: true, mustChangePassword: true, createdAt: nowIso() });
    await store.save();
    console.log(`\nAdministrador criado. Usuário: ${username}  Senha: ${adminPassword ? '(a definida em ADMIN_PASSWORD)' : password}\nA troca da senha é pedida no primeiro acesso.\n`);
  }

  // --- infraestrutura HTTP --------------------------------------------------

  function send(res, status, data, headers = {}) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SECURITY_HEADERS, ...headers });
    res.end(JSON.stringify(data));
  }

  function readBody(req, limit) {
    // Exigir JSON obriga o navegador a pedir permissão (CORS) em chamadas de outros sites: bloqueia CSRF.
    if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) throw new HttpError(415, 'Envie os dados em JSON.');
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size <= limit) { chunks.push(chunk); return; }
        chunks.length = 0;
        reject(new HttpError(413, 'Envio grande demais.'));
      });
      req.on('end', () => {
        try {
          const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
          if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('formato');
          resolve(body);
        } catch { reject(new HttpError(400, 'JSON inválido.')); }
      });
      req.on('error', reject);
      req.on('close', () => reject(new HttpError(400, 'Envio interrompido.')));
    });
  }

  const currentUser = (req) => sessions.resolve(auth.readSessionCookie(req), db.users);
  const publicUser = (u) => ({ id: u.id, name: u.name, username: u.username, role: u.role, mustChangePassword: Boolean(u.mustChangePassword) });
  // Atrás de proxy (TRUST_PROXY=1), o último endereço da lista é o que o próprio proxy acrescentou.
  const clientIp = (req) => (process.env.TRUST_PROXY && String(req.headers['x-forwarded-for'] || '').split(',').at(-1).trim()) || req.socket.remoteAddress;

  function broadcast(event, user) {
    for (const res of streams.keys()) res.write(`event: ${event}\ndata: ${JSON.stringify({ by: user.username })}\n\n`);
  }

  function replayKey(ctx) {
    const key = String(ctx.req.headers['idempotency-key'] || '');
    return UUID.test(key) ? `${ctx.user.id}:${key}` : '';
  }

  /**
   * Toda alteração passa por aqui. `change` é síncrona, então nenhuma outra requisição entra no meio,
   * e a resposta só sai depois que os dados estão em disco. Se o celular reenviar a mesma ação
   * (rede caiu antes da resposta), a chave de idempotência evita o lançamento duplicado.
   */
  async function commit(ctx, event, change) {
    const key = replayKey(ctx);
    const done = key && db.replays[key];
    const result = done ? ok({ id: done.id, replayed: true }) : change();
    if (key && !done) {
      const oldest = Date.now() - REPLAY_DAYS * 86400000;
      for (const k of Object.keys(db.replays)) if (db.replays[k].at < oldest) delete db.replays[k];
      db.replays[key] = { id: result.data.id, at: Date.now() };
    }
    await store.save();
    if (event && !done) broadcast(event, ctx.user);
    return result;
  }

  const ok = (data) => ({ status: 200, data });
  const created = (data) => ({ status: 201, data });

  function find(list, id, notFound) {
    const item = list.find((x) => x.id === id || x.aliases?.includes(id));
    if (!item) throw new HttpError(404, notFound);
    return item;
  }
  const findRecord = (id) => find(db.records, id, 'Registro não encontrado.');

  /** Celular sem rede já gera o ID, para poder anexar fotos antes de sincronizar. */
  function newId(list, wanted) {
    if (wanted === undefined) return crypto.randomUUID();
    if (!UUID.test(wanted)) throw new HttpError(400, 'Identificador inválido.');
    if (list.some((x) => x.id === wanted || x.aliases?.includes(wanted))) throw new HttpError(409, 'Este lançamento já foi registrado.');
    return wanted;
  }

  const plate = (raw) => rec.cleanText('plate', raw).toUpperCase();
  const positive = (raw, fallback) => (Number(raw) >= 1 && Number.isFinite(Number(raw)) ? Math.floor(Number(raw)) : fallback);

  // --- rotas ----------------------------------------------------------------

  const routes = [];
  /**
   * access: 'public' | 'pending' (aceita quem ainda precisa trocar a senha) | 'gate' (todos os perfis)
   * | 'user' (todos, menos a portaria) | 'admin'. A portaria só entra onde estiver escrito 'gate'.
   * O perfil consulta vê o mesmo que o conferente, mas só passa em GET: nenhuma rota GET pode alterar dados.
   */
  function route(method, pattern, access, handler, limit = MB) {
    const regex = new RegExp(`^${pattern.replace(/:(\w+)/g, '(?<$1>[\\w-]+)')}$`);
    routes.push({ method, regex, access, handler, limit });
  }

  route('GET', '/api/health', 'public', () => ok({ ok: true, now: nowIso() }));

  // Conta e sessão

  function cleanPassword(raw) {
    const password = String(raw || '');
    if (password.length < auth.MIN_PASSWORD) throw new HttpError(400, `A senha precisa de pelo menos ${auth.MIN_PASSWORD} caracteres.`);
    if (password.length > 200) throw new HttpError(400, 'Senha longa demais.');
    if (auth.isPublishedPassword(password)) throw new HttpError(400, 'Essa senha é pública. Escolha outra.');
    return password;
  }

  async function buildUser(body) {
    const name = rec.cleanText('nome', body.name);
    const username = lower(body.username);
    if (!name) throw new HttpError(400, 'Informe o nome.');
    if (!/^[a-z0-9._-]{3,40}$/.test(username)) throw new HttpError(400, 'Usuário: de 3 a 40 letras sem acento, números, ponto, hífen ou sublinhado.');
    const password = cleanPassword(body.password);
    if (db.users.some((u) => u.username === username)) throw new HttpError(409, 'Usuário já existe.');
    return { id: crypto.randomUUID(), name, username, passwordHash: await auth.hashPassword(password), role: cleanRole(body.role), active: true, createdAt: nowIso() };
  }

  // O cálculo do hash leva um instante: confere de novo se o nome continua livre antes de gravar.
  function addUser(user) {
    if (db.users.some((u) => u.username === user.username)) throw new HttpError(409, 'Usuário já existe.');
    db.users.push(user);
  }

  route('POST', '/api/register', 'public', async ({ req, body }) => {
    const ip = clientIp(req);
    if (registerByIp.blocked(ip) || db.users.filter((u) => u.pending).length >= MAX_PENDING_USERS) {
      throw new HttpError(429, 'Muitos cadastros no momento. Fale com o administrador.');
    }
    registerByIp.hit(ip);
    const user = await buildUser({ ...body, role: 'conferente' });
    addUser({ ...user, active: false, pending: true });
    await store.save();
    return created({ message: 'Cadastro enviado. Aguarde a aprovação do administrador.' });
  });

  route('POST', '/api/login', 'public', async ({ req, body }) => {
    const username = lower(body.username);
    const password = String(body.password || '');
    if (!username || !password) throw new HttpError(400, 'Informe usuário e senha para acessar.');
    const ip = clientIp(req);
    const key = `${ip}|${username}`;
    if (loginByUser.blocked(key) || loginByIp.blocked(ip)) throw new HttpError(429, 'Muitas tentativas. Aguarde 10 minutos e tente de novo.');
    loginByUser.hit(key);

    const user = db.users.find((u) => u.username === username);
    // Calcula o hash mesmo sem usuário, para o tempo de resposta não revelar quem existe.
    const valid = await auth.verifyPassword(password, user?.passwordHash || dummyHash);
    if (!user || !valid) {
      loginByIp.hit(ip);
      throw new HttpError(401, 'Usuário ou senha incorretos.');
    }
    if (user.pending) throw new HttpError(403, 'Seu cadastro ainda aguarda a aprovação do administrador.');
    if (user.active === false) throw new HttpError(403, 'Acesso desativado. Fale com o administrador.');
    loginByUser.clear(key);

    if (auth.isPublishedPassword(password)) user.mustChangePassword = true;
    if (auth.isLegacyHash(user.passwordHash)) {
      const old = user.passwordHash;
      const upgraded = await auth.hashPassword(password);
      if (user.passwordHash === old) user.passwordHash = upgraded;
      await store.save();
    }
    return { ...ok({ user: publicUser(user) }), headers: { 'Set-Cookie': auth.sessionCookie(req, sessions.issue(user)) } };
  });

  route('POST', '/api/logout', 'public', ({ req }) => ({ ...ok({ ok: true }), headers: { 'Set-Cookie': auth.sessionCookie(req, '') } }));
  route('GET', '/api/me', 'pending', ({ user }) => ok({ user: publicUser(user) }));

  route('POST', '/api/password', 'pending', async ({ req, user, body }) => {
    const key = `senha|${user.id}`;
    if (loginByUser.blocked(key)) throw new HttpError(429, 'Muitas tentativas. Aguarde 10 minutos e tente de novo.');
    loginByUser.hit(key);
    if (!await auth.verifyPassword(String(body.current || ''), user.passwordHash)) throw new HttpError(400, 'A senha atual não confere.');
    if (body.next === body.current) throw new HttpError(400, 'A nova senha precisa ser diferente da atual.');
    user.passwordHash = await auth.hashPassword(cleanPassword(body.next));
    user.mustChangePassword = false;
    user.tokenVersion = (user.tokenVersion || 0) + 1; // encerra as outras sessões
    loginByUser.clear(key);
    await store.save();
    return { ...ok({ user: publicUser(user) }), headers: { 'Set-Cookie': auth.sessionCookie(req, sessions.issue(user)) } };
  });

  // Atualização em tempo real

  route('GET', '/api/events', 'gate', ({ req, res }) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no', ...SECURITY_HEADERS });
    res.write('retry: 3000\n\n');
    streams.set(res, req);
    res.on('close', () => streams.delete(res));
  });
  const heartbeat = setInterval(() => {
    for (const [res, req] of streams) {
      if (currentUser(req)) res.write(': ping\n\n'); // mantém o proxy aberto
      else res.end(); // sessão vencida ou acesso desativado
    }
  }, 25000);
  heartbeat.unref();

  // Registros

  const dayOf = (ctx, fallback = todayIso()) => normDate(ctx.url.searchParams.get('date'), fallback);
  const recordsOf = (date) => db.records.filter((r) => r.operationDate === date);
  const viewIncident = ({ aliases, ...i }) => ({ ...i, trailerPlate: String(i.trailerPlate || '').trim().toUpperCase(), repeatCount: Number(i.repeatCount || 1), photos: Array.isArray(i.photos) ? i.photos : [] });

  function reportFor(list, user) {
    const { byCarrier, topDelay, ...common } = reports.calcReports(list);
    return rec.isAdmin(user) ? { ...common, byCarrier, topDelay } : common;
  }

  function indicatorsFor(list, scheduled, user) {
    const indicators = reports.calcIndicators(db, list, scheduled);
    if (!rec.isAdmin(user)) delete indicators.detention.value;
    return indicators;
  }

  /** Tudo que a tela precisa em uma única chamada, já filtrado no servidor. */
  route('GET', '/api/overview', 'gate', (ctx) => {
    const { user, url } = ctx;
    const { settings } = db;
    const view = (r) => rec.viewRecord(r, user, db);
    const date = dayOf(ctx);
    const today = todayIso();
    const driverId = rec.normDriverId(url.searchParams.get('driverId'));
    const pool = driverId ? db.records.filter((r) => r.driverId === driverId) : db.records;
    // A portaria recebe o pátio e a agenda; registros do dia, relatórios e ocorrências vão vazios.
    const history = rec.isGate(user) ? [] : pool;
    const list = history.filter((r) => r.operationDate === date);
    const trailers = new Set(pool.map((r) => r.trailerPlate));
    const incidents = rec.isGate(user) ? [] : driverId ? db.incidents.filter((i) => i.trailerPlate && trailers.has(i.trailerPlate)) : db.incidents;
    const scheduled = appointments.onDate(db, date);
    const drivers = new Map();
    for (const r of db.records) if (r.driverId && !drivers.get(r.driverId)) drivers.set(r.driverId, r.driverName);
    return ok({
      date,
      today,
      role: user.role, // o administrador pode mudar o perfil com a pessoa conectada
      generatedAt: nowIso(),
      records: list.map(view),
      yard: yard.board(db, view),
      appointments: scheduled.map((a) => appointments.viewAppointment(a, db, user)),
      indicators: indicatorsFor(list, scheduled, user),
      rules: { ...settings.rules, docks: settings.docks.map((d) => d.name) },
      reports: reportFor(list, user),
      docks: reports.calcDockBoard(list),
      incidents: incidents.slice(0, 200).map(viewIncident),
      // Alerta é do que está no pátio agora, seja qual for o dia em que chegou.
      alerts: date === today ? reports.calcAlerts(pool, settings) : [],
      performance: reports.calcPerformance(history, url.searchParams.get('month')),
      drivers: [...drivers].map(([id, driverName]) => ({ id, driverName })).sort((a, b) => a.id.localeCompare(b.id, 'pt-BR', { numeric: true })),
    });
  });

  route('GET', '/api/records', 'user', (ctx) => {
    const date = dayOf(ctx, '');
    return ok((date ? recordsOf(date) : db.records).map((r) => rec.viewRecord(r, ctx.user, db)));
  });
  route('POST', '/api/records', 'gate', (ctx) => commit(ctx, 'recordsUpdated', () => {
    const record = rec.createRecord(db, { ...ctx.body, id: newId(db.records, ctx.body.id) }, ctx.user);
    db.records.unshift(record);
    return created(rec.viewRecord(record, ctx.user, db));
  }));
  route('PATCH', '/api/records/:id', 'gate', (ctx) => commit(ctx, 'recordsUpdated', () => {
    const current = findRecord(ctx.params.id);
    const next = rec.patchRecord(db, current, ctx.body, ctx.user);
    db.records[db.records.indexOf(current)] = next;
    return ok(rec.viewRecord(next, ctx.user, db));
  }));
  route('DELETE', '/api/records/:id', 'admin', async (ctx) => {
    let files = [];
    const result = await commit(ctx, 'recordsUpdated', () => {
      const record = findRecord(ctx.params.id);
      db.records.splice(db.records.indexOf(record), 1);
      const appointment = db.appointments.find((a) => a.recordId === record.id);
      if (appointment) Object.assign(appointment, { status: appointments.OPEN, recordId: null, arrivedAt: null });
      files = record.attachments;
      return ok({ id: record.id });
    });
    await uploads.remove(files);
    return result;
  });
  route('GET', '/api/records/:id/history', 'user', ({ params, user }) => ok(rec.viewHistory(findRecord(params.id), user)));

  route('GET', '/api/records/:id/receipt', 'gate', ({ params, user }) => {
    const record = findRecord(params.id);
    const view = { ...rec.viewRecord(record, user, db), history: record.history };
    return download(exporter.buildReceipt(view, db.settings.company, user), 'application/pdf', `comprovante-${record.plate.replace(/[^A-Z0-9]/g, '')}-${record.operationDate}.pdf`);
  });

  // Agendamentos

  const viewAppointment = (a, user) => appointments.viewAppointment(a, db, user);
  route('GET', '/api/appointments', 'gate', (ctx) => ok(appointments.onDate(db, dayOf(ctx)).map((a) => viewAppointment(a, ctx.user))));
  route('POST', '/api/appointments', 'admin', (ctx) => commit(ctx, 'appointmentsUpdated', () => {
    const appointment = appointments.createAppointment(db, newId(db.appointments, ctx.body.id), ctx.body, ctx.user);
    db.appointments.push(appointment);
    return created(viewAppointment(appointment, ctx.user));
  }));
  route('PATCH', '/api/appointments/:id', 'admin', (ctx) => commit(ctx, 'appointmentsUpdated', () => {
    const current = find(db.appointments, ctx.params.id, 'Agendamento não encontrado.');
    const next = appointments.changeAppointment(db, current, ctx.body, ctx.user);
    db.appointments[db.appointments.indexOf(current)] = next;
    return ok(viewAppointment(next, ctx.user));
  }));

  /** Grava o arquivo e só então vincula ao item; se o vínculo falhar, não sobra arquivo solto. */
  async function attach(ctx, event, target, link) {
    target();
    if (db.replays[replayKey(ctx)]) return commit(ctx, event);
    const file = await uploads.save(ctx.body.dataUrl, ctx.body.fileName);
    let linked = false;
    try {
      return await commit(ctx, event, () => {
        const item = { id: crypto.randomUUID(), ...file, uploadedBy: ctx.user.username, uploadedAt: nowIso() };
        link(target(), item); // busca de novo: o item pode ter sido excluído durante o envio
        linked = true;
        return created(item);
      });
    } finally {
      if (!linked) await uploads.remove([file]);
    }
  }

  route('POST', '/api/records/:id/attachments', 'gate', (ctx) => attach(ctx, 'recordsUpdated', () => {
    const record = findRecord(ctx.params.id);
    if (rec.isGate(ctx.user) && record.createdBy !== ctx.user.username) throw new HttpError(403, 'A portaria anexa fotos só nas chegadas que ela mesma registrou.');
    if (!rec.isAdmin(ctx.user) && record.createdByRole === 'admin') throw new HttpError(403, 'Conferente não pode alterar lançamento feito por administrador.');
    return record;
  }, (record, item) => {
    record.attachments.unshift(item);
    record.updatedAt = nowIso();
    rec.pushHistory(record, ctx.user, 'attachment_uploaded', [{ field: 'attachment', to: item.fileName }]);
  }), UPLOAD_BODY);

  // Portaria

  function cleanExit(raw, fallback) {
    if (raw === undefined) return fallback;
    if (!raw) return null;
    const d = new Date(raw);
    if (Number.isNaN(d.getTime())) throw new HttpError(400, 'Horário de saída inválido.');
    return d.toISOString();
  }

  route('GET', '/api/gate-logs', 'user', (ctx) => ok(db.gateLogs.filter((g) => normDate(g.date, zoned(g.entryAt)?.date) === dayOf(ctx))));
  route('POST', '/api/gate-logs', 'user', (ctx) => commit(ctx, 'gateUpdated', () => {
    const { body, user } = ctx;
    const log = { id: newId(db.gateLogs, body.id), date: normDate(body.date), truckOrder: positive(body.truckOrder, db.gateLogs.length + 1), plate: plate(body.plate), driverName: rec.cleanText('driverName', body.driverName), responsible: rec.cleanText('responsável', body.responsible || user.username), entryAt: nowIso(), exitAt: null, status: 'Em portaria' };
    if (!log.plate) throw new HttpError(400, 'Informe a placa.');
    db.gateLogs.unshift(log);
    return created(log);
  }));
  route('PATCH', '/api/gate-logs/:id', 'user', (ctx) => commit(ctx, 'gateUpdated', () => {
    const { body } = ctx;
    const log = find(db.gateLogs, ctx.params.id, 'Registro de portaria não encontrado.');
    Object.assign(log, {
      truckOrder: positive(body.truckOrder, log.truckOrder),
      plate: plate(body.plate ?? log.plate),
      driverName: rec.cleanText('driverName', body.driverName ?? log.driverName),
      responsible: rec.cleanText('responsável', body.responsible ?? log.responsible),
      status: rec.cleanText('status', body.status ?? log.status),
      exitAt: cleanExit(body.exitAt, log.exitAt),
    });
    return ok(log);
  }));

  // Comunicação e painel de chamadas

  route('GET', '/api/messages/templates', 'user', () => ok(db.templates));
  route('GET', '/api/messages', 'user', () => ok(db.messages.slice(0, 60)));
  route('POST', '/api/messages', 'user', (ctx) => commit(ctx, 'messagesUpdated', () => {
    const message = { id: newId(db.messages, ctx.body.id), text: rec.cleanText('notes', ctx.body.text), createdAt: nowIso(), createdBy: ctx.user.username };
    if (!message.text) throw new HttpError(400, 'Mensagem vazia.');
    db.messages.unshift(message);
    return created(message);
  }));

  route('GET', '/api/calls', 'user', () => ok(db.calls.slice(0, 120)));
  route('POST', '/api/calls', 'user', (ctx) => commit(ctx, 'callsUpdated', () => {
    const { body } = ctx;
    const call = { id: newId(db.calls, body.id), order: positive(body.order, db.calls.length + 1), plate: plate(body.plate), status: rec.cleanText('status', body.status || 'Aguardando'), createdAt: nowIso(), updatedAt: nowIso() };
    if (!call.plate) throw new HttpError(400, 'Informe a placa.');
    db.calls.unshift(call);
    return created(call);
  }));
  route('PATCH', '/api/calls/:id', 'user', (ctx) => commit(ctx, 'callsUpdated', () => {
    const { body } = ctx;
    const call = find(db.calls, ctx.params.id, 'Chamada não encontrada.');
    Object.assign(call, { order: positive(body.order, call.order), plate: plate(body.plate ?? call.plate), status: rec.cleanText('status', body.status ?? call.status), updatedAt: nowIso() });
    return ok(call);
  }));

  // Ocorrências e visitantes

  const REFUSED = 'carreta recusada';
  const REPEAT_WINDOW = 20 * 60 * 1000;

  route('GET', '/api/incidents', 'user', () => ok(db.incidents.slice(0, 200).map(viewIncident)));
  route('POST', '/api/incidents', 'user', (ctx) => commit(ctx, 'incidentsUpdated', () => {
    const { body, user } = ctx;
    const id = newId(db.incidents, body.id);
    const type = rec.cleanText('tipo', body.type || 'ocorrencia');
    const description = rec.cleanText('notes', body.description);
    const trailerPlate = plate(body.trailerPlate);
    if (lower(type) === REFUSED) {
      // Com placa, só junta com a mesma placa; sem placa, junta pela descrição.
      const repeated = db.incidents.find((x) => lower(x.type) === REFUSED
        && Date.now() - new Date(x.createdAt).getTime() <= REPEAT_WINDOW
        && (trailerPlate ? String(x.trailerPlate || '').toUpperCase() === trailerPlate : !x.trailerPlate && lower(x.description) === lower(description)));
      if (repeated) {
        repeated.repeatCount = Number(repeated.repeatCount || 1) + 1;
        repeated.updatedAt = nowIso();
        repeated.aliases = [...(repeated.aliases || []), id];
        if (description) repeated.description = description;
        return ok(viewIncident(repeated));
      }
    }
    const incident = { id, type, description, trailerPlate, severity: rec.cleanText('severidade', body.severity || 'baixa'), createdAt: nowIso(), updatedAt: nowIso(), createdBy: user.username, status: 'aberta', repeatCount: 1, photos: [] };
    db.incidents.unshift(incident);
    return created(incident);
  }));
  route('POST', '/api/incidents/:id/photos', 'user', (ctx) => attach(
    ctx,
    'incidentsUpdated',
    () => find(db.incidents, ctx.params.id, 'Ocorrência não encontrada.'),
    (incident, item) => { incident.photos = [item, ...(incident.photos || [])]; },
  ), UPLOAD_BODY);

  route('GET', '/api/visitors', 'user', () => ok(db.visitors.slice(0, 200)));
  route('POST', '/api/visitors', 'user', (ctx) => commit(ctx, 'visitorsUpdated', () => {
    const { body, user } = ctx;
    const visitor = { id: newId(db.visitors, body.id), name: rec.cleanText('nome', body.name), company: rec.cleanText('empresa', body.company), reason: rec.cleanText('motivo', body.reason), inAt: nowIso(), outAt: null, createdBy: user.username };
    if (!visitor.name) throw new HttpError(400, 'Informe o nome do visitante.');
    db.visitors.unshift(visitor);
    return created(visitor);
  }));

  // Administração

  const adminView = (u) => ({ ...publicUser(u), active: u.active !== false, pending: Boolean(u.pending), createdAt: u.createdAt });
  const isActiveAdmin = (u) => u.role === 'admin' && u.active !== false;
  const findUser = (id) => find(db.users, id, 'Usuário não encontrado.');

  route('GET', '/api/admin/users', 'admin', () => ok(db.users.map(adminView)));
  route('POST', '/api/admin/users', 'admin', async (ctx) => {
    const user = { ...await buildUser(ctx.body), mustChangePassword: true };
    return commit(ctx, null, () => { addUser(user); return created(adminView(user)); });
  });
  route('PATCH', '/api/admin/users/:id', 'admin', async (ctx) => {
    const { body } = ctx;
    const passwordHash = body.password === undefined ? null : await auth.hashPassword(cleanPassword(body.password));
    return commit(ctx, null, () => {
      const target = findUser(ctx.params.id);
      const next = { ...target };
      if (body.name !== undefined) next.name = rec.cleanText('nome', body.name) || target.name;
      if (body.role !== undefined) next.role = cleanRole(body.role);
      if (body.active !== undefined) { next.active = Boolean(body.active); next.pending = false; }
      if (passwordHash) Object.assign(next, { passwordHash, mustChangePassword: true, tokenVersion: (target.tokenVersion || 0) + 1 });
      if (isActiveAdmin(target) && !isActiveAdmin(next) && db.users.filter(isActiveAdmin).length === 1) {
        throw new HttpError(409, 'Este é o único administrador ativo. Promova outra pessoa antes.');
      }
      Object.assign(target, next);
      return ok(adminView(target));
    });
  });
  // Só recusa cadastros pendentes; quem já trabalhou no sistema é desativado, para manter a auditoria.
  route('DELETE', '/api/admin/users/:id', 'admin', (ctx) => commit(ctx, null, () => {
    const target = findUser(ctx.params.id);
    if (!target.pending) throw new HttpError(409, 'Só cadastros pendentes podem ser recusados. Para os demais, desative o acesso.');
    db.users.splice(db.users.indexOf(target), 1);
    return ok({ id: target.id });
  }));

  route('GET', '/api/admin/settings', 'admin', () => ok(db.settings));
  route('PATCH', '/api/admin/settings', 'admin', (ctx) => commit(ctx, 'recordsUpdated', () => {
    const { body } = ctx;
    const sla = { ...db.settings.sla };
    for (const key of Object.keys(DEFAULT_SLA)) {
      if (body.sla?.[key] === undefined) continue;
      const minutes = Number(body.sla[key]);
      if (!Number.isInteger(minutes) || minutes < 1 || minutes > 10080) throw new HttpError(400, 'Limites de tempo: use minutos inteiros, de 1 a 10080.');
      sla[key] = minutes;
    }
    const minutesOf = (raw, label) => {
      const value = Number(raw);
      if (!Number.isInteger(value) || value < 0 || value > 1440) throw new HttpError(400, `${label}: use minutos inteiros, de 0 a 1440.`);
      return value;
    };
    const rules = { ...db.settings.rules };
    if (body.rules?.checklist !== undefined) {
      if (!['bloquear', 'avisar'].includes(body.rules.checklist)) throw new HttpError(400, 'Conferência: use "bloquear" ou "avisar".');
      rules.checklist = body.rules.checklist;
    }
    if (body.rules?.toleranceMin !== undefined) rules.toleranceMin = minutesOf(body.rules.toleranceMin, 'Tolerância de atraso');
    if (body.rules?.noShowMin !== undefined) rules.noShowMin = minutesOf(body.rules.noShowMin, 'Não comparecimento');
    if (rules.noShowMin < rules.toleranceMin) throw new HttpError(400, 'O prazo de não comparecimento precisa ser maior que a tolerância.');

    const company = { ...db.settings.company };
    for (const key of ['name', 'document', 'address']) if (body.company?.[key] !== undefined) company[key] = rec.cleanText(key, body.company[key]);

    let { rates } = db.settings.detention;
    if (body.rate) {
      const value = Math.round(Number(String(body.rate.value).replace(',', '.')) * 100) / 100;
      if (!isValidDate(body.rate.since)) throw new HttpError(400, 'Informe a data de início do valor da estadia.');
      if (!(value > 0 && value < 1000)) throw new HttpError(400, 'Valor por tonelada/hora inválido.');
      rates = [...rates.filter((r) => r.since !== body.rate.since), { since: body.rate.since, value }].sort((a, b) => a.since.localeCompare(b.since));
    }

    let { docks } = db.settings;
    if (body.docks !== undefined) {
      if (!Array.isArray(body.docks) || body.docks.length > 200) throw new HttpError(400, 'Lista de docas inválida.');
      docks = body.docks.map((d, i) => ({
        id: UUID.test(d?.id) ? d.id : crypto.randomUUID(),
        name: rec.cleanText('doca', d?.name),
        priority: positive(d?.priority, i + 1),
        maxDockMinutes: Math.min(positive(d?.maxDockMinutes, sla.dockMin), 10080),
        shift: rec.cleanText('turno', d?.shift),
        capacity: Math.min(positive(d?.capacity, 1), 50),
        blocked: Boolean(d?.blocked),
        blockedReason: d?.blocked ? rec.cleanText('motivo da interdição', d?.blockedReason) : '',
      }));
      if (docks.some((d) => !d.name)) throw new HttpError(400, 'Informe o nome da doca.');
      if (docks.some((d) => d.blocked && !d.blockedReason)) throw new HttpError(400, 'Informe o motivo da interdição.');
      if (new Set(docks.map((d) => yard.dockKey(d.name))).size !== docks.length) throw new HttpError(409, 'Já existe uma doca com esse nome.');
    }
    db.settings = { ...db.settings, sla, docks, rules, company, detention: { rates } };
    return ok(db.settings);
  }));

  for (const name of ['clients', 'carriers']) {
    route('GET', `/api/admin/${name}`, 'admin', () => ok(db[name]));
    route('POST', `/api/admin/${name}`, 'admin', (ctx) => commit(ctx, null, () => {
      const item = { id: newId(db[name], ctx.body.id), name: rec.cleanText('nome', ctx.body.name) };
      if (!item.name) throw new HttpError(400, 'Informe o nome.');
      db[name].push(item);
      return created(item);
    }));
  }

  // Relatórios, alertas e exceções

  route('GET', '/api/reports', 'user', (ctx) => ok(reportFor(recordsOf(dayOf(ctx)), ctx.user)));
  route('GET', '/api/reports/bottlenecks', 'user', (ctx) => ok(reports.calcBottlenecks(recordsOf(dayOf(ctx)), db.settings.sla)));
  route('GET', '/api/docks', 'user', (ctx) => ok(reports.calcDockBoard(recordsOf(dayOf(ctx)))));
  route('GET', '/api/alerts', 'user', (ctx) => ok({ sla: db.settings.sla, items: reports.calcAlerts(recordsOf(dayOf(ctx)), db.settings) }));
  route('GET', '/api/exceptions', 'user', (ctx) => {
    const date = dayOf(ctx);
    const list = recordsOf(date);
    return ok({
      alerts: reports.calcAlerts(list, db.settings),
      incidents: db.incidents.filter((i) => zoned(i.createdAt)?.date === date).map(viewIncident),
      dockExceptions: reports.calcDockBoard(list).filter((d) => d.semMovimento > 0 || d.fila > 0),
      actions: db.exceptionActions.slice(0, 100),
    });
  });
  route('POST', '/api/exceptions/action', 'user', (ctx) => commit(ctx, null, () => {
    const { body, user } = ctx;
    const action = { id: crypto.randomUUID(), when: nowIso(), actor: user.username, targetType: rec.cleanText('targetType', body.targetType || 'geral'), targetId: rec.cleanText('targetId', body.targetId), action: rec.cleanText('action', body.action || 'chamar'), notes: rec.cleanText('notes', body.notes) };
    db.exceptionActions.unshift(action);
    return created(action);
  }));

  // Exportação (CSV para todos; Excel, PDF e histórico completo só para administrador)

  const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  const download = (raw, type, name) => ({ status: 200, raw, headers: { 'Content-Type': type, 'Content-Disposition': `attachment; filename="${name}"` } });
  function exportRecords(ctx, list, name, buildPdf) {
    const format = lower(ctx.url.searchParams.get('format') || 'csv');
    const admin = rec.isAdmin(ctx.user);
    const rows = list.map((r) => ({ ...r, detention: yard.detention(r, db.settings) }));
    if (format === 'csv') return download(exporter.buildCsv(rows, admin), 'text/csv; charset=utf-8', `${name}.csv`);
    if (!admin) throw new HttpError(403, 'Somente administrador.');
    if (['xls', 'xlsx', 'excel'].includes(format)) return download(exporter.buildXlsx(rows, admin), XLSX, `${name}.xlsx`);
    if (format === 'pdf') return download(buildPdf(), 'application/pdf', `${name}.pdf`);
    throw new HttpError(400, 'Formato inválido. Use csv, xlsx ou pdf.');
  }
  route('GET', '/api/export', 'user', (ctx) => {
    const date = dayOf(ctx);
    const list = recordsOf(date);
    return exportRecords(ctx, list, `patio-${date}`, () => exporter.buildDayPdf(list, date));
  });
  route('GET', '/api/export-all', 'admin', (ctx) => exportRecords(ctx, db.records, 'patio-todos-dias', () => exporter.buildHistoryPdf(db.records)));

  // --- atendimento ----------------------------------------------------------

  async function serveFile(req, res, name) {
    const file = path.join(PUBLIC_DIR, name === '/' ? 'index.html' : name);
    const type = MIME[path.extname(file)];
    if (!file.startsWith(PUBLIC_DIR + path.sep) || !type) throw new HttpError(404, 'Página não encontrada.');
    const content = await fs.readFile(file).catch(() => { throw new HttpError(404, 'Página não encontrada.'); });
    // no-cache + ETag: o navegador confere a cada visita e recebe versões novas na hora.
    const etag = `"${crypto.createHash('sha1').update(content).digest('base64url')}"`;
    const headers = { 'Cache-Control': 'no-cache', ETag: etag, ...SECURITY_HEADERS };
    if (req.headers['if-none-match'] === etag) { res.writeHead(304, headers); res.end(); return; }
    res.writeHead(200, { 'Content-Type': type, ...headers });
    res.end(content);
  }

  async function serveUpload(req, res, name) {
    const user = currentUser(req);
    if (!user || user.mustChangePassword) throw new HttpError(401, 'Entre no sistema para ver este arquivo.');
    if (rec.isGate(user)) throw new HttpError(403, 'O perfil portaria não abre anexos.');
    const file = await uploads.read(name);
    res.writeHead(200, { 'Content-Type': file.mime, 'Content-Disposition': file.disposition, 'Cache-Control': 'private, no-cache', 'X-Content-Type-Options': 'nosniff' });
    res.end(file.content);
  }

  async function handle(req, res) {
    if (!URL.canParse(req.url, 'http://localhost')) throw new HttpError(400, 'Endereço inválido.');
    const url = new URL(req.url, 'http://localhost');
    const { pathname } = url;

    if (!pathname.startsWith('/api/')) {
      if (!['GET', 'HEAD'].includes(req.method)) throw new HttpError(405, 'Método não permitido.');
      if (pathname.startsWith('/uploads/')) await serveUpload(req, res, pathname.slice('/uploads/'.length));
      else await serveFile(req, res, pathname);
      return;
    }

    const matches = routes.filter((r) => r.regex.test(pathname));
    if (!matches.length) throw new HttpError(404, 'Rota não encontrada.');
    const match = matches.find((r) => r.method === req.method);
    if (!match) throw new HttpError(405, 'Método não permitido.');

    const ctx = { req, res, url, params: pathname.match(match.regex).groups || {}, user: currentUser(req) };
    if (match.access !== 'public') {
      if (!ctx.user) throw new HttpError(401, 'Sessão encerrada. Entre novamente.');
      if (ctx.user.mustChangePassword && match.access !== 'pending') throw new HttpError(403, 'Troque a senha para continuar.', 'PASSWORD_CHANGE_REQUIRED');
      if (match.access === 'admin' && !rec.isAdmin(ctx.user)) throw new HttpError(403, 'Somente administrador.');
      if (isViewer(ctx.user) && req.method !== 'GET' && match.access !== 'pending') throw new HttpError(403, 'O perfil consulta só visualiza. Peça a alteração ao conferente ou ao administrador.');
      if (match.access === 'user' && rec.isGate(ctx.user)) throw new HttpError(403, 'O perfil portaria não tem acesso a esta função.');
    }
    if (req.method !== 'GET') ctx.body = await readBody(req, match.limit);

    const result = await match.handler(ctx);
    if (!result) return; // a rota já respondeu (eventos em tempo real)
    if (result.raw === undefined) { send(res, result.status, result.data, result.headers); return; }
    res.writeHead(result.status, { 'Cache-Control': 'no-store', ...SECURITY_HEADERS, ...result.headers });
    res.end(result.raw);
  }

  // Único ponto que trata falhas: nenhuma requisição, por pior que seja, derruba o servidor.
  const server = http.createServer((req, res) => {
    handle(req, res).catch((error) => {
      const expected = error instanceof HttpError;
      if (!expected) console.error(`${nowIso()} ${req.method} ${req.url.split('?')[0]}`, error);
      if (res.headersSent) { res.destroy(); return; }
      // Corpo não lido por inteiro: fecha a conexão em vez de receber o resto.
      const headers = req.complete ? {} : { Connection: 'close' };
      send(res, expected ? error.status : 500, { error: expected ? error.message : 'Erro interno. Tente de novo.', code: error.code }, headers);
    });
  });

  async function close() {
    clearInterval(heartbeat);
    for (const res of streams.keys()) res.end();
    const closed = new Promise((resolve) => { server.close(resolve); });
    server.closeIdleConnections();
    await store.save();
    await closed;
  }

  return { server, store, close };
}

async function main() {
  const dataDir = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
  const uploadDir = path.resolve(process.env.UPLOAD_DIR || path.join(__dirname, 'uploads'));
  const port = Number(process.env.PORT) || 4173;
  const { server, store, close } = await createApp({ dataDir, uploadDir });

  const weak = store.db.users.filter(auth.hasPublishedPassword).map((u) => u.username);
  if (weak.length) console.warn(`ATENÇÃO: ainda com a senha padrão, que é pública: ${weak.join(', ')}. A troca é exigida no próximo acesso.`);

  server.on('error', (error) => {
    console.error(error.code === 'EADDRINUSE' ? `A porta ${port} já está em uso. Feche o outro servidor ou defina PORT.` : error);
    process.exit(1);
  });
  server.listen(port, () => console.log(`Servidor rodando em http://localhost:${port}`));

  let closing = false;
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      if (closing) return;
      closing = true;
      close().finally(() => process.exit(0));
    });
  }
}

if (require.main === module) main().catch((error) => { console.error(error.message); process.exit(1); });

module.exports = { createApp };
