const API = '/api';
const statuses = ['Não liberado', 'Em carregamento', 'Liberado', 'Bloqueado'];
const today = new Date().toISOString().slice(0, 10);
const DATE_FILTER_KEY = 'patio.selectedDate.v1';

const authCard = document.getElementById('auth-card');
const appCard = document.getElementById('app-card');
const authMessage = document.getElementById('auth-message');
const sessionInfo = document.getElementById('session-info');
const loginForm = document.getElementById('login-form');
const registerForm = document.getElementById('register-form');
const tabs = document.querySelectorAll('.tab');

const navButtons = document.querySelectorAll('.nav-btn');
const topics = document.querySelectorAll('.topic');

const operationDateInput = document.getElementById('operationDate');
const dayFilter = document.getElementById('dayFilter');
const searchInput = document.getElementById('search');
const statusFilter = document.getElementById('statusFilter');
const showReleasedCheckbox = document.getElementById('showReleased');

const driverForm = document.getElementById('driver-form');
const recordsBody = document.getElementById('records-body');
const mobileCards = document.getElementById('mobile-cards');
const dashboard = document.getElementById('dashboard');
const reportsBox = document.getElementById('reports');
const reportRecordId = document.getElementById('reportRecordId');
const reportLoadStart = document.getElementById('reportLoadStart');
const reportLoadEnd = document.getElementById('reportLoadEnd');
const startReportTimeBtn = document.getElementById('startReportTimeBtn');
const finishReportTimeBtn = document.getElementById('finishReportTimeBtn');
const quickRejectBtn = document.getElementById('quickRejectBtn');
const reportTimesList = document.getElementById('report-times-list');
const occurrenceForm = document.getElementById('occurrence-form');
const occurrenceType = document.getElementById('occurrenceType');
const occurrenceTrailerPlate = document.getElementById('occurrenceTrailerPlate');
const occurrenceDescription = document.getElementById('occurrenceDescription');
const occurrenceList = document.getElementById('occurrence-list');
const occurrencePhotoInput = document.getElementById('occurrencePhoto');
const occurrenceAlertCard = document.getElementById('occurrenceAlertCard');
const rejectedTrailerCard = document.getElementById('rejectedTrailerCard');
const rejectedTrailerCardOccurrence = document.getElementById('rejectedTrailerCardOccurrence');
const arrivalTimeInput = document.getElementById('arrivalTimeInput');
const exitTimeInput = document.getElementById('exitTimeInput');
const horsePhotoInput = document.getElementById('horsePhotoInput');
const trailerPhotoInput = document.getElementById('trailerPhotoInput');
const dockBoard = document.getElementById('dockBoard');
const exportCsvBtn = document.getElementById('exportCsvBtn');
const exportPdfBtn = document.getElementById('exportPdfBtn');
const exportAllExcelBtn = document.getElementById('exportAllExcelBtn');
const exportAllPdfBtn = document.getElementById('exportAllPdfBtn');
const logoutButton = document.getElementById('logout');
const tvAutoRefresh = document.getElementById('tvAutoRefresh');
const attachmentInput = document.getElementById('attachment-input');
const roleHint = document.getElementById('role-hint');

let token = localStorage.getItem('token') || '';
let currentUser = JSON.parse(localStorage.getItem('user') || 'null');
let records = [];
let reports = null;
let incidents = [];
let docks = [];
let eventsStream = null;
let tvTimer = null;
let attachTargetId = null;

const savedDate = localStorage.getItem(DATE_FILTER_KEY);
const initialDate = /^\d{4}-\d{2}-\d{2}$/.test(savedDate || '') ? savedDate : today;
operationDateInput.value = initialDate;
dayFilter.value = initialDate;

tabs.forEach((tab) => {
  tab.addEventListener('click', () => {
    tabs.forEach((t) => t.classList.remove('active'));
    tab.classList.add('active');
    loginForm.classList.toggle('hidden', tab.dataset.tab !== 'login');
    registerForm.classList.toggle('hidden', tab.dataset.tab !== 'register');
  });
});

navButtons.forEach((btn) => {
  btn.addEventListener('click', () => {
    navButtons.forEach((item) => item.classList.remove('active'));
    btn.classList.add('active');
    const topicId = `topic-${btn.dataset.topic}`;
    topics.forEach((topic) => topic.classList.toggle('active', topic.id === topicId));
  });
});

loginForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const data = await request('/login', {
      method: 'POST',
      body: {
        username: document.getElementById('login-username').value,
        password: document.getElementById('login-password').value,
        selectedRole: document.getElementById('login-role').value,
      },
    }, false);
    token = data.token;
    currentUser = data.user;
    localStorage.setItem('token', token);
    localStorage.setItem('user', JSON.stringify(currentUser));
    await bootstrap();
  } catch (err) { authMessage.textContent = err.message; }
});

registerForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await request('/register', { method: 'POST', body: { name: document.getElementById('register-name').value, username: document.getElementById('register-username').value, password: document.getElementById('register-password').value, role: document.getElementById('register-role').value } }, false);
    authMessage.textContent = 'Conta criada com sucesso.';
  } catch (err) { authMessage.textContent = err.message; }
});

logoutButton.addEventListener('click', () => {
  token = '';
  currentUser = null;
  localStorage.removeItem('token');
  localStorage.removeItem('user');
  if (eventsStream) eventsStream.close();
  if (tvTimer) clearInterval(tvTimer);
  showAuth();
});

window.addEventListener('online', flushOutbox);



function toIso(value) {
  if (!value) return null;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString();
}

function fileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

function buildTeamFromInputs() {
  const members = [1, 2, 3, 4]
    .map((n) => document.getElementById(`teamMember${n}`)?.value.trim() || '')
    .filter(Boolean);
  return members.join(' · ');
}

driverForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const horsePhotoFile = horsePhotoInput.files?.[0] || null;
  const trailerPhotoFile = trailerPhotoInput.files?.[0] || null;
  const payload = {
    operationDate: operationDateInput.value,
    driverName: document.getElementById('driverName').value.trim(),
    plate: document.getElementById('plate').value.trim().toUpperCase(),
    trailerPlate: document.getElementById('trailerPlate').value.trim().toUpperCase(),
    dock: document.getElementById('dock').value.trim(),
    team: buildTeamFromInputs(),
    status: document.getElementById('status').value,
    carrier: document.getElementById('carrier').value.trim(),
    client: document.getElementById('client').value.trim(),
    document: document.getElementById('document').value.trim(),
    invoiceNumber: document.getElementById('invoiceNumber').value.trim(),
    sealNumber: document.getElementById('sealNumber').value.trim(),
    arrivalTime: toIso(arrivalTimeInput.value),
    exitTime: toIso(exitTimeInput.value),
    notes: document.getElementById('notes').value.trim(),
  };
  const created = await sendOrQueue('/records', 'POST', payload);

  if (created?.id) {
    if (horsePhotoFile) {
      const dataUrl = await fileToDataUrl(horsePhotoFile);
      await sendOrQueue(`/records/${created.id}/attachments`, 'POST', { fileName: `cavalo-${horsePhotoFile.name}`, dataUrl });
    }
    if (trailerPhotoFile) {
      const dataUrl = await fileToDataUrl(trailerPhotoFile);
      await sendOrQueue(`/records/${created.id}/attachments`, 'POST', { fileName: `carreta-${trailerPhotoFile.name}`, dataUrl });
    }
  } else if (horsePhotoFile || trailerPhotoFile) {
    alert('Fotos serão enviadas quando o registro estiver online e disponível para anexos.');
  }

  driverForm.reset();
  const selected = dayFilter.value || today;
  localStorage.setItem(DATE_FILTER_KEY, selected);
  operationDateInput.value = selected;
});

attachmentInput.addEventListener('change', () => {
  const file = attachmentInput.files?.[0];
  if (!file || !attachTargetId) return;
  const reader = new FileReader();
  reader.onload = async () => {
    await sendOrQueue(`/records/${attachTargetId}/attachments`, 'POST', { fileName: file.name, dataUrl: reader.result });
    attachmentInput.value = '';
    attachTargetId = null;
  };
  reader.readAsDataURL(file);
});

searchInput.addEventListener('input', render);
statusFilter.addEventListener('change', render);
showReleasedCheckbox.addEventListener('change', render);
dayFilter.addEventListener('change', async () => {
  const selected = dayFilter.value || today;
  localStorage.setItem(DATE_FILTER_KEY, selected);
  operationDateInput.value = selected;
  await loadAll();
});

