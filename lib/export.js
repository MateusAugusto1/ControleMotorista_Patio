const zlib = require('zlib');
const { APP_TZ, zoned } = require('./dates');
const { loadMinutes, stayMinutes } = require('./reports');
const { STAGES, stageOf } = require('../public/rules');

const brDate = (iso) => (iso ? iso.split('-').reverse().join('/') : '');
const brDateTime = (iso) => { const z = zoned(iso); return z ? `${brDate(z.date)} ${z.time}` : ''; };

// type define o formato no Excel; admin = coluna que o conferente não recebe; pdf = largura no PDF.
const COLUMNS = [
  { label: 'Data', type: 'date', get: (r) => r.operationDate, width: 12, pdf: 56 },
  { label: 'ID Motorista', get: (r) => r.driverId, width: 14, pdf: 58 },
  { label: 'Motorista', get: (r) => r.driverName, width: 28, pdf: 124 },
  { label: 'Placa Cavalo', get: (r) => r.plate, width: 13, pdf: 54 },
  { label: 'Placa Carreta', get: (r) => r.trailerPlate, width: 13, pdf: 62 },
  { label: 'Doca', get: (r) => r.dock, width: 10, pdf: 42 },
  { label: 'Equipe', get: (r) => r.team, width: 30 },
  { label: 'Status', get: (r) => r.status, width: 16, pdf: 78 },
  { label: 'Transportadora', get: (r) => r.carrier, width: 22, admin: true },
  { label: 'Cliente', get: (r) => r.client, width: 22, admin: true },
  { label: 'Documento', get: (r) => r.document, width: 18, admin: true },
  { label: 'Notas fiscais', get: (r) => r.invoiceNumber, width: 20 },
  { label: 'Lacres', get: (r) => r.sealNumber, width: 18 },
  { label: 'Capacidade (t)', type: 'number', get: (r) => r.capacityTons, width: 14 },
  { label: 'Agendado para', type: 'datetime', get: (r) => r.scheduledAt, width: 17 },
  { label: 'Chegada', type: 'datetime', get: (r) => r.arrivalTime, width: 17, pdf: 74 },
  { label: 'Início Carga', type: 'datetime', get: (r) => r.loadingStartedAt, width: 17, pdf: 74 },
  { label: 'Finalização', type: 'datetime', get: (r) => r.releasedAt, width: 17, pdf: 74 },
  { label: 'Saída', type: 'datetime', get: (r) => r.exitTime, width: 17, pdf: 74 },
  { label: 'Carga (min)', type: 'number', get: loadMinutes, width: 12 },
  { label: 'Permanência (min)', type: 'number', get: stayMinutes, width: 17 },
  { label: 'Acima de 5 h (horas)', type: 'number', get: (r) => r.detention?.hours || null, width: 19 },
  { label: 'Estadia estimada (R$)', type: 'number', get: (r) => r.detention?.value, width: 20, admin: true },
  { label: 'Saída sem carregar', get: (r) => r.emptyExitReason, width: 24 },
  { label: 'Situação', get: (r) => STAGES[stageOf(r)] || (r.exitMissing ? 'Saída não registrada' : ''), width: 22 },
];

const columnsFor = (admin) => COLUMNS.filter((c) => admin || !c.admin);

function asText(column, record) {
  const value = column.get(record);
  if (column.type === 'date') return brDate(value);
  if (column.type === 'datetime') return brDateTime(value);
  if (column.type === 'number') return String(value ?? '').replace('.', ','); // no Excel em português, "30.5" viraria data
  return String(value ?? '');
}

/** CSV para Excel em português: BOM para os acentos, ";" como separador e proteção contra fórmulas. */
function buildCsv(records, admin) {
  const cell = (text) => `"${(/^[=+\-@\t\r]/.test(text) ? `'${text}` : text).replace(/"/g, '""')}"`;
  const columns = columnsFor(admin);
  const lines = [columns.map((c) => cell(c.label)), ...records.map((r) => columns.map((c) => cell(asText(c, r))))];
  return `\uFEFF${lines.map((l) => l.join(';')).join('\r\n')}\r\n`;
}

