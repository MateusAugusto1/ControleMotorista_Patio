const crypto = require('crypto');
const { HttpError } = require('./errors');
const { nowIso, zoned, normDate, todayIso } = require('./dates');
const { isAdmin, isGate, cleanText, cleanPlate, cleanInvoices, cleanTons, cleanDateTime, cleanOperationDate } = require('./fields');
const yard = require('./yard');
const appointments = require('./appointments');
const { ROLES, STATUS, CHECKS, stageOf, inYard, missingFor } = require('../public/rules');

const statuses = Object.values(STATUS);

// Ordem em que os horários acontecem; a validação usa esta sequência.
const TIMELINE = [['arrivalTime', 'Chegada'], ['calledAt', 'Chamada'], ['loadingStartedAt', 'Início da carga'], ['releasedAt', 'Finalização'], ['exitTime', 'Saída']];
const TIMING_FIELDS = TIMELINE.map(([field]) => field);
const REQUIRED = { driverId: 'ID do motorista', driverName: 'motorista', plate: 'placa do cavalo', trailerPlate: 'placa da carreta', dock: 'doca' };
const ADMIN_FIELDS = ['carrier', 'client', 'document', 'notes', 'delayReason'];
const STAGES = ['triagemAt', 'dockAt', 'outAt'];
// O que o conferente faz em qualquer registro, mesmo nos lançados pelo administrador: a operação do pátio.
const OPERATION_FIELDS = [...TIMING_FIELDS, 'checklist', 'invoiceNumber', 'sealNumber', 'capacityTons', 'blockReason', 'emptyExitReason'];
// Portaria: o que ela informa na chegada e o que enxerga de cada veículo. O resto nem sai do servidor.
const GATE_INPUT = ['id', 'driverId', 'driverName', 'plate', 'trailerPlate', 'foreignPlate', 'dock', 'capacityTons', 'appointmentId'];
const GATE_VIEW = ['id', 'operationDate', 'status', 'driverId', 'driverName', 'plate', 'trailerPlate', 'foreignPlate', 'dock', 'capacityTons', 'invoiceNumber', 'sealNumber',
  'priority', 'scheduledAt', 'blocks', ...TIMING_FIELDS, 'emptyExitReason', 'stage', 'detention'];
const CLOCK_SKEW = 10 * 60000; // relógio do celular um pouco adiantado não é motivo para recusar

const normDriverId = (raw) => String(raw ?? '').trim().toUpperCase();

function cleanStatus(raw) {
  const value = String(raw ?? '').trim();
  if (!statuses.includes(value)) throw new HttpError(400, `Status inválido. Use: ${statuses.join(', ')}.`);
  return value;
}

function cleanChecklist(input = {}, base = {}) {
  const out = {};
  for (const flag of Object.keys(CHECKS)) out[flag] = Boolean(input[flag] ?? base[flag]);
  out.tipoCarga = cleanText('tipoCarga', input.tipoCarga ?? base.tipoCarga);
  return out;
}

function cleanStages(input = {}, base = {}) {
  return Object.fromEntries(STAGES.map((s) => [s, cleanDateTime(s, input[s]) ?? (input[s] === undefined ? base[s] ?? null : null)]));
}

function validateTimeline(record) {
  let previous = null;
  for (const [field, label] of TIMELINE) {
    if (!record[field]) continue;
    const time = new Date(record[field]).getTime();
    if (time < Date.UTC(2000, 0, 1)) throw new HttpError(400, `${label}: confira o ano e a data digitados.`);
    if (time > Date.now() + CLOCK_SKEW) {
      throw new HttpError(400, `${label}: o horário ainda não aconteceu, confira o ano e a data.${field === 'arrivalTime' ? ' Para veículo que vai chegar, use Agendamentos.' : ''}`);
    }
    // A tela trabalha com minutos, então segundos não contam na comparação.
    const minute = Math.floor(time / 60000);
    if (previous && minute < previous.minute) throw new HttpError(400, `${label} não pode ser antes de ${previous.label.toLowerCase()}. Corrija os horários.`);
    previous = { minute, label };
  }
}

function requireFields(record, fields = Object.keys(REQUIRED)) {
  const missing = fields.filter((f) => !record[f]).map((f) => REQUIRED[f]);
  if (missing.length) throw new HttpError(400, `Preencha: ${missing.join(', ')}.`);
}

