/** Erro esperado: vira resposta HTTP com mensagem clara em vez de derrubar o servidor. */
class HttpError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

module.exports = { HttpError };
