const API = '/api';
const statuses = Object.values(Rules.STATUS);
const MAX_FILE = 8 * 1024 * 1024;
const USER_KEY = 'patio.user';
const DAY_KEY = 'patio.day';
const LOGOUT_KEY = 'patio.logoutPending';

const $ = (id) => document.getElementById(id);

let currentUser = null;
let overview = null;
let offline = false;
let selectedDriverId = '';
let selectedMonth = '';
let attachTargetId = null;
let eventsStream = null;
let tvTimer = null;
let currentDay = localToday();

// --- utilidades -------------------------------------------------------------

/** Data local do aparelho. toISOString() usaria UTC e viraria o dia às 21h no Brasil. */
function localToday() { return toLocalInput(new Date()).slice(0, 10); }

function toLocalInput(value) {
  const d = new Date(value);
  if (!value || Number.isNaN(d.getTime())) return '';
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

function toIso(value) {
  const d = new Date(value);
  return !value || Number.isNaN(d.getTime()) ? null : d.toISOString();
}

const brDay = (iso) => String(iso || '').split('-').reverse().join('/');
const brDateTime = (iso) => (iso ? new Date(iso).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' }) : '-');
const duration = (min) => (min < 60 ? `${min} min` : `${Math.floor(min / 60)}h${String(min % 60).padStart(2, '0')}`);
const isAdmin = () => currentUser?.role === 'admin';
const isGate = () => currentUser?.role === 'portaria';
const isViewer = () => currentUser?.role === 'consulta';

function uuid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  // randomUUID só existe em HTTPS/localhost; na rede interna por HTTP usamos a mesma fonte aleatória.
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return [h.slice(0, 8), h.slice(8, 12), h.slice(12, 16), h.slice(16, 20), h.slice(20)].join('-');
}

/**
 * html`...` escapa todo valor automaticamente, para um nome como "<img onerror=...>" aparecer como texto.
 * Só o resultado de outro html`...` entra sem escape.
 */
class SafeHtml { constructor(text) { this.text = text; } }
function toHtml(value) {
  if (value instanceof SafeHtml) return value.text;
  if (Array.isArray(value)) return value.map(toHtml).join('');
  if (value === false || value === null || value === undefined) return '';
  return String(value).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}
const html = (parts, ...values) => new SafeHtml(parts.reduce((out, part, i) => out + toHtml(values[i - 1]) + part));
const setHtml = (el, content) => { el.innerHTML = toHtml(content); };

function toast(message, type = 'info') {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  $('toasts').append(el);
  setTimeout(() => el.remove(), type === 'error' ? 8000 : 4000);
}

// --- comunicação com o servidor ---------------------------------------------

class ApiError extends Error {
  constructor(status, message, code) { super(message); this.status = status; this.code = code; }
}
class NetworkError extends Error {}

async function call(endpoint, { method = 'GET', body, key, timeout = 20000 } = {}) {
  let response;
  try {
    response = await fetch(`${API}${endpoint}`, {
      method,
      headers: { ...(method === 'GET' ? {} : { 'Content-Type': 'application/json' }), ...(key ? { 'Idempotency-Key': key } : {}) },
      body: method === 'GET' ? undefined : JSON.stringify(body || {}),
      signal: AbortSignal.timeout(timeout),
    });
  } catch {
    throw new NetworkError('Sem conexão com o servidor.');
  }
  if ([502, 503, 504].includes(response.status)) throw new NetworkError('Servidor fora do ar.');
  if (response.ok) return response;
  const data = await response.json().catch(() => ({}));
  throw new ApiError(response.status, data.error || `Erro ${response.status}.`, data.code);
}

/** Chamada comum do app: trata sessão vencida e troca de senha obrigatória em um só lugar. */
async function request(endpoint, options) {
  try {
    return await (await call(endpoint, options)).json();
  } catch (error) {
    if (error.status === 401 && currentUser) leaveApp('Sua sessão terminou. Entre novamente.');
    if (error.code === 'PASSWORD_CHANGE_REQUIRED') openPasswordDialog(true);
    throw error;
  }
}

/** Executa uma ação da tela e mostra o erro, se houver. Devolve null em caso de falha. */
async function attempt(action) {
  try {
    return await action();
  } catch (error) {
    toast(error.message, 'error');
    return null;
  }
}

// --- fila offline -----------------------------------------------------------

const sendItem = (item) => request(item.endpoint, { method: item.method, body: item.body, key: item.key, timeout: item.body?.dataUrl ? 90000 : 20000 });
const myQueue = async () => (await Offline.list()).filter((i) => i.userId === currentUser?.id);

/**
 * Envia agora ou, sem rede, guarda para depois. Só falta de conexão vai para a fila:
 * recusa do servidor (dado inválido, sem permissão) aparece na hora para ser corrigida.
 */
async function submit(endpoint, method, body, label) {
  const item = { key: uuid(), userId: currentUser.id, endpoint, method, body, label, queuedAt: new Date().toISOString() };
  const waiting = await myQueue().catch(() => []);
  if (!waiting.some((i) => !i.error)) {
    try {
      const data = await sendItem(item);
      scheduleReload();
      return data;
    } catch (error) {
      if (!(error instanceof NetworkError)) throw error;
      setOffline(true);
    }
  }
  try {
    await Offline.add(item);
  } catch {
    throw new Error('Sem conexão, e este aparelho não permitiu guardar a ação. Tente de novo quando a rede voltar.');
  }
  toast('Sem conexão. Ação guardada; será enviada quando a rede voltar.');
  await renderQueue();
  flushQueue();
  return { queued: true };
}

let flushing = null;
function flushQueue() {
  flushing ||= sendQueue().catch(() => {}).finally(() => { flushing = null; });
  return flushing;
}

async function sendQueue() {
  let sent = 0;
  for (const item of (await myQueue()).filter((i) => !i.error)) {
    try {
      await sendItem(item);
      await Offline.remove(item.seq);
      sent += 1;
    } catch (error) {
      // Sem rede, sessão vencida ou servidor sobrecarregado: para e tenta depois, mantendo a ordem.
      if (error instanceof NetworkError || [401, 408, 429].includes(error.status) || error.status >= 500 || error.code) break;
      await Offline.put({ ...item, error: error.message });
    }
  }
  await renderQueue();
  if (sent) {
    toast(`${sent} ${sent === 1 ? 'ação sincronizada' : 'ações sincronizadas'}.`);
    scheduleReload();
  }
}

async function renderQueue() {
  const items = await myQueue().catch(() => []);
  const box = $('queue-box');
  box.classList.toggle('hidden', !items.length);
  const failed = items.filter((i) => i.error).length;
  const waiting = items.length - failed;
  setHtml(box, html`
    <strong>${[waiting && `${waiting} aguardando envio`, failed && `${failed} com problema`].filter(Boolean).join(' · ')}</strong>
    <ul>${items.map((i) => html`<li>${i.label} <small>(${brDateTime(i.queuedAt)})</small>
      ${i.error && html`<br><span class="queue-error">${i.error}</span>
        <button type="button" class="mini secondary" data-queue="retry" data-seq="${i.seq}">Tentar de novo</button>
        <button type="button" class="mini remove" data-queue="discard" data-seq="${i.seq}">Descartar</button>`}</li>`)}</ul>`);
}

$('queue-box').addEventListener('click', async (e) => {
  const { queue, seq } = e.target.dataset;
  if (!queue) return;
  const item = (await myQueue()).find((i) => i.seq === Number(seq));
  if (!item) return;
  if (queue === 'discard') {
    if (!confirm(`Descartar "${item.label}"? Ela não será enviada.`)) return;
    await Offline.remove(item.seq);
  } else {
    await Offline.put({ ...item, error: null });
    await flushQueue();
  }
  renderQueue();
});

/** A versão antiga guardava na fila até ações recusadas: ficam para conferência, sem reenvio automático. */
async function importOldQueue() {
  const old = JSON.parse(localStorage.getItem('patio.offlineOutbox.v1') || '[]');
  for (const { endpoint, method, body, queuedAt } of old) {
    const label = `${method} ${endpoint.split('/')[1]} ${body?.driverName || body?.description || body?.fileName || ''}`.trim();
    await Offline.add({ key: uuid(), userId: currentUser.id, endpoint, method, body, queuedAt, label, error: 'Ação guardada pela versão anterior. Confira se já não foi lançada antes de reenviar.' });
  }
  localStorage.removeItem('patio.offlineOutbox.v1');
}

// --- carregamento -----------------------------------------------------------

let reloadTimer = null;
let reloadTicket = 0;

/** Junta avisos próximos (várias pessoas lançando) em uma única atualização. */
function scheduleReload(ms = 250) {
  clearTimeout(reloadTimer);
  reloadTimer = setTimeout(reload, ms);
}

async function reload() {
  if (!currentUser) return;
  reloadTicket += 1;
  const ticket = reloadTicket;
  const params = new URLSearchParams({ date: $('dayFilter').value || currentDay, month: selectedMonth, driverId: selectedDriverId });
  try {
    const data = await request(`/overview?${params}`);
    if (ticket !== reloadTicket || !currentUser) return; // chegou uma resposta mais nova
    if (data.role && data.role !== currentUser.role) { await enterApp({ ...currentUser, role: data.role }); return; }
    overview = data;
    setOffline(false);
    Offline.saveSnapshot({ userId: currentUser.id, data }).catch(() => {});
    render();
  } catch (error) {
    if (ticket !== reloadTicket || !currentUser) return;
    if (!(error instanceof NetworkError)) { if (!error.code && error.status !== 401) toast(error.message, 'error'); return; }
    if (!overview) {
      const saved = await Offline.loadSnapshot().catch(() => null);
      if (saved?.userId === currentUser.id && saved.data.yard) overview = saved.data; // sem "yard": cópia de versão antiga
    }
    setOffline(true);
    if (overview) {
      showDay(overview.date); // sem rede só existe o último dia carregado
      render();
    }
  }
}

function setOffline(value) {
  offline = value;
  const box = $('offline-box');
  box.classList.toggle('hidden', !offline);
  if (offline) box.textContent = `Sem conexão. ${overview ? `Mostrando os dados de ${brDay(overview.date)} carregados em ${brDateTime(overview.generatedAt)}.` : 'Você pode lançar normalmente; o envio acontece quando a rede voltar.'}`;
}

function openEvents() {
  eventsStream?.close();
  const stream = new EventSource(`${API}/events`);
  eventsStream = stream;
  // "open" também dispara ao reconectar: busca o que mudou enquanto estava fora e envia a fila.
  stream.addEventListener('open', () => { scheduleReload(); flushQueue(); });
  for (const name of ['recordsUpdated', 'incidentsUpdated', 'appointmentsUpdated']) stream.addEventListener(name, () => scheduleReload());
  stream.addEventListener('error', () => {
    if (stream.readyState === EventSource.CLOSED) setTimeout(() => { if (eventsStream === stream && currentUser) { openEvents(); reload(); } }, 10000);
  });
}

function setupTvRefresh() {
  clearInterval(tvTimer);
  if ($('tvAutoRefresh').checked && currentUser) tvTimer = setInterval(reload, 15000);
}

// --- sessão -----------------------------------------------------------------

async function boot() {
  localStorage.removeItem('token');
  localStorage.removeItem('user');
  if (localStorage.getItem(LOGOUT_KEY)) {
    // Saiu sem rede: termina de encerrar a sessão antes de qualquer outra coisa.
    await call('/logout', { method: 'POST' }).then(() => localStorage.removeItem(LOGOUT_KEY)).catch(() => {});
    showAuth();
    return;
  }
  try {
    enterApp((await (await call('/me')).json()).user);
  } catch (error) {
    const saved = JSON.parse(localStorage.getItem(USER_KEY) || 'null');
    if (error instanceof NetworkError && saved) enterApp(saved);
    else showAuth();
  }
}

async function enterApp(user) {
  if (user.mustChangePassword) { openPasswordDialog(true); return; }
  currentUser = user;
  localStorage.setItem(USER_KEY, JSON.stringify(user));
  localStorage.removeItem(LOGOUT_KEY);
  showApp();
  await importOldQueue().catch(() => {});
  await renderQueue();
  await flushQueue();
  await reload();
  openEvents();
  setupTvRefresh();
}

function leaveApp(message = '') {
  currentUser = null;
  overview = null;
  selectedDriverId = '';
  selectedMonth = '';
  eventsStream?.close();
  clearInterval(tvTimer);
  localStorage.removeItem(USER_KEY);
  Offline.clearSnapshot().catch(() => {});
  document.querySelectorAll('dialog[open]').forEach((d) => d.close());
  showAuth(message);
}

function showAuth(message = '') {
  $('auth-card').classList.remove('hidden');
  $('app-card').classList.add('hidden');
  $('session-info').textContent = 'Não autenticado';
  $('auth-message').textContent = message;
}

const ROLE_HINTS = {
  admin: 'Perfil administrador: acesso completo, incluindo usuários, limites de tempo e exportações.',
  conferente: 'Perfil conferente: lançamentos, horários e acompanhamento.',
  portaria: 'Perfil portaria: registra a chegada e a saída e acompanha o pátio.',
  consulta: 'Perfil consulta: vê o pátio, os registros e os relatórios, sem alterar nada.',
};
// Quem vê os elementos marcados com cada classe no HTML.
const VISIBLE_TO = { 'admin-only': isAdmin, 'staff-only': () => !isGate(), 'edit-only': () => !isViewer() };
function showApp() {
  const { role } = currentUser;
  $('auth-card').classList.add('hidden');
  $('app-card').classList.remove('hidden');
  $('login-form').reset();
  $('auth-message').textContent = '';
  $('session-info').textContent = `${currentUser.name} (${Rules.ROLES[role]})`;
  $('role-hint').textContent = ROLE_HINTS[role];
  $('role-hint').className = `role-hint ${role}`;
  document.querySelectorAll('.admin-only, .staff-only, .edit-only').forEach((el) => {
    const allowed = Object.entries(VISIBLE_TO).every(([name, visible]) => !el.classList.contains(name) || visible());
    el.classList.toggle('hidden', !allowed);
    if ('disabled' in el) el.disabled = !allowed;
  });
  $('nav-launch').textContent = isGate() ? 'Registrar chegada' : 'Lançamentos';
  $('launch-title').textContent = isGate() ? 'Registrar chegada' : 'Novo lançamento';
  $('dock').required = !isGate();
  $('dock').placeholder = isGate() ? 'Doca (se souber)' : 'Doca';
  clearCheckin();
  openTopic(isViewer() ? 'patio' : 'lancamentos');
}

function openTopic(name) {
  document.querySelectorAll('.nav-btn').forEach((b) => b.classList.toggle('active', b.dataset.topic === name));
  document.querySelectorAll('.topic').forEach((t) => t.classList.toggle('active', t.id === `topic-${name}`));
  if (name === 'admin') attempt(loadAdmin);
}

/** Evita envio em dobro (clique duplo) e mostra o erro sem perder o que foi digitado. */
function onSubmit(form, handler, showError = (message) => toast(message, 'error')) {
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const button = e.submitter || form.querySelector('[type=submit]');
    if (button.disabled) return;
    button.disabled = true;
    showError('', true);
    try { await handler(); } catch (error) { showError(error.message); } finally { button.disabled = false; }
  });
}
const toastError = (message) => { if (message) toast(message, 'error'); };
const textError = (id) => (message) => { $(id).textContent = message; };