// --- XLSX -----------------------------------------------------------------

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** ZIP mínimo (deflate), suficiente para o contêiner de um .xlsx. */
function zip(files) {
  const parts = [];
  const central = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content, 'utf8');
    const packed = zlib.deflateRawSync(data);
    const nameBuf = Buffer.from(name);
    const meta = Buffer.alloc(26);
    meta.writeUInt16LE(20, 0); // versão
    meta.writeUInt16LE(0x0800, 2); // nomes em UTF-8
    meta.writeUInt16LE(8, 4); // deflate
    meta.writeUInt16LE(0x21, 8); // 01/01/1980
    meta.writeUInt32LE(crc32(data), 10);
    meta.writeUInt32LE(packed.length, 14);
    meta.writeUInt32LE(data.length, 18);
    meta.writeUInt16LE(nameBuf.length, 22);
    const local = Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), meta, nameBuf, packed]);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(offset, 10);
    central.push(Buffer.concat([Buffer.from('PK\x01\x02\x14\x00', 'latin1'), meta, tail, nameBuf]));
    parts.push(local);
    offset += local.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06', 0, 'latin1');
  end.writeUInt16LE(central.length, 8);
  end.writeUInt16LE(central.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, directory, end]);
}

// Caracteres de controle são inválidos em XML e fariam o Excel recusar o arquivo.
const xml = (text) => String(text)
  // eslint-disable-next-line no-control-regex
  .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '')
  .replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function columnName(index) {
  let n = index + 1;
  let name = '';
  while (n > 0) { name = String.fromCharCode(65 + ((n - 1) % 26)) + name; n = Math.floor((n - 1) / 26); }
  return name;
}

/** Número de série do Excel: dias desde 30/12/1899. */
function excelSerial(type, iso) {
  const z = type === 'date' ? { date: iso, time: '00:00' } : zoned(iso);
  return Date.parse(`${z.date}T${z.time}:00Z`) / 86400000 + 25569;
}

function buildXlsx(records, admin) {
  const columns = columnsFor(admin);
  const textCell = (ref, text, style = 0) => `<c r="${ref}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${xml(text)}</t></is></c>`;
  const header = columns.map((c, i) => textCell(`${columnName(i)}1`, c.label, 1)).join('');
  const rows = records.map((r, n) => columns.map((c, i) => {
    const ref = `${columnName(i)}${n + 2}`;
    const value = c.get(r);
    if (value === null || value === undefined || value === '') return '';
    if (c.type === 'number') return `<c r="${ref}"><v>${value}</v></c>`;
    if (c.type) return `<c r="${ref}" s="${c.type === 'date' ? 2 : 3}"><v>${excelSerial(c.type, value)}</v></c>`;
    return textCell(ref, value);
  }).join(''));
  const range = `A1:${columnName(columns.length - 1)}${records.length + 1}`;
  const ns = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const pkg = 'http://schemas.openxmlformats.org/package/2006';
  const type = 'application/vnd.openxmlformats-officedocument.spreadsheetml';
  const head = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
  return zip({
    '[Content_Types].xml': `${head}<Types xmlns="${pkg}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${type}.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="${type}.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="${type}.styles+xml"/></Types>`,
    '_rels/.rels': `${head}<Relationships xmlns="${pkg}/relationships"><Relationship Id="rId1" Type="${rel}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/workbook.xml': `${head}<workbook xmlns="${ns}" xmlns:r="${rel}"><sheets><sheet name="Registros" sheetId="1" r:id="rId1"/></sheets><definedNames><definedName name="_xlnm._FilterDatabase" localSheetId="0" hidden="1">Registros!$A$1:$${columnName(columns.length - 1)}$${records.length + 1}</definedName></definedNames></workbook>`,
    'xl/_rels/workbook.xml.rels': `${head}<Relationships xmlns="${pkg}/relationships"><Relationship Id="rId1" Type="${rel}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${rel}/styles" Target="styles.xml"/></Relationships>`,
    'xl/styles.xml': `${head}<styleSheet xmlns="${ns}"><numFmts count="2"><numFmt numFmtId="164" formatCode="dd/mm/yyyy"/><numFmt numFmtId="165" formatCode="dd/mm/yyyy\\ hh:mm"/></numFmts><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFB50918"/></patternFill></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="4"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/><xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`,
    'xl/worksheets/sheet1.xml': `${head}<worksheet xmlns="${ns}"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>${columns.map((c, i) => `<col min="${i + 1}" max="${i + 1}" width="${c.width}" customWidth="1"/>`).join('')}</cols><sheetData><row r="1">${header}</row>${rows.map((cells, n) => `<row r="${n + 2}">${cells}</row>`).join('')}</sheetData><autoFilter ref="${range}"/></worksheet>`,
  });
}

// --- PDF ------------------------------------------------------------------

// Larguras da Helvetica (espaço até "~"), em milésimos do tamanho da fonte.
const WIDTHS = [278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584];

function textWidth(text, size) {
  let total = 0;
  for (const ch of text.normalize('NFD').replace(/[\u0300-\u036f]/g, '')) total += WIDTHS[ch.charCodeAt(0) - 32] || 556;
  return (total * size) / 1000;
}

