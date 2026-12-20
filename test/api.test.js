const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../server');
const { todayIso, addDays } = require('../lib/dates');

const sha256 = (t) => crypto.createHash('sha256').update(t).digest('hex');
const ADMIN = 'senha-do-admin';
const CONF = 'senha-do-conf';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'patio-test-'));

let app;
let base;
let admin;
let conf;

async function startApp(name, db) {
  const dataDir = path.join(root, name);
  fs.mkdirSync(dataDir, { recursive: true });
  if (db) fs.writeFileSync(path.join(dataDir, 'db.json'), JSON.stringify(db));
  const instance = await createApp({ dataDir, uploadDir: path.join(dataDir, 'uploads'), adminPassword: 'provisoria-123' });
  await new Promise((resolve) => { instance.server.listen(0, '127.0.0.1', resolve); });
  return { ...instance, dataDir, base: `http://127.0.0.1:${instance.server.address().port}` };
}

function client(url) {
  let cookie = '';
  const c = async (method, endpoint, body, headers = {}) => {
    const res = await fetch(url + endpoint, {
      method,
      headers: { ...(method === 'GET' ? {} : { 'Content-Type': 'application/json' }), ...(cookie ? { Cookie: cookie } : {}), ...headers },
      body: method === 'GET' ? undefined : typeof body === 'string' ? body : JSON.stringify(body || {}),
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const buffer = Buffer.from(await res.arrayBuffer());
    let data = buffer;
    try { data = JSON.parse(buffer.toString('utf8')); } catch { /* arquivo */ }
    return { status: res.status, data, headers: res.headers, setCookie: set };
  };
  c.login = (username, password) => c('POST', '/api/login', { username, password });
  c.cookie = () => cookie;
  return c;
}

const today = todayIso();
const CHECKED = { docOk: true, epiOk: true, nfOk: true, lacreOk: true };
let serial = 0;
/** Cada chamada é outro veículo em outra doca, já conferido. */
function record(extra = {}) {
  serial += 1;
  const n = String(serial).padStart(3, '0');
  return { operationDate: today, driverId: 'D1', driverName: 'José da Silva', plate: `abc${n[0]}k${n.slice(1)}`, trailerPlate: `xyz${n[0]}w${n.slice(1)}`, dock: `T${n}`, invoiceNumber: '1001', sealNumber: 'L1', checklist: CHECKED, ...extra };
}
const minutesAgo = (min) => new Date(Date.now() - min * 60000).toISOString();

before(async () => {
  const user = (id, username, role, password) => ({ id, name: username, username, passwordHash: sha256(password), role, createdAt: '2026-01-01T00:00:00.000Z' });
  app = await startApp('principal', {
    users: [user('seed-admin-id', 'chefe', 'admin', ADMIN), user('seed-conf-1', 'joana', 'conferente', CONF), user('seed-conf-2', 'conferente2', 'conferente', 'conf22345')],
    records: [{ id: '167781ad-b0c2-4c73-8195-68ef4b74f309', operationDate: '2026-03-07', driverName: '55', plate: '55', destination: '5', status: 'No pátio', createdByRole: 'admin', arrivalTime: '2026-03-07T17:39:00.000Z' }],
  });
  base = app.base;
  admin = client(base);
  conf = client(base);
  assert.equal((await admin.login('chefe', ADMIN)).status, 200);
  assert.equal((await conf.login('JOANA', CONF)).status, 200);
});
after(async () => { await app.close(); fs.rmSync(root, { recursive: true, force: true }); });
beforeEach(() => { app.store.db.records = app.store.db.records.filter((r) => r.operationDate === '2026-03-07'); app.store.db.incidents = []; app.store.db.appointments = []; });

// --- estabilidade -----------------------------------------------------------

test('requisição malformada recebe erro e o servidor continua de pé', async () => {
  const raw = (text) => new Promise((resolve) => {
    const socket = net.connect(app.server.address().port, '127.0.0.1', () => socket.write(text));
    let out = '';
    socket.on('data', (d) => { out += d; socket.end(); });
    socket.on('close', () => resolve(out.split('\r\n')[0]));
  });
  assert.match(await raw('GET // HTTP/1.1\r\nHost: x\r\n\r\n'), /400/);
  assert.equal((await admin('POST', '/api/records', '{quebrado')).status, 400);
  assert.equal((await admin('POST', '/api/records', 'null')).status, 400);
  assert.equal((await admin('POST', '/api/records', '[]')).status, 400);
  assert.equal((await admin('GET', '/api/nao-existe')).status, 404);
  assert.equal((await admin('GET', '/api/health')).status, 200);
});

test('lançamento lento não apaga o que outra pessoa gravou no meio', async () => {
  const body = JSON.stringify(record({ driverId: 'LENTO', driverName: 'Ção' }));
  const bytes = Buffer.from(body);
  const half = bytes.indexOf(0xc3) + 1; // corta no meio do "Ç"
  const slow = new Promise((resolve) => {
    const socket = net.connect(app.server.address().port, '127.0.0.1', () => {
      socket.write(`POST /api/records HTTP/1.1\r\nHost: x\r\nConnection: close\r\nContent-Type: application/json\r\nCookie: ${admin.cookie()}\r\nContent-Length: ${bytes.length}\r\n\r\n`);
      socket.write(bytes.subarray(0, half));
      setTimeout(() => socket.write(bytes.subarray(half)), 200);
    });
    socket.on('data', () => {});
    socket.on('close', resolve);
  });
  await new Promise((r) => { setTimeout(r, 50); });
  assert.equal((await admin('POST', '/api/records', record({ driverId: 'RAPIDO' }))).status, 201);
  await slow;
  const { data } = await admin('GET', `/api/records?date=${today}`);
  assert.deepEqual(data.map((r) => r.driverId).sort(), ['LENTO', 'RAPIDO']);
  assert.equal(data.find((r) => r.driverId === 'LENTO').driverName, 'Ção');
});

test('resposta de sucesso só sai com o dado em disco', async () => {
  const results = await Promise.all(Array.from({ length: 25 }, (_, i) => admin('POST', '/api/records', record({ driverId: `P${i}` }))));
  assert.ok(results.every((r) => r.status === 201));
  const saved = JSON.parse(fs.readFileSync(path.join(app.dataDir, 'db.json'), 'utf8'));
  assert.equal(saved.records.filter((r) => r.operationDate === today).length, 25);
});

test('banco ilegível impede o início em vez de ser apagado', async () => {
  const dir = path.join(root, 'corrompido');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'db.json'), '{"users": [');
  await assert.rejects(createApp({ dataDir: dir, uploadDir: dir }), /Restaure uma cópia/);
  assert.equal(fs.readFileSync(path.join(dir, 'db.json'), 'utf8'), '{"users": [');
});

