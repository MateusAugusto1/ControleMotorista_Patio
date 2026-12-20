/** Armazenamento local em IndexedDB: fila de ações sem rede e última tela carregada. */
const Offline = (() => {
  let opening = null;

  function open() {
    opening ||= new Promise((resolve, reject) => {
      const req = indexedDB.open('patio', 1);
      req.onupgradeneeded = () => {
        req.result.createObjectStore('queue', { keyPath: 'seq', autoIncrement: true });
        req.result.createObjectStore('snapshot');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => { opening = null; reject(req.error); };
    });
    return opening;
  }

  /** Resolve só quando a transação termina: aí o dado está de fato gravado no aparelho. */
  async function run(store, mode, action) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(store, mode);
      const req = action(tx.objectStore(store));
      tx.oncomplete = () => resolve(req.result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }

  return {
    add: (item) => run('queue', 'readwrite', (s) => s.add(item)),
    put: (item) => run('queue', 'readwrite', (s) => s.put(item)),
    remove: (seq) => run('queue', 'readwrite', (s) => s.delete(seq)),
    list: () => run('queue', 'readonly', (s) => s.getAll()),
    saveSnapshot: (data) => run('snapshot', 'readwrite', (s) => s.put(data, 'last')),
    loadSnapshot: () => run('snapshot', 'readonly', (s) => s.get('last')),
    clearSnapshot: () => run('snapshot', 'readwrite', (s) => s.clear()),
  };
})();