exportCsvBtn.addEventListener('click', () => window.open(`${API}/export?date=${dayFilter.value}&format=csv`, '_blank'));
exportPdfBtn.addEventListener('click', () => window.open(`${API}/export?date=${dayFilter.value}&format=pdf`, '_blank'));
exportAllExcelBtn.addEventListener('click', () => window.open(`${API}/export-all?format=xls`, '_blank'));
exportAllPdfBtn.addEventListener('click', () => window.open(`${API}/export-all?format=pdf`, '_blank'));
tvAutoRefresh.addEventListener('change', setupTvRefresh);

startReportTimeBtn.addEventListener('click', async () => {
  const id = reportRecordId.value;
  if (!id) return alert('Selecione um registro.');
  const start = toIso(reportLoadStart.value) || new Date().toISOString();
  await sendOrQueue(`/records/${id}`, 'PATCH', { loadingStartedAt: start });
});

finishReportTimeBtn.addEventListener('click', async () => {
  const id = reportRecordId.value;
  if (!id) return alert('Selecione um registro.');
  const end = toIso(reportLoadEnd.value) || new Date().toISOString();
  await sendOrQueue(`/records/${id}`, 'PATCH', { releasedAt: end });
});

quickRejectBtn.addEventListener('click', async () => {
  const id = reportRecordId.value;
  const rec = records.find((r) => r.id === id);
  if (!rec) return alert('Selecione um registro para marcar a carreta recusada.');
  await sendOrQueue('/incidents', 'POST', {
    type: 'carreta recusada',
    description: `Carreta recusada na doca ${rec.dock || '-'} (${rec.driverName})`,
    trailerPlate: rec.trailerPlate || '',
    severity: 'alta',
  });
});

occurrenceForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const created = await sendOrQueue('/incidents', 'POST', {
    type: occurrenceType.value,
    description: occurrenceDescription.value.trim(),
    trailerPlate: occurrenceTrailerPlate.value.trim().toUpperCase(),
    severity: 'media',
  });
  const photo = occurrencePhotoInput.classList.contains('hidden') ? null : (occurrencePhotoInput.files?.[0] || null);
  if (created?.id && photo) {
    const dataUrl = await fileToDataUrl(photo);
    await sendOrQueue(`/incidents/${created.id}/photos`, 'POST', { fileName: photo.name, dataUrl });
  }
  occurrenceForm.reset();
});

const OUTBOX_KEY = 'patio.offlineOutbox.v1';