// --- acesso -----------------------------------------------------------------

test('cadastro público vira pedido de conferente e só entra com aprovação', async () => {
  const visitor = client(base);
  assert.equal((await visitor('POST', '/api/register', { name: 'Invasor', username: 'invasor', password: '12345678', role: 'admin' })).status, 201);
  assert.equal((await visitor.login('invasor', '12345678')).status, 403);
  const pending = (await admin('GET', '/api/admin/users')).data.find((u) => u.username === 'invasor');
  assert.equal(pending.role, 'conferente');
  assert.equal(pending.pending, true);
  assert.equal((await admin('PATCH', `/api/admin/users/${pending.id}`, { active: true })).status, 200);
  assert.equal((await visitor.login('invasor', '12345678')).status, 200);
  assert.equal((await admin('DELETE', `/api/admin/users/${pending.id}`)).status, 409);
  assert.equal((await admin('PATCH', `/api/admin/users/${pending.id}`, { active: false })).status, 200);
  assert.equal((await visitor('GET', '/api/overview')).status, 401, 'desativar encerra a sessão aberta');
});

test('token assinado com o segredo publicado no GitHub não vale', async () => {
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const data = `${enc({ alg: 'HS256', typ: 'JWT' })}.${enc({ sub: 'seed-admin-id', ver: 0, exp: 9999999999 })}`;
  const signature = crypto.createHmac('sha256', 'troque-este-segredo-em-producao').update(data).digest('base64url');
  const res = await fetch(`${base}/api/admin/users`, { headers: { Cookie: `patio_session=${data}.${signature}` } });
  assert.equal(res.status, 401);
});

test('senha padrão entra, mas só serve para trocar a senha', async () => {
  const c = client(base);
  const { data, setCookie } = await c.login('conferente2', 'conf22345');
  assert.equal(data.user.mustChangePassword, true);
  assert.match(setCookie, /HttpOnly; SameSite=Strict/);
  assert.equal((await c('GET', '/api/overview')).data.code, 'PASSWORD_CHANGE_REQUIRED');
  assert.equal((await c('POST', '/api/password', { current: 'conf22345', next: 'admin123' })).status, 400);
  assert.equal((await c('POST', '/api/password', { current: 'errada', next: 'minha-senha-nova' })).status, 400);
  const oldCookie = c.cookie();
  assert.equal((await c('POST', '/api/password', { current: 'conf22345', next: 'minha-senha-nova' })).status, 200);
  assert.equal((await c('GET', '/api/overview')).status, 200);
  assert.equal((await fetch(`${base}/api/overview`, { headers: { Cookie: oldCookie } })).status, 401, 'sessões antigas caem');
});

test('hash antigo é trocado por scrypt no primeiro acesso', () => {
  assert.match(app.store.db.users.find((u) => u.username === 'chefe').passwordHash, /^scrypt\$/);
});

test('tentativas seguidas de senha são bloqueadas', async () => {
  const c = client(base);
  const codes = [];
  for (let i = 0; i < 9; i += 1) codes.push((await c.login('alvo', `x${i}`)).status);
  assert.deepEqual(codes, [...Array(8).fill(401), 429]);
});

test('chamada de outro site (sem JSON) é recusada', async () => {
  const res = await fetch(`${base}/api/records`, { method: 'POST', headers: { Cookie: admin.cookie(), 'Content-Type': 'text/plain' }, body: JSON.stringify(record()) });
  assert.equal(res.status, 415);
});

test('administrador edita usuário antigo e não fica sem nenhum admin', async () => {
  assert.equal((await admin('PATCH', '/api/admin/users/seed-admin-id', { name: 'Chefe' })).data.role, 'admin', 'mudar só o nome não rebaixa');
  assert.equal((await admin('PATCH', '/api/admin/users/seed-admin-id', { role: 'conferente' })).status, 409);
  assert.equal((await conf('GET', '/api/admin/users')).status, 403);
});

test('primeira execução cria um admin sem senha conhecida', async () => {
  const fresh = await startApp('novo');
  const c = client(fresh.base);
  assert.equal((await c.login('admin', 'admin123')).status, 401);
  assert.equal((await c.login('admin', 'provisoria-123')).data.user.mustChangePassword, true);
  await fresh.close();
});

// --- registros --------------------------------------------------------------

test('reenvio da mesma ação não duplica o lançamento', async () => {
  const key = { 'Idempotency-Key': crypto.randomUUID() };
  const body = record({ id: crypto.randomUUID() });
  const [a, b] = await Promise.all([admin('POST', '/api/records', body, key), admin('POST', '/api/records', body, key)]);
  assert.equal(a.data.id, body.id);
  assert.equal(b.data.id, body.id);
  assert.equal((await admin('GET', `/api/records?date=${today}`)).data.length, 1);
});

test('limpar horário, salvar checklist e recusar status inválido', async () => {
  const { data } = await admin('POST', '/api/records', record());
  const patch = (body) => admin('PATCH', `/api/records/${data.id}`, body);
  assert.ok((await patch({ exitTime: new Date().toISOString(), emptyExitReason: 'desistiu' })).data.exitTime);
  assert.equal((await patch({ exitTime: null })).data.exitTime, null);
  assert.equal((await patch({ checklist: { docOk: false } })).data.checklist.docOk, false);
  assert.equal((await patch({ status: 'liberado' })).status, 400);
  assert.equal((await patch({ plate: ' ' })).status, 400);
  assert.equal((await patch({ operationDate: '2026-02-31' })).status, 400);
});