/** Normaliza registros gravados por versões anteriores. Roda uma vez, ao abrir o banco. */
function hydrateRecord(r) {
  const status = String(r.status || '').trim();
  return {
    ...r,
    operationDate: normDate(r.operationDate, zoned(r.arrivalTime)?.date || todayIso()),
    status: statuses.includes(status) ? status : STATUS.waiting,
    dock: String(r.dock || r.destination || '').trim(),
    team: String(r.team || '').trim(),
    plate: String(r.plate || '').trim().toUpperCase(),
    trailerPlate: String(r.trailerPlate || '').trim().toUpperCase(),
    foreignPlate: Boolean(r.foreignPlate),
    capacityTons: Number(r.capacityTons) || null,
    driverId: normDriverId(r.driverId),
    driverName: String(r.driverName || '').trim(),
    carrier: String(r.carrier || '').trim(),
    client: String(r.client || '').trim(),
    document: String(r.document || '').trim(),
    notes: String(r.notes || '').trim(),
    delayReason: String(r.delayReason || '').trim(),
    invoiceNumber: String(r.invoiceNumber || '').trim(),
    sealNumber: String(r.sealNumber || '').trim(),
    history: Array.isArray(r.history) ? r.history : [],
    attachments: Array.isArray(r.attachments) ? r.attachments : [],
    blocks: Array.isArray(r.blocks) ? r.blocks : [],
    checklist: { docOk: false, epiOk: false, nfOk: false, lacreOk: false, tipoCarga: '', ...(r.checklist || {}) },
    stageTimes: { triagemAt: null, dockAt: null, outAt: null, ...(r.stageTimes || {}) },
    appointmentId: r.appointmentId || null,
    scheduledAt: r.scheduledAt || null,
    priority: Boolean(r.priority),
    priorityReason: String(r.priorityReason || '').trim(),
    arrivalTime: r.arrivalTime || null,
    calledAt: r.calledAt || null,
    loadingStartedAt: r.loadingStartedAt || null,
    releasedAt: r.releasedAt || null,
    exitTime: r.exitTime || null,
    emptyExitReason: String(r.emptyExitReason || '').trim(),
    createdByRole: Object.hasOwn(ROLES, r.createdByRole) ? r.createdByRole : 'conferente',
  };
}

function pushHistory(record, user, action, changes = []) {
  record.history.unshift({ id: crypto.randomUUID(), at: nowIso(), user: user.username, role: user.role, action, changes });
}

/** Regra do sistema: um ID de motorista corresponde a um único nome. */
function linkedDriverName(records, driverId, exceptId) {
  const id = normDriverId(driverId);
  return (id && records.find((r) => r.id !== exceptId && r.driverId === id && r.driverName)?.driverName) || '';
}

// --- regras do pátio ---------------------------------------------------------

const isReleased = (r) => Boolean(r) && (r.status === STATUS.released || Boolean(r.releasedAt));
const isStarted = (r) => Boolean(r) && (isReleased(r) || r.status === STATUS.loading || Boolean(r.loadingStartedAt));

/**
 * Confere a passagem de uma situação para outra e devolve as visitas anteriores do mesmo veículo
 * que ficaram sem saída registrada. `before` é null em um lançamento novo. Só `next` é alterado.
 */
