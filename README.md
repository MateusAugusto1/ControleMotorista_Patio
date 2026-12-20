# Pátio Logístico

Controle de motoristas, fila, docas, agendamentos e ocorrências do pátio, para várias pessoas ao mesmo tempo, no computador e no celular. Só precisa do Node.js 20 ou mais novo; não há pacotes para instalar.

## Iniciar

```
npm start
```

Abra `http://localhost:4173`. Na primeira execução o servidor cria o usuário `admin` e mostra a senha provisória no terminal (ou usa a de `ADMIN_PASSWORD`). A troca é pedida no primeiro acesso.

## Atualizar a partir da versão 2

O arquivo `data/db.json` saiu do GitHub, porque guarda dados da operação e senhas. **Faça isto na máquina onde o sistema roda, antes do `git pull`:**

1. Pare o servidor.
2. Copie `data/db.json` e a pasta `uploads/` para fora do projeto.
3. Rode `git checkout -- data/db.json` e depois `git pull`.
4. Devolva o `db.json` para a pasta `data/` e inicie com `npm start`.

Registros, usuários e anexos continuam valendo. Todos precisam entrar de novo, e quem ainda usa uma senha padrão antiga (`admin123`, `conf12345`...) é obrigado a trocá-la.

Na primeira abertura da versão 3.1, registros com data anterior a ontem e sem horário de saída ficam marcados como "saída não registrada" e não entram no pátio de hoje. Um horário de saída que ainda não chegou era só previsão: ele é retirado e anotado na auditoria do registro.

## Perfis

| | Consulta | Portaria | Conferente | Administrador |
|---|---|---|---|---|
| Ver o pátio e a agenda, emitir comprovante | sim | sim | sim | sim |
| Ver registros do dia, detalhes, auditoria, relatórios, painel TV, ocorrências e anexos | sim | não | sim | sim |
| Registrar chegada, com fotos | não | sim | sim | sim |
| Registrar saída | não | só de veículo liberado | sim | sim |
| Chamar, carregar, liberar, bloquear, registrar saída sem carregar | não | não | sim | sim |
| Alterar registro feito por administrador | não | não | horários, conferência, notas, lacres, capacidade e bloqueio | sim |
| Desbloquear | não | não | menos em registro de administrador | sim |
| Alterar registro com saída | não | não | não | sim |
| Dar prioridade na fila, criar e mudar agendamentos | não | não | não | sim |
| Transportadora, cliente, documento, observações, valor da estadia | não vê | não vê | não vê | sim |
| Exportar | CSV do dia | não | CSV do dia | CSV, Excel e PDF, do dia ou de todos |
| Excluir registro, usuários, docas, regras e limites | não | não | não | sim |

O perfil consulta não altera nada: o servidor recusa qualquer ação dele que não seja de leitura, exceto trocar a própria senha.

A portaria pode registrar a chegada sem a doca. Ela vem do agendamento, se houver, ou é definida por quem chamar o veículo. Erro de digitação da portaria é corrigido pelo conferente.

"Criar conta" na tela de acesso envia um pedido. Em **Administração**, o administrador escolhe o perfil e aprova. Trocar o perfil de alguém vale na hora, mesmo com a pessoa conectada.

## Fluxo do pátio

A tela **Pátio agora** mostra cada veículo na etapa em que está, e os botões registram o horário da mudança:

**Fila → Chamado → Em carregamento → Aguardando saída → Saiu**

Em qualquer etapa antes da saída o veículo pode ser **bloqueado**.

## Regras que o servidor garante

**Veículo**
- A placa segue o formato antigo (ABC1234) ou o Mercosul (ABC1D23). As duas versões da mesma placa contam como o mesmo veículo. Para outros formatos, marque *Placa estrangeira*.
- Um veículo não entra duas vezes: enquanto não sai, um novo lançamento é recusado. Se ele já estava liberado, a visita anterior é encerrada como "saída não registrada", sem inventar horário.
- Um ID de motorista tem um só nome. Quando o administrador corrige o nome, a correção vale para todos os registros daquele ID.

**Fila e docas**
- Ordem da fila: primeiro quem tem prioridade (com motivo); depois, pela hora de chegada. Quem cumpriu o horário agendado entra pela hora marcada, sem perder a vez.
- Cada doca recebe um veículo por vez, ou o número de vagas cadastrado. Doca interditada não recebe ninguém.

**Conferência**
- Para iniciar a carga: documentos e EPI conferidos. Para liberar: nota fiscal e lacre conferidos e informados. Em **Administração** dá para trocar "impede" por "só avisa".
- A chave da NF-e (44 posições) tem o dígito verificador conferido, inclusive com CNPJ alfanumérico.
- Bloquear pede o motivo; desbloquear pede o que foi resolvido. Veículo bloqueado não sai.
- Quem sai sem ter sido liberado precisa de um motivo.

