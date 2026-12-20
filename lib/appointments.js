const { HttpError } = require('./errors');
const { nowIso, zoned } = require('./dates');
const { plateKey } = require('../public/rules');
const { cleanText, cleanPlate, cleanDateTime, isAdmin } = require('./fields');
const yard = require('./yard');

const OPEN = 'Agendado';
const ARRIVED = 'Compareceu';
const CANCELED = 'Cancelado';
const MAX_LATE = 24 * 60 * 60 * 1000; // depois disso o agendamento não vale mais; entra como encaixe ou reagenda

const brTime = (iso) => { const z = zoned(iso); return `${z.date.split('-').reverse().slice(0, 2).join('/')} ${z.time}`; };
const isOpen = (a) => a.status === OPEN;

/** Situação mostrada na tela. "Atrasado" e "Não compareceu" dependem só do relógio, então não são gravados. */
function situationOf(a, db) {
  const { toleranceMin, noShowMin } = db.settings.rules;
  if (a.status === CANCELED) return CANCELED;
  if (a.status === ARRIVED) {
    const arrival = db.records.find((r) => r.id === a.recordId)?.arrivalTime || a.arrivedAt;
    return yard.isOnTime(arrival, a.scheduledAt, toleranceMin) ? 'Chegou no horário' : 'Chegou atrasado';
  }
  const late = Date.now() - new Date(a.scheduledAt).getTime();
  if (late > noShowMin * 60000) return 'Não compareceu';
  return late > toleranceMin * 60000 ? 'Atrasado' : OPEN;
}

/** O horário precisa caber na doca escolhida e, com docas cadastradas, no total delas. */
function assertSlot(db, candidate) {
  const { settings } = db;
  const at = new Date(candidate.scheduledAt).getTime();
  const span = yard.dockMinutes(settings, candidate.dock) * 60000;
  const around = db.appointments.filter((a) => a.id !== candidate.id && isOpen(a) && situationOf(a, db) !== 'Não compareceu' && Math.abs(new Date(a.scheduledAt).getTime() - at) < span);

  const twin = around.find((a) => plateKey(a.plate) === plateKey(candidate.plate));
  if (twin) throw new HttpError(409, `${twin.plate} já tem agendamento em ${brTime(twin.scheduledAt)}.`);
  if (candidate.dock) {
    const there = around.filter((a) => a.dock && yard.sameDock(a.dock, candidate.dock));
    if (there.length >= (yard.findDock(settings, candidate.dock)?.capacity || 1)) {
      throw new HttpError(409, `Doca ${candidate.dock} já reservada para ${there[0].plate} em ${brTime(there[0].scheduledAt)}. Cada carga reserva ${span / 60000} min.`);
    }
  }
  const spots = settings.docks.filter((d) => !d.blocked).reduce((sum, d) => sum + (d.capacity || 1), 0);
  if (spots && around.length >= spots) throw new HttpError(409, `Sem vaga nesse horário: ${around.length} agendamento(s) para ${spots} vaga(s) de doca.`);
}

function cleanSchedule(raw) {
  const value = cleanDateTime('horário agendado', raw);
  if (!value) throw new HttpError(400, 'Informe a data e a hora do agendamento.');
  const ahead = new Date(value).getTime() - Date.now();
  if (ahead < 0) throw new HttpError(400, 'O agendamento precisa ser para um horário futuro.');
  if (ahead > 366 * 86400000) throw new HttpError(400, 'Confira o ano do agendamento.');
  return value;
}

function createAppointment(db, id, input, user) {
  const foreignPlate = Boolean(input.foreignPlate);
  const appointment = {
    id,
    scheduledAt: cleanSchedule(input.scheduledAt),
    foreignPlate,
    plate: cleanPlate('plate', input.plate, foreignPlate),
    trailerPlate: cleanPlate('trailerPlate', input.trailerPlate, foreignPlate),
    dock: yard.resolveDock(db.settings, cleanText('dock', input.dock)),
    status: OPEN,
    cancelReason: '',
    recordId: null,
    arrivedAt: null,
    reschedules: [],
    createdAt: nowIso(),
    createdBy: user.username,
    updatedAt: nowIso(),
  };
  for (const field of ['driverId', 'driverName', 'carrier', 'client', 'notes']) appointment[field] = cleanText(field, input[field]);
  if (!appointment.plate) throw new HttpError(400, 'Informe a placa do cavalo.');
  assertSlot(db, appointment);
  return appointment;
}

/** Só duas mudanças são possíveis, e as duas pedem motivo: reagendar ou cancelar. */
function changeAppointment(db, current, input, user) {
  if (!isOpen(current)) throw new HttpError(409, current.status === ARRIVED ? 'O veículo já chegou; altere o registro dele.' : 'Agendamento cancelado. Crie outro.');
  const reason = cleanText('motivo', input.reason);
  if (!reason) throw new HttpError(400, 'Informe o motivo.');
  if (input.status === CANCELED) return { ...current, status: CANCELED, cancelReason: reason, canceledBy: user.username, updatedAt: nowIso() };
  const next = { ...current, scheduledAt: cleanSchedule(input.scheduledAt), updatedAt: nowIso() };
  next.reschedules = [{ at: nowIso(), by: user.username, from: current.scheduledAt, to: next.scheduledAt, reason }, ...current.reschedules];
  assertSlot(db, next);
  return next;
}

/** Liga a chegada ao agendamento: o escolhido na tela ou o mais próximo da mesma placa. */
function matchAppointment(db, record, wantedId) {
  const distance = (a) => Math.abs(new Date(a.scheduledAt) - new Date(record.arrivalTime));
  if (wantedId) {
    const wanted = db.appointments.find((a) => a.id === wantedId);
    if (!wanted || !isOpen(wanted)) throw new HttpError(409, 'Esse agendamento já foi usado ou cancelado. Atualize a tela.');
    if (distance(wanted) > MAX_LATE) throw new HttpError(409, 'Agendamento com mais de 24 horas de diferença. Reagende ou lance sem vínculo.');
    return wanted;
  }
  return db.appointments
    .filter((a) => isOpen(a) && plateKey(a.plate) === plateKey(record.plate) && distance(a) <= MAX_LATE)
    .sort((a, b) => distance(a) - distance(b))[0] || null;
}

const onDate = (db, date) => db.appointments.filter((a) => zoned(a.scheduledAt)?.date === date).sort((a, b) => a.scheduledAt.localeCompare(b.scheduledAt));

function viewAppointment(a, db, user) {
  const view = { ...a, situation: situationOf(a, db) };
  if (!isAdmin(user)) for (const field of ['carrier', 'client', 'notes']) delete view[field];
  return view;
}

module.exports = { OPEN, ARRIVED, CANCELED, situationOf, createAppointment, changeAppointment, matchAppointment, onDate, viewAppointment };