document.querySelectorAll('.tab').forEach((tab) => tab.addEventListener('click', () => {
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t === tab));
  $('login-form').classList.toggle('hidden', tab.dataset.tab !== 'login');
  $('register-form').classList.toggle('hidden', tab.dataset.tab !== 'register');
  $('auth-message').textContent = '';
}));
document.querySelectorAll('.nav-btn').forEach((btn) => btn.addEventListener('click', () => openTopic(btn.dataset.topic)));

onSubmit($('login-form'), async () => {
  const { user } = await request('/login', { method: 'POST', body: { username: $('login-username').value, password: $('login-password').value } });
  if (user.mustChangePassword) $('password-current').value = $('login-password').value;
  await enterApp(user);
}, textError('auth-message'));

onSubmit($('register-form'), async () => {
  const { message } = await request('/register', { method: 'POST', body: { name: $('register-name').value, username: $('register-username').value, password: $('register-password').value } });
  $('register-form').reset();
  $('auth-message').textContent = message;
}, textError('auth-message'));

$('logout').addEventListener('click', async () => {
  const waiting = (await myQueue().catch(() => [])).length;
  if (waiting && !confirm(`Há ${waiting} ação(ões) ainda não enviada(s). Elas ficam neste aparelho e seguem quando você entrar de novo. Sair mesmo assim?`)) return;
  localStorage.setItem(LOGOUT_KEY, '1');
  leaveApp();
  await call('/logout', { method: 'POST' }).then(() => localStorage.removeItem(LOGOUT_KEY)).catch(() => {});
});

