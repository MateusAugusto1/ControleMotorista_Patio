const yard = require('./yard');
const { situationOf } = require('./appointments');
const { zoned, minutesBetween } = require('./dates');
const { STATUS, LEGAL_LIMIT_MIN, stageOf, inYard, detentionOf } = require('../public/rules');

const LEGAL_WARNING_MIN = 60; // avisa uma hora antes das 5 horas, enquanto ainda dá para evitar

const average = (list) => (list.length ? Math.round(list.reduce((a, b) => a + b, 0) / list.length) : 0);
const ranking = (counts, key) => Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([name, qty]) => ({ [key]: name, qty }));

function turnOf(iso) {
  const hour = zoned(iso)?.hour;
  if (hour === undefined) return null;
  if (hour >= 6 && hour < 14) return 'Manhã';
  return hour >= 14 && hour < 22 ? 'Tarde' : 'Noite';
}

const queueMinutes = (r) => (r.arrivalTime && r.loadingStartedAt ? minutesBetween(r.arrivalTime, r.loadingStartedAt) : null);
const loadMinutes = (r) => (r.loadingStartedAt && r.releasedAt ? minutesBetween(r.loadingStartedAt, r.releasedAt) : null);
const stayMinutes = (r) => (r.arrivalTime && r.exitTime ? minutesBetween(r.arrivalTime, r.exitTime) : null);

/** Valor que 90% dos veículos não ultrapassam: mostra os casos ruins que a média esconde. */
function percentile90(list) {
  if (!list.length) return 0;
  return [...list].sort((a, b) => a - b)[Math.ceil(list.length * 0.9) - 1];
}

/** Permanência, prazo legal de 5 horas e cumprimento da agenda no dia. */
function calcIndicators(db, records, scheduled) {
  const stays = records.map(stayMinutes).filter((m) => m !== null);
  const over = records.map((r) => yard.detention(r, db.settings)).filter((d) => d?.excessMin);
  const situations = scheduled.map((a) => situationOf(a, db));
  const count = (name) => situations.filter((s) => s === name).length;
  const [onTime, late, missed] = [count('Chegou no horário'), count('Chegou atrasado'), count('Não compareceu')];
  return {
    stay: { count: stays.length, avgMin: average(stays), p90Min: percentile90(stays) },
    detention: { count: over.length, hours: over.reduce((sum, d) => sum + d.hours, 0), value: Math.round(over.reduce((sum, d) => sum + (d.value || 0), 0) * 100) / 100, withoutValue: over.filter((d) => d.value === null).length },
    appointments: { total: scheduled.length, onTime, late, missed, canceled: count('Cancelado'), punctuality: onTime + late + missed ? Math.round((onTime / (onTime + late + missed)) * 100) : null },
    exitMissing: records.filter((r) => r.exitMissing).length,
    emptyExits: records.filter((r) => r.emptyExitReason).length,
  };
}

function calcReports(records) {
  const byTurn = { Manhã: 0, Tarde: 0, Noite: 0 };
  const byCarrier = {};
  const delayReasons = {};
  const byDockShift = {};
  for (const r of records) {
    const turn = turnOf(r.arrivalTime);
    if (turn) byTurn[turn] += 1;
    byCarrier[r.carrier || 'Não informado'] = (byCarrier[r.carrier || 'Não informado'] || 0) + 1;
    if (r.delayReason) delayReasons[r.delayReason] = (delayReasons[r.delayReason] || 0) + 1;
    const key = `${r.dock || 'Sem doca'} · ${turn || 'Sem turno'}`;
    byDockShift[key] ||= { key, atendimentos: 0, tempos: [] };
    byDockShift[key].atendimentos += 1;
    // Média só de quem tem início e fim; caminhão ainda carregando não puxa a média para baixo.
    if (loadMinutes(r) !== null) byDockShift[key].tempos.push(loadMinutes(r));
  }
  return {
    byTurn,
    byCarrier: ranking(byCarrier, 'name'),
    avgQueueToLoadMin: average(records.map(queueMinutes).filter((m) => m !== null)),
    avgLoadDurationMin: average(records.map(loadMinutes).filter((m) => m !== null)),
    productivity: Object.values(byDockShift)
      .map((d) => ({ key: d.key, atendimentos: d.atendimentos, tempoMedioMin: average(d.tempos) }))
      .sort((a, b) => b.atendimentos - a.atendimentos),
    topDelay: ranking(delayReasons, 'reason').slice(0, 5),
  };
}

