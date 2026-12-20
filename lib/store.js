const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { todayIso } = require('./dates');

const KEEP_BACKUPS = 14;
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * Banco em memória com persistência em JSON.
 *
 * - Uma única cópia em memória: duas requisições simultâneas não sobrescrevem uma à outra.
 * - Gravação atômica (arquivo temporário + fsync + rename): queda de energia não corrompe o banco.
 * - Um backup por dia, guardando os últimos 14.
 */
class Store {
  constructor(file, seed) {
    this.file = file;
    this.backupDir = path.join(path.dirname(file), 'backups');
    this.lastWrite = Promise.resolve();
    this.queued = null;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    this.created = !fs.existsSync(file);
    this.db = this.created ? seed() : this.read();
  }

  read() {
    try {
      return JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch (error) {
      // Nunca recomeça do zero por cima de um arquivo ilegível: quem opera decide o que restaurar.
      throw new Error(`Não foi possível ler ${this.file} (${error.message}). Restaure uma cópia de ${this.backupDir} e inicie de novo.`);
    }
  }

  /** Resolve só quando o estado atual estiver em disco. Chamadas seguidas compartilham a mesma gravação. */
  save() {
    if (this.queued) return this.queued;
    this.queued = this.lastWrite.catch(() => {}).then(() => {
      this.queued = null;
      return this.write(JSON.stringify(this.db, null, 2));
    });
    this.lastWrite = this.queued;
    return this.queued;
  }

  async write(content) {
    await this.backup();
    const tmp = `${this.file}.tmp`;
    const handle = await fsp.open(tmp, 'w');
    try {
      await handle.writeFile(content);
      await handle.sync();
    } finally {
      await handle.close();
    }
    // No Windows, antivírus ou editor com o arquivo aberto recusa o rename por alguns instantes.
    for (let attempt = 0; ; attempt += 1) {
      try {
        await fsp.rename(tmp, this.file);
        return;
      } catch (error) {
        if (attempt >= 6 || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error;
        await sleep(20 * 2 ** attempt);
      }
    }
  }

  async backup() {
    const day = todayIso();
    if (this.backupDay === day) return;
    this.backupDay = day;
    const target = path.join(this.backupDir, `db-${day}.json`);
    if (!fs.existsSync(this.file) || fs.existsSync(target)) return;
    try {
      await fsp.mkdir(this.backupDir, { recursive: true });
      await fsp.copyFile(this.file, target);
      const old = (await fsp.readdir(this.backupDir)).filter((f) => /^db-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort().slice(0, -KEEP_BACKUPS);
      await Promise.all(old.map((f) => fsp.unlink(path.join(this.backupDir, f))));
    } catch (error) {
      console.warn(`Aviso: backup diário falhou: ${error.message}`);
    }
  }
}

module.exports = { Store };