// Troca de senha

let passwordForced = false;
function openPasswordDialog(forced) {
  passwordForced = forced;
  $('password-intro').classList.toggle('hidden', !forced);
  $('password-cancel').textContent = forced ? 'Sair' : 'Cancelar';
  $('password-error').textContent = '';
  if (!$('password-dialog').open) $('password-dialog').showModal();
}
$('change-password').addEventListener('click', () => openPasswordDialog(false));
$('password-dialog').addEventListener('cancel', (e) => { if (passwordForced) e.preventDefault(); });
$('password-dialog').addEventListener('close', () => $('password-form').reset());
$('password-cancel').addEventListener('click', () => {
  $('password-dialog').close();
  if (passwordForced) { leaveApp(); call('/logout', { method: 'POST' }).catch(() => {}); }
});
onSubmit($('password-form'), async () => {
  if ($('password-next').value !== $('password-confirm').value) throw new Error('A confirmação não é igual à nova senha.');
  const { user } = await request('/password', { method: 'POST', body: { current: $('password-current').value, next: $('password-next').value } });
  $('password-dialog').close();
  toast('Senha alterada.');
  if (currentUser) openEvents(); // a sessão foi renovada
  else await enterApp(user);
}, textError('password-error'));

// --- fotos e anexos ---------------------------------------------------------

/** Reduz fotos do celular (4 a 12 MB) para cerca de 300 KB: envia rápido e cabe na fila offline. */
async function shrinkPhoto(file) {
  if (!/^image\/(jpeg|png|webp)$/.test(file.type) || file.size < 400 * 1024) return file;
  try {
    const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    const blob = await new Promise((resolve) => { canvas.toBlob(resolve, 'image/jpeg', 0.82); });
    return blob && blob.size < file.size ? blob : file;
  } catch {
    return file;
  }
}

async function sendFile(endpoint, file, name, label) {
  const ready = await shrinkPhoto(file);
  if (ready.size > MAX_FILE) throw new Error(`${file.name}: arquivo maior que 8 MB.`);
  const dataUrl = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error(`Não foi possível ler ${file.name}.`));
    reader.readAsDataURL(ready);
  });
  return submit(endpoint, 'POST', { fileName: name, dataUrl }, label);
}

$('attachment-input').addEventListener('change', async () => {
  const file = $('attachment-input').files?.[0];
  const id = attachTargetId;
  $('attachment-input').value = '';
  if (!file || !id) return;
  const saved = await attempt(() => sendFile(`/records/${id}/attachments`, file, file.name, `Anexo ${file.name}`));
  if (saved && !saved.queued) toast('Anexo enviado.');
});

// --- novo lançamento --------------------------------------------------------

const normId = (value) => String(value || '').trim().toUpperCase();
const driverNameById = (id) => overview?.drivers.find((d) => d.id === normId(id))?.driverName || '';

// Preenche o nome pelo ID e desfaz ao mudar o ID: sem isso, digitar "12" herdava o nome do motorista "1".
let autoFilledName = '';
function fillDriverName() {
  const name = driverNameById($('driverId').value);
  if (name) $('driverName').value = name;
  else if (autoFilledName && $('driverName').value === autoFilledName) $('driverName').value = '';
  autoFilledName = name;
}
$('driverId').addEventListener('input', fillDriverName);

const checkboxes = (flags, checked = {}) => flags.map((flag) => html`<label class="check"><input type="checkbox" name="${flag}" ${checked[flag] && 'checked'} /> ${Rules.CHECKS[flag]}</label>`);
const readChecks = (root, flags) => Object.fromEntries(flags.map((flag) => [flag, root.querySelector(`[name="${flag}"]`)?.checked]).filter(([, v]) => v !== undefined));
$('driver-checks').insertAdjacentHTML('beforeend', toHtml(checkboxes(Object.keys(Rules.CHECKS))));

