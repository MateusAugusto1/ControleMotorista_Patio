// Pátio agora, agendamentos e regras da operação. Usa as funções de app.js.

const { STATUS } = Rules;
const money = (value) => Number(value).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const brTime = (iso) => (iso ? new Date(iso).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }) : '-');
const nowLocal = () => toLocalInput(new Date());
const changeRecord = (record, body, label) => submit(`/records/${record.id}`, 'PATCH', body, `${label} · ${recordLabel(record)}`);

// --- janela de perguntas ----------------------------------------------------

let asking = null;

/** Pede dados em uma janela. Resolve true quando `save` deu certo e false se a pessoa desistiu. */
function ask({ title, note = '', fields = [], button = 'Salvar', save }) {
  $('ask-title').textContent = title;
  $('ask-note').textContent = note;
  $('ask-error').textContent = '';
  $('ask-submit').textContent = button;
  setHtml($('ask-fields'), fields.map((f) => {
    if (f.type === 'checkbox') return html`<label class="check"><input type="checkbox" name="${f.name}" ${f.value && 'checked'} /> ${f.label}</label>`;
    return html`<label class="field">${f.label}<input name="${f.name}" type="${f.type || 'text'}" value="${f.value ?? ''}" ${f.list && html`list="${f.list}"`} ${f.disabled && 'disabled'} />
      ${f.options && html`<datalist id="${f.list}">${f.options.map((o) => html`<option value="${o}"></option>`)}</datalist>`}</label>`;
  }));
  $('ask-dialog').showModal();
  return new Promise((resolve) => { asking = { save, resolve }; });
}
$('ask-cancel').addEventListener('click', () => $('ask-dialog').close());
$('ask-dialog').addEventListener('close', () => { asking?.resolve(false); asking = null; });

onSubmit($('ask-form'), async () => {
  const current = asking;
  const values = {};
  for (const el of $('ask-form').querySelectorAll('[name]')) if (!el.disabled) values[el.name] = el.type === 'checkbox' ? el.checked : el.value.trim();
  await current.save(values);
  current.resolve(true);
  asking = null;
  $('ask-dialog').close();
}, textError('ask-error'));

const required = (value, message) => { if (!value) throw new Error(message); return value; };
const timeField = (name, label, value) => ({ name, label, type: 'datetime-local', value: value || nowLocal() });
const timeOf = (value, label) => required(toIso(value), `Informe ${label}.`);

/** Só pergunta o que ainda não foi conferido. */
const checkFields = (step, record) => Rules.CHECKS_FOR[step].filter((flag) => !record.checklist[flag]).map((flag) => ({ name: flag, type: 'checkbox', label: Rules.CHECKS[flag] }));
function checklistFrom(step, record, values) {
  const checklist = { ...record.checklist };
  for (const flag of Rules.CHECKS_FOR[step]) if (values[flag] !== undefined) checklist[flag] = values[flag];
  return checklist;
}

// --- etapas do veículo ------------------------------------------------------

const dockField = (record) => ({ name: 'dock', label: 'Doca', value: record.dock, list: 'dock-options', disabled: record.lockedForConferente });

/** A chegada registrada na portaria pode vir sem doca: quem chama ou inicia a carga define. */
function dockChange(record, v) {
  required(v.dock || record.dock, 'Informe a doca.');
  return v.dock ? { dock: v.dock } : {};
}

const callVehicle = (record) => ask({
  title: `Chamar ${record.plate}`,
  note: 'O veículo aparece no Painel TV e a doca fica reservada para ele.',
  fields: [dockField(record)],
  button: 'Chamar',
  save: (v) => changeRecord(record, { ...dockChange(record, v), calledAt: new Date().toISOString() }, 'Chamada'),
});

const startLoading = (record, time) => ask({
  title: `Iniciar carga · ${record.plate}`,
  fields: [timeField('loadingStartedAt', 'Início da carga', time), dockField(record), ...checkFields('start', record)],
  button: 'Iniciar carga',
  save: (v) => {
    const checklist = checklistFrom('start', record, v);
    assertChecklist('start', { ...record, checklist });
    return changeRecord(record, { ...dockChange(record, v), checklist, loadingStartedAt: timeOf(v.loadingStartedAt, 'o horário de início') }, 'Início da carga');
  },
});