function applyYardRules(db, before, next, input, user, changes) {
  const { rules } = db.settings;

  // Bloqueio: sempre com motivo para entrar e com o que foi resolvido para sair.
  const wasBlocked = before?.status === STATUS.blocked;
  if (next.status === STATUS.blocked && !wasBlocked) {
    const reason = cleanText('motivo do bloqueio', input.blockReason);
    if (!reason) throw new HttpError(400, 'Informe o motivo do bloqueio.');
    next.blocks = [{ at: nowIso(), by: user.username, reason, endedAt: null, endedBy: '', resolution: '' }, ...next.blocks];
    changes.push({ field: 'blockReason', from: '', to: reason });
    // Chamado que ainda não encostou libera a doca e volta para a fila quando for desbloqueado.
    if (!isStarted(next) && next.calledAt) {
      changes.push({ field: 'calledAt', from: next.calledAt, to: null });
      next.calledAt = null;
    }
  }
  if (wasBlocked && next.status !== STATUS.blocked) {
    const resolution = cleanText('resolução do bloqueio', input.blockResolution);
    if (!resolution) throw new HttpError(400, 'Veículo bloqueado: informe o que foi resolvido para desbloquear.');
    next.blocks = next.blocks.map((b) => (b.endedAt ? b : { ...b, endedAt: nowIso(), endedBy: user.username, resolution }));
    changes.push({ field: 'blockResolution', from: '', to: resolution });
  }

  // Conferência: documentos e EPI antes da carga; nota e lacre antes de liberar.
  if (rules.checklist === 'bloquear') {
    const step = isReleased(next) && !isReleased(before) ? 'release' : isStarted(next) && !isStarted(before) ? 'start' : null;
    const missing = step ? missingFor(step, next) : [];
    if (missing.length) throw new HttpError(409, `${step === 'release' ? 'Para liberar' : 'Para iniciar a carga'}, falta: ${missing.join(', ')}.`, 'CHECKLIST');
  }

  // Saída: só liberado, ou sem carregar e com motivo. Bloqueado não sai.
  if (next.exitTime && (!before?.exitTime || before.status !== next.status)) {
    if (next.status === STATUS.blocked) throw new HttpError(409, before?.exitTime ? 'Este veículo já saiu. Apague o horário de saída antes de bloquear.' : 'Veículo bloqueado não pode sair. Desbloqueie antes.');
    const reason = next.status === STATUS.released ? '' : cleanText('motivo da saída', input.emptyExitReason ?? next.emptyExitReason);
    if (next.status !== STATUS.released && !reason) throw new HttpError(409, 'O veículo ainda não foi liberado. Finalize a carga ou informe o motivo da saída sem carregar.', 'EXIT_REASON');
    if (reason && reason !== next.emptyExitReason) changes.push({ field: 'emptyExitReason', from: next.emptyExitReason, to: reason });
    next.emptyExitReason = reason;
  }
  if (next.exitTime) delete next.exitMissing;
  else next.emptyExitReason = '';

  const atDock = (r) => Boolean(r) && (isStarted(r) || yard.occupiesDock(r));
  if (atDock(next) && !atDock(before) && !next.dock) throw new HttpError(400, 'Informe a doca.');
  if (yard.occupiesDock(next) && !(before && yard.occupiesDock(before) && yard.sameDock(before.dock, next.dock))) yard.assertDockFree(db, next);

  const entering = inYard(next) && (!before || !inYard(before) || before.plate !== next.plate || before.trailerPlate !== next.trailerPlate);
  return entering ? yard.previousVisits(db, next) : [];
}

/** A saída anterior não foi registrada: encerra a visita e deixa isso anotado, sem inventar um horário. */
function closeVisits(visits, user) {
  for (const visit of visits) {
    visit.exitMissing = true;
    visit.updatedAt = nowIso();
    pushHistory(visit, user, 'exit_missing');
  }
}

/** A portaria diz só quem chegou e quando: o veículo entra na fila, no dia em que chegou. */
function gateInput(input) {
  const arrivalTime = cleanDateTime('arrivalTime', input.arrivalTime) || nowIso();
  return { ...Object.fromEntries(GATE_INPUT.map((f) => [f, input[f]])), arrivalTime, operationDate: zoned(arrivalTime).date };
}

function createRecord(db, body, user) {
  const input = isGate(user) ? gateInput(body) : body;
  const now = nowIso();
  const status = input.status === undefined ? STATUS.waiting : cleanStatus(input.status);
  const foreignPlate = Boolean(input.foreignPlate);
  const record = hydrateRecord({
    id: input.id || crypto.randomUUID(),
    operationDate: cleanOperationDate(input.operationDate),
    status,
    createdBy: user.username,
    createdByRole: user.role,
    foreignPlate,
    capacityTons: cleanTons(input.capacityTons),
    arrivalTime: cleanDateTime('arrivalTime', input.arrivalTime) || now,
    calledAt: cleanDateTime('calledAt', input.calledAt) || null,
    loadingStartedAt: cleanDateTime('loadingStartedAt', input.loadingStartedAt) || (status === STATUS.loading ? now : null),
    releasedAt: cleanDateTime('releasedAt', input.releasedAt) || (status === STATUS.released ? now : null),
    exitTime: cleanDateTime('exitTime', input.exitTime) || null,
    checklist: cleanChecklist(input.checklist),
    stageTimes: cleanStages(input.stageTimes),
    createdAt: now,
    updatedAt: now,
  });
  for (const field of ['driverId', 'driverName', 'team', 'sealNumber']) record[field] = cleanText(field, input[field]);
  if (isAdmin(user)) for (const field of ADMIN_FIELDS) record[field] = cleanText(field, input[field]);
  record.driverName = linkedDriverName(db.records, record.driverId) || record.driverName;
  record.dock = yard.resolveDock(db.settings, cleanText('dock', input.dock));
  record.plate = cleanPlate('plate', input.plate, foreignPlate);
  record.trailerPlate = cleanPlate('trailerPlate', input.trailerPlate, foreignPlate);
  record.invoiceNumber = cleanInvoices(input.invoiceNumber);
  // Quem está no portão nem sempre sabe a doca: ela pode ficar para quem chamar o veículo.
  requireFields(record, Object.keys(REQUIRED).filter((f) => f !== 'dock' || !isGate(user)));
  validateTimeline(record);

  const appointment = appointments.matchAppointment(db, record, input.appointmentId);
  if (appointment) {
    record.appointmentId = appointment.id;
    record.scheduledAt = appointment.scheduledAt;
    for (const field of ['dock', 'carrier', 'client', 'notes']) record[field] ||= appointment[field];
  }
  const changes = ['driverId', 'driverName', 'plate', 'trailerPlate', 'dock', 'status'].map((field) => ({ field, to: record[field] }));
  const visits = applyYardRules(db, null, record, input, user, changes);

  // Daqui para baixo nada mais pode falhar: só agora os outros registros são tocados.
  pushHistory(record, user, 'created', changes);
  closeVisits(visits, user);
  if (appointment) Object.assign(appointment, { status: appointments.ARRIVED, recordId: record.id, arrivedAt: record.arrivalTime, updatedAt: now });
  return record;
}