const showBlockReason = () => $('blockReason').classList.toggle('hidden', $('status').value !== Rules.STATUS.blocked);
$('status').addEventListener('change', showBlockReason);

/** Mesma conferência do servidor, feita antes: sem rede, o erro aparece agora e não horas depois, na sincronização. */
function assertFields({ plate, trailerPlate, foreignPlate, invoiceNumber }) {
  const error = Rules.plateError(plate, 'Placa do cavalo', foreignPlate) || Rules.plateError(trailerPlate, 'Placa da carreta', foreignPlate) || Rules.invoiceError(invoiceNumber);
  if (error) throw new Error(error);
}
function assertChecklist(step, record) {
  const missing = overview?.rules?.checklist === 'avisar' ? [] : Rules.missingFor(step, record);
  if (missing.length) throw new Error(`${step === 'release' ? 'Para liberar' : 'Para iniciar a carga'}, falta: ${missing.join(', ')}.`);
}

onSubmit($('driver-form'), async () => {
  const id = uuid();
  const value = (field) => $(field).value.trim();
  const payload = { id, operationDate: value('operationDate'), driverId: normId(value('driverId')), team: [1, 2, 3, 4].map((n) => value(`teamMember${n}`)).filter(Boolean).join(' · ') };
  for (const field of ['driverName', 'plate', 'trailerPlate', 'dock', 'status', 'invoiceNumber', 'sealNumber', 'capacityTons']) payload[field] = value(field);
  if (isAdmin()) for (const field of ['carrier', 'client', 'document', 'notes']) payload[field] = value(field);
  for (const field of ['plate', 'trailerPlate']) payload[field] = Rules.compact(payload[field]);
  payload.foreignPlate = $('foreignPlate').checked;
  payload.checklist = readChecks($('driver-checks'), Object.keys(Rules.CHECKS));
  // Sem rede, o servidor só recebe isto mais tarde: a hora da chegada é a deste momento.
  payload.arrivalTime = toIso(value('arrivalTimeInput')) || new Date().toISOString();
  payload.appointmentId = checkin?.id;
  if (payload.status === Rules.STATUS.blocked) payload.blockReason = value('blockReason');

  assertFields(payload);
  if (payload.status === Rules.STATUS.blocked && !payload.blockReason) throw new Error('Informe o motivo do bloqueio.');
  if (payload.status === Rules.STATUS.loading) assertChecklist('start', payload);
  if (payload.status === Rules.STATUS.released) assertChecklist('release', payload);

  const saved = await submit('/records', 'POST', payload, `Lançamento ${payload.driverName} · ${payload.plate}`);
  for (const [input, prefix] of [['horsePhotoInput', 'cavalo'], ['trailerPhotoInput', 'carreta']]) {
    const file = $(input).files?.[0];
    if (file) await attempt(() => sendFile(`/records/${id}/attachments`, file, `${prefix}-${file.name}`, `Foto ${prefix} · ${payload.plate}`));
  }
  if (!saved.queued) toast(`${isGate() ? 'Chegada' : 'Lançamento'} de ${payload.driverName} ${isGate() ? 'registrada' : 'registrado'}.`);
  $('driver-form').reset();
  clearCheckin();
  showBlockReason();
  autoFilledName = '';
  $('operationDate').value = $('dayFilter').value || currentDay;
}, toastError);

// --- registros --------------------------------------------------------------

const ADMIN_FIELDS = ['carrier', 'client', 'document', 'notes'];
const TIMING_FIELDS = ['arrivalTime', 'calledAt', 'loadingStartedAt', 'releasedAt', 'exitTime'];
const FIELD_LABELS = {
  driverId: 'ID motorista', driverName: 'Motorista', plate: 'Placa cavalo', trailerPlate: 'Placa carreta', dock: 'Doca', team: 'Equipe', operationDate: 'Data operação',
  invoiceNumber: 'NFs', sealNumber: 'Lacres', capacityTons: 'Capacidade (t)', arrivalTime: 'Chegada', calledAt: 'Chamada', loadingStartedAt: 'Início carga', releasedAt: 'Finalização', exitTime: 'Saída',
  emptyExitReason: 'Motivo, se saiu sem carregar', carrier: 'Transportadora', client: 'Cliente', document: 'Documento', notes: 'Observações',
};
const EDIT_FIELDS = Object.keys(FIELD_LABELS);
const HISTORY_LABELS = {
  ...FIELD_LABELS, status: 'Status', delayReason: 'Motivo do atraso', checklist: 'Conferência', stageTimes: 'Etapas', attachment: 'Anexo', foreignPlate: 'Placa estrangeira',
  blockReason: 'Motivo do bloqueio', blockResolution: 'Desbloqueio', priority: 'Prioridade', priorityReason: 'Motivo da prioridade',
};
const ACTION_LABELS = { created: 'criou', updated: 'alterou', attachment_uploaded: 'anexou', exit_missing: 'lançou nova chegada do veículo sem que esta saída tivesse sido registrada' };
// O que o conferente pode mudar em lançamento do administrador.
const OPERATION_FIELDS = [...TIMING_FIELDS, 'invoiceNumber', 'sealNumber', 'capacityTons', 'emptyExitReason'];

const findRecord = (id) => overview?.records.find((r) => r.id === id) || overview?.yard.vehicles.find((r) => r.id === id);
const statusClass = (s) => `status-dot ${{ Liberado: 'green', 'Em carregamento': 'yellow' }[s] || 'red'}`;
const recordLabel = (r) => `${r.driverName} · ${r.plate}`;

function visibleRecords() {
  const q = $('search').value.toLowerCase().trim();
  const status = $('statusFilter').value;
  const showReleased = $('showReleased').checked || status === 'Liberado';
  return driverRecords().filter((r) => (!q || `${r.driverId} ${r.driverName} ${r.plate} ${r.trailerPlate} ${r.dock} ${r.team} ${r.invoiceNumber} ${Rules.invoiceLabel(r.invoiceNumber)}`.toLowerCase().includes(q))
    && (status === 'Todos' || r.status === status) && (showReleased || r.status !== 'Liberado'));
}
const driverRecords = () => overview.records.filter((r) => !selectedDriverId || r.driverId === selectedDriverId);