**Horários**
- Seguem a ordem chegada, chamada, início, finalização e saída, e não podem estar no futuro.
- Lançar o início muda o status para *Em carregamento*; lançar a finalização muda para *Liberado*.

**Agendamentos**
- Só para horários futuros. Cada um reserva a doca pelo tempo máximo de carga dela.
- A chegada é ligada ao agendamento pela placa. Até 30 minutos de atraso conta como no horário; depois de 60 sem chegar, aparece "Não compareceu". Os dois prazos mudam em **Administração**.
- Reagendar e cancelar pedem motivo.

## Estadia

A [Lei 11.442/2007, art. 11](https://www.planalto.gov.br/ccivil_03/_ato2007-2010/2007/lei/l11442.htm) dá 5 horas, contadas da chegada, para carregar ou descarregar. Depois disso, o transportador contratado tem direito a um valor por tonelada/hora ou fração, sobre a capacidade total do veículo.

- O sistema avisa quando falta 1 hora para o limite.
- A estimativa conta cada hora iniciada como inteira e usa o valor que valia no dia da chegada. Sem a capacidade do veículo, mostra só as horas.
- **Todo ano, em abril,** a [ANTT](https://www.gov.br/antt/pt-br/assuntos/cargas/carga-descarga) publica o valor novo. Cadastre-o em **Administração**; os anteriores continuam valendo para as datas deles. Já vêm R$ 2,41 (desde 14/04/2025) e R$ 2,50 (desde 14/04/2026).
- É uma estimativa para conferência, não uma cobrança. Não se aplica a frota própria.

O **comprovante de chegada** (PDF) traz os horários, as correções feitas no horário de chegada e espaço para assinaturas. Não mostra valores.

## Sem conexão

Lançamentos, edições e fotos feitos sem rede ficam guardados no aparelho e são enviados sozinhos quando ela volta, sem duplicar. O que o servidor recusar aparece na tela para corrigir ou descartar.

Para **abrir** o app sem rede e instalá-lo no celular, o navegador exige HTTPS (ou `localhost`). Em `http://192.168...` a fila funciona com a página já aberta.

## Dados e backup

- `data/db.json`: o banco. Pare o servidor antes de editar à mão.
- `data/backups/`: uma cópia por dia, das últimas 14. Para restaurar, pare o servidor e copie a desejada sobre `data/db.json`.
- `uploads/`: fotos e notas. Não entra no backup diário.

Em hospedagem na nuvem, `DATA_DIR` e `UPLOAD_DIR` precisam apontar para um disco persistente; sem isso, os dados somem a cada publicação. Rode uma única instância por banco.

## Configuração (variáveis de ambiente)

| Variável | Padrão | Para quê |
|---|---|---|
| `PORT` | `4173` | Porta do servidor |
| `ADMIN_PASSWORD` | aleatória | Senha provisória do primeiro admin |
| `DATA_DIR`, `UPLOAD_DIR` | `data`, `uploads` | Onde ficam os dados e os anexos |
| `APP_TZ` | `America/Sao_Paulo` | Fuso dos relatórios, turnos e exportações |
| `JWT_SECRET` | gerado em `data/session.key` | Assinatura das sessões |
| `TRUST_PROXY` | desligado | Use `1` atrás de um proxy (Nginx, Render, Railway), para o limite de tentativas enxergar o IP real |
| `SLA_QUEUE_MIN`, `SLA_DOCK_MIN`, `SLA_YARD_MIN`, `SLA_EXIT_MIN` | `30`, `120`, `360`, `60` | Limites iniciais dos alertas; depois, mude em **Administração** |

## Desenvolvimento

`npm test` roda os testes; `npm run check` confere a sintaxe.

| Arquivo | Responsabilidade |
|---|---|
| `server.js` | Rotas e permissões |
| `lib/store.js` | Banco em memória com gravação segura |
| `lib/auth.js` | Senhas, sessões e limite de tentativas |
| `public/rules.js` | Regras usadas pela tela e pelo servidor: placa, chave da NF-e, etapas, conferência e prazo de 5 horas |
| `lib/records.js`, `lib/fields.js` | Regras dos registros e limpeza dos campos |
| `lib/yard.js` | Docas, fila e valor da estadia |
| `lib/appointments.js` | Agendamentos |
| `lib/reports.js`, `lib/export.js` | Indicadores, alertas, exportações e comprovante |
| `lib/uploads.js` | Anexos |
| `public/app.js`, `public/yard.js` | Telas |
| `public/offline.js`, `public/sw.js` | Fila offline e abertura sem rede |
