const { HttpError } = require('./errors');
const { isValidDate } = require('./dates');
const Rules = require('../public/rules');

const LIMITS = { notes: 2000, invoiceNumber: 2000, sealNumber: 1000, team: 400 };
const PLATE_LABELS = { plate: 'Placa do cavalo', trailerPlate: 'Placa da carreta' };

const isAdmin = (user) => user?.role === 'admin';
const isGate = (user) => user?.role === 'portaria';
const isViewer = (user) => user?.role === 'consulta';

function cleanRole(raw = 'conferente') {
  if (!Object.hasOwn(Rules.ROLES, raw)) throw new HttpError(400, `Perfil inválido. Use: ${Object.keys(Rules.ROLES).join(', ')}.`);
  return raw;
}

function cleanText(field, raw) {
  const value = String(raw ?? '').trim();
  const max = LIMITS[field] || 160;
  if (value.length > max) throw new HttpError(400, `Texto longo demais em "${field}" (máximo ${max} caracteres).`);
  return field === 'driverId' ? value.toUpperCase() : value;
}

function cleanPlate(field, raw, foreign) {
  const error = Rules.plateError(raw, PLATE_LABELS[field], foreign);
  if (error) throw new HttpError(400, error);
  return Rules.compact(raw);
}

function cleanInvoices(raw) {
  const value = Rules.joinKeys(cleanText('invoiceNumber', raw));
  const error = Rules.invoiceError(value);
  if (error) throw new HttpError(400, error);
  return value;
}

/** Capacidade total do veículo em toneladas; aceita vírgula. Vazio = não informada. */
function cleanTons(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const value = Number(String(raw).replace(',', '.'));
  if (!Number.isFinite(value) || value <= 0 || value > 200) throw new HttpError(400, 'Capacidade do veículo: informe em toneladas, de 0,1 a 200.');
  return Math.round(value * 1000) / 1000;
}

/** undefined = não enviado; null ou '' = limpar; texto inválido = erro. */
function cleanDateTime(field, raw) {
  if (raw === undefined) return undefined;
  if (raw === null || raw === '') return null;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) throw new HttpError(400, `Horário inválido em "${field}".`);
  return parsed.toISOString();
}

function cleanOperationDate(raw) {
  const value = String(raw || '').slice(0, 10);
  if (!isValidDate(value)) throw new HttpError(400, 'Informe uma data válida no formato AAAA-MM-DD.');
  return value;
}

module.exports = { isAdmin, isGate, isViewer, cleanRole, cleanText, cleanPlate, cleanInvoices, cleanTons, cleanDateTime, cleanOperationDate };