const finishLoading = (record, time) => ask({
  title: `Finalizar carga · ${record.plate}`,
  note: 'Depois de finalizar, o veículo fica liberado e aguardando a saída.',
  fields: [
    ...(record.dock ? [] : [dockField(record)]),
    ...(record.loadingStartedAt ? [] : [{ name: 'loadingStartedAt', label: 'Início da carga (se souber)', type: 'datetime-local' }]),
    timeField('releasedAt', 'Finalização', time),
    { name: 'invoiceNumber', label: 'Notas fiscais (número ou chave de 44 dígitos)', value: record.invoiceNumber },
    { name: 'sealNumber', label: 'Lacres (ou "sem lacre")', value: record.sealNumber },
    { name: 'capacityTons', label: 'Capacidade total do veículo (t), para calcular a estadia', value: record.capacityTons },
    ...checkFields('release', record),
  ],
  button: 'Finalizar e liberar',
  save: (v) => {
    const checklist = checklistFrom('release', record, v);
    assertFields(v);
    assertChecklist('release', { ...record, ...v, checklist });
    return changeRecord(record, {
      ...dockChange(record, v),
      ...(v.loadingStartedAt && { loadingStartedAt: toIso(v.loadingStartedAt) }),
      releasedAt: timeOf(v.releasedAt, 'o horário de finalização'), invoiceNumber: v.invoiceNumber, sealNumber: v.sealNumber, capacityTons: v.capacityTons, checklist,
    }, 'Finalização');
  },
});

const registerExit = (record) => {
  const empty = record.status !== STATUS.released;
  return ask({
    title: `Registrar saída · ${record.plate}`,
    note: empty ? 'Este veículo ainda não foi liberado. Registre o motivo da saída sem carregar.' : `Confira no veículo: lacres ${record.sealNumber || 'não informados'} · notas ${Rules.invoiceLabel(record.invoiceNumber) || 'não informadas'}.`,
    fields: [timeField('exitTime', 'Saída'), ...(empty ? [{ name: 'emptyExitReason', label: 'Motivo', list: 'exit-reasons', options: ['Carreta recusada', 'Documentação irregular', 'Desistência do motorista', 'Sem carga disponível'] }] : [])],
    button: 'Registrar saída',
    save: (v) => changeRecord(record, { exitTime: timeOf(v.exitTime, 'o horário de saída'), ...(empty && { emptyExitReason: required(v.emptyExitReason, 'Informe o motivo.') }) }, 'Saída'),
  });
};

const blockVehicle = (record) => ask({
  title: `Bloquear ${record.plate}`,
  note: 'Bloqueado, o veículo não é chamado nem sai. O tempo de permanência continua contando.',
  fields: [{ name: 'blockReason', label: 'Motivo do bloqueio', list: 'block-reasons', options: ['Documento vencido ou ausente', 'Nota fiscal divergente', 'Lacre violado ou divergente', 'Veículo fora do padrão', 'Avaria na carga'] }],
  button: 'Bloquear',
  save: (v) => changeRecord(record, { status: STATUS.blocked, blockReason: required(v.blockReason, 'Informe o motivo do bloqueio.') }, 'Bloqueio'),
});

const unblockVehicle = (record) => {
  const back = record.releasedAt ? STATUS.released : record.loadingStartedAt ? STATUS.loading : STATUS.waiting;
  return ask({
    title: `Desbloquear ${record.plate}`,
    note: `Bloqueado por: ${record.blocks[0]?.reason || 'motivo não informado'}. Volta para "${back}".`,
    fields: [{ name: 'blockResolution', label: 'O que foi resolvido' }],
    button: 'Desbloquear',
    save: (v) => changeRecord(record, { status: back, blockResolution: required(v.blockResolution, 'Informe o que foi resolvido.') }, 'Desbloqueio'),
  });
};

const backToQueue = (record) => attempt(() => changeRecord(record, { calledAt: null }, 'Volta para a fila'));

const togglePriority = (record) => (record.priority
  ? attempt(() => changeRecord(record, { priority: false }, 'Prioridade retirada'))
  : ask({ title: `Dar prioridade a ${record.plate}`, note: 'Passa na frente da fila. O motivo fica na auditoria.', fields: [{ name: 'priorityReason', label: 'Motivo' }], button: 'Dar prioridade', save: (v) => changeRecord(record, { priority: true, priorityReason: required(v.priorityReason, 'Informe o motivo.') }, 'Prioridade') }));

