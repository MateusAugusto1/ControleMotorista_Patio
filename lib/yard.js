const { HttpError } = require('./errors');
const { zoned } = require('./dates');
const { STATUS, plateKey, stageOf, inYard, detentionOf } = require('../public/rules');

// --- docas ------------------------------------------------------------------

/** "Doca 5", "doca 5" e "5" são a mesma doca. */
const dockKey = (name) => String(name || '').trim().toLowerCase().replace(/^doca\s*/, '');
const sameDock = (a, b) => dockKey(a) === dockKey(b);
const findDock = (settings, name) => settings.docks.find((d) => sameDock(d.name, name));
const dockMinutes = (settings, name) => findDock(settings, name)?.maxDockMinutes || settings.sla.dockMin;

/** Sem docas cadastradas, qualquer nome vale; com cadastro, só as da lista. */
function resolveDock(settings, name) {
  if (!name || !settings.docks.length) return name;
  const dock = findDock(settings, name);
  if (!dock) throw new HttpError(400, `Doca "${name}" não está cadastrada. Use: ${settings.docks.map((d) => d.name).join(', ')}.`);
  return dock.name;
}

/** Ocupa a doca quem foi chamado para ela ou está carregando, mesmo que bloqueado no meio da carga. */
const occupiesDock = (r) => inYard(r) && r.status !== STATUS.released && !r.releasedAt && Boolean(r.status === STATUS.loading || r.loadingStartedAt || r.calledAt);

function assertDockFree(db, record) {
  const dock = findDock(db.settings, record.dock);
  if (dock?.blocked) throw new HttpError(409, `Doca ${dock.name} interditada${dock.blockedReason ? `: ${dock.blockedReason}` : ''}. Escolha outra.`);
  const there = db.records.filter((r) => r.id !== record.id && occupiesDock(r) && sameDock(r.dock, record.dock));
  if (there.length >= (dock?.capacity || 1)) {
    throw new HttpError(409, `Doca ${record.dock} ocupada por ${there.map((r) => `${r.plate} (${r.driverName})`).join(', ')}. Finalize essa carga, devolva o veículo à fila ou escolha outra doca.`);
  }
}

// --- entrada em duplicidade --------------------------------------------------

/**
 * Um veículo não entra duas vezes sem sair. Se a passagem anterior já estava liberada, a saída só deixou
 * de ser registrada: devolve esses registros para serem encerrados sem inventar um horário.
 */
function previousVisits(db, record) {
  const keys = (r) => [plateKey(r.plate), plateKey(r.trailerPlate)].filter(Boolean);
  const mine = keys(record);
  const open = db.records.filter((r) => r.id !== record.id && inYard(r) && keys(r).some((k) => mine.includes(k)));
  const inside = open.find((r) => stageOf(r) !== 'saida');
  if (inside) {
    const z = zoned(inside.arrivalTime);
    throw new HttpError(409, `${inside.plate}/${inside.trailerPlate} já está no pátio${z ? ` desde ${z.date.split('-').reverse().join('/')} ${z.time}` : ''} (${inside.status}, ${inside.driverName}). Registre a saída antes de lançar de novo.`);
  }
  return open;
}

// --- fila -------------------------------------------------------------------

const isOnTime = (arrival, scheduledAt, toleranceMin) => new Date(arrival) - new Date(scheduledAt) <= toleranceMin * 60000;

/** Quem tem hora marcada e cumpriu não perde a vez por chegar dentro da tolerância; atrasado entra pela ordem de chegada. */
function queueTime(r, rules) {
  if (r.scheduledAt && isOnTime(r.arrivalTime, r.scheduledAt, rules.toleranceMin) && r.scheduledAt < r.arrivalTime) return r.scheduledAt;
  return r.arrivalTime || r.createdAt || '';
}

const sortQueue = (list, rules) => [...list].sort((a, b) => Number(Boolean(b.priority)) - Number(Boolean(a.priority)) || queueTime(a, rules).localeCompare(queueTime(b, rules)));

// --- estadia ----------------------------------------------------------------

/** Valor vigente na data da chegada: reajustar em abril não muda o que já foi calculado. */
function rateOn(settings, date) {
  return settings.detention.rates.filter((r) => r.since <= date).sort((a, b) => a.since.localeCompare(b.since)).at(-1)?.value ?? null;
}

/** Capacidade total do veículo (e não o peso da carga) x horas excedentes x valor por tonelada/hora. */
function detention(record, settings) {
  const time = detentionOf(record);
  if (!time) return null;
  const rate = rateOn(settings, zoned(record.arrivalTime).date);
  const value = time.hours && record.capacityTons && rate ? Math.round(time.hours * record.capacityTons * rate * 100) / 100 : null;
  return { ...time, value };
}

// --- painel -----------------------------------------------------------------

/** Tudo que está no pátio agora, de qualquer dia, na ordem de atendimento. */
function board(db, view) {
  const { settings } = db;
  const inside = sortQueue(db.records.filter(inYard), settings.rules);
  const names = new Map(settings.docks.map((d) => [dockKey(d.name), d]));
  for (const r of inside) if (r.dock && occupiesDock(r) && !names.has(dockKey(r.dock))) names.set(dockKey(r.dock), { name: r.dock });
  const docks = [...names.values()].map((d) => {
    const there = inside.filter((r) => occupiesDock(r) && sameDock(r.dock, d.name));
    const capacity = d.capacity || 1;
    const state = d.blocked ? 'interditada' : there.length >= capacity ? 'ocupada' : 'livre';
    return { name: d.name, capacity, state, reason: d.blocked ? d.blockedReason || '' : '', vehicles: there.map((r) => ({ id: r.id, plate: r.plate, driverName: r.driverName, stage: stageOf(r) })) };
  }).sort((a, b) => a.name.localeCompare(b.name, 'pt-BR', { numeric: true }));
  return { vehicles: inside.map(view), docks };
}

module.exports = { dockKey, sameDock, findDock, dockMinutes, resolveDock, occupiesDock, assertDockFree, previousVisits, isOnTime, sortQueue, rateOn, detention, board };