function actionButtons(r) {
  const locked = r.lockedForConferente;
  if (isViewer()) return html`<button type="button" class="mini" data-action="edit">Detalhes</button>
    <button type="button" class="mini secondary" data-action="receipt">Comprovante</button>
    <button type="button" class="mini secondary" data-action="history">Auditoria</button>`;
  return html`<button type="button" class="mini edit" data-action="edit" ${r.closedForConferente && 'disabled'}>${locked ? 'Horários e conferência' : 'Editar'}</button>
    <button type="button" class="mini secondary" data-action="receipt">Comprovante</button>
    <button type="button" class="mini secondary" data-action="history">Auditoria</button>
    <button type="button" class="mini secondary" data-action="attach" ${locked && 'disabled'}>Anexar NF</button>
    ${isAdmin() && html`<button type="button" class="mini remove" data-action="remove">Excluir</button>`}`;
}
const attachmentLinks = (r) => r.attachments.map((a) => html`<a href="${a.url}" target="_blank" rel="noopener">📎 ${a.fileName.replace(/^\d+-[0-9a-f]{8}-/, '')}</a> `);
const statusSelect = (r) => html`<select class="status" aria-label="Status de ${r.driverName}" ${(r.lockedForConferente || r.closedForConferente || isViewer()) && 'disabled'}>${statuses.map((s) => html`<option ${s === r.status && 'selected'}>${s}</option>`)}</select>`;
function stageNote(r) {
  let text = Rules.STAGES[r.stage] === r.status ? '' : Rules.STAGES[r.stage] || '';
  if (r.exitMissing) text = 'Saída não registrada';
  if (r.stage === 'saiu' && r.emptyExitReason) text = `Saiu sem carregar: ${r.emptyExitReason}`;
  if (r.stage === 'bloqueado') text = r.blocks[0]?.reason || '';
  return html`<small class="stage-note">${text}</small>`;
}

let lastRecords = '';
function renderRecords() {
  const list = visibleRecords();
  const key = JSON.stringify([currentUser.role, list]);
  if (key === lastRecords) return; // nada mudou: não fecha um seletor que a pessoa esteja usando
  lastRecords = key;
  setHtml($('records-body'), list.length ? list.map((r) => html`
    <tr class="record-row" data-id="${r.id}">
      <td>${brDay(r.operationDate)}</td><td>${r.driverId || '-'}</td>
      <td class="driver-cell"><button type="button" class="driver-main" data-action="edit"><span class="${statusClass(r.status)}"></span>${r.driverName}</button><small class="driver-sub">NFs: ${Rules.invoiceLabel(r.invoiceNumber) || '-'} · Lacres: ${r.sealNumber || '-'}</small></td>
      <td>${r.plate}</td><td>${r.trailerPlate || '-'}</td><td>${r.dock}</td><td>${r.team || '-'}</td><td>${statusSelect(r)}${stageNote(r)}</td>
      <td><div class="actions">${actionButtons(r)}</div><small class="attachments">${attachmentLinks(r)}</small></td>
    </tr>`) : html`<tr><td colspan="9" class="empty">Nenhum registro para este filtro.</td></tr>`);
  setHtml($('mobile-cards'), list.length ? list.map((r) => html`
    <article class="mobile-item" data-id="${r.id}">
      <h4><span class="${statusClass(r.status)}"></span>${r.driverName} · ${r.plate}</h4>
      <p>ID ${r.driverId || '-'} · Carreta ${r.trailerPlate || '-'} · Doca ${r.dock}</p>
      <p>Equipe: ${r.team || '-'}</p><p>NFs: ${Rules.invoiceLabel(r.invoiceNumber) || '-'} · Lacres: ${r.sealNumber || '-'}</p>
      ${statusSelect(r)}${stageNote(r)}<div class="actions">${actionButtons(r)}</div><small class="attachments">${attachmentLinks(r)}</small>
    </article>`) : html`<p class="empty">Nenhum registro para este filtro.</p>`);
}

for (const container of [$('records-body'), $('mobile-cards')]) {
  container.addEventListener('click', (e) => {
    const action = e.target.closest('[data-action]')?.dataset.action;
    const record = findRecord(e.target.closest('[data-id]')?.dataset.id);
    if (!action || !record) return;
    if (action === 'edit') openRecordDialog(record);
    if (action === 'history') attempt(() => showHistory(record));
    if (action === 'receipt') download(`/records/${record.id}/receipt`);
    if (action === 'attach') { attachTargetId = record.id; $('attachment-input').click(); }
    if (action === 'remove' && confirm(`Excluir o registro de ${recordLabel(record)}, com histórico e anexos? Não é possível desfazer.`)) {
      attempt(() => submit(`/records/${record.id}`, 'DELETE', {}, `Excluir ${recordLabel(record)}`));
    }
  });
  container.addEventListener('change', async (e) => {
    const record = findRecord(e.target.closest('[data-id]')?.dataset.id);
    if (!record || !e.target.matches('.status')) return;
    const saved = await changeStatus(record, e.target.value);
    if (!saved) { lastRecords = ''; render(); } // volta o seletor para o valor real
  });
}

let editing = null;
function openRecordDialog(record) {
  const value = (f) => (TIMING_FIELDS.includes(f) ? toLocalInput(record[f]) : String(record[f] ?? ''));
  editing = { record, initial: {} };
  setHtml($('record-fields'), [...EDIT_FIELDS.filter((f) => isAdmin() || !ADMIN_FIELDS.includes(f)).map((f) => {
    const off = record.lockedForConferente && !OPERATION_FIELDS.includes(f) && 'disabled';
    editing.initial[f] = value(f);
    if (f === 'notes') return html`<label class="wide">${FIELD_LABELS[f]}<textarea name="${f}" ${off}>${value(f)}</textarea></label>`;
    const type = TIMING_FIELDS.includes(f) ? 'datetime-local' : f === 'operationDate' ? 'date' : 'text';
    return html`<label>${FIELD_LABELS[f]}<input name="${f}" type="${type}" value="${value(f)}" ${f === 'dock' && html`list="dock-options"`} ${off} /></label>`;
  }), html`<fieldset class="checks wide"><legend>Conferência</legend>${checkboxes(Object.keys(Rules.CHECKS), record.checklist)}</fieldset>
    <label class="check wide"><input type="checkbox" id="record-foreign" ${record.foreignPlate && 'checked'} ${record.lockedForConferente && 'disabled'} /> Placa estrangeira</label>`]);
  $('record-title').textContent = recordLabel(record);
  $('record-note').textContent = record.lockedForConferente ? 'Lançamento feito por administrador: você pode ajustar horários, conferência, notas e lacres.' : 'O status muda na lista ou em Pátio agora.';
  $('record-error').textContent = '';
  const readOnly = isViewer();
  if (readOnly) {
    $('record-note').textContent = 'Somente leitura.';
    $('record-fields').querySelectorAll('input, textarea').forEach((el) => { el.disabled = true; });
  }
  $('record-fields').classList.toggle('read-only', readOnly);
  $('record-save').classList.toggle('hidden', readOnly);
  $('record-cancel').textContent = readOnly ? 'Fechar' : 'Cancelar';
  $('record-dialog').showModal();
  if (readOnly) $('record-dialog').scrollTop = 0; // o foco vai para "Fechar", no fim da janela
}
$('record-cancel').addEventListener('click', () => $('record-dialog').close());