function calcBottlenecks(records, sla) {
  const stages = { portaria: 0, fila: 0, docas: 0, conferencia: 0 };
  for (const r of records) {
    if (queueMinutes(r) > sla.queueMin) stages.fila += 1;
    if (loadMinutes(r) > sla.dockMin) stages.docas += 1;
    if (!r.checklist.docOk || !r.checklist.nfOk) stages.portaria += 1;
    if (r.delayReason.toLowerCase().includes('confer')) stages.conferencia += 1;
  }
  return ranking(stages, 'name');
}

/** Só alerta o que ainda está acontecendo: fila termina quando a carga começa, doca quando finaliza. */
function calcAlerts(records, settings) {
  const { sla } = settings;
  const now = Date.now();
  const items = [];
  for (const r of records.filter(inYard)) {
    const stage = stageOf(r);
    const add = (type, since, limitMin, text) => {
      const waitingMin = minutesBetween(since, now);
      if (since && waitingMin >= limitMin) items.push({ type, recordId: r.id, driverName: r.driverName, plate: r.plate, dock: r.dock, waitingMin, limitMin, message: `${r.driverName} (${r.plate}): ${waitingMin} min ${text}` });
    };
    if (stage === 'fila' || stage === 'chamado') add('fila', r.arrivalTime, sla.queueMin, 'na fila');
    if (stage === 'carga') add('doca', r.loadingStartedAt, yard.dockMinutes(settings, r.dock), 'em carregamento');
    if (stage === 'saida') add('saida', r.releasedAt, sla.exitMin, 'liberado, sem registrar a saída');
    if (stage === 'bloqueado') add('bloqueio', r.blocks[0]?.at, 0, `bloqueado: ${r.blocks[0]?.reason}`);
    const time = detentionOf(r, now);
    if (time?.running && time.minutes >= LEGAL_LIMIT_MIN - LEGAL_WARNING_MIN) {
      add('estadia', r.arrivalTime, 0, time.excessMin ? 'desde a chegada, acima do limite legal de 5 h' : 'desde a chegada, perto do limite legal de 5 h');
      items.at(-1).limitMin = LEGAL_LIMIT_MIN;
    } else if (stage !== 'saida') {
      add('patio', r.arrivalTime, sla.yardMin, 'no pátio');
    }
  }
  return items.sort((a, b) => Number(b.type === 'estadia') - Number(a.type === 'estadia') || b.waitingMin - a.waitingMin);
}

function calcDockBoard(records) {
  const map = {};
  for (const r of records) {
    const dock = r.dock || 'Sem doca';
    map[dock] ||= { dock, total: 0, semMovimento: 0, fila: 0, equipes: {} };
    map[dock].total += 1;
    if (r.status === STATUS.waiting) map[dock].fila += 1;
    if (!r.loadingStartedAt) map[dock].semMovimento += 1;
    map[dock].equipes[r.team || 'Sem equipe'] = (map[dock].equipes[r.team || 'Sem equipe'] || 0) + 1;
  }
  return Object.values(map)
    .map((d) => ({ ...d, equipes: ranking(d.equipes, 'name') }))
    .sort((a, b) => a.dock.localeCompare(b.dock, 'pt-BR', { numeric: true }));
}

function groupPerformance(records, keyOf, name) {
  const map = {};
  for (const r of records) {
    const key = keyOf(r);
    map[key] ||= { [name]: key, total: 0, released: 0 };
    map[key].total += 1;
    if (r.status === STATUS.released) map[key].released += 1;
  }
  return Object.values(map)
    .map((m) => ({ ...m, pending: m.total - m.released, rendimento: Math.round((m.released / m.total) * 100) }))
    .sort((a, b) => a[name].localeCompare(b[name]));
}

function calcPerformance(records, wantedMonth) {
  const months = groupPerformance(records, (r) => r.operationDate.slice(0, 7), 'month');
  const month = months.some((m) => m.month === wantedMonth) ? wantedMonth : months.at(-1)?.month || '';
  return { months, month, days: groupPerformance(records.filter((r) => month && r.operationDate.startsWith(month)), (r) => r.operationDate, 'day') };
}

module.exports = { calcReports, calcIndicators, calcBottlenecks, calcAlerts, calcDockBoard, calcPerformance, loadMinutes, stayMinutes };