/** Seletor de status da lista: cada mudança passa pela mesma conferência do painel. */
function changeStatus(record, status) {
  if (record.status === STATUS.blocked) return unblockVehicle(record);
  if (status === STATUS.blocked) return blockVehicle(record);
  if (status === STATUS.released) return finishLoading(record);
  if (status === STATUS.loading && record.status === STATUS.waiting) return startLoading(record);
  const lost = status === STATUS.waiting && record.loadingStartedAt ? 'o início da carga e a finalização' : 'a finalização';
  if (!confirm(`Voltar ${recordLabel(record)} para "${status}"? Isso apaga ${lost}.`)) return false;
  return attempt(() => changeRecord(record, { status }, status));
}

// --- pátio agora ------------------------------------------------------------

const COLUMNS = [['fila', 'Fila'], ['chamado', 'Chamados'], ['carga', 'Em carregamento'], ['bloqueado', 'Bloqueados'], ['saida', 'Aguardando saída']];
const YARD_ACTIONS = { call: callVehicle, back: backToQueue, start: startLoading, finish: finishLoading, exit: registerExit, block: blockVehicle, unblock: unblockVehicle, priority: togglePriority, edit: openRecordDialog, receipt: (r) => download(`/records/${r.id}/receipt`) };
const YARD_BUTTONS = {
  fila: [['call', 'Chamar'], ['start', 'Iniciar carga'], ['block', 'Bloquear'], ['exit', 'Saiu sem carregar']],
  chamado: [['start', 'Iniciar carga'], ['back', 'Voltar à fila'], ['block', 'Bloquear']],
  carga: [['finish', 'Finalizar'], ['block', 'Bloquear']],
  bloqueado: [['unblock', 'Desbloquear']],
  saida: [['exit', 'Registrar saída'], ['block', 'Bloquear']],
};

/** Barra das 5 horas contadas da chegada; para quando o veículo é liberado. */
function legalTime(record) {
  const time = Rules.detentionOf(record);
  if (!time) return '';
  const left = Rules.LEGAL_LIMIT_MIN - time.minutes;
  const level = left <= 0 ? 'over' : left <= 60 ? 'near' : '';
  const value = record.detention?.value;
  return html`<div class="legal ${level}"><span style="width:${Math.min(100, (time.minutes / Rules.LEGAL_LIMIT_MIN) * 100)}%"></span></div>
    <small>${duration(time.minutes)} ${time.running ? 'desde a chegada' : 'até a liberação'} · ${left > 0 ? (time.running ? `faltam ${duration(left)} para o limite de 5 h` : 'dentro do limite de 5 h') : html`<b>${duration(-left)} acima do limite de 5 h</b>`}
    ${value && html` · estadia estimada ${money(value)}`}${left <= 0 && isAdmin() && !record.capacityTons && ' · informe a capacidade para estimar a estadia'}</small>`;
}

const GATE_BUTTONS = { saida: [['exit', 'Registrar saída']] };
function stageButtons({ stage, priority }) {
  if (isViewer()) return [];
  if (isGate()) return GATE_BUTTONS[stage] || [];
  return [...YARD_BUTTONS[stage], ...(isAdmin() && stage === 'fila' ? [['priority', priority ? 'Tirar prioridade' : 'Dar prioridade']] : [])];
}

function yardCard(record, index) {
  const buttons = [...stageButtons(record), ['receipt', 'Comprovante'], ...(isGate() ? [] : [['edit', 'Detalhes']])];
  // Desbloquear lançamento do administrador é decisão dele.
  const allowed = buttons.filter(([action]) => !(action === 'unblock' && record.lockedForConferente));
  return html`<article class="yard-card" data-id="${record.id}">
    <header>${record.stage === 'fila' && html`<span class="position">${index + 1}º</span>`}<strong>${record.plate}</strong> / ${record.trailerPlate || '-'}
      ${record.priority && html`<span class="tag strong" title="${record.priorityReason}">Prioridade</span>`}${record.scheduledAt && html`<span class="tag">Agendado ${brTime(record.scheduledAt)}</span>`}</header>
    <p>${record.driverName} · ${record.dock ? `Doca ${record.dock}` : 'Doca a definir'}</p>
    ${record.stage === 'bloqueado' && html`<p class="blocked-reason">${record.blocks[0]?.reason || 'Motivo não informado'}</p>`}
    ${legalTime(record)}
    <div class="actions">${allowed.map(([action, label], i) => html`<button type="button" class="mini ${i > 0 && 'secondary'}" data-yard="${action}">${label}</button>`)}</div>
  </article>`;
}

