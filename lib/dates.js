// Datas sempre no fuso da operação, mesmo que o servidor rode em UTC (comum em hospedagem).
const APP_TZ = process.env.APP_TZ || 'America/Sao_Paulo';

const formatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: APP_TZ,
  hourCycle: 'h23',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
});

function nowIso() { return new Date().toISOString(); }

/** Converte um instante em { date: 'YYYY-MM-DD', time: 'HH:MM', hour } no fuso da operação. */
function zoned(value) {
  const d = new Date(value);
  if (!value || Number.isNaN(d.getTime())) return null;
  const p = Object.fromEntries(formatter.formatToParts(d).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}`, hour: Number(p.hour) };
}

function todayIso() { return zoned(Date.now()).date; }

function addDays(isoDate, days) {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Aceita só datas que existem no calendário (recusa 2026-02-31, por exemplo). */
function isValidDate(value) {
  const v = String(value || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

function normDate(raw, fallback = todayIso()) {
  const v = String(raw || '').slice(0, 10);
  return isValidDate(v) ? v : fallback;
}

function minutesBetween(from, to) {
  return Math.max(0, Math.round((new Date(to) - new Date(from)) / 60000));
}

module.exports = { APP_TZ, nowIso, zoned, todayIso, addDays, isValidDate, normDate, minutesBetween };
