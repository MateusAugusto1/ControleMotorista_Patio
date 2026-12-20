/**
 * Regras usadas tanto pela tela quanto pelo servidor, em um só lugar.
 * A tela avisa na hora (inclusive sem rede); o servidor confere de novo e tem a palavra final.
 */
const Rules = (() => {
  const ROLES = { conferente: 'Conferente', portaria: 'Portaria', consulta: 'Consulta', admin: 'Administrador' };
  const STATUS = { waiting: 'Não liberado', loading: 'Em carregamento', released: 'Liberado', blocked: 'Bloqueado' };

  // --- placas (Resolução Contran 969/2022) ----------------------------------

  const compact = (raw) => String(raw ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

  /** Aceita ABC1234 (antiga, que continua válida) e ABC1D23 (Mercosul). */
  const isBrazilianPlate = (plate) => /^[A-Z]{3}\d[A-Z0-9]\d{2}$/.test(plate);

  /**
   * Identidade do veículo: na troca de placa, o 2º número vira letra (0=A ... 9=J).
   * ABC1234 e ABC1C34 são o mesmo veículo.
   */
  function plateKey(raw) {
    const plate = compact(raw);
    return /^[A-Z]{3}\d{4}$/.test(plate) ? `${plate.slice(0, 4)}${'ABCDEFGHIJ'[plate[4]]}${plate.slice(5)}` : plate;
  }

  function plateError(raw, label, foreign) {
    const plate = compact(raw);
    if (!plate || isBrazilianPlate(plate)) return '';
    if (foreign) return plate.length >= 4 && plate.length <= 10 ? '' : `${label}: placa estrangeira precisa ter de 4 a 10 letras e números.`;
    return `${label}: "${plate}" não é uma placa válida. Use ABC1D23 ou ABC1234, ou marque "Placa estrangeira".`;
  }

  // --- chave de acesso da NF-e (Manual de Orientação do Contribuinte, 2.2.6.2) ---

  /** Módulo 11 com pesos 2 a 9 da direita para a esquerda. Letra do CNPJ alfanumérico vale o código ASCII menos 48. */
  function keyDigit(first43) {
    let sum = 0;
    for (let i = 0; i < 43; i += 1) sum += (first43.charCodeAt(42 - i) - 48) * (2 + (i % 8));
    const rest = sum % 11;
    return rest < 2 ? 0 : 11 - rest;
  }

  const KEY = /^\d{6}[A-Z0-9]{12}\d{26}$/;
  const isValidKey = (key) => KEY.test(key) && keyDigit(key.slice(0, 43)) === Number(key[43]);
  // UF, mês e modelo do documento: separa uma chave impressa em blocos de 4 de uma lista de notas com 4 números.
  const looksLikeKey = (text) => /^(1[1-7]|2[1-9]|3[1235]|4[1-3]|5[0-3])\d{2}(0[1-9]|1[0-2])[A-Z0-9]{12}\d{2}(55|57|58|65|67)/.test(text);

  /** Junta em uma palavra só as chaves digitadas em blocos de 4, como aparecem no DANFE. */
  const joinKeys = (text) => String(text ?? '').replace(/\b[0-9A-Za-z]{4}(?:[ .][0-9A-Za-z]{4}){10}\b/g, (m) => (looksLikeKey(compact(m)) ? compact(m) : m));

  /** Números de nota comuns passam; o que tem tamanho de chave precisa ser uma chave correta. */
  function invoiceError(text) {
    for (const run of joinKeys(text).toUpperCase().match(/[0-9A-Z]{36,}/g) || []) {
      if (run.length % 44) return `Chave da NF-e com ${run.length} caracteres: são 44. Confira "${run.slice(0, 8)}...".`;
      for (let i = 0; i < run.length; i += 44) {
        if (!isValidKey(run.slice(i, i + 44))) return `Chave da NF-e inválida: o dígito verificador não confere. Confira "${run.slice(i, i + 8)}...${run.slice(i + 40, i + 44)}".`;
      }
    }
    return '';
  }

  /** "NF 780 (série 12)" no lugar dos 44 números, para caber na lista. */
  const invoiceLabel = (text) => String(text ?? '').replace(/\b\d{6}[A-Za-z0-9]{12}\d{26}\b/g, (key) => `NF ${Number(key.slice(25, 34))} (série ${Number(key.slice(22, 25))})`);

  // --- etapas do veículo ----------------------------------------------------

  const STAGES = { fila: 'Na fila', chamado: 'Chamado para a doca', carga: 'Em carregamento', bloqueado: 'Bloqueado', saida: 'Aguardando saída', saiu: 'Saiu' };

  /** A etapa vem sempre do status e dos horários; não é um campo à parte que possa ficar desatualizado. */
  function stageOf(r) {
    if (r.exitTime) return 'saiu';
    if (r.untracked || r.exitMissing) return 'encerrado';
    if (r.status === STATUS.blocked) return 'bloqueado';
    if (r.status === STATUS.released) return 'saida';
    if (r.status === STATUS.loading) return 'carga';
    return r.calledAt ? 'chamado' : 'fila';
  }
  const inYard = (r) => !['saiu', 'encerrado'].includes(stageOf(r));

  const CHECKS = { docOk: 'Documentos do motorista conferidos', epiOk: 'EPI conferido', nfOk: 'Nota fiscal confere com a carga', lacreOk: 'Lacre colocado e conferido' };
  const CHECKS_PENDING = { docOk: 'conferir os documentos do motorista', epiOk: 'conferir o EPI', nfOk: 'conferir a nota fiscal com a carga', lacreOk: 'conferir o lacre' };
  const CHECKS_FOR = { start: ['docOk', 'epiOk'], release: ['docOk', 'epiOk', 'nfOk', 'lacreOk'] };

  /** O que falta para iniciar a carga ("start") ou liberar o veículo ("release"). */
  function missingFor(step, r) {
    const missing = CHECKS_FOR[step].filter((flag) => !r.checklist?.[flag]).map((flag) => CHECKS_PENDING[flag]);
    if (step === 'release' && !r.invoiceNumber) missing.push('informar o número da nota fiscal');
    if (step === 'release' && !r.sealNumber) missing.push('informar o número do lacre');
    return missing;
  }

  // --- prazo legal de carga (Lei 11.442/2007, art. 11, §§ 5º a 8º) -----------

  const LEGAL_LIMIT_MIN = 5 * 60;

  /** Fim da operação: a liberação do veículo, ou o desbloqueio se ele ficou retido depois dela. */
  function operationEnd(r) {
    if (r.exitTime && (!r.releasedAt || r.status === STATUS.blocked)) return r.exitTime;
    if (!r.releasedAt || r.status === STATUS.blocked) return null;
    return [r.releasedAt, ...(r.blocks || []).map((b) => b.endedAt).filter(Boolean)].sort().at(-1);
  }

  /** Tempo contado da chegada. "Ou fração": hora iniciada depois das 5 horas conta inteira. */
  function detentionOf(r, now = Date.now()) {
    const end = operationEnd(r);
    if (!r.arrivalTime || (!end && !inYard(r))) return null; // sem horário final confiável, não há o que calcular
    const minutes = Math.max(0, Math.floor((new Date(end || now) - new Date(r.arrivalTime)) / 60000));
    const excessMin = Math.max(0, minutes - LEGAL_LIMIT_MIN);
    return { minutes, excessMin, hours: Math.ceil(excessMin / 60), running: !end };
  }

  return { ROLES, STATUS, STAGES, CHECKS, CHECKS_FOR, LEGAL_LIMIT_MIN, compact, plateKey, plateError, joinKeys, keyDigit, isValidKey, invoiceError, invoiceLabel, stageOf, inYard, missingFor, operationEnd, detentionOf };
})();

if (typeof module !== 'undefined') module.exports = Rules;