test('status e horários andam juntos', async () => {
  const { data } = await admin('POST', '/api/records', record({ arrivalTime: minutesAgo(60) }));
  const patch = async (body) => (await admin('PATCH', `/api/records/${data.id}`, body)).data;
  assert.equal((await patch({ loadingStartedAt: minutesAgo(40) })).status, 'Em carregamento');
  assert.equal((await patch({ releasedAt: minutesAgo(10) })).status, 'Liberado');
  const reopened = await patch({ status: 'Em carregamento' });
  assert.equal(reopened.releasedAt, null);
  assert.ok((await patch({ status: 'Liberado' })).releasedAt);
  assert.equal((await patch({ releasedAt: null })).status, 'Em carregamento');
  const blocked = await patch({ status: 'Bloqueado', blockReason: 'lacre violado' });
  assert.equal(blocked.status, 'Bloqueado');
  assert.equal((await patch({ releasedAt: minutesAgo(1) })).status, 'Bloqueado', 'bloqueio só sai por decisão explícita');
});

test('horários impossíveis são recusados sem alterar o registro', async () => {
  const { data } = await admin('POST', '/api/records', record({ arrivalTime: minutesAgo(30) }));
  const patch = (body) => admin('PATCH', `/api/records/${data.id}`, body);
  assert.match((await patch({ loadingStartedAt: '2222-02-24T01:22:00.000Z' })).data.error, /confira o ano/);
  assert.match((await patch({ loadingStartedAt: minutesAgo(90) })).data.error, /não pode ser antes de chegada/);
  assert.equal((await admin('GET', `/api/records?date=${today}`)).data[0].loadingStartedAt, null);
  // A tela envia minutos cheios; a chegada automática tem segundos. Não pode virar erro.
  const arrival = new Date(Date.now() - 600000); arrival.setSeconds(45);
  const minute = new Date(arrival); minute.setSeconds(0, 0);
  assert.equal((await patch({ arrivalTime: arrival.toISOString() })).status, 200);
  assert.equal((await patch({ loadingStartedAt: minute.toISOString() })).status, 200);
});

test('um ID tem um só nome, e o administrador consegue corrigi-lo', async () => {
  const a = (await conf('POST', '/api/records', record({ driverName: 'Jose' }))).data;
  const b = (await conf('POST', '/api/records', record({ driverName: 'Outro Nome' }))).data;
  assert.equal(b.driverName, 'Jose');
  assert.equal((await conf('PATCH', `/api/records/${a.id}`, { driverName: 'X' })).status, 409);
  assert.equal((await admin('PATCH', `/api/records/${a.id}`, { driverId: 'D1', driverName: 'José' })).data.driverName, 'José');
  const { data } = await admin('GET', `/api/overview?date=${today}`);
  assert.deepEqual(data.records.map((r) => r.driverName), ['José', 'José']);
  assert.deepEqual(data.drivers, [{ id: 'D1', driverName: 'José' }]);
});

test('conferente: só horários em registro do admin, sem ver campos administrativos', async () => {
  const { data } = await admin('POST', '/api/records', record({ client: 'Cliente Sigiloso', notes: 'obs', arrivalTime: minutesAgo(30) }));
  assert.equal((await conf('PATCH', `/api/records/${data.id}`, { dock: '9' })).status, 403);
  assert.equal((await conf('PATCH', `/api/records/${data.id}`, { loadingStartedAt: minutesAgo(5) })).status, 200);
  assert.equal((await conf('DELETE', `/api/records/${data.id}`)).status, 403);
  await admin('PATCH', `/api/records/${data.id}`, { client: 'Cliente Trocado' });
  for (const url of [`/api/overview?date=${today}`, '/api/records', `/api/records/${data.id}/history`]) {
    assert.ok(!JSON.stringify((await conf('GET', url)).data).includes('Cliente'), url);
  }
  assert.ok(!(await conf('GET', `/api/export?date=${today}&format=csv`)).data.toString().includes('Cliente'));
});

test('portaria: campos internos não podem ser sobrescritos', async () => {
  const { data } = await conf('POST', '/api/gate-logs', { plate: 'aaa1111' });
  const { data: after2 } = await conf('PATCH', `/api/gate-logs/${data.id}`, { id: 'hack', entryAt: 'x', status: 'Saiu' });
  assert.equal(after2.id, data.id);
  assert.equal(after2.entryAt, data.entryAt);
  assert.equal(after2.status, 'Saiu');
});

// --- alertas, ocorrências, anexos, exportação -------------------------------

test('alertas seguem a etapa e incluem quem está no pátio desde outro dia', async () => {
  const create = (id, extra) => admin('POST', '/api/records', record({ driverId: id, driverName: id, ...extra }));
  await create('FILA', { arrivalTime: minutesAgo(45) });
  await create('DOCA', { arrivalTime: minutesAgo(200), loadingStartedAt: minutesAgo(150), status: 'Em carregamento' });
  await create('FIM', { arrivalTime: minutesAgo(500), loadingStartedAt: minutesAgo(400), releasedAt: minutesAgo(300), status: 'Liberado' });
  await create('ANTES', { operationDate: addDays(today, -3), arrivalTime: minutesAgo(400) });
  await create('QUASE', { arrivalTime: minutesAgo(250), loadingStartedAt: minutesAgo(100), status: 'Em carregamento' });
  const alerts = async (q = '') => (await admin('GET', `/api/overview?date=${today}${q}`)).data.alerts.map((a) => `${a.driverName}:${a.type}`).sort();
  assert.deepEqual(await alerts(), ['ANTES:estadia', 'ANTES:fila', 'DOCA:doca', 'FILA:fila', 'FIM:saida', 'QUASE:estadia'], 'o prazo legal avisa a partir de 4 h');
  assert.deepEqual(await alerts('&driverId=doca'), ['DOCA:doca']);
  await admin('PATCH', '/api/admin/settings', { sla: { queueMin: 500, yardMin: 40 } });
  assert.deepEqual((await alerts()).filter((a) => /FILA|DOCA/.test(a)), ['DOCA:doca', 'DOCA:patio', 'FILA:patio']);
  assert.equal((await admin('PATCH', '/api/admin/settings', { sla: { queueMin: 0 } })).status, 400);
  await admin('PATCH', '/api/admin/settings', { sla: { queueMin: 30, yardMin: 360 } });
});