function renderYard() {
  const { vehicles, docks } = overview.yard;
  const free = docks.filter((d) => d.state === 'livre').length;
  const over = vehicles.filter((r) => Rules.detentionOf(r)?.excessMin).length;
  const inStage = (stage) => vehicles.filter((r) => r.stage === stage);
  setHtml($('yard-stats'), [stat(vehicles.length, 'No pátio'), stat(inStage('fila').length + inStage('chamado').length, 'Esperando carga'), docks.length > 0 && stat(`${free}/${docks.length}`, 'Docas livres'), stat(over, 'Acima de 5 h da chegada')]);
  setHtml($('yard-docks'), docks.map((d) => html`<div class="dock-chip ${d.state}"><strong>Doca ${d.name.replace(/^doca\s*/i, '')}</strong>
    <span>${d.state === 'livre' ? 'Livre' : d.state === 'ocupada' ? 'Ocupada' : 'Interditada'}${d.capacity > 1 && ` (${d.vehicles.length}/${d.capacity})`}</span><small>${d.reason || d.vehicles.map((v) => v.plate).join(', ')}</small></div>`));
  setHtml($('yard-board'), COLUMNS.map(([stage, title]) => {
    const list = inStage(stage);
    return html`<section class="yard-column"><h3>${title} <span class="count">${list.length}</span></h3>${list.length ? list.map(yardCard) : html`<p class="empty">Ninguém aqui.</p>`}</section>`;
  }));
  const called = inStage('chamado');
  $('tv-calls').classList.toggle('hidden', !called.length);
  setHtml($('tv-calls'), html`<h3>Dirija-se à doca</h3>${called.map((r) => html`<p><strong>${r.plate}</strong><span>${r.driverName}</span><b>Doca ${r.dock}</b></p>`)}`);
  const names = overview.rules.docks.length ? overview.rules.docks : docks.map((d) => d.name);
  setHtml($('dock-options'), names.map((name) => html`<option value="${name}"></option>`));
}
$('yard-board').addEventListener('click', (e) => {
  const action = e.target.dataset.yard;
  const record = overview?.yard.vehicles.find((r) => r.id === e.target.closest('[data-id]')?.dataset.id);
  if (action && record) YARD_ACTIONS[action](record);
});

// --- agendamentos -----------------------------------------------------------

const SITUATION_CLASS = { 'Chegou no horário': 'ok', 'Chegou atrasado': 'warn', Atrasado: 'warn', 'Não compareceu': 'bad', Cancelado: 'off' };
let checkin = null;

function clearCheckin() {
  checkin = null;
  $('checkin-box').classList.add('hidden');
}

/** Leva os dados do agendamento para o lançamento; o vínculo é feito ao registrar. */
function startCheckin(appointment) {
  $('driver-form').reset();
  checkin = appointment;
  openTopic('lancamentos');
  $('operationDate').value = currentDay;
  for (const field of ['driverId', 'driverName', 'plate', 'trailerPlate', 'dock']) $(field).value = appointment[field] || '';
  if (isAdmin()) for (const field of ['carrier', 'client', 'notes']) $(field).value = appointment[field] || '';
  $('foreignPlate').checked = appointment.foreignPlate;
  setHtml($('checkin-box'), html`Chegada do agendamento de <strong>${brDateTime(appointment.scheduledAt)}</strong> · ${appointment.plate}. Complete os dados e registre. <button type="button" class="mini secondary" id="checkin-cancel">Desfazer vínculo</button>`);
  $('checkin-box').classList.remove('hidden');
  $('checkin-cancel').addEventListener('click', clearCheckin);
  $('driverId').focus();
}