onSubmit($('record-form'), async () => {
  const { record, initial } = editing;
  // Envia só o que mudou: não desfaz a edição que outra pessoa fez em outro campo.
  const changes = {};
  for (const el of $('record-form').querySelectorAll('[name]')) {
    if (el.type !== 'checkbox' && !el.disabled && el.value !== initial[el.name]) changes[el.name] = TIMING_FIELDS.includes(el.name) ? toIso(el.value) : el.value;
  }
  const checklist = Object.fromEntries(Object.entries(readChecks($('record-fields'), Object.keys(Rules.CHECKS))).filter(([flag, on]) => on !== Boolean(record.checklist[flag])));
  if (Object.keys(checklist).length) changes.checklist = checklist;
  if ($('record-foreign').checked !== Boolean(record.foreignPlate)) changes.foreignPlate = $('record-foreign').checked;
  assertFields({ foreignPlate: $('record-foreign').checked, plate: changes.plate, trailerPlate: changes.trailerPlate, invoiceNumber: changes.invoiceNumber });
  if (Object.keys(changes).length) await submit(`/records/${record.id}`, 'PATCH', changes, `Edição de ${recordLabel(record)}`);
  $('record-dialog').close();
}, textError('record-error'));

async function showHistory(record) {
  const history = await request(`/records/${record.id}/history`);
  const show = (field, v) => {
    if (v === null || v === undefined || v === '') return 'vazio';
    if (typeof v === 'boolean') return v ? 'sim' : 'não';
    if (typeof v === 'object') return Object.entries(v).filter(([, x]) => x).map(([k, x]) => Rules.CHECKS[k] || (x === true ? k : x)).join(', ') || 'vazio';
    return TIMING_FIELDS.includes(field) ? brDateTime(v) : v;
  };
  openInfo(`Auditoria · ${recordLabel(record)}`, history.length ? html`<ol class="history">${history.map((h) => html`
    <li><strong>${brDateTime(h.at)}</strong> · ${h.user} ${ACTION_LABELS[h.action] || h.action}
      <ul>${(h.changes || []).map((c) => html`<li>${HISTORY_LABELS[c.field] || c.field}: ${h.action === 'updated' && html`${show(c.field, c.from)} → `}${show(c.field, c.to)}</li>`)}</ul></li>`)}</ol>` : 'Sem histórico.');
}

function openInfo(title, content) {
  $('info-title').textContent = title;
  setHtml($('info-body'), content);
  if (!$('info-dialog').open) $('info-dialog').showModal();
}
$('info-close').addEventListener('click', () => $('info-dialog').close());

for (const id of ['search', 'statusFilter', 'showReleased']) $(id).addEventListener('input', () => { if (overview) renderRecords(); });

// --- dia e filtro por motorista ---------------------------------------------

/** A data escolhida vale só para hoje: no dia seguinte o app abre no dia certo, e não no de ontem. */
function restoreDay() {
  const saved = JSON.parse(localStorage.getItem(DAY_KEY) || 'null');
  showDay(saved?.on === currentDay && saved.date ? saved.date : currentDay);
}
/** Registros, relatórios e agenda mostram sempre o mesmo dia. */
function showDay(day) {
  for (const id of ['dayFilter', 'agendaDay', 'operationDate']) $(id).value = day;
}
for (const id of ['dayFilter', 'agendaDay']) {
  $(id).addEventListener('change', () => {
    showDay($(id).value || currentDay);
    localStorage.setItem(DAY_KEY, JSON.stringify({ date: $('dayFilter').value, on: currentDay }));
    reload();
  });
}

setInterval(() => {
  const today = localToday();
  if (today !== currentDay) {
    // Virou o dia com a tela aberta (TV, turno da noite): acompanha, se estava no dia atual.
    for (const id of ['dayFilter', 'agendaDay', 'operationDate']) if ($(id).value === currentDay) $(id).value = today;
    currentDay = today;
    reload();
  }
  if (currentUser && !$('queue-box').classList.contains('hidden')) flushQueue();
  if (currentUser && overview) renderYard(); // os tempos andam mesmo sem novidade do servidor
}, 30000);

document.querySelectorAll('.topic-driver-select').forEach((select) => select.addEventListener('change', () => {
  selectedDriverId = select.value;
  if (overview) render(); // resposta imediata; o restante vem filtrado do servidor
  reload();
}));

// --- relatórios -------------------------------------------------------------

const download = (path) => attempt(async () => {
  const response = await call(path, { timeout: 60000 });
  const name = /filename="([^"]+)"/.exec(response.headers.get('Content-Disposition') || '')?.[1] || 'patio';
  const link = document.createElement('a');
  link.href = URL.createObjectURL(await response.blob());
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60000);
});
for (const [id, format] of [['exportCsvBtn', 'csv'], ['exportXlsBtn', 'xlsx'], ['exportPdfBtn', 'pdf']]) {
  $(id).addEventListener('click', () => download(`/export?date=${$('dayFilter').value}&format=${format}`));
}
$('exportAllXlsBtn').addEventListener('click', () => download('/export-all?format=xlsx'));
$('exportAllPdfBtn').addEventListener('click', () => download('/export-all?format=pdf'));

/** Abre a conferência da etapa já com o horário digitado aqui. */
async function launchTime(action, inputId) {
  const record = findRecord($('reportRecordId').value);
  if (!record) { toast('Selecione um registro.', 'error'); return; }
  if (await action(record, $(inputId).value)) $(inputId).value = '';
}
$('startReportTimeBtn').addEventListener('click', () => launchTime(startLoading, 'reportLoadStart'));
$('finishReportTimeBtn').addEventListener('click', () => launchTime(finishLoading, 'reportLoadEnd'));

$('quickRejectBtn').addEventListener('click', async () => {
  const record = findRecord($('reportRecordId').value);
  if (!record) { toast('Selecione um registro para marcar a carreta recusada.', 'error'); return; }
  const saved = await attempt(() => submit('/incidents', 'POST', {
    id: uuid(), type: 'carreta recusada', description: `Carreta recusada na doca ${record.dock || '-'} (${record.driverName})`, trailerPlate: record.trailerPlate, severity: 'alta',
  }, `Carreta recusada ${record.trailerPlate}`));
  if (saved && !saved.queued) toast('Carreta recusada registrada.');
});

const stat = (value, label) => html`<div class="stat"><strong>${value}</strong><span>${label}</span></div>`;

function renderDashboard() {
  const list = driverRecords();
  setHtml($('dashboard'), [stat(list.length, 'Total'), ...statuses.map((s) => stat(list.filter((r) => r.status === s).length, s))]);
}