test('carreta recusada repetida consolida pela placa e aceita foto pelo ID do aparelho', async () => {
  const send = (trailerPlate, id = crypto.randomUUID()) => conf('POST', '/api/incidents', { id, type: 'carreta recusada', description: 'recusada', trailerPlate });
  const first = await send('AAA');
  const deviceId = crypto.randomUUID();
  assert.equal((await send('AAA', deviceId)).data.repeatCount, 2);
  assert.equal((await send('BBB')).status, 201, 'outra placa com o mesmo texto é outra ocorrência');
  const png = `data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2]).toString('base64')}`;
  assert.equal((await conf('POST', `/api/incidents/${deviceId}/photos`, { fileName: 'f.png', dataUrl: png })).status, 201);
  const list = (await conf('GET', '/api/incidents')).data;
  assert.equal(list.length, 2);
  assert.equal(list.find((i) => i.id === first.data.id).photos.length, 1);
});

test('anexo exige login, é conferido pelo conteúdo e some com o registro', async () => {
  const { data } = await admin('POST', '/api/records', record());
  const send = (fileName, content) => admin('POST', `/api/records/${data.id}/attachments`, { fileName, dataUrl: `data:application/pdf;base64,${Buffer.from(content).toString('base64')}` });
  assert.equal((await send('virus.pdf', '<html><script>alert(1)</script>')).status, 415);
  const saved = await send('../../nota fiscal.exe', '%PDF-1.4 teste');
  assert.equal(saved.status, 201);
  assert.match(saved.data.url, /^\/uploads\/[\w-]+\.pdf$/);
  assert.equal((await fetch(base + saved.data.url)).status, 401);
  const open = await conf('GET', saved.data.url);
  assert.equal(open.headers.get('content-type'), 'application/pdf');
  assert.equal((await send('nfe.xml', '<?xml version="1.0"?><nfeProc/>')).data.mime, 'application/xml');
  await admin('DELETE', `/api/records/${data.id}`);
  assert.equal((await conf('GET', saved.data.url)).status, 404);
});