const changeAppointment = (a, body, label) => submit(`/appointments/${a.id}`, 'PATCH', body, `${label} · ${a.plate}`);
const AGENDA_ACTIONS = {
  arrive: startCheckin,
  reschedule: (a) => ask({
    title: `Reagendar ${a.plate}`, button: 'Reagendar', fields: [timeField('scheduledAt', 'Novo horário', toLocalInput(a.scheduledAt)), { name: 'reason', label: 'Motivo' }],
    save: (v) => changeAppointment(a, { scheduledAt: timeOf(v.scheduledAt, 'o novo horário'), reason: required(v.reason, 'Informe o motivo.') }, 'Reagendamento'),
  }),
  cancel: (a) => ask({
    title: `Cancelar agendamento de ${a.plate}`, button: 'Cancelar agendamento', fields: [{ name: 'reason', label: 'Motivo' }],
    save: (v) => changeAppointment(a, { status: 'Cancelado', reason: required(v.reason, 'Informe o motivo.') }, 'Cancelamento'),
  }),
};

function renderAgenda() {
  const { appointments, rules } = overview;
  $('agenda-rule').textContent = `Tolerância de ${rules.toleranceMin} min. Quem chega no horário mantém a vez na fila.`;
  setHtml($('agenda-list'), appointments.length ? appointments.map((a) => html`<div class="list-item user-item" data-id="${a.id}">
    <div><strong>${brTime(a.scheduledAt)} · ${a.plate}${a.trailerPlate && `/${a.trailerPlate}`}</strong> <span class="tag ${SITUATION_CLASS[a.situation]}">${a.situation}</span><br>
      <small>${[a.driverName, a.dock && `Doca ${a.dock}`, a.carrier, a.client, a.arrivedAt && `chegou às ${brTime(a.arrivedAt)}`, a.reschedules.length > 0 && `reagendado ${a.reschedules.length}x (${a.reschedules[0].reason})`, a.cancelReason && `motivo: ${a.cancelReason}`].filter(Boolean).join(' · ') || 'Sem outros dados'}</small></div>
    ${a.status === 'Agendado' && !isViewer() && html`<div class="actions"><button type="button" class="mini" data-agenda="arrive">Registrar chegada</button>
      ${isAdmin() && html`<button type="button" class="mini secondary" data-agenda="reschedule">Reagendar</button><button type="button" class="mini remove" data-agenda="cancel">Cancelar</button>`}</div>`}
  </div>`) : html`<p class="empty">Nenhum agendamento em ${brDay(overview.date)}.</p>`);
}
$('agenda-list').addEventListener('click', (e) => {
  const action = e.target.dataset.agenda;
  const appointment = overview?.appointments.find((a) => a.id === e.target.closest('[data-id]')?.dataset.id);
  if (action && appointment) AGENDA_ACTIONS[action](appointment);
});

const AGENDA_FIELDS = ['plate', 'trailerPlate', 'dock', 'driverId', 'driverName', 'carrier', 'client'];
onSubmit($('agenda-form'), async () => {
  const body = { id: uuid(), scheduledAt: toIso($('agenda-scheduledAt').value), foreignPlate: $('agenda-foreignPlate').checked };
  for (const field of AGENDA_FIELDS) body[field] = $(`agenda-${field}`).value.trim();
  assertFields(body);
  const saved = await submit('/appointments', 'POST', body, `Agendamento ${body.plate}`);
  if (!saved.queued) toast(`Agendado para ${brDateTime(body.scheduledAt)}.`);
  $('agenda-form').reset();
}, toastError);

// --- indicadores ------------------------------------------------------------

function renderIndicators() {
  const { stay, detention, appointments, exitMissing, emptyExits } = overview.indicators;
  setHtml($('indicators'), [
    stat(stay.count ? duration(stay.avgMin) : '-', 'Permanência média'),
    stat(stay.count ? duration(stay.p90Min) : '-', '90% saíram em até'),
    stat(detention.count, `Acima de 5 h (${detention.hours} h excedentes)`),
    isAdmin() && stat(money(detention.value), 'Estadia estimada'),
    stat(appointments.punctuality === null ? '-' : `${appointments.punctuality}%`, `Pontualidade (agendados: ${appointments.total})`),
    stat(appointments.missed, 'Não compareceram'),
  ]);
  $('indicators-note').textContent = [
    detention.withoutValue > 0 && isAdmin() && `Fora da estimativa, por falta da capacidade ou do valor da ANTT na data: ${detention.withoutValue}.`,
    emptyExits > 0 && `Saíram sem carregar: ${emptyExits}.`,
    exitMissing > 0 && `Sem saída registrada: ${exitMissing}.`,
    detention.count > 0 && 'A estadia é uma estimativa: vale para transportador contratado, não para frota própria.',
  ].filter(Boolean).join(' ');
}