function fit(text, size, max) {
  if (textWidth(text, size) <= max) return text;
  let cut = text;
  while (cut && textWidth(`${cut}...`, size) > max) cut = cut.slice(0, -1);
  return `${cut}...`;
}

// WinAnsi coincide com Latin-1 em todos os acentos do português.
const pdfText = (text) => `(${text.normalize('NFC').replace(/[–—]/g, '-').replace(/[^\x20-\x7e\xa0-\xff]/g, '?').replace(/[()\\]/g, '\\$&')})`;

const INK = '0.23 0.07 0.08';
const textOp = (pageH, text, x, top, size, bold = false, color = INK) => `BT ${color} rg /${bold ? 'F2' : 'F1'} ${size} Tf ${x} ${pageH - top} Td ${pdfText(text)} Tj ET`;

/** Monta o arquivo a partir das instruções de desenho de cada página. */
function assemblePdf(pages, pageW, pageH, margin) {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${pages.map((_, i) => `${5 + i * 2} 0 R`).join(' ')}] /Count ${pages.length} >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>',
  ];
  pages.forEach((ops, i) => {
    const content = [...ops, `BT 0.5 0.3 0.33 rg /F1 8 Tf ${margin} 20 Td ${pdfText(`Página ${i + 1} de ${pages.length}`)} Tj ET`].join('\n');
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageW} ${pageH}] /Contents ${6 + i * 2} 0 R /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> >>`);
    objects.push(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  });
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((body, i) => { const at = pdf.length; pdf += `${i + 1} 0 obj\n${body}\nendobj\n`; return at; });
  const start = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF`;
  return Buffer.from(pdf, 'latin1');
}

function buildPdf({ title, summary, columns, rows }) {
  const [pageW, pageH, margin, rowH] = [842, 595, 34, 15];
  const pages = [];
  let y = 0;
  const draw = (...args) => pages.at(-1).push(textOp(pageH, ...args));
  const tableHeader = () => {
    pages.at(-1).push(`0.71 0.04 0.09 rg ${margin} ${pageH - y - rowH} ${pageW - 2 * margin} ${rowH} re f`);
    let x = margin + 4;
    for (const c of columns) { draw(fit(c.label, 8, c.width - 6), x, y + 11, 8, true, '1 1 1'); x += c.width; }
    y += rowH;
  };
  const newPage = () => { pages.push([]); y = margin; };

  newPage();
  draw(title, margin, y + 10, 16, true);
  y += 28;
  for (const line of summary) { draw(line, margin, y + 8, 10); y += 14; }
  y += 8;
  tableHeader();
  rows.forEach((row, index) => {
    if (y + rowH > pageH - margin - 10) { newPage(); tableHeader(); }
    if (index % 2) pages.at(-1).push(`1 0.96 0.97 rg ${margin} ${pageH - y - rowH} ${pageW - 2 * margin} ${rowH} re f`);
    let x = margin + 4;
    row.forEach((text, i) => { draw(fit(text, 8, columns[i].width - 6), x, y + 11, 8); x += columns[i].width; });
    y += rowH;
  });
  if (!rows.length) draw('Nenhum registro no período.', margin + 4, y + 12, 9);

  return assemblePdf(pages, pageW, pageH, margin);
}

/** Quebra o texto em linhas que cabem na largura. */
function wrap(text, size, max) {
  const lines = [''];
  for (const word of text.split(' ')) {
    const joined = lines.at(-1) ? `${lines.at(-1)} ${word}` : word;
    if (lines.at(-1) && textWidth(joined, size) > max) lines.push(word);
    else lines[lines.length - 1] = joined;
  }
  return lines;
}

/**
 * Comprovante de chegada e permanência para entregar ao transportador (Lei 11.442/2007, art. 11, § 9º).
 * Se o horário de chegada foi corrigido depois, o documento mostra a correção. Não traz valores.
 */