const same = (a, b) => JSON.stringify(a ?? '') === JSON.stringify(b ?? '');

/** A única mudança da portaria é a saída, e só de quem já foi liberado: sair sem carregar é decisão do conferente. */
function assertGateExit(current, input) {
  if (!inYard(current) || Object.keys(input).some((k) => k !== 'exitTime')) throw new HttpError(403, 'A portaria registra só a chegada e a saída. Peça a correção ao conferente.');
  if (!input.exitTime) throw new HttpError(400, 'Informe o horário de saída.');
  if (current.status === STATUS.waiting || current.status === STATUS.loading) {
    throw new HttpError(409, 'O veículo ainda não foi liberado. Só o conferente pode finalizar a carga ou registrar a saída sem carregar.');
  }
}

function assertCanChange(current, input, user) {
  if (isAdmin(user)) return;
  if (current.exitTime) throw new HttpError(403, 'O veículo já saiu e o registro foi encerrado. Só o administrador pode corrigir.');
  if (isGate(user)) return assertGateExit(current, input);
  if (current.createdByRole !== 'admin') return;
  const keys = Object.keys(input);
  const allowed = keys.length && keys.every((k) => OPERATION_FIELDS.includes(k) || (k === 'status' && input.status === STATUS.blocked));
  if (!allowed) throw new HttpError(403, 'Lançamento feito por administrador: o conferente altera só horários, conferência, notas, lacres e bloqueio.');
}