function renderReports() {
  const { reports } = overview;
  setHtml($('reports'), [
    stat(reports.byTurn.Manhã, 'Turno manhã'), stat(reports.byTurn.Tarde, 'Turno tarde'), stat(reports.byTurn.Noite, 'Turno noite'),
    stat(duration(reports.avgQueueToLoadMin), 'Chegada até carga (média)'), stat(duration(reports.avgLoadDurationMin), 'Duração do carregamento (média)'),
  ]);
  const list = driverRecords();
  const select = $('reportRecordId');
  const chosen = select.value; // a lista é refeita a cada atualização; mantém a escolha
  setHtml(select, [html`<option value="">Selecione a carreta</option>`, ...list.map((r) => html`<option value="${r.id}">${r.driverId || '-'} · ${r.driverName} · ${r.plate}/${r.trailerPlate || '-'}</option>`)]);
  select.value = list.some((r) => r.id === chosen) ? chosen : '';
  setHtml($('report-times-list'), list.length ? list.map((r) => {
    const minutes = r.loadingStartedAt && r.releasedAt ? Math.max(0, Math.round((new Date(r.releasedAt) - new Date(r.loadingStartedAt)) / 60000)) : null;
    return html`<div class="list-item"><strong>${r.driverName}</strong> · ${r.plate}/${r.trailerPlate || '-'}<br>Início: ${brDateTime(r.loadingStartedAt)} · Finalização: ${brDateTime(r.releasedAt)} · Duração: ${minutes === null ? '-' : duration(minutes)}</div>`;
  }) : html`<div class="list-item">Sem horários lançados.</div>`);
}

const ALERT_TEXT = { fila: 'na fila', doca: 'em carregamento', patio: 'no pátio', saida: 'liberado, sem registrar a saída', bloqueio: 'bloqueado' };
const alertText = (a) => {
  if (a.type !== 'estadia') return html`${duration(a.waitingMin)} ${ALERT_TEXT[a.type]}${a.limitMin > 0 && html` <small>limite ${duration(a.limitMin)}</small>`}`;
  const left = a.limitMin - a.waitingMin;
  return left > 0 ? html`<b>faltam ${duration(left)} para o limite legal de 5 h</b>` : html`<b>${duration(-left)} acima do limite legal de 5 h</b>`;
};
function renderAlerts() {
  const { alerts } = overview;
  document.querySelectorAll('.alerts-box').forEach((box) => {
    box.classList.toggle('hidden', !alerts.length);
    setHtml(box, html`<strong>⏱ ${alerts.length} ${alerts.length === 1 ? 'alerta' : 'alertas'} de tempo</strong>
      <ul>${alerts.slice(0, 12).map((a) => html`<li><b>${a.driverName}</b> (${a.plate}) · doca ${a.dock || '-'}: ${alertText(a)}</li>`)}</ul>
      ${alerts.length > 12 && html`<small>e mais ${alerts.length - 12}.</small>`}`);
  });
}

// --- ocorrências ------------------------------------------------------------

onSubmit($('occurrence-form'), async () => {
  const id = uuid();
  const type = $('occurrenceType').value;
  const saved = await submit('/incidents', 'POST', { id, type, description: $('occurrenceDescription').value.trim(), trailerPlate: normId($('occurrenceTrailerPlate').value), severity: 'media' }, `Ocorrência: ${type}`);
  const photo = isAdmin() && $('occurrencePhoto').files?.[0];
  if (photo) await attempt(() => sendFile(`/incidents/${id}/photos`, photo, photo.name, `Foto da ocorrência: ${type}`));
  if (!saved.queued) toast('Ocorrência registrada.');
  $('occurrence-form').reset();
}, toastError);

const repeats = (list) => list.reduce((sum, i) => sum + i.repeatCount, 0);

function renderOccurrences() {
  const { incidents } = overview;
  setHtml($('occurrence-list'), incidents.length ? incidents.slice(0, 40).map((i) => html`
    <div class="list-item"><strong>${i.type}</strong>${i.repeatCount > 1 && ` · repetido ${i.repeatCount}x`} · ${brDateTime(i.createdAt)} · ${i.createdBy}<br>${i.description || 'Sem descrição'}
      ${i.trailerPlate && html`<br>Carreta: ${i.trailerPlate}`}<br>${i.photos.length ? i.photos.map((p, n) => html`<a href="${p.url}" target="_blank" rel="noopener">📷 Foto ${n + 1}</a> `) : 'Sem fotos'}</div>`)
    : html`<div class="list-item">Sem ocorrências registradas.</div>`);
  for (const [id, type, title] of [['rejectedTrailerCardOccurrence', 'carreta recusada', '🚫 Carreta recusada:'], ['blockedTrailerCardOccurrence', 'carreta bloqueada', '⛔ Carreta bloqueada:']]) {
    const list = incidents.filter((i) => i.type.toLowerCase() === type);
    $(id).classList.toggle('hidden', !list.length);
    if (list.length) setHtml($(id), html`<strong>${title}</strong> ${repeats(list)} registro(s). Última: ${list[0].trailerPlate || '-'} · ${list[0].description || 'Sem descrição'} · ${brDateTime(list[0].createdAt)}`);
  }
}

// --- painel TV --------------------------------------------------------------

const PALETTE = ['#b50918', '#ff7a00', '#f0b429', '#9bc53d', '#2ec4b6', '#2d9cdb', '#6f52c1', '#c147a3', '#ef476f', '#f9844a', '#4cc9f0', '#43aa8b'];

function slicePath(start, end) {
  const at = (angle) => `${110 + 92 * Math.cos(angle)} ${110 + 92 * Math.sin(angle)}`;
  return `M 110 110 L ${at(start)} A 92 92 0 ${end - start > Math.PI ? 1 : 0} 1 ${at(end)} Z`;
}

function renderMonths({ months, month }) {
  if (!months.length) { setHtml($('monthPerformanceChart'), html`<div class="tv-empty">Sem dados para exibir gráfico.</div>`); return; }
  const total = months.reduce((sum, m) => sum + m.total, 0);
  let angle = -Math.PI / 2;
  const slices = months.map((m, i) => {
    const start = angle;
    angle += (m.total / total) * Math.PI * 2;
    return { ...m, color: PALETTE[i % PALETTE.length], path: slicePath(start, angle), active: m.month === month && 'active', share: Math.round((m.total / total) * 100) };
  });
  // Um mês só ocupa o círculo inteiro, e um arco de 360° não desenha nada em SVG.
  const shapes = slices.length === 1
    ? html`<circle class="tv-pie-slice active" data-key="${slices[0].month}" cx="110" cy="110" r="92" fill="${slices[0].color}"></circle>`
    : slices.map((s) => html`<path class="tv-pie-slice ${s.active}" data-key="${s.month}" d="${s.path}" fill="${s.color}"></path>`);
  setHtml($('monthPerformanceChart'), html`<svg viewBox="0 0 220 220" class="tv-pie-svg" role="img" aria-label="Participação de cada mês nos registros">${shapes}</svg>
    <div class="tv-pie-legend">${slices.map((s) => html`<button type="button" class="tv-pie-item ${s.active}" data-key="${s.month}"><span class="tv-pie-dot" style="background:${s.color}"></span><span class="tv-pie-text">${brDay(s.month)} · ${s.released}/${s.total} liberados (${s.rendimento}%) · ${s.share}% dos registros</span></button>`)}</div>`);
}
$('monthPerformanceChart').addEventListener('click', (e) => {
  const key = e.target.closest('[data-key]')?.dataset.key;
  if (key) { selectedMonth = key; reload(); }
});