test('exportações: CSV para Excel pt-BR, XLSX real, PDF com acentos e várias páginas', async () => {
  await admin('POST', '/api/records', record({ driverName: '=HYPERLINK("http://x")', arrivalTime: `${today}T15:30:00.000Z` }));
  for (let i = 0; i < 60; i += 1) app.store.db.records.push({ ...app.store.db.records[0], id: crypto.randomUUID(), driverName: `João (${i})` });
  const get = (format, c = admin) => c('GET', `/api/export?date=${today}&format=${format}`);

  const csv = (await get('csv')).data.toString('utf8');
  assert.ok(csv.startsWith('\uFEFF"Data";"ID Motorista"'));
  assert.ok(csv.includes('"\'=HYPERLINK(""http://x"")"'));
  assert.ok(csv.includes(`${today.split('-').reverse().join('/')} 12:30`), 'horário de Brasília');

  const xlsx = await get('xlsx');
  assert.equal(xlsx.data.toString('latin1', 0, 4), 'PK\x03\x04');
  assert.match(xlsx.headers.get('content-disposition'), /\.xlsx"/);

  const pdf = (await get('pdf')).data.toString('latin1');
  assert.ok(pdf.includes('Relatório do pátio'));
  assert.ok(pdf.includes('João \\(1\\)'));
  assert.ok(pdf.includes('/Count 2'));
  assert.equal(Number(/startxref\n(\d+)/.exec(pdf)[1]), pdf.indexOf('xref\n0'));

  assert.equal((await get('pdf', conf)).status, 403);
  assert.equal((await conf('GET', '/api/export-all?format=xlsx')).status, 403);
  assert.equal((await admin('GET', '/api/export-all?format=pdf')).status, 200);
});

test('registro de versão antiga é normalizado ao abrir', async () => {
  const [old] = (await admin('GET', '/api/records?date=2026-03-07')).data;
  assert.equal(old.dock, '5');
  assert.equal(old.status, 'Não liberado');
  assert.equal(old.stage, 'encerrado', 'sem saída registrada, mas não enche o pátio de hoje');
  assert.equal((await admin('PATCH', `/api/records/${old.id}`, { plate: '55', notes: 'placa antiga fora do padrão não trava a edição' })).status, 200);
});

// --- regras do pátio --------------------------------------------------------

const Rules = require('../public/rules');
const add = async (extra, who = admin) => { const r = await who('POST', '/api/records', record(extra)); assert.equal(r.status, 201, JSON.stringify(r.data)); return r.data; };
const edit = (id, body, who = admin) => who('PATCH', `/api/records/${id}`, body);
const setup = (body) => admin('PATCH', '/api/admin/settings', body);

test('placa: aceita os dois formatos, recusa o resto e reconhece o mesmo veículo depois da troca', async () => {
  for (const plate of ['55', 'AB12345', 'ABCD123']) assert.equal((await admin('POST', '/api/records', record({ plate }))).status, 400, plate);
  assert.equal((await add({ plate: 'qqq-1234' })).plate, 'QQQ1234');
  const twin = await admin('POST', '/api/records', record({ plate: 'QQQ1C34' }));
  assert.equal(twin.status, 409);
  assert.match(twin.data.error, /já está no pátio desde/);
  assert.equal((await admin('POST', '/api/records', record({ plate: 'AB 123 CD' }))).status, 400);
  assert.equal((await add({ plate: 'AB 123 CD', foreignPlate: true })).plate, 'AB123CD');
});

test('chave da NF-e: confere o dígito com o exemplo do manual oficial', async () => {
  const key = '52060433009911002506550120000007800267301615';
  assert.equal(Rules.keyDigit(key.slice(0, 43)), 5);
  const letters = '35261012ABC34501DE35550010000001231876543'.padEnd(43, '2'); // CNPJ alfanumérico: letra vale ASCII - 48
  assert.ok(Rules.isValidKey(letters + Rules.keyDigit(letters)));
  assert.ok(!Rules.isValidKey(letters.replace('ABC', 'ABD') + Rules.keyDigit(letters)));
  const spaced = key.match(/.{4}/g).join(' ');
  assert.equal((await add({ invoiceNumber: `123, ${spaced}` })).invoiceNumber, `123, ${key}`);
  assert.match((await admin('POST', '/api/records', record({ invoiceNumber: key.replace('7800', '7801') }))).data.error, /dígito verificador/);
  assert.match((await admin('POST', '/api/records', record({ invoiceNumber: key.slice(1) }))).data.error, /43 caracteres: são 44/);
  assert.equal((await add({ invoiceNumber: '1234 1235 1236 1237 1238 1239 1240 1241 1242 1243 1244' })).invoiceNumber.length, 54, 'lista de notas comuns não é chave');
  assert.equal(Rules.invoiceLabel(key), 'NF 780 (série 12)');
});

test('conferência: sem documentos não carrega, sem nota e lacre não libera', async () => {
  const r = await add({ checklist: {}, invoiceNumber: '', sealNumber: '', arrivalTime: minutesAgo(60) });
  const start = await edit(r.id, { loadingStartedAt: minutesAgo(30) });
  assert.equal(start.status, 409);
  assert.match(start.data.error, /conferir os documentos do motorista, conferir o EPI/);
  assert.equal((await edit(r.id, { loadingStartedAt: minutesAgo(30), checklist: { docOk: true, epiOk: true } })).status, 200);
  assert.match((await edit(r.id, { status: 'Liberado' })).data.error, /nota fiscal com a carga.*informar o número da nota fiscal, informar o número do lacre/);
  assert.equal((await edit(r.id, { status: 'Liberado', checklist: CHECKED, invoiceNumber: '9', sealNumber: 'A1' })).data.stage, 'saida');
  await setup({ rules: { checklist: 'avisar' } });
  assert.equal((await edit((await add({ checklist: {}, invoiceNumber: '' })).id, { status: 'Liberado' })).status, 200);
  await setup({ rules: { checklist: 'bloquear' } });
});

test('doca: uma carga por vez, com vagas e interdição no cadastro', async () => {
  const a = await add({ dock: '5', arrivalTime: minutesAgo(50) });
  const b = await add({ dock: 'Doca 5', arrivalTime: minutesAgo(40) });
  assert.equal((await edit(a.id, { calledAt: minutesAgo(20) })).data.stage, 'chamado');
  assert.match((await edit(b.id, { loadingStartedAt: minutesAgo(5) })).data.error, /Doca .*5 ocupada por/);
  assert.equal((await edit(a.id, { calledAt: null })).data.stage, 'fila');
  assert.equal((await edit(b.id, { loadingStartedAt: minutesAgo(5) })).status, 200);
  assert.equal((await edit(b.id, { status: 'Liberado' })).status, 200);
  assert.equal((await edit(a.id, { status: 'Em carregamento' })).status, 200, 'finalizar libera a doca');

  await setup({ docks: [{ name: 'Doca 5', capacity: 2 }, { name: '6', blocked: true, blockedReason: 'rampa quebrada' }] });
  assert.equal((await edit((await add({ dock: '5' })).id, { status: 'Em carregamento' })).data.dock, 'Doca 5');
  assert.match((await edit((await add({ dock: '6' })).id, { status: 'Em carregamento' })).data.error, /interditada: rampa quebrada/);
  assert.match((await admin('POST', '/api/records', record({ dock: '99' }))).data.error, /não está cadastrada/);
  const { docks } = (await admin('GET', '/api/overview')).data.yard;
  assert.deepEqual(docks.map((d) => `${d.name}:${d.state}`), ['6:interditada', 'Doca 5:ocupada']);
  assert.equal((await setup({ docks: [{ name: '5' }, { name: 'doca 5' }] })).status, 409);
  await setup({ docks: [] });
});

test('bloqueio pede motivo, desbloqueio pede solução e bloqueado não sai', async () => {
  const r = await add({ arrivalTime: minutesAgo(60) });
  assert.equal((await edit(r.id, { status: 'Bloqueado' })).status, 400);
  const blocked = (await edit(r.id, { status: 'Bloqueado', blockReason: 'CNH vencida' }, conf)).data;
  assert.equal(blocked.blocks[0].reason, 'CNH vencida');
  assert.match((await edit(r.id, { exitTime: minutesAgo(0), emptyExitReason: 'x' })).data.error, /bloqueado não pode sair/);
  assert.equal((await edit(r.id, { status: 'Não liberado', blockResolution: 'ok' }, conf)).status, 403, 'lançamento do administrador');
  assert.equal((await edit(r.id, { status: 'Não liberado' })).status, 400);
  const free = (await edit(r.id, { status: 'Não liberado', blockResolution: 'trocou o motorista' })).data;
  assert.equal(free.blocks[0].resolution, 'trocou o motorista');
  await edit(r.id, { calledAt: minutesAgo(5) });
  assert.equal((await edit(r.id, { status: 'Bloqueado', blockReason: 'pneu furado' })).data.calledAt, null, 'chamado que é bloqueado solta a doca');
  assert.ok(free.blocks[0].endedAt);
});

test('saída só depois de liberado ou com motivo, e encerra o registro para o conferente', async () => {
  const r = await add({ arrivalTime: minutesAgo(90) }, conf);
  assert.equal((await edit(r.id, { exitTime: minutesAgo(1) }, conf)).data.code, 'EXIT_REASON');
  assert.equal((await edit(r.id, { exitTime: minutesAgo(1), emptyExitReason: 'Carreta recusada' }, conf)).data.stage, 'saiu');
  assert.equal((await edit(r.id, { dock: '7' }, conf)).status, 403);
  assert.equal((await edit(r.id, { dock: '7' })).status, 200);
  assert.equal((await edit(r.id, { exitTime: null })).data.emptyExitReason, '');
});

test('nova chegada de veículo liberado encerra a visita anterior sem inventar horário', async () => {
  const first = await add({ plate: 'RRR1A11', arrivalTime: minutesAgo(200), status: 'Liberado', releasedAt: minutesAgo(100) });
  await add({ plate: 'RRR1A11' });
  const old = (await admin('GET', '/api/records')).data.find((r) => r.id === first.id);
  assert.equal(old.exitTime, null);
  assert.equal(old.exitMissing, true);
  assert.equal(old.stage, 'encerrado');
});

test('estadia: conta da chegada, cobra hora iniciada depois das 5 h, pela capacidade do veículo', async () => {
  const at = (arrival, released, tons) => Rules.detentionOf({ arrivalTime: arrival, releasedAt: released, status: 'Liberado', capacityTons: tons });
  assert.deepEqual(at('2026-05-04T08:00:00Z', '2026-05-04T13:00:00Z'), { minutes: 300, excessMin: 0, hours: 0, running: false });
  assert.equal(at('2026-05-04T08:00:00Z', '2026-05-04T13:01:00Z').hours, 1);

  const yard = require('../lib/yard');
  const { settings } = app.store.db;
  const value = (day, released, capacityTons) => yard.detention({ arrivalTime: `${day}T11:00:00Z`, releasedAt: `${day}T${released}:00Z`, status: 'Liberado', capacityTons }, settings).value;
  assert.equal(value('2026-05-04', '19:00', 12), 90, '12 t x 3 h x R$ 2,50');
  assert.equal(value('2026-03-02', '19:00', 12), 86.76, 'antes do reajuste vale R$ 2,41');
  assert.equal(value('2026-05-04', '19:00', null), null, 'sem capacidade não há valor');
  assert.equal(value('2024-05-04', '19:00', 12), null, 'sem valor cadastrado para a data');

  // Retido depois de liberado: o tempo só para no desbloqueio.
  const held = Rules.detentionOf({ arrivalTime: '2026-05-04T08:00:00Z', releasedAt: '2026-05-04T10:00:00Z', status: 'Liberado', blocks: [{ at: '2026-05-04T10:30:00Z', endedAt: '2026-05-04T14:00:00Z' }] });
  assert.equal(held.excessMin, 60);

  const r = await add({ arrivalTime: minutesAgo(400), capacityTons: '30,5' });
  const seen = async (who) => (await who('GET', '/api/overview')).data.yard.vehicles.find((x) => x.id === r.id).detention;
  assert.equal((await seen(admin)).value, Math.round(2 * 30.5 * 2.5 * 100) / 100);
  assert.equal((await seen(conf)).hours, 2);
  assert.equal((await seen(conf)).value, undefined, 'valor é só do administrador');
  assert.equal((await setup({ rate: { since: '2027-04-14', value: '2,60' } })).data.detention.rates.length, 3);
  settings.detention.rates = settings.detention.rates.slice(0, 2);
});

test('fila: prioridade na frente; agendado que cumpriu o horário entra pela hora marcada', async () => {
  const create = async (name, arrival, scheduledAt) => {
    const r = await add({ driverId: name, driverName: name, arrivalTime: minutesAgo(arrival) });
    if (scheduledAt) app.store.db.records.find((x) => x.id === r.id).scheduledAt = minutesAgo(scheduledAt);
    return r;
  };
  await create('CEDO', 50);
  await create('MARCADO', 40, 60); // chegou 20 min depois do horário: dentro da tolerância
  await create('ATRASADO', 30, 90); // 60 min depois: perdeu a vez
  const urgent = await create('URGENTE', 5);
  assert.equal((await edit(urgent.id, { priority: true, priorityReason: 'perecível' }, conf)).status, 403);
  assert.equal((await edit(urgent.id, { priority: true })).status, 400);
  await edit(urgent.id, { priority: true, priorityReason: 'perecível' });
  const order = (await conf('GET', '/api/overview')).data.yard.vehicles.map((v) => v.driverName);
  assert.deepEqual(order, ['URGENTE', 'MARCADO', 'CEDO', 'ATRASADO']);
});

test('agendamento: reserva a vaga, liga com a chegada e pede motivo para mudar', async () => {
  const soon = (min) => new Date(Date.now() + min * 60000).toISOString();
  const book = (extra, who = admin) => who('POST', '/api/appointments', { scheduledAt: soon(10), plate: 'SSS1A11', dock: '8', carrier: 'Rápido', ...extra });
  assert.equal((await book({}, conf)).status, 403);
  assert.equal((await book({ scheduledAt: minutesAgo(5) })).status, 400);
  const { data } = await book();
  assert.equal((await book({ dock: '9' })).status, 409, 'mesma placa no mesmo período');
  assert.match((await book({ plate: 'TTT1A11' })).data.error, /já reservada para SSS1A11/);
  assert.equal((await book({ plate: 'TTT1A11', scheduledAt: soon(140) })).status, 201, 'depois do tempo da carga, a doca está livre');
  const change = (body) => admin('PATCH', `/api/appointments/${data.id}`, body);
  assert.equal((await change({ scheduledAt: soon(15) })).status, 400);
  assert.equal((await change({ scheduledAt: soon(15), reason: 'pediu a transportadora' })).data.reschedules.length, 1);
  assert.equal((await conf('GET', `/api/appointments?date=${today}`)).data.every((a) => a.carrier === undefined), true);

  const r = await add({ plate: 'sss1a11' }, conf); // conferente lança normalmente; o vínculo é pela placa
  const saved = app.store.db.records.find((x) => x.id === r.id);
  assert.equal(saved.appointmentId, data.id);
  assert.equal(saved.carrier, 'Rápido');
  const situation = () => app.store.db.appointments.find((a) => a.id === data.id).status;
  assert.equal(situation(), 'Compareceu');
  assert.equal((await change({ status: 'Cancelado', reason: 'x' })).status, 409);
  await admin('DELETE', `/api/records/${r.id}`);
  assert.equal(situation(), 'Agendado', 'excluir o lançamento devolve o agendamento');
});

test('agenda do dia: no horário, atrasado e não compareceu', () => {
  const { situationOf } = require('../lib/appointments');
  const { calcIndicators } = require('../lib/reports');
  const { settings } = app.store.db;
  const db = { settings, records: [{ id: 'a', arrivalTime: minutesAgo(80) }, { id: 'b', arrivalTime: minutesAgo(50) }] };
  const visit = (at, recordId) => ({ scheduledAt: minutesAgo(at), status: recordId ? 'Compareceu' : 'Agendado', recordId });
  const list = [visit(100, 'a'), visit(100, 'b'), visit(10), visit(45), visit(61)];
  assert.deepEqual(list.map((a) => situationOf(a, db)), ['Chegou no horário', 'Chegou atrasado', 'Agendado', 'Atrasado', 'Não compareceu']);
  assert.equal(calcIndicators(db, [], list).appointments.punctuality, 33);
});

test('indicadores: permanência média e o tempo que 90% cumprem', () => {
  const { calcIndicators } = require('../lib/reports');
  const list = [...Array(9).fill(60), 600].map((m) => ({ arrivalTime: minutesAgo(m + 1), exitTime: minutesAgo(1), releasedAt: minutesAgo(1), status: 'Liberado', blocks: [] }));
  const { stay, detention } = calcIndicators({ settings: app.store.db.settings, records: list }, list, []);
  assert.deepEqual(stay, { count: 10, avgMin: 114, p90Min: 60 });
  assert.deepEqual(detention, { count: 1, hours: 5, value: 0, withoutValue: 1 });
});

test('comprovante de chegada mostra o horário, a correção feita e nenhum valor', async () => {
  await setup({ company: { name: 'Armazém São João' } });
  const r = await add({ arrivalTime: `${addDays(today, -1)}T15:30:00.000Z`, capacityTons: 30, client: 'Cliente Sigiloso' });
  await edit(r.id, { arrivalTime: `${addDays(today, -1)}T15:00:00.000Z` });
  const res = await conf('GET', `/api/records/${r.id}/receipt`);
  assert.equal(res.headers.get('content-type'), 'application/pdf');
  const pdf = res.data.toString('latin1');
  for (const text of ['Armazém São João', ' 12:00', 'Chegada corrigida', '11.442/2007', r.plate]) assert.ok(pdf.includes(text), text);
  assert.ok(!pdf.includes('R$') && !pdf.includes('Sigiloso'));
});

test('banco da versão anterior entra sem encher o pátio e sem tratar previsão como saída', async () => {
  const old = (id, extra) => ({ id, operationDate: addDays(today, -10), driverId: id, driverName: id, plate: '55', trailerPlate: '66', dock: '1', status: 'Em carregamento', arrivalTime: minutesAgo(14400), ...extra });
  const upgraded = await startApp('antigo', { users: [], records: [old('VELHO'), old('HOJE', { operationDate: today, arrivalTime: minutesAgo(20), exitTime: new Date(Date.now() + 3600000).toISOString() })], settings: { docks: [], sla: { queueMin: 45 } } });
  const { db } = upgraded.store;
  assert.deepEqual(db.records.map(Rules.stageOf), ['encerrado', 'carga']);
  assert.equal(db.records[1].history[0].changes[0].field, 'exitTime');
  assert.equal(db.settings.sla.queueMin, 45);
  assert.equal(db.settings.rules.toleranceMin, 30);
  await upgraded.close();
});

// --- perfil portaria --------------------------------------------------------

async function clientAs(role) {
  const name = `${role}${serial += 1}`;
  const { status, data } = await admin('POST', '/api/admin/users', { name, username: name, role, password: 'provisoria-1' });
  assert.equal(status, 201);
  const who = client(base);
  await who.login(name, 'provisoria-1');
  assert.equal((await who('POST', '/api/password', { current: 'provisoria-1', next: 'senha-definitiva' })).status, 200);
  return Object.assign(who, { id: data.id });
}
const gateClient = () => clientAs('portaria');

test('portaria: só chega às rotas liberadas para ela', async () => {
  const gate = await gateClient();
  const r = await add();
  const a = (await admin('POST', '/api/appointments', { scheduledAt: new Date(Date.now() + 3600000).toISOString(), plate: 'UUU1A11' })).data;
  const closed = [['GET', '/api/records'], ['GET', `/api/records/${r.id}/history`], ['DELETE', `/api/records/${r.id}`], ['GET', '/api/reports'], ['GET', '/api/reports/bottlenecks'], ['GET', '/api/docks'], ['GET', '/api/alerts'],
    ['GET', '/api/export'], ['GET', '/api/export-all'], ['GET', '/api/incidents'], ['POST', '/api/incidents'], ['GET', '/api/exceptions'], ['GET', '/api/gate-logs'], ['GET', '/api/messages'], ['GET', '/api/calls'], ['GET', '/api/visitors'],
    ['POST', '/api/appointments'], ['PATCH', `/api/appointments/${a.id}`], ['GET', '/api/admin/users'], ['PATCH', '/api/admin/settings'], ['POST', `/api/records/${r.id}/attachments`]];
  for (const [method, url] of closed) assert.equal((await gate(method, url, method === 'GET' ? undefined : {})).status, 403, `${method} ${url}`);
  for (const url of ['/api/overview', '/api/appointments', `/api/records/${r.id}/receipt`]) assert.equal((await gate('GET', url)).status, 200, url);
});

test('portaria: registra a chegada na fila e nada além disso', async () => {
  const gate = await gateClient();
  const arrivalTime = `${addDays(today, -1)}T15:00:00.000Z`;
  const r = await add({ dock: '', status: 'Liberado', releasedAt: minutesAgo(1), exitTime: minutesAgo(0), team: 'X', client: 'X', priority: true, operationDate: today, arrivalTime }, gate);
  assert.equal(r.stage, 'fila');
  const saved = app.store.db.records.find((x) => x.id === r.id);
  assert.deepEqual([saved.operationDate, saved.releasedAt, saved.exitTime, saved.team, saved.client, saved.invoiceNumber, saved.priority, saved.checklist.docOk, saved.createdByRole], [addDays(today, -1), null, null, '', '', '', false, false, 'portaria']);
  assert.equal((await gate('POST', '/api/records', record({ plate: '55' }))).status, 400);
  assert.equal((await conf('POST', '/api/records', record({ dock: '' }))).status, 400, 'só a portaria pode deixar a doca para depois');

  for (const body of [{ calledAt: minutesAgo(0) }, { loadingStartedAt: minutesAgo(0), checklist: CHECKED }, { status: 'Liberado', checklist: CHECKED, invoiceNumber: '1', sealNumber: '1' }]) {
    assert.match((await edit(r.id, body)).data.error, /Informe a doca/);
  }
  assert.equal((await edit(r.id, { calledAt: minutesAgo(0), dock: '12' }, conf)).data.stage, 'chamado', 'conferente trabalha no registro da portaria');

  await admin('POST', '/api/appointments', { scheduledAt: new Date(Date.now() + 600000).toISOString(), plate: 'VVV1A11', dock: '14' });
  assert.equal((await add({ plate: 'VVV1A11', dock: '' }, gate)).dock, '14', 'a doca vem do agendamento');
});

test('portaria: só dá saída a quem foi liberado', async () => {
  const gate = await gateClient();
  const exit = { exitTime: minutesAgo(0) };
  const waiting = await add();
  const loading = await add({ status: 'Em carregamento' });
  const blocked = await add({ status: 'Bloqueado', blockReason: 'x' });
  for (const r of [waiting, loading, blocked]) assert.equal((await edit(r.id, exit, gate)).status, 409);
  assert.equal((await edit(waiting.id, { ...exit, emptyExitReason: 'desistiu' }, gate)).status, 403, 'sair sem carregar é decisão do conferente');

  const free = await add({ status: 'Liberado' });
  for (const body of [{ dock: '1' }, { status: 'Bloqueado', blockReason: 'x' }, { ...exit, arrivalTime: minutesAgo(500) }]) assert.equal((await edit(free.id, body, gate)).status, 403);
  assert.equal((await edit(free.id, {}, gate)).status, 400);
  assert.equal((await edit(free.id, exit, gate)).data.stage, 'saiu');
  assert.equal((await edit(free.id, { exitTime: null }, gate)).status, 403, 'saída registrada só o administrador desfaz');
});

test('portaria: recebe só o que precisa para o portão', async () => {
  const gate = await gateClient();
  await add({ team: 'Equipe Secreta', client: 'Cliente Secreto', carrier: 'Transp Secreta', notes: 'Nota Secreta', arrivalTime: minutesAgo(400), capacityTons: 30 });
  await admin('POST', '/api/incidents', { type: 'x', description: 'Ocorrência Secreta' });
  const { data } = await gate('GET', '/api/overview');
  assert.ok(!/Secret[ao]|"value"|"history"|"attachments"/.test(JSON.stringify(data)));
  assert.equal(data.yard.vehicles.length, 1);
  assert.equal(data.yard.vehicles[0].sealNumber, 'L1', 'o lacre é conferido na saída');
  assert.deepEqual([data.role, data.records, data.incidents, data.docks], ['portaria', [], [], []]);
});

test('portaria: anexa foto só na própria chegada e não abre anexos', async () => {
  const gate = await gateClient();
  const photo = { fileName: 'cavalo.png', dataUrl: `data:image/png;base64,${Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').toString('base64')}` };
  const mine = await add({}, gate);
  const sent = await gate('POST', `/api/records/${mine.id}/attachments`, photo);
  assert.equal(sent.status, 201, JSON.stringify(sent.data));
  assert.equal((await gate('GET', sent.data.url)).status, 403);
  assert.equal((await conf('GET', sent.data.url)).status, 200);
  assert.equal((await gate('POST', `/api/records/${(await add({}, conf)).id}/attachments`, photo)).status, 403);
});

test('perfil: trocar vale na hora, com a pessoa conectada, e nome desconhecido é recusado', async () => {
  const gate = await gateClient();
  const role = (value) => admin('PATCH', `/api/admin/users/${gate.id}`, { role: value });
  for (const wrong of ['gerente', 'constructor', '', null]) assert.equal((await role(wrong)).status, 400, String(wrong));
  assert.equal((await gate('GET', '/api/records')).status, 403);
  assert.equal((await role('conferente')).data.role, 'conferente');
  assert.equal((await gate('GET', '/api/records')).status, 200);
  assert.equal((await role('portaria')).data.role, 'portaria');
  assert.equal((await gate('GET', '/api/records')).status, 403);

  // Cadastro público: o administrador escolhe o perfil antes de aprovar.
  await client(base)('POST', '/api/register', { name: 'Novo', username: 'novoporteiro', password: '12345678' });
  const { id } = (await admin('GET', '/api/admin/users')).data.find((u) => u.username === 'novoporteiro');
  assert.equal((await admin('PATCH', `/api/admin/users/${id}`, { role: 'portaria' })).data.pending, true, 'escolher o perfil não aprova');
  assert.deepEqual((({ role: r, active }) => [r, active])((await admin('PATCH', `/api/admin/users/${id}`, { active: true })).data), ['portaria', true]);
});

// --- perfil consulta --------------------------------------------------------

test('consulta: nenhuma rota do sistema aceita alteração, nem as que forem criadas depois', async () => {
  const viewer = await clientAs('consulta');
  const r = await add({ attachments: [] });
  const source = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
  const routes = [...source.matchAll(/route\('([A-Z]+)', ['`]([^'`]+)['`], '(\w+)'/g)].map(([, method, url, access]) => ({ method, access, url: url.replace(':id', r.id).replace('${name}', 'clients') }));
  assert.ok(routes.length > 40, 'a leitura das rotas continua funcionando');
  const before = JSON.stringify(app.store.db);
  for (const { method, url, access } of routes) {
    if (['public', 'pending'].includes(access) || url === '/api/events') continue;
    const { status } = await viewer(method, url, method === 'GET' ? undefined : { status: 'Liberado', exitTime: minutesAgo(0), name: 'x', plate: 'AAA1A11', text: 'x' });
    assert.equal(status, method !== 'GET' || access === 'admin' ? 403 : 200, `${method} ${url}`);
  }
  assert.equal(JSON.stringify(app.store.db), before, 'nada mudou no banco');
});

test('consulta: vê o mesmo que o conferente, sem os dados do administrador', async () => {
  const viewer = await clientAs('consulta');
  await add({ client: 'Cliente Secreto', carrier: 'Transp Secreta', notes: 'Nota Secreta', arrivalTime: minutesAgo(400), capacityTons: 30 });
  const read = async (who, url) => { const { data } = await who('GET', url); return JSON.stringify({ ...data, role: '', generatedAt: '' }); };
  const seen = await read(viewer, '/api/overview');
  assert.equal(seen, await read(conf, '/api/overview'));
  assert.ok(!/Secret[ao]|"value"/.test(seen));
  assert.equal((await viewer('GET', '/api/export?format=csv')).status, 200);
  assert.equal((await viewer('GET', '/api/export?format=pdf')).status, 403);
  assert.equal((await viewer('POST', '/api/password', { current: 'senha-definitiva', next: 'outra-senha-boa' })).status, 200, 'a própria senha ela troca');
});

// --- arquivos da tela -------------------------------------------------------

test('tudo que o modo offline guarda existe, e nada fora de public é servido', async () => {
  const sw = fs.readFileSync(path.join(__dirname, '../public/sw.js'), 'utf8');
  const assets = JSON.parse(/STATIC_ASSETS = (\[.*?\])/.exec(sw)[1].replace(/'/g, '"'));
  for (const asset of assets) assert.equal((await fetch(base + asset)).status, 200, asset);
  for (const secret of ['/../server.js', '/..%2fserver.js', '/%2e%2e/data/db.json', '/data/db.json', '/uploads/..%2fdb.json']) assert.notEqual((await fetch(base + secret)).status, 200, secret);
  const page = await fetch(`${base}/`);
  assert.match(page.headers.get('content-security-policy'), /default-src 'self'/);
  assert.equal((await fetch(`${base}/`, { headers: { 'If-None-Match': page.headers.get('etag') } })).status, 304);
});