/** Valida tudo antes de alterar: se algo estiver errado, o registro continua como estava. */
function patchRecord(db, current, input, user) {
  const { records } = db;
  assertCanChange(current, input, user);

  const next = { ...current, history: [...current.history] };
  const changes = [];
  const touch = (field, value) => {
    if (value === undefined || same(next[field], value)) return false;
    changes.push({ field, from: next[field], to: value });
    next[field] = value;
    return true;
  };

  if (input.foreignPlate !== undefined) touch('foreignPlate', Boolean(input.foreignPlate));
  const clean = {
    plate: (v) => cleanPlate('plate', v, next.foreignPlate),
    trailerPlate: (v) => cleanPlate('trailerPlate', v, next.foreignPlate),
    dock: (v) => yard.resolveDock(db.settings, cleanText('dock', v)),
    invoiceNumber: cleanInvoices,
    capacityTons: cleanTons,
  };
  const fields = ['driverId', 'plate', 'trailerPlate', 'dock', 'team', 'invoiceNumber', 'sealNumber', 'capacityTons', ...(isAdmin(user) ? ADMIN_FIELDS : [])];
  for (const field of fields) {
    // Valor igual ao gravado não é conferido: dado antigo fora do padrão não trava a edição dos outros campos.
    if (input[field] === undefined || String(input[field] ?? '').trim() === String(current[field] ?? '')) continue;
    if (touch(field, clean[field] ? clean[field](input[field]) : cleanText(field, input[field])) && REQUIRED[field]) requireFields(next, [field]);
  }

  // Nome do motorista acompanha o ID; corrigir o nome vale para todos os registros daquele ID.
  const renames = [];
  const typedName = input.driverName === undefined ? undefined : cleanText('driverName', input.driverName);
  const linkedName = linkedDriverName(records, next.driverId, current.id);
  if (next.driverId !== current.driverId) {
    touch('driverName', linkedName || typedName);
  } else if (typedName !== undefined && typedName !== current.driverName) {
    if (linkedName && !isAdmin(user)) {
      throw new HttpError(409, `O ID ${next.driverId} já está vinculado a ${linkedName}. Só o administrador pode corrigir o nome.`);
    }
    touch('driverName', typedName);
    if (linkedName && typedName) renames.push(...records.filter((r) => r.id !== current.id && r.driverId === next.driverId && r.driverName !== typedName));
  }
  if (changes.some((c) => c.field === 'driverName')) requireFields(next, ['driverName']);

  if (input.operationDate !== undefined) touch('operationDate', cleanOperationDate(input.operationDate));
  if (input.checklist) touch('checklist', cleanChecklist(input.checklist, next.checklist));
  if (isAdmin(user) && input.stageTimes) touch('stageTimes', cleanStages(input.stageTimes, next.stageTimes));
  if (input.priority !== undefined) {
    if (!isAdmin(user)) throw new HttpError(403, 'Só o administrador muda a prioridade da fila.');
    if (touch('priority', Boolean(input.priority))) {
      touch('priorityReason', next.priority ? cleanText('motivo da prioridade', input.priorityReason) : '');
      if (next.priority && !next.priorityReason) throw new HttpError(400, 'Informe o motivo da prioridade.');
    }
  }

  const timing = {};
  for (const field of TIMING_FIELDS) timing[field] = touch(field, cleanDateTime(field, input[field]));
  if (timing.arrivalTime && !next.arrivalTime) throw new HttpError(400, 'Informe o horário de chegada.');

  // Status e horários andam juntos: um nunca contradiz o outro.
  if (input.status !== undefined) {
    const before = next.status;
    if (touch('status', cleanStatus(input.status))) {
      if (next.status === STATUS.loading && !next.loadingStartedAt) timing.loadingStartedAt = touch('loadingStartedAt', nowIso());
      if (next.status === STATUS.released && !next.releasedAt) timing.releasedAt = touch('releasedAt', nowIso());
      if (before === STATUS.released && next.status !== STATUS.blocked && !timing.releasedAt) touch('releasedAt', null);
      if (next.status === STATUS.waiting && !timing.loadingStartedAt) touch('loadingStartedAt', null);
      // Registro antigo ou dado como encerrado que volta a andar passa a contar no pátio de novo.
      if (next.status !== STATUS.released) { delete next.untracked; delete next.exitMissing; }
    }
  } else if (next.status !== STATUS.blocked) {
    if (timing.releasedAt && next.releasedAt) touch('status', STATUS.released);
    else if (timing.releasedAt && next.status === STATUS.released) touch('status', next.loadingStartedAt ? STATUS.loading : STATUS.waiting);
    else if (timing.loadingStartedAt && next.loadingStartedAt && next.status === STATUS.waiting) touch('status', STATUS.loading);
    else if (timing.loadingStartedAt && !next.loadingStartedAt && next.status === STATUS.loading) touch('status', STATUS.waiting);
  }
  if (Object.values(timing).some(Boolean)) validateTimeline(next);
  const visits = applyYardRules(db, current, next, input, user, changes);

  if (changes.length) {
    next.updatedAt = nowIso();
    pushHistory(next, user, 'updated', changes);
  }
  closeVisits(visits, user);
  for (const other of renames) {
    const from = other.driverName;
    other.driverName = next.driverName;
    other.updatedAt = nowIso();
    pushHistory(other, user, 'updated', [{ field: 'driverName', from, to: next.driverName }]);
  }
  return next;
}

/** O que cada perfil pode ver. O histórico fica fora da listagem (tem rota própria) para não pesar no celular. */
function viewRecord(record, user, db) {
  const { history, ...view } = record;
  const detention = yard.detention(record, db.settings);
  const common = { ...view, stage: stageOf(record), detention };
  if (isAdmin(user)) return { ...common, lockedForConferente: false, closedForConferente: false };
  for (const field of ADMIN_FIELDS) delete common[field];
  if (detention) common.detention = { ...detention, value: undefined }; // valor em dinheiro é assunto do administrador
  if (isGate(user)) return Object.fromEntries(GATE_VIEW.map((f) => [f, common[f]]));
  return { ...common, lockedForConferente: record.createdByRole === 'admin', closedForConferente: Boolean(record.exitTime) };
}

function viewHistory(record, user) {
  if (isAdmin(user)) return record.history;
  return record.history.map((h) => ({ ...h, changes: (h.changes || []).filter((c) => !ADMIN_FIELDS.includes(c.field)) }));
}

module.exports = { isAdmin, isGate, normDriverId, cleanText, hydrateRecord, createRecord, patchRecord, pushHistory, viewRecord, viewHistory };