function renderDays({ days, month }) {
  $('dayPerformanceTitle').textContent = month ? `Rendimento diário de ${brDay(month)}` : 'Rendimento diário do mês selecionado';
  if (!days.length) { setHtml($('dayPerformanceChart'), html`<div class="tv-empty">Sem dados para exibir gráfico.</div>`); return; }
  const max = Math.max(...days.map((d) => d.total));
  const bar = (kind, label, value) => html`<div class="tv-hbar ${kind}" style="width:${(value / max) * 100}%" title="${label}: ${value}"></div>`;
  setHtml($('dayPerformanceChart'), html`<div class="tv-hchart">
    <div class="tv-hlegend"><span><i class="dot released"></i>Liberados</span><span><i class="dot pending"></i>Pendentes</span><span>% = rendimento do dia</span></div>
    ${days.map((d) => html`<div class="tv-hrow"><span class="tv-hlabel">${brDay(d.day)}</span><div class="tv-hbars">${bar('released', 'Liberados', d.released)}${bar('pending', 'Pendentes', d.pending)}</div><span class="tv-hvalue">${d.released}/${d.total} · ${d.rendimento}%</span></div>`)}</div>`);
}

function renderDocks() {
  const { docks } = overview;
  const max = Math.max(1, ...docks.map((d) => d.total));
  setHtml($('dockBoard'), docks.length ? docks.map((d) => html`<div class="dock-card"><h4>Doca ${d.dock}</h4><div class="bar"><span style="width:${(d.total / max) * 100}%"></span></div>
    <p>Caminhões: ${d.total} · Fila: ${d.fila} · Sem início: ${d.semMovimento}</p><p>Equipes: ${d.equipes.map((e) => `${e.name} (${e.qty})`).join(', ')}</p></div>`) : html`<div class="tv-empty">Sem dados de docas.</div>`);
}

function renderDriverSelects() {
  const options = [html`<option value="">Todos os IDs</option>`, ...overview.drivers.map((d) => html`<option value="${d.id}">${d.id} · ${d.driverName || 'Motorista sem nome'}</option>`)];
  document.querySelectorAll('.topic-driver-select').forEach((select) => { setHtml(select, options); select.value = selectedDriverId; });
}

function render() {
  document.querySelectorAll('.day-label').forEach((el) => { el.textContent = brDay(overview.date); });
  renderDriverSelects();
  renderDashboard();
  renderAlerts();
  renderRecords();
  renderReports();
  renderOccurrences();
  renderMonths(overview.performance);
  renderDays(overview.performance);
  renderDocks();
  renderYard();
  renderAgenda();
  renderIndicators();
}
$('tvAutoRefresh').addEventListener('change', setupTvRefresh);

// --- administração ----------------------------------------------------------

const roleSelect = (u) => html`<select class="mini" data-user="role" aria-label="Perfil de ${u.name}">${Object.entries(Rules.ROLES).map(([role, label]) => html`<option value="${role}" ${u.role === role && 'selected'}>${label}</option>`)}</select>`;

async function loadAdmin() {
  const [users, settings] = await Promise.all([request('/admin/users'), request('/admin/settings')]);
  renderSettings(settings);
  const order = (u) => (u.pending ? 0 : u.active ? 1 : 2);
  setHtml($('users-list'), users.sort((a, b) => order(a) - order(b) || a.name.localeCompare(b.name, 'pt-BR')).map((u) => html`
    <div class="list-item user-item ${u.pending && 'pending'}" data-id="${u.id}" data-name="${u.name}">
      <div><strong>${u.name}</strong> · ${u.username}<br><small>${u.pending ? 'Aguardando aprovação' : u.active ? (u.mustChangePassword ? 'Ativo · vai trocar a senha no próximo acesso' : 'Ativo') : 'Acesso desativado'}</small></div>
      <div class="actions">${roleSelect(u)}${u.pending
    ? html`<button type="button" class="mini" data-user="approve">Aprovar</button><button type="button" class="mini remove" data-user="refuse">Recusar</button>`
    : html`<button type="button" class="mini secondary" data-user="reset">Nova senha</button>
        <button type="button" class="mini ${u.active ? 'remove' : 'secondary'}" data-user="${u.active ? 'disable' : 'enable'}">${u.active ? 'Desativar' : 'Reativar'}</button>`}</div>
    </div>`));
}

function temporaryPassword() {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789'; // sem caracteres que se confundem (l/1, o/0)
  return Array.from(crypto.getRandomValues(new Uint8Array(10)), (n) => alphabet[n % alphabet.length]).join('');
}
const showPassword = (name, password) => openInfo('Senha provisória', html`<p>Entregue esta senha a <strong>${name}</strong>. Ela só aparece agora e será trocada no primeiro acesso.</p><p class="temp-password">${password}</p>`);

async function userAction(action, { id, name }, value) {
  const patch = (body) => request(`/admin/users/${id}`, { method: 'PATCH', body });
  if (action === 'approve' || action === 'enable') await patch({ active: true });
  if (action === 'role') await patch({ role: value });
  if (action === 'disable' && confirm(`Desativar o acesso de ${name}? A pessoa sai do sistema na hora; os lançamentos dela continuam.`)) await patch({ active: false });
  if (action === 'refuse' && confirm(`Recusar o cadastro de ${name}?`)) await request(`/admin/users/${id}`, { method: 'DELETE' });
  if (action === 'reset' && confirm(`Gerar uma nova senha para ${name}? A senha atual deixa de funcionar.`)) {
    const password = temporaryPassword();
    await patch({ password });
    showPassword(name, password);
  }
}
async function onUserEvent(e) {
  const action = e.target.dataset.user;
  if (!action || (action === 'role') !== (e.type === 'change')) return;
  await attempt(() => userAction(action, e.target.closest('[data-id]').dataset, e.target.value));
  if (currentUser) await attempt(loadAdmin);
}
$('users-list').addEventListener('click', onUserEvent);
$('users-list').addEventListener('change', onUserEvent);

onSubmit($('user-form'), async () => {
  const password = temporaryPassword();
  const user = await request('/admin/users', { method: 'POST', body: { name: $('user-name').value, username: $('user-username').value, role: $('user-role').value, password } });
  $('user-form').reset();
  showPassword(user.name, password);
  await loadAdmin();
}, toastError);

onSubmit($('sla-form'), async () => {
  const sla = Object.fromEntries(SLA_KEYS.map((key) => [key, Number($(`sla-${key}`).value)]));
  await request('/admin/settings', { method: 'PATCH', body: { sla } });
  toast('Limites de tempo salvos.');
  reload();
}, toastError);

// --- início -----------------------------------------------------------------

window.addEventListener('online', () => { if (currentUser) { flushQueue(); reload(); } });
window.addEventListener('offline', () => { if (currentUser) setOffline(true); });
document.addEventListener('DOMContentLoaded', () => { restoreDay(); boot(); }); // espera yard.js, carregado depois deste arquivo

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {}); // sem HTTPS o app funciona, só não abre offline