// --- administração ----------------------------------------------------------

const SLA_KEYS = ['queueMin', 'dockMin', 'yardMin', 'exitMin'];
let settings = null;

function renderSettings(data) {
  settings = data;
  for (const key of SLA_KEYS) $(`sla-${key}`).value = data.sla[key];
  for (const key of ['checklist', 'toleranceMin', 'noShowMin']) $(`rule-${key}`).value = data.rules[key];
  for (const key of ['name', 'document', 'address']) $(`company-${key}`).value = data.company[key];
  setHtml($('rates-list'), [...data.detention.rates].reverse().map((r) => html`<div class="list-item">Desde ${brDay(r.since)}: <strong>${money(r.value)}</strong></div>`));
  setHtml($('docks-list'), data.docks.map((d) => html`<div class="list-item user-item" data-id="${d.id}">
    <div><strong>Doca ${d.name.replace(/^doca\s*/i, '')}</strong> · ${d.capacity} ${d.capacity === 1 ? 'vaga' : 'vagas'} · até ${duration(d.maxDockMinutes)}${d.blocked && html`<br><small>Interditada: ${d.blockedReason}</small>`}</div>
    <div class="actions"><button type="button" class="mini secondary" data-dock="toggle">${d.blocked ? 'Liberar doca' : 'Interditar'}</button><button type="button" class="mini remove" data-dock="remove">Excluir</button></div></div>`));
}

async function saveSettings(body, message) {
  renderSettings(await request('/admin/settings', { method: 'PATCH', body }));
  toast(message);
  reload();
}
onSubmit($('rules-form'), () => saveSettings({ rules: { checklist: $('rule-checklist').value, toleranceMin: Number($('rule-toleranceMin').value), noShowMin: Number($('rule-noShowMin').value) } }, 'Regras salvas.'), toastError);
onSubmit($('company-form'), () => saveSettings({ company: { name: $('company-name').value, document: $('company-document').value, address: $('company-address').value } }, 'Dados do estabelecimento salvos.'), toastError);
onSubmit($('rate-form'), async () => {
  await saveSettings({ rate: { since: $('rate-since').value, value: $('rate-value').value } }, 'Valor da estadia adicionado.');
  $('rate-form').reset();
}, toastError);
onSubmit($('dock-form'), async () => {
  await saveSettings({ docks: [...settings.docks, { name: $('dock-name').value, capacity: Number($('dock-capacity').value), maxDockMinutes: Number($('dock-maxDockMinutes').value) }] }, 'Doca cadastrada.');
  $('dock-form').reset();
}, toastError);
$('docks-list').addEventListener('click', (e) => {
  const action = e.target.dataset.dock;
  const dock = settings?.docks.find((d) => d.id === e.target.closest('[data-id]')?.dataset.id);
  if (!action || !dock) return;
  const others = (changed) => settings.docks.flatMap((d) => (d.id === dock.id ? changed : [d]));
  if (action === 'remove') { if (confirm(`Excluir a doca ${dock.name} do cadastro? Os registros dela continuam.`)) attempt(() => saveSettings({ docks: others([]) }, 'Doca excluída.')); return; }
  if (dock.blocked) { attempt(() => saveSettings({ docks: others([{ ...dock, blocked: false }]) }, 'Doca liberada.')); return; }
  ask({ title: `Interditar doca ${dock.name}`, note: 'Ninguém é chamado nem inicia carga nela até ser liberada.', fields: [{ name: 'reason', label: 'Motivo' }], button: 'Interditar', save: (v) => saveSettings({ docks: others([{ ...dock, blocked: true, blockedReason: required(v.reason, 'Informe o motivo.') }]) }, 'Doca interditada.') });
});
