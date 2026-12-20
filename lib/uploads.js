const crypto = require('crypto');
const fsp = require('fs/promises');
const path = require('path');
const { HttpError } = require('./errors');

const MAX_FILE = 8 * 1024 * 1024;
const FILE_NAME = /^[\w-]+\.[a-z0-9]{2,5}$/i;

// O tipo vem do conteúdo, não do nome nem do que o navegador declara.
const TYPES = {
  pdf: { mime: 'application/pdf', inline: true, test: (b) => b.subarray(0, 1024).includes('%PDF-') },
  jpg: { mime: 'image/jpeg', inline: true, test: (b) => b.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])) },
  png: { mime: 'image/png', inline: true, test: (b) => b.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])) },
  webp: { mime: 'image/webp', inline: true, test: (b) => b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP' },
  heic: { mime: 'image/heic', test: (b) => /^ftyp(hei[cx]|mif1|hevc)/.test(b.toString('latin1', 4, 12)) },
  xml: { mime: 'application/xml', test: (b) => /^\uFEFF?\s*<(\?xml|nfeProc|NFe|cteProc)/.test(b.toString('utf8', 0, 200)) },
};

function createUploads(dir) {
  return {
    async save(dataUrl, fileName) {
      const text = String(dataUrl || '');
      const comma = text.indexOf(',');
      if (!text.startsWith('data:') || !text.slice(0, comma).endsWith(';base64')) throw new HttpError(400, 'Arquivo inválido.');
      const buf = Buffer.from(text.slice(comma + 1), 'base64');
      if (!buf.length) throw new HttpError(400, 'Arquivo vazio.');
      if (buf.length > MAX_FILE) throw new HttpError(413, 'Arquivo maior que 8 MB.');
      const ext = Object.keys(TYPES).find((t) => TYPES[t].test(buf));
      if (!ext) throw new HttpError(415, 'Formato não aceito. Envie PDF, XML da nota ou foto (JPG, PNG, WEBP, HEIC).');
      const base = path.parse(String(fileName || 'arquivo')).name.replace(/[^a-zA-Z0-9-_]/g, '_').slice(0, 40) || 'arquivo';
      const name = `${Date.now()}-${crypto.randomUUID().slice(0, 8)}-${base}.${ext}`;
      await fsp.mkdir(dir, { recursive: true });
      await fsp.writeFile(path.join(dir, name), buf);
      return { fileName: name, url: `/uploads/${name}`, mime: TYPES[ext].mime, size: buf.length };
    },
    async read(name) {
      if (!FILE_NAME.test(name)) throw new HttpError(404, 'Arquivo não encontrado.');
      const content = await fsp.readFile(path.join(dir, name)).catch(() => { throw new HttpError(404, 'Arquivo não encontrado.'); });
      const ext = path.extname(name).slice(1).toLowerCase().replace('jpeg', 'jpg');
      const type = TYPES[ext] || { mime: 'application/octet-stream' };
      return { content, mime: type.mime, disposition: `${type.inline ? 'inline' : 'attachment'}; filename="${name}"` };
    },
    async remove(files) {
      await Promise.all((files || []).filter((f) => FILE_NAME.test(f.fileName || '')).map((f) => fsp.unlink(path.join(dir, f.fileName)).catch(() => {})));
    },
  };
}

module.exports = { createUploads };