async function request(endpoint, options = {}, withAuth = true) {
  const response = await fetch(`${API}${endpoint}`, {
    method: options.method || 'GET',
    headers: { 'Content-Type': 'application/json', ...(withAuth && token ? { Authorization: `Bearer ${token}` } : {}) },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || 'Erro');
  return data;
}

async function sendOrQueue(endpoint, method, body) {
  try {
    const data = await request(endpoint, { method, body });
    await loadAll();
    return data;
  } catch {
    const outbox = JSON.parse(localStorage.getItem(OUTBOX_KEY) || '[]');
    outbox.push({ endpoint, method, body, queuedAt: new Date().toISOString() });
    localStorage.setItem(OUTBOX_KEY, JSON.stringify(outbox));
    alert('Sem conexão. Ação guardada para sincronizar depois.');
    return null;
  }
}

async function flushOutbox() {
  const outbox = JSON.parse(localStorage.getItem(OUTBOX_KEY) || '[]');
  if (!outbox.length) return;
  const pending = [];
  for (const item of outbox) {
    try { await request(item.endpoint, { method: item.method, body: item.body }); } catch { pending.push(item); }
  }
  localStorage.setItem(OUTBOX_KEY, JSON.stringify(pending));
  await loadAll();
}

function showAuth() {
  authCard.classList.remove('hidden');
  appCard.classList.add('hidden');
  sessionInfo.textContent = 'Não autenticado';
}

function showApp() {
  authCard.classList.add('hidden');
  appCard.classList.remove('hidden');
  const isAdmin = currentUser?.role === 'admin';
  sessionInfo.textContent = `${currentUser?.name || ''} (${isAdmin ? 'Administrador' : 'Conferente'})`;
  roleHint.textContent = isAdmin
    ? 'Perfil administrador: acesso completo (campos administrativos, exportação PDF e atalhos de gestão).'
    : 'Perfil conferente: acesso operacional (lançamentos, horários e acompanhamento sem funções administrativas).';
  roleHint.className = `role-hint ${isAdmin ? 'admin' : 'conferente'}`;

  for (const id of ['carrier', 'client', 'document', 'notes']) {
    const el = document.getElementById(id);
    el.disabled = !isAdmin;
    el.classList.toggle('hidden', !isAdmin);
  }

  document.querySelectorAll('.admin-only').forEach((el) => {
    if (isAdmin) {
      el.classList.remove('hidden');
      el.disabled = false;
    } else {
      el.classList.add('hidden');
      el.disabled = true;
    }
  });
}

async function bootstrap() {
  if (!token) return showAuth();
  showApp();
  await loadAll();
  openEvents();
  setupTvRefresh();
  await flushOutbox();
}

function openEvents() {
  if (eventsStream) eventsStream.close();
  eventsStream = new EventSource(`${API}/events?token=${encodeURIComponent(token)}`);
  eventsStream.addEventListener('recordsUpdated', () => loadAll());
  eventsStream.addEventListener('incidentsUpdated', () => loadAll());
}

function setupTvRefresh() {
  if (tvTimer) clearInterval(tvTimer);
  if (tvAutoRefresh.checked) tvTimer = setInterval(() => loadExtrasOnly(), 15000);
}

async function loadAll() {
  const d = dayFilter.value || initialDate || today;
  localStorage.setItem(DATE_FILTER_KEY, d);
  [records, reports, docks, incidents] = await Promise.all([
    request(`/records?date=${d}`),
    request(`/reports?date=${d}`),
    request(`/docks?date=${d}`),
    request('/incidents'),
  ]);
  render();
}

async function loadExtrasOnly() {
  const d = dayFilter.value || initialDate || today;
  localStorage.setItem(DATE_FILTER_KEY, d);
  [docks] = await Promise.all([request(`/docks?date=${d}`)]);
  renderDockBoard();
}

function statusClass(s) { return s === 'Liberado' ? 'status-dot green' : s === 'Em carregamento' ? 'status-dot yellow' : 'status-dot red'; }

function visibleRecords() {
  const q = searchInput.value.toLowerCase().trim();
  const sf = statusFilter.value;
  const showRel = showReleasedCheckbox.checked;
  return records.filter((r) => {
    const hay = `${r.driverName} ${r.plate} ${r.trailerPlate || ''} ${r.dock} ${r.team}`.toLowerCase();
    return (!q || hay.includes(q)) && (sf === 'Todos' || r.status === sf) && (showRel || r.status !== 'Liberado');
  });
}

async function editRecord(id) {
  const r = records.find((x) => x.id === id);
  if (!r) return;
  const isAdmin = currentUser?.role === 'admin';
  const payload = {
    driverName: prompt('Motorista:', r.driverName),
    plate: prompt('Placa do cavalo:', r.plate),
    trailerPlate: prompt('Placa da carreta:', r.trailerPlate || ''),
    dock: prompt('Doca:', r.dock || ''),
    team: prompt('Equipe (até 4 nomes):', r.team || ''),
    status: prompt('Status:', r.status),
    operationDate: prompt('Data YYYY-MM-DD:', r.operationDate),
    invoiceNumber: prompt('Notas fiscais (NFs):', r.invoiceNumber || ''),
    sealNumber: prompt('Lacres:', r.sealNumber || ''),
  };
  if (isAdmin) {
    payload.carrier = prompt('Transportadora:', r.carrier || '');
    payload.client = prompt('Cliente:', r.client || '');
    payload.document = prompt('Documento:', r.document || '');
    payload.notes = prompt('Observações:', r.notes || '');
  }
  if (Object.values(payload).some((v) => v === null)) return;
  await sendOrQueue(`/records/${id}`, 'PATCH', payload);
}

async function showHistory(id) {
  const hist = await request(`/records/${id}/history`);
  alert(hist.slice(0, 20).map((h) => `${new Date(h.at).toLocaleString('pt-BR')} · ${h.user} · ${h.action}`).join('\n') || 'Sem histórico');
}

function renderDashboard() {
  const counters = statuses.reduce((a, s) => ({ ...a, [s]: 0 }), { Total: records.length });
  records.forEach((r) => counters[r.status] = (counters[r.status] || 0) + 1);
  dashboard.innerHTML = Object.entries(counters).map(([k, v]) => `<div class="stat"><strong>${v}</strong><span>${k}</span></div>`).join('');
}

function renderReports() {
  reportsBox.innerHTML = reports ? `
    <div class="stat"><strong>${reports.byTurn.Manhã}</strong><span>Turno manhã</span></div>
    <div class="stat"><strong>${reports.byTurn.Tarde}</strong><span>Turno tarde</span></div>
    <div class="stat"><strong>${reports.byTurn.Noite}</strong><span>Turno noite</span></div>
    <div class="stat"><strong>${reports.avgQueueToLoadMin} min</strong><span>Chegada até carga</span></div>
    <div class="stat"><strong>${reports.avgLoadDurationMin} min</strong><span>Duração média de carregamento</span></div>
  ` : '';
  reportRecordId.innerHTML = `<option value="">Selecione a carreta</option>` + records.map((r) => `<option value="${r.id}">${r.driverName} · ${r.plate}/${r.trailerPlate || '-'}</option>`).join('');
  const timingRows = records.map((r) => {
    const start = r.loadingStartedAt ? new Date(r.loadingStartedAt).toLocaleString('pt-BR') : '-';
    const end = r.releasedAt ? new Date(r.releasedAt).toLocaleString('pt-BR') : '-';
    const duration = (r.loadingStartedAt && r.releasedAt)
      ? `${Math.max(0, Math.round((new Date(r.releasedAt) - new Date(r.loadingStartedAt)) / 60000))} min`
      : '-';
    return `<div class="list-item"><strong>${r.driverName}</strong> · ${r.plate}/${r.trailerPlate || '-'}<br/>Início: ${start} · Finalização: ${end} · Duração: ${duration}</div>`;
  }).join('');
  reportTimesList.innerHTML = timingRows || '<div class="list-item">Sem horários lançados.</div>';
}

function renderOccurrences() {
  const occ = (incidents || []).slice(0, 40);
  occurrenceList.innerHTML = occ.length
    ? occ.map((i) => {
      const photos = (i.photos || []).map((p) => `<a href="${p.url}" target="_blank">📷 ${p.fileName}</a>`).join(' · ') || 'Sem fotos';
      const repeats = Number(i.repeatCount || 1);
      const repeatTag = repeats > 1 ? ` · repetido ${repeats}x` : '';
      const trailer = i.trailerPlate ? `<br/>Carreta: ${i.trailerPlate}` : '';
      return `<div class="list-item"><strong>${i.type}</strong>${repeatTag} · ${new Date(i.createdAt).toLocaleString('pt-BR')}<br/>${i.description || 'Sem descrição'}${trailer}<br/>${photos}</div>`;
    }).join('')
    : '<div class="list-item">Sem ocorrências registradas.</div>';
}

function renderOccurrenceAlerts() {
  const latest = (incidents || [])[0];
  const rejected = (incidents || []).filter((i) => String(i.type || '').toLowerCase() === 'carreta recusada');

  if (!latest) {
    occurrenceAlertCard.classList.add('hidden');
    occurrenceAlertCard.innerHTML = '';
  } else {
    occurrenceAlertCard.classList.remove('hidden');
    occurrenceAlertCard.innerHTML = `<strong>⚠ Ocorrência ativa:</strong> ${latest.type} · ${latest.description || 'Sem descrição'} · ${new Date(latest.createdAt).toLocaleString('pt-BR')}`;
  }

  if (!rejected.length) {
    rejectedTrailerCard.classList.add('hidden');
    rejectedTrailerCard.innerHTML = '';
    rejectedTrailerCardOccurrence.classList.add('hidden');
    rejectedTrailerCardOccurrence.innerHTML = '';
  } else {
    const lastRejected = rejected[0];
    const repeats = rejected.reduce((acc, item) => acc + Number(item.repeatCount || 1), 0);
    const text = `<strong>🚫 Carreta recusada:</strong> ${repeats} registro(s) consolidado(s). Última: ${lastRejected.trailerPlate || '-'} · ${lastRejected.description || 'Sem descrição'} · ${new Date(lastRejected.createdAt).toLocaleString('pt-BR')}`;
    rejectedTrailerCard.classList.remove('hidden');
    rejectedTrailerCard.innerHTML = text;
    rejectedTrailerCardOccurrence.classList.remove('hidden');
    rejectedTrailerCardOccurrence.innerHTML = text;
  }
}

function renderDockBoard() {
  dockBoard.innerHTML = (docks || []).length ? docks.map((d) => {
    const teams = d.equipes.map((e) => `${e.name} (${e.qty})`).join(', ');
    return `<div class="dock-card"><h4>${d.dock}</h4><div class="bar"><span style="width:${Math.min(100, d.total * 14)}%"></span></div><p>Fila: ${d.fila} · Sem movimento: ${d.semMovimento}</p><p>Equipes: ${teams || 'Sem equipe'}</p></div>`;
  }).join('') : '<div class="ok">Sem dados de docas.</div>';
}

function toLocalInput(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const offset = d.getTimezoneOffset() * 60000;
  return new Date(d.getTime() - offset).toISOString().slice(0, 16);
}

function recordDetailsHtml(r) {
  const isAdmin = currentUser?.role === 'admin';
  const locked = r.lockedForConferente ? 'disabled' : '';
  return `
    <div class="record-details-panel ${r.lockedForConferente ? 'locked' : ''}">
      <h4>Detalhes do motorista</h4>
      <div class="record-details-grid">
        <label>Motorista<input data-field="driverName" value="${r.driverName || ''}" ${locked} /></label>
        <label>Placa cavalo<input data-field="plate" value="${r.plate || ''}" ${locked} /></label>
        <label>Placa carreta<input data-field="trailerPlate" value="${r.trailerPlate || ''}" ${locked} /></label>
        <label>Doca<input data-field="dock" value="${r.dock || ''}" ${locked} /></label>
        <label>Equipe<input data-field="team" value="${r.team || ''}" ${locked} /></label>
        <label>Status
          <select data-field="status" ${locked}>${statuses.map((st) => `<option ${st === r.status ? 'selected' : ''}>${st}</option>`).join('')}</select>
        </label>
        <label>Data operação<input type="date" data-field="operationDate" value="${r.operationDate || ''}" ${locked} /></label>
        <label>NFs<input data-field="invoiceNumber" value="${r.invoiceNumber || ''}" ${locked} /></label>
        <label>Lacres<input data-field="sealNumber" value="${r.sealNumber || ''}" ${locked} /></label>
        <label>Início carga<input type="datetime-local" data-field="loadingStartedAt" value="${toLocalInput(r.loadingStartedAt)}" ${locked} /></label>
        <label>Finalização<input type="datetime-local" data-field="releasedAt" value="${toLocalInput(r.releasedAt)}" ${locked} /></label>
        <label>Chegada<input type="datetime-local" data-field="arrivalTime" value="${toLocalInput(r.arrivalTime)}" ${locked} /></label>
        <label>Saída<input type="datetime-local" data-field="exitTime" value="${toLocalInput(r.exitTime)}" ${locked} /></label>
        ${isAdmin ? `<label>Transportadora<input data-field="carrier" value="${r.carrier || ''}" /></label>` : ''}
        ${isAdmin ? `<label>Cliente<input data-field="client" value="${r.client || ''}" /></label>` : ''}
        ${isAdmin ? `<label>Documento<input data-field="document" value="${r.document || ''}" /></label>` : ''}
        ${isAdmin ? `<label>Observações<textarea data-field="notes">${r.notes || ''}</textarea></label>` : ''}
      </div>
      <div class="actions">
        <button class="mini save-details" data-id="${r.id}" ${locked}>Salvar edição</button>
        <button class="mini secondary close-details" data-id="${r.id}">Fechar</button>
      </div>
      ${r.lockedForConferente ? '<small>Registro de admin: conferente não pode editar campos gerais.</small>' : ''}
    </div>
  `;
}

function renderRecords() {
  const list = visibleRecords();
  recordsBody.innerHTML = '';
  mobileCards.innerHTML = '';
  for (const r of list) {
    const attachments = (r.attachments || []).map((a) => `<a href="${a.url}" target="_blank">${a.fileName}</a>`).join(' | ') || '-';
    const row = document.createElement('tr');
    row.className = 'record-row';
    row.innerHTML = `<td>${r.operationDate}</td><td class="driver-cell"><div class="driver-main toggle-details" data-id="${r.id}"><span class="${statusClass(r.status)}"></span>${r.driverName}</div><small class="driver-sub">NFs: ${r.invoiceNumber || '-'} · Lacres: ${r.sealNumber || '-'}</small></td><td>${r.plate}</td><td>${r.trailerPlate || '-'}</td><td>${r.dock}</td><td>${r.team || '-'}</td><td><select class="status" data-id="${r.id}" ${r.lockedForConferente ? 'disabled' : ''}>${statuses.map((s2) => `<option ${s2===r.status?'selected':''}>${s2}</option>`).join('')}</select></td><td class="actions"><button class="mini edit" data-id="${r.id}" ${r.lockedForConferente ? 'disabled' : ''}>Editar</button><button class="mini secondary history" data-id="${r.id}">Auditoria</button><button class="mini secondary attach" data-id="${r.id}" ${r.lockedForConferente ? 'disabled' : ''}>Anexar NF</button>${currentUser.role==='admin'?`<button class="mini remove" data-id="${r.id}">Excluir</button>`:''}<small>${attachments}</small></td>`;
    recordsBody.appendChild(row);

    const detailsRow = document.createElement('tr');
    detailsRow.className = 'details-row';
    detailsRow.dataset.id = r.id;
    detailsRow.innerHTML = `<td colspan="8"><div class="details-wrap">${recordDetailsHtml(r)}</div></td>`;
    recordsBody.appendChild(detailsRow);

    const card = document.createElement('article');
    card.className = 'mobile-item';
    card.innerHTML = `<h4><span class="${statusClass(r.status)}"></span>${r.driverName} · ${r.plate}</h4><p>Carreta: ${r.trailerPlate || '-'}</p><p>Doca: ${r.dock}</p><p>Equipe: ${r.team || '-'}</p><p>Status: ${r.status}</p><p>NFs: ${r.invoiceNumber || '-'}</p><p>Lacres: ${r.sealNumber || '-'}</p><div class="actions"><button class="mini edit" data-id="${r.id}" ${r.lockedForConferente ? 'disabled' : ''}>Editar</button><button class="mini secondary history" data-id="${r.id}">Auditoria</button><button class="mini secondary attach" data-id="${r.id}" ${r.lockedForConferente ? 'disabled' : ''}>Anexar NF</button>${currentUser.role==='admin'?`<button class="mini remove" data-id="${r.id}">Excluir</button>`:''}</div>`;
    mobileCards.appendChild(card);
  }

  document.querySelectorAll('.status').forEach((el) => el.addEventListener('change', () => sendOrQueue(`/records/${el.dataset.id}`, 'PATCH', { status: el.value })));
  document.querySelectorAll('.edit').forEach((el) => el.addEventListener('click', () => editRecord(el.dataset.id)));
  document.querySelectorAll('.history').forEach((el) => el.addEventListener('click', () => showHistory(el.dataset.id)));
  document.querySelectorAll('.attach').forEach((el) => el.addEventListener('click', () => { attachTargetId = el.dataset.id; attachmentInput.click(); }));
  document.querySelectorAll('.remove').forEach((el) => el.addEventListener('click', async () => { if (!confirm('Excluir?')) return; await sendOrQueue(`/records/${el.dataset.id}`, 'DELETE', {}); }));

  document.querySelectorAll('.toggle-details').forEach((el) => el.addEventListener('click', () => {
    const row = document.querySelector(`.details-row[data-id="${el.dataset.id}"]`);
    if (row) row.classList.toggle('open');
  }));
  document.querySelectorAll('.close-details').forEach((el) => el.addEventListener('click', () => {
    const row = document.querySelector(`.details-row[data-id="${el.dataset.id}"]`);
    if (row) row.classList.remove('open');
  }));
  document.querySelectorAll('.save-details').forEach((btn) => btn.addEventListener('click', async () => {
    const row = document.querySelector(`.details-row[data-id="${btn.dataset.id}"]`);
    if (!row) return;
    const payload = {};
    row.querySelectorAll('[data-field]').forEach((field) => {
      const key = field.dataset.field;
      let val = field.value;
      if (['plate', 'trailerPlate'].includes(key)) val = val.trim().toUpperCase();
      if (['loadingStartedAt', 'releasedAt', 'arrivalTime', 'exitTime'].includes(key)) val = toIso(val);
      payload[key] = val;
    });
    await sendOrQueue(`/records/${btn.dataset.id}`, 'PATCH', payload);
    row.classList.remove('open');
  }));
}

function render() {
  renderDashboard();
  renderReports();
  renderDockBoard();
  renderRecords();
  renderOccurrences();
  renderOccurrenceAlerts();
}

bootstrap();



if ('serviceWorker' in navigator) {
  window.addEventListener('load', async () => {
    try {
      await navigator.serviceWorker.register('/sw.js');
    } catch {
      // Sem bloqueio para o fluxo principal caso o SW falhe.
    }
  });
}