function buildReceipt(record, company, user) {
  const [pageW, pageH, margin] = [595, 842, 50];
  const width = pageW - 2 * margin;
  const ops = [];
  let y = margin;
  const line = (top) => ops.push(`0.85 0.7 0.72 RG 0.6 w ${margin} ${pageH - top} m ${pageW - margin} ${pageH - top} l S`);
  const paragraph = (text, size = 10, bold = false) => { for (const l of wrap(text, size, width)) { ops.push(textOp(pageH, l, margin, y + size, size, bold)); y += size * 1.45; } };
  const section = (title) => { y += 12; ops.push(textOp(pageH, title, margin, y + 11, 11, true, '0.71 0.04 0.09')); y += 18; line(y); y += 5; };
  const row = (label, value) => {
    ops.push(textOp(pageH, label, margin, y + 11, 10, true));
    for (const l of wrap(String(value || '-'), 10, width - 150)) { ops.push(textOp(pageH, fit(l, 10, width - 150), margin + 150, y + 11, 10)); y += 15; }
    y += 2;
  };

  paragraph('Comprovante de chegada e permanência', 17, true);
  y += 4;
  paragraph([company.name || 'Estabelecimento: ______________________________', company.document && `CNPJ ${company.document}`, company.address].filter(Boolean).join(' - '));
  section('Veículo');
  row('Placa do cavalo', record.plate);
  row('Placa da carreta', record.trailerPlate);
  row('Motorista', `${record.driverName} (ID ${record.driverId || '-'})`);
  if (record.carrier) row('Transportadora', record.carrier);
  if (record.capacityTons) row('Capacidade total', `${String(record.capacityTons).replace('.', ',')} t`);
  section(APP_TZ === 'America/Sao_Paulo' ? 'Horários (Brasília)' : `Horários (${APP_TZ})`);
  if (record.scheduledAt) row('Agendado para', brDateTime(record.scheduledAt));
  row('Chegada', brDateTime(record.arrivalTime));
  row('Início da carga', brDateTime(record.loadingStartedAt) || 'não iniciada');
  row('Finalização', brDateTime(record.releasedAt) || 'não finalizada');
  row('Saída', brDateTime(record.exitTime) || 'não registrada');
  if (record.emptyExitReason) row('Saiu sem carregar', record.emptyExitReason);
  if (record.detention) {
    const { minutes, running } = record.detention;
    row(running ? 'Tempo até a emissão' : 'Tempo até a liberação', `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, '0')} min desde a chegada`);
  }
  for (const h of [...record.history].reverse()) {
    const fix = h.action === 'updated' && h.changes?.find((c) => c.field === 'arrivalTime');
    if (fix) row('Chegada corrigida', `de ${brDateTime(fix.from) || 'vazio'} para ${brDateTime(fix.to)}, por ${h.user} em ${brDateTime(h.at)}`);
  }
  y += 14;
  paragraph('Documento emitido para comprovar o horário de chegada do veículo ao estabelecimento, conforme o art. 11, § 9º, da Lei nº 11.442/2007.', 9);
  paragraph(`Emitido em ${brDateTime(new Date().toISOString())} por ${user.name}. Registro ${record.id}.`, 9);
  y += 60;
  for (const [i, who] of ['Responsável pelo estabelecimento', 'Motorista / transportador'].entries()) {
    const x = margin + i * (width / 2 + 10);
    ops.push(`0.4 0.2 0.22 RG 0.6 w ${x} ${pageH - y} m ${x + width / 2 - 10} ${pageH - y} l S`, textOp(pageH, who, x, y + 13, 9));
  }
  return assemblePdf([ops], pageW, pageH, margin);
}

function buildDayPdf(records, date) {
  const count = (status) => records.filter((r) => r.status === status).length;
  const columns = COLUMNS.filter((c) => c.pdf);
  return buildPdf({
    title: `Relatório do pátio - ${brDate(date)}`,
    summary: [`Total: ${records.length}   Liberados: ${count('Liberado')}   Em carregamento: ${count('Em carregamento')}   Não liberados: ${count('Não liberado')}   Bloqueados: ${count('Bloqueado')}`],
    columns: columns.map((c) => ({ label: c.label, width: c.pdf })),
    rows: records.map((r) => columns.map((c) => asText(c, r))),
  });
}

function buildHistoryPdf(records) {
  const days = {};
  for (const r of records) {
    days[r.operationDate] ||= { total: 0, released: 0 };
    days[r.operationDate].total += 1;
    if (r.status === 'Liberado') days[r.operationDate].released += 1;
  }
  const rows = Object.entries(days).sort((a, b) => b[0].localeCompare(a[0]));
  return buildPdf({
    title: 'Relatório geral do pátio',
    summary: [`Registros: ${records.length}   Dias com lançamentos: ${rows.length}`],
    columns: [{ label: 'Data', width: 120 }, { label: 'Registros', width: 120 }, { label: 'Liberados', width: 120 }, { label: 'Rendimento', width: 120 }],
    rows: rows.map(([day, d]) => [brDate(day), String(d.total), String(d.released), `${Math.round((d.released / d.total) * 100)}%`]),
  });
}

module.exports = { buildCsv, buildXlsx, buildDayPdf, buildHistoryPdf, buildReceipt };
