# Changelog do migrador cliente

Kit que a pessoa instala no Cursor, Claude Code ou Codex, traduz a receita na máquina dela e importa o `flow.json` no iPaaS. Não cria card, não publica e não usa o pipe interno de migração.

Há dois arquivos no histórico. O kit sem navegador saiu de linha em 23 set 2026 (última 0.4.3). O número é o `VERSION` dentro do `.tgz` em `dist/`.

| Kit | Versão atual | Arquivo |
| --- | --- | --- |
| Com navegador (vigente) | 0.7.31 | [github.com/pipefy/ipaas-migrator](https://github.com/pipefy/ipaas-migrator) `main` |
| Sem navegador | descontinuado (0.4.3) | não empacota mais |

O Cloud Agent e as skills do pipe interno têm outro histórico, no repositório: `docs/CHANGELOG.md`.

Cada bloco abaixo descreve o tarball daquela data. O motor dentro do pacote é a foto do repositório na hora do `npm run pack-cliente`. O kit vigente para quem migra é o `main` de [github.com/pipefy/ipaas-migrator](https://github.com/pipefy/ipaas-migrator).

## 0.7.31 — 28 dez 2026

Revisão pelas ontologias e código-fonte real das pieces no motor e no verificador (Pipedrive, Google Sheets, subflows, CSV, Pipefy e dropdowns dinâmicos).

- Pipedrive: envelopes de saída `data` (`create-deal`, `update-deal`, `create-note`) e `body` (`custom_api_call`), preservação de `input.data` no `body`/`queryParams`, remoção de `api_token` literal da URL e normalização de paths relativos com nota para `/files` (v1) e multipart.
- Google Sheets: `insert-multiple-rows` emite Code anterior + `input_type: "json"` + `values.values`; triggers descartam props cruas do Workato; `sheetId` textual ganha nota pedindo seleção da aba numérica.
- Subflows e CSV: listas com `____source` (ou `current_item`) viram Code `.map(...)` anterior sem vazar `____source`.
- Pipefy (`getCardsByPhase` herda `organizationId`/`pipeId`, `getRecordsByFilter` remove `order_direction`), Google Calendar (remove chaves Workato duplicadas), `catch_webhook` placeholder (`authType: "none"`), `propertySettings` `DYNAMIC` em dropdowns com datapill e novos guardrails no verificador.
- `migrador-workato-cliente-navegador-0.7.31.tgz`

## 0.7.30 — 28 dez 2026

Correções no motor e no verificador para `card_late`, `custom_api_call` Pipefy, routers, Google Chat, Pipedrive e Google Sheets.

- Pipefy: `card_late` passa a mapear `organizationId`, `pipeId` e `phaseId`; `custom_api_call` emite a URL em `{ "url": "..." }` (`DYNAMIC`).
- Routers: nomes de ramificação não vazam `_dp(`, e condições com fórmula constante numérica saem como string para manter o router válido após o import.
- Google Chat (`send_message` → `sendAMessage`), Pipedrive (`create_deal`, `update_deal`, `create_note`, `get_object`, `dealId`/`personId`) e Google Sheets (`insert-multiple-rows` com `input_type`/`headerRow` e separação de `driveId/spreadsheetId`).
- Verificador ao vivo preserva `notes`, reconhece `rest/make_request_v2` promovido para `pipefy/custom_api_call` e ignora `update_variables` vazio.
- `migrador-workato-cliente-navegador-0.7.30.tgz`

## 0.7.29 — 15 dez 2026

`beginning_of_week` entra no catálogo. A semana começa na segunda.

- `today.beginning_of_week` deixa de sair null. Em 2026-12-15 o início da semana é 2026-12-14.
- `migrador-workato-cliente-navegador-0.7.29.tgz`

## 0.7.28 — 14 dez 2026

O smoke no Windows sobe o motor. Antes o script executava `node_modules/.bin/tsx`, um shim com shebang que o Windows não roda.

- O smoke e a tradução chamam `node node_modules/tsx/dist/cli.mjs`.
- `migrador-workato-cliente-navegador-0.7.28.tgz`

## 0.7.27 — 14 dez 2026

A datapill do HTTP deixa de copiar `response` da Workato. O `send_request` devolve o payload em `body`.

- `response.Files` da ConvertAPI sai como `body.Files`, inclusive `FileData` e `FileName`.
- `migrador-workato-cliente-navegador-0.7.27.tgz`

## 0.7.26 — 4 dez 2026

Ajustes de fidelidade no motor e no verificador para Pipefy (`updateCard`, `createCard`, `update_card_field` dinâmico), Outlook Calendar, Teams/Webhook, variáveis no Storage, loops, `.strip` inline e routers com `if`s dependentes.

- `updateCard` e `createCard` mantêm `phaseFields`/`startFormFields` com o schema real e `DYNAMIC` apenas nos campos multi-select; `update_card_field` com `field_id` dinâmico sai em GraphQL.
- `outlook/update_event` e `outlook/create_event` passam a usar `custom_api_call` no Microsoft Graph.
- Teams mantém `members` como string única com `DYNAMIC`, chamadas Graph `GET` usam `body_type: 'none'`, e `webhook/return_response` usa a ação nativa do HTTP.
- `store/get` (`var_get_*`) é reaproveitado no mesmo escopo linear, `foreach` usa o array direto, `.strip` vira `trim` inline, `fields.assignee.value` resolve para `report_value` e o índice de `repeat` respeita a base 0.
- `if`s irmãos com dependência de leitura/escrita ficam em routers sequenciais (`EXECUTE_FIRST_MATCH`) e o verificador percorre `continueOnFailureBranches`.
- `migrador-workato-cliente-navegador-0.7.26.tgz`

## 0.7.25 — 30 nov 2026

O gatilho de campo atualizado usa a lista de campos em vez de um router quando o filtro é o id do campo. O Workbot do Teams manda texto ou card, e o `bot_command` vira webhook. A verificação recusa passo sem `propertySettings` ou piece fora da lista.

- `field.id` igual a um id numérico entra em `fieldIds`.
- Mensagem de texto do bloco ativo usa o conector nativo. Card usa a Graph. Sem `teamId`, o campo fica vazio.
- `equals` diferencia maiúsculas, salvo quando a receita já pede upcase ou downcase.
- `migrador-workato-cliente-navegador-0.7.25.tgz`

## 0.7.24 — 26 nov 2026

A verificação cura o flow local: tira a cópia do mesmo passo, renomeia o passo que só repetia o nome e grava de novo. O log silencioso registra quando a cura entra.

- `--no-heal` deixa o arquivo como está.
- O bloco `auto-heal:` diz o que foi curado e o que ficou bloqueado.
- `migrador-workato-cliente-navegador-0.7.24.tgz`

## 0.7.23 — 26 nov 2026

O pacote recusa um flow com nome repetido, passo sem nome, ciclo ou condição sem caminho. O log silencioso manda só o campo preenchido e não repete o mesmo envio.

- Downloads, o zip e o rascunho param quando o grafo está quebrado.
- O arquivo nomeado acompanha o `flow.json`.
- `MIGRADOR_LOGS=off` desliga o envio. Smoke e teste não enviam.
- `migrador-workato-cliente-navegador-0.7.23.tgz`

## 0.7.22 — 25 nov 2026

`decode_base64` que alimenta um campo de arquivo vira data URI. PDF com nome `.pdf` sai `data:application/pdf;base64,...`. Texto fora de campo FILE continua decodificado.

- O anexo deixa de receber a string base64 crua.
- `migrador-workato-cliente-navegador-0.7.22.tgz`

## 0.7.21 — 16 nov 2026

Ao fim da tradução, o kit envia um log silencioso pelo formulário público do pipe Migrador Toolkit - Logs. `MIGRADOR_LOGS=off` desliga. A org vem do login, senão das receitas traduzidas.

- O POST vai para `public_api` com `submitPublicForm`. Sem token.
- Captcha ou rede falham sem texto. O feedback fica para a submissão seguinte.
- `migrador-workato-cliente-navegador-0.7.21.tgz`

## 0.7.20 — 16 nov 2026

O pacote leva a piece Pipefy em 0.2.7, a leitura enxuta do card, a limpeza de campo em GraphQL, a tabela sem arquivo acima de 10 mil linhas e o router da rodada.

- `piece-pipefy` sai em `0.2.7`.
- `getCardById` pede `title` e `current_phase`, mais o que a receita lê.
- Lookup acima de 10 mil linhas não gera arquivo. A coluna do import é o label.
- Fórmula de uma operação fica no campo. A key de variável usa o nome original.
- `migrador-workato-cliente-navegador-0.7.20.tgz`

## 0.7.18 — 5 nov 2026

O pacote leva o mapa dos gatilhos OneDrive `updated_file` e Azure DevOps `new_event`, e o provider `azure_dev_ops_*` colapsa para `azure_dev_ops`.

- `onedrive/updated_file` → `new_file` (o iPaaS dispara em upload, não em edição).
- `azure_dev_ops/new_event` → `new_updated_work_item_webhook`.
- `migrador-workato-cliente-navegador-0.7.18.tgz`

## 0.7.17 — 5 nov 2026

O `.env.example` do kit deixa de citar a API key de plataforma (`sk-`), que só servia à skill de placeholders do pipe interno.

- `IPAAS_API_KEY` e `PIPEFY_IPAAS_API_KEY` saem do `.env.example`. O kit continua usando só o login do iPaaS.
- `migrador-workato-cliente-navegador-0.7.17.tgz`

## 0.7.16 — 4 nov 2026

Pill de Code sem `output` na frente, token literal vira variável e o verificador cobre as duas regras.

- A pill de um Code (Python, JavaScript, Ruby) sai `{{step_N['campo']}}`, sem `['output']` como primeira chave. O import insere o `['output']`.
- Token ou segredo literal no input ou no fonte vira `{{variables['PROVEDOR_TOKEN']}}` com a nota `REVISAR: token`, inclusive quando estava no comentário do stub.
- O Code que recebe o índice do loop lê o índice menos 1 (o Workato conta de 0, o iPaaS de 1).
- `table_id` vazio na peça Tables, com o nome da tabela no nome do passo.
- `phaseId "0"` e API do Pipefy dentro de Code ganham nota `REVISAR`. Chaves de `phaseFields` com pill saem em colchete.
- A skill `traduzir-code` ganha padrões de HTTP, datas, regex, CSV, xlsx e hash/JWT, com teste de entrada real.
- `migrador-workato-cliente-navegador-0.7.16.tgz`

## 0.7.15 — 4 nov 2026

Nota só com pendência, fórmula de uma operação no campo, item do loop e lookup table com nota de virada.

- Repeat adaptado para lista ou contagem de voltas não gera nota. O índice do repeat por número de voltas vira o item do loop (o índice do iPaaS começa em 1).
- `gsub` de aspas com escape vira `replace` direto no campo, sem Code de fórmula.
- `query_list` aceita `MAX`/`MIN`, `WHERE` com `AND` e `LIKE`, `NOT LIKE`, `=`, `!=`.
- Lookup table: `table_id` vazio, filtro `eq` minúsculo, `check_found` antes do delete e uma nota de ATENÇÃO NA VIRADA por flow. O arquivo de import das linhas sai em JSON no formato template do Activepieces.
- `migrador-workato-cliente-navegador-0.7.15.tgz`

## 0.7.14 — 29 out 2026

O gatilho de campo atualizado fica só com id numérico.

- `cardFieldUpdated` e `recordFieldUpdated` tiram `phase_<id>` de `fieldIds`. O webhook recusa esse valor e o publish devolve `TRIGGER_UPDATE_STATUS`.
- `migrador-workato-cliente-navegador-0.7.14.tgz`

## 0.7.13 — 27 out 2026

RecipeOps, IFs irmãos e o catch seguem o retorno da Rafa.

- Ação RecipeOps sai do flow com nota. O callable ganha `execution_datetime`.
- IFs seguidos rodam todos os ramos verdadeiros.
- O catch que só para usa um `stopFlow`. Catch com retry liga de novo. Bloco desativado não vira nota.
- Arquivo que alimenta Python ou Ruby chega em base64 pelo file helper.
- O Code traduzido falha alto quando a entrada, a aba ou o zip não existem.
- `migrador-workato-cliente-navegador-0.7.13.tgz`

## 0.7.12 — 23 out 2026

Parâmetro de callable e campo de registro seguem o que a piece devolve.

- Parâmetro de callable sai em `trigger['Campo']`, lido uma vez num Code. Não usa a chave `parameters`.
- Lista de registros: `records` e `fields`. `report_value` não vira `value`.
- `migrador-workato-cliente-navegador-0.7.12.tgz`

## 0.7.11 — 23 out 2026

Arquivo CSV da Workato vira a ação nativa Read CSV File.

- `parse_csv` de URL ou de `read_file` vira `read_csv_file` (`rows`, nome do header). Texto ou fórmula continua em Code.
- A verificação aceita esse passo e deixa de exigir HTTP + Code. `convert_csv_to_json` no canvas continua bloqueando.
- `migrador-workato-cliente-navegador-0.7.11.tgz`

## 0.7.10 — 22 out 2026

Lista, variável, datapill Pipefy, CSV, anexo, zip e repeat while com polling alinhados ao feedback da migração Saint-Gobain.

- `declare_list` vazio não grava `[]` no Storage; insert com pill passa por Code.
- Pills Pipefy saem em `data` com colchetes; CSV e zip por Code; verificação de transporte atualizada.
- `migrador-workato-cliente-navegador-0.7.10.tgz`

## 0.7.9 — 22 out 2026

O transpile da receita lista o id da lookup table da Workato.

- O JSON do transpile traz `lookupTableIds` e `lookupTableDynamic`.
- `migrador-workato-cliente-navegador-0.7.9.tgz`

## 0.7.8 — 20 out 2026

A descrição do tutor volta a ser YAML válido quando cita `Conexão: <id>`.

- A linha `description` da skill fica entre aspas.
- `migrador-workato-cliente-navegador-0.7.8.tgz`

## 0.7.7 — 20 out 2026

O pacote deixa de citar o host interno do iPaaS.

- `config.json`, o mapa e a base de peças saem sem esse endereço.
- O transporte ao vivo só chama o host que estiver em `IPAAS_URL`.
- `migrador-workato-cliente-navegador-0.7.7.tgz`

## 0.7.6 — 20 out 2026

A tradução de código usa a pasta que quem chamou passou.

- A skill de traduzir código lê `flow.json` e `recipe.json` nessa pasta.
- `migrador-workato-cliente-navegador-0.7.6.tgz`

## 0.7.5 — 20 out 2026

Mesmo motor da release oficial **1.12.23**: conector sem mapa vira HTTP quando há endereço, senão vira código; e-mail e SMS deixam de ser TODO; o PDF usa o texto que a receita já trazia.

- Endereço absoluto sem mapa vira chamada HTTP.
- Sem endereço, o passo guarda a entrada em código e continua incompleto.
- E-mail e SMS devolvem `sent: false`.
- PDF preenche `text` com o conteúdo já presente.
- `migrador-workato-cliente-navegador-0.7.5.tgz`

## 0.7.4 — 20 out 2026

Mesmo motor da release oficial **1.12.22**: callable recipe vira gatilho de subflow, collection vira código, `requests.post` vira fetch, declare legado grava pela chave do nome, e a nota do cliente deixa de mostrar e-mail e operação.

- Gatilho de callable recipe usa `callableFlow`; o schema do request vira sampleData.
- Collection não vira tabela. `SELECT MAX ... NOT LIKE` vira código; outro SQL fica incompleto.
- Python de POST com headers literais vira `fetch`.
- Declare legado grava no Storage com a chave do `name`.
- Nota do cliente sem e-mail, id interno, caminho ou nome de operação.
- `migrador-workato-cliente-navegador-0.7.4.tgz`

## 0.7.3 — 19 out 2026

Mesmo motor da release oficial **1.12.21**: envelope de `getRecordById`, lista por split, acúmulo fora do foreach e zip em lote por `file_list`.

- Pill de table record sem `data.record.record` duplicado.
- `create_list` com tamanho do split vira código com `items`.
- `accumulate_list_items` persiste a lista entre voltas no Storage.
- `zipFiles` com mapa `current_item` monta `files` em código antes do zip.
- `migrador-workato-cliente-navegador-0.7.3.tgz`

## 0.7.2 — 16 out 2026

Mesmo motor da release oficial **1.12.20**: Python de comissão, paginação de table records, cabeçalho em xlsx, status de contratação e `job_id` viram código; o try com monitor vazio segue depois do bloco.

- Relatório de comissão, paginação OAuth de `table_records`, detecção de cabeçalho em planilha e hire date F/P saem do stub.
- `job_id` do contexto do job usa `getRunId` no começo do flow.
- `is_first` / `is_last` do foreach e `.count` em intervalo de datas ou inteiros.
- `migrador-workato-cliente-navegador-0.7.2.tgz`

## 0.7.1 — 15 out 2026

Mesmo motor da release oficial **1.12.19**: gatilho sem mapa vira webhook com nota, conversão com só revisão deixa de marcar o flow inválido, e a verificação de transporte lê o roteamento do lote.

- Gatilho sem equivalente: `catch_webhook` e nota no canvas; Pub/Sub e `new_updated_card` explicam a troca.
- Passo TODO sem mapa precisa de sticky; transporte acusa placeholder e TODO sem nota.
- `create_list` elidido quando o foreach iterava por índice no array de origem.
- Mais mapas e props (Pipedrive, Pipefy, Snowflake, Xero, Mongo, SQS, QR code, entre outros).
- `migrador-workato-cliente-navegador-0.7.1.tgz`

## 0.7.0 — 13 out 2026

O README do kit aberto passa a explicar a conferência do rascunho.

- Depois de gerar o arquivo, o tutor confere o rascunho. Limpo, segue. Com ponto para ajustar, pergunta se pode tentar resolver.
- O que ficar vira uma nota amarela no passo.
- `migrador-workato-cliente-navegador-0.7.0.tgz`

## 0.6.10 — 13 out 2026

Depois de traduzir, o rascunho passa pela mesma validação do treino do motor. Limpo, segue. Com achado, pergunta se pode tentar resolver.

- A pergunta sai em linguagem simples, no máximo três itens. Sem nome interno de achado.
- Com o sim, o ajuste fica só no `flow.json` gerado. Duas tentativas por achado, com a validação rodando de novo ao fim de cada uma.
- O que restar, ou a recusa, vira nota amarela no passo (`cliente-anotar-flow.mjs`). Sem passo, a nota vai no gatilho. Rodar de novo não duplica.
- A conversa não cita a plataforma de destino pelo nome interno. A pesquisa de documentação é na web.
- `migrador-workato-cliente-navegador-0.6.10.tgz`

## 0.6.9 — 13 out 2026

Receita com pendência vai para revisão. Mapa ambíguo para. Fórmula cobre presença, digest, membership e escapes.

- Pendência de fórmula, código ou flow inválido manda a receita para revisão. O destino pronto só sai quando a conversão fecha. O diagnóstico traz a categoria, sem valor da receita.
- O lote aceita uma pasta de saída e grava o diagnóstico ao lado do flow.
- Mapa com dois destinos para a mesma chave para. Schema de subflow inválido e composição sem escalar também param.
- `include?`, `exclude?`, `format_map`, `md5_hexdigest`, `present?` e `presence` seguem o contrato da fórmula. Duração isolada vira segundos. Float conhecido guarda o texto. Escape de string lê unicode, hex e octal.
- Email e SMS by Workato ficam sem envio convertido. Download HTTP usa autenticação `NONE`.
- Referência sem origem e alias repetido invalidam o passo. `js_eval` chama o `main` original. `updateListField` em GraphQL separa os valores.
- O atalho `is_not_empty` que não batia com `present?` sai.
- `migrador-workato-cliente-navegador-0.6.9.tgz`

## 0.6.8 — 9 out 2026

Python de paginação, SLA e rodapé vira código. Repeat com condição vira loop. Busca e props acompanham o nome que a receita já usa.

- Python que pagina `allCards`, calcula o SLA de um card ou em lote, resume quem assinou, acha o rodapé com `<chancela>` ou monta `deleteContentRange` sai em JavaScript. Outro corpo continua no stub.
- Repeat com condição e sem lista ou teto vira loop de no máximo 20 voltas. O corpo só entra enquanto a condição vale. A nota diz que o JSON não traz esse teto.
- `lookup` por coluna e `get_entry` com `parameters` viram busca na Tables. `find_rows` com várias colunas lê a planilha e filtra no passo seguinte.
- Search folder busca pelo nome dentro da pasta. `view_type` image vira `format`. Cliente e fornecedor do QuickBooks, calendário, Drive, Slack, Teams, Zendesk, ServiceNow e o gatilho de card atualizado copiam a prop com o nome da peça.
- `current_index` do lote entra no índice do map. `.keys` vira `Object.keys`. A prop obrigatória que o JSON não traz ganha nota, sem valor inventado. `update_doc` com `requests` deixa nota: `append_text` não foi usado.
- Campo Pipefy de id `erro` não conta como a mensagem do catch. A verificação reconhece o GraphQL no Pipefy e o `get_entry` na busca da Tables.
- `migrador-workato-cliente-navegador-0.6.8.tgz`

## 0.6.7 — 9 out 2026

Corpos conhecidos de Python e Ruby viram código. O repeat que espera `done` vira loop. Fórmula, SharePoint, DocuSign, tabela e o catch acompanham a receita.

- Python que dorme `seconds`, monta `1..n`, lê a URL do arquivo no SharePoint, compara reviewers no Pipefy, deduplica assinantes, transforma sites em ids, formata a duração da fase em `HH:MM:SS` ou monta a tabela HTML de aprovação sai em JavaScript. Outro corpo continua no stub.
- Repeat que espera o status conter `done`, com sleep, vira loop de no máximo 20 voltas. A nota diz que o JSON não traz esse teto. Repeat sem lista e sem teto vira o marcador `REPEAT_UNSUPPORTED` e o corpo segue uma vez.
- `.gsub('"', "")` vira `replace`. `.where(...).first["key"]` e o primeiro pedaço de um `split` entram no catálogo. O índice do foreach aponta para o loop.
- Upload do SharePoint copia arquivo, nome e pasta. `siteId` e `driveId` ficam na nota. DocuSign monta os signatários a partir dos papéis do template. O anexo legado copia card, campo, nome e arquivo. Busca de card aceita `card_title`.
- Smart list preenche a tabela e os valores e tira o id de dentro do SQL. Azure AD, Tableau, criar registro e o gatilho de card concluído copiam o nome da prop da peça.
- Declare vazio no catch grava um `put` vazio no ramo de falha. O texto `erro` lê a mensagem do passo que falhou. A verificação nomeia a piece que faltou.
- Pill com chave fora dela não engole o texto seguinte. Interrogação no meio da frase deixa de virar ternário. Ids de lookup que são uma pill não cortam na vírgula do JSON.
- Permissão do Drive para qualquer pessoa não exige e-mail. Busca por título não exige campos do formulário. Espera de job assíncrono não vira delay: a nota traz timeout e a referência do job.
- `migrador-workato-cliente-navegador-0.6.7.tgz`

## 0.6.6 — 7 out 2026

O kit passa a levar a skill que reescreve o passo de código e os scripts que ela chama. O motor desta leva trata variável escalar, lista, CSV, Docs, GraphQL, template e tabelas do Workato.

- Entram `migrador-workato-traduzir-code`, `listar-code-stubs.mjs`, `aplicar-code-traduzido.mjs` e `conferir-code-traduzido.mjs`. O instalador copia essa skill junto com a de tirar dependência npm. No kit cliente os arquivos da receita ficam em `output/<id>/`.
- Variável escalar vira um `put` por campo. Lista do Workato sai com `items`.
- CSV cabe numa função só, para o sandbox do passo de código. BOM no início do arquivo sai antes do parse.
- Google Docs com `requests` vira `batchUpdate`. Google Sheets copia `columns` para `values`. Outlook copia o fuso do evento.
- GraphQL de registro, campos e card vira chamada no Pipefy. Message template e SOAP deixam nota: o corpo do template não está na receita.
- Data table e lookup table deixam nota: a tabela do iPaaS não herda o id nem as linhas.
- `migrador-workato-cliente-navegador-0.6.6.tgz`

## 0.6.5 — 6 out 2026

Planilha, Drive, calendário, Docs, Outlook, Entra, QuickBooks e o delete da lookup table passam a preencher as props que a receita já trazia.

- Google Sheets aceita `spreadsheet` ou `spreadsheet_id`, e `sheet` ou `sheet_name`.
- Drive copia arquivo, e-mail, papel e pasta. Calendar copia o calendário, a busca e o intervalo. Docs copia o documento.
- Outlook copia calendário, título e horário ao criar, listar ou apagar evento. Membros de grupo do Entra copiam o grupo.
- QuickBooks copia cliente, fornecedor, documento, datas e contas em invoice, bill, expense e vendor. Delete de lookup table copia a tabela e os ids.
- `migrador-workato-cliente-navegador-0.6.5.tgz`

## 0.6.4 — 6 out 2026

Repeat while com lista ou teto de voltas vira loop. Sleep com unidade vira espera. O Python que só sorteia nove dígitos sai traduzido.

- Repeat while que compara índice com o tamanho da lista, ou que tem um teto de voltas, vira `LOOP_ON_ITEMS`. A nota amarela `AVISO: repeat adaptado` diz o que mudou. Paginação, espera de relatório e espera de flag deixam o corpo em seguida, uma vez, com a mesma nota.
- `sleep 2.minutes` (e as outras unidades) vira espera em segundos. `sleep rand(...)` vira passo de código que sorteia na execução. `sleep(30);` continua espera.
- Python que só sorteia um número de nove dígitos (`randint(100000000, 999999999)`) vira o mesmo passo em JavaScript.
- Busca de registros da base Pipefy copia organização, tabela e o flag de concluídos para as props da peça.
- `migrador-workato-cliente-navegador-0.6.4.tgz`

## 0.6.3 — 5 out 2026

O modal do Slack que abre a view vira `views.open`, `views.update` ou `views.push`. Propriedade de projeto vira variável do iPaaS e o canvas lista o que criar.

- `block_kit_modals` (Slack e Slack bot) deixa de ser o trigger New Modal Interaction. Esse trigger começa um flow quando a pessoa envia ou fecha o modal; não abre o modal. O passo que abre sai como `custom_api_call`.
- A nota `AVISO: modal virou callback` lembra que os campos preenchidos saem nesse trigger, não na resposta do POST.
- Propriedade de projeto vira `{{variables['NOME']}}`. A nota `AVISO: variáveis` lista conta, projeto, token no código e credencial Omie.
- `migrador-workato-cliente-navegador-0.6.3.tgz`

## 0.6.2 — 5 out 2026

HTTP com conexão na Workato ganha nota amarela no canvas pedindo para recriar a autenticação. Pill interna do motor sai em colchete e o mapa ganha ajustes de prop.

- Step HTTP de receita com conexão Workato sai com a nota `REVISAR: conexão`. O piece HTTP do iPaaS não importa conexão e o step sai com `authType: "none"`.
- Pill interna (`formula_1.f1`, `loop_2.item['id']`) sai em colchete, sem virar `['output'].f1` no import.
- Uma prop do iPaaS pode juntar várias da Workato (Dropbox `path` = pasta + nome). Propriedade de conta Workato vira variável `{{variables['NOME']}}`.
- 108 operações do mapa com prop, `fixedProps` ou nota ajustados.
- `migrador-workato-cliente-navegador-0.6.2.tgz`

## 0.6.1 — 5 out 2026

O compilador de fórmulas cobre mais Ruby e resolve a fórmula só depois de o passo receber todas as props. Fórmula constante é avaliada na tradução e deixa de gerar passo de código.

- Fórmula sem pill que dá valor fixo vira o valor no campo, sem passo de código.
- `strftime` respeita o fuso. Índice negativo em lista, `where` com nulo, `to_currency` com unidade, precisão e separador, e `decode_base64` entram no catálogo. Código de país vira ISO.
- Comparar pill com literal numérico aceita a string numérica do outro lado e deixa nota.
- A fórmula espera os preenchimentos do passo (cabeçalhos, `searchValue`, props copiadas). Antes, isso criava um passo de código órfão.
- `migrador-workato-cliente-navegador-0.6.1.tgz`

## 0.6.0 — 1 out 2026

Fórmulas que ainda ficavam para revisar passam a sair prontas. Telefone de 12 dígitos vira um passo de código. Update de card sem nenhum campo não entra no fluxo: o canvas segue e uma nota guarda o passo original.

- Mês por extenso, horas, percentual, data de N dias atrás, `strftime`, início do mês e `split` entram no catálogo.
- Telefone com 12 dígitos ganha um 9 depois dos quatro primeiros. Outro comprimento fica igual.
- Código Python ou JavaScript da Workato aparece dentro do passo de código, junto do Ruby.
- Update sem valor de campo não é importado. A nota traz o número e o comentário do passo. Os campos vazios não apagam o que já está no card.
- Um passo sem mapa manda a receita para revisão, e o arquivo ainda traz os passos que já traduzem.
- `migrador-workato-cliente-navegador-0.6.0.tgz`

## 0.5.14 — 30 set 2026

O catch da Workato deixa de ser um router no fim do bloco. Cada passo do try segue quando dá certo e, se falha, executa o catch. O que vem depois do try só entra nesse sucesso.

- Uma falha não executa os passos seguintes do mesmo try.
- Se o catch termina em parar, esse caminho acaba no passo Parar.
- `migrador-workato-cliente-navegador-0.5.14.tgz`

## 0.5.13 — 29 set 2026

Antes de traduzir, o kit instala a versão mais nova do GitHub e tenta corrigir falha de rede, dependência ou smoke. Se não conseguir, pergunta e só então guia a atualização manual. Não traduz nessa espera.

- A primeira pergunta da receita é API do Workato ou JSON. O pipe vem depois.
- A conexão vem antes do convite de importar.
- Com o `*.flow.json` pronto, o tutor pergunta se pode copiar só esse arquivo para Downloads. O PNG não vai.
- O pill `cards_count` de `get_cards_by_field` sai como `count` da lista `data.cards`.
- `phase_id` `"0"` (formulário inicial) vira o id da fase cujo rótulo bate com o dropdown, no mesmo pipe.
- Campos de fase e do formulário inicial saem com o schema que o canvas desenha.
- `return_result` e `call_recipe` não geram um passo de código extra.
- Planilha (xlsx para csv) sai sem pacote npm e sem `Buffer`. `encode_base64` também.
- `stop` vira o passo Parar (`stopFlow`). O fluxo segue só no caminho que não parou.
- `migrador-workato-cliente-navegador-0.5.13.tgz`

## 0.5.12 — 28 set 2026

Planilha no code step declara o pacote `xlsx`. A skill `migrador-workato-sem-dependencia` reescreve esse passo sem pacote, quando o ambiente não instala npm.

- Python que lê xlsx e devolve csv sai com `xlsx` 0.18.5.
- A skill e o script `sem-dependencia.mjs` entram no kit.
- `migrador-workato-cliente-navegador-0.5.12.tgz`

## 0.5.11 — 25 set 2026

O tutor não muda. O motor traduz o que a 1.12.3 fechou no migrador oficial.

- Índice de lista (`pill[0]`, `pill[0]['campo']`) fica na datapill. Não vira Code JS.
- IFs irmãos viram um router que entra em todos os que casam. if / elsif / else entra só no primeiro.
- Catch que só para o job com erro: a continuação fica no Success do passo e o erro no Failure (`failFlow`). Catch que atualiza card, manda e-mail ou avisa no Slack continua no router do fim.
- `migrador-workato-cliente-navegador-0.5.11.tgz`

## 0.5.10 — 25 set 2026

O tutor fala menos. O diagnóstico deixa de tratar conector Pipefy de outra org como externo.

- Conector Pipefy: nome com `pipefy`, ou o OEM `new_connector_6`. Google Docs, Azure AD, WhatsApp, PDF e Omie não entram.
- Duas contas da mesma peça (Slack, planilha) não usam a mesma conexão. A configuração fica pendente. Pipefy segue uma service account.
- Pipe no GraphQL sai de `pipe(id:)` ou `pipe_id`, sem assumir a org 28.
- Sem argumentos, o transpile pede o uso. ID só digitado não aparece como conexão ligada.
- A lista de receitas diz quando o teto cortou o resultado.
- O chat pede o próximo passo em uma ou duas frases. Detalhe técnico só se a pessoa pedir ou se a etapa travar.
- `migrador-workato-cliente-navegador-0.5.10.tgz`

## 0.5.9 — 24 set 2026

O tutor não muda. O motor traduz o que a 1.12.1 fechou no migrador oficial.

- Email by Workato e SMS by Workato não viram SMTP, Gmail nem Twilio. Nota no canvas. O transpile termina em revisão manual.
- Base Pipefy (`create_record`, `record_field_update`) manda o id da tabela e os campos soltos. Lookup table do Workato não é essa base.
- PipeSign `getDocument` é POST GraphQL na Autentique, com nota `REVISAR: pipesign`.
- `js_eval` com `exports.main` e o Python de ids de nós saem em Code JS.
- Planilha com `is_top_left` e `col_N` sem cabeçalho sai com `first_row_headers` false.
- Data com `.days`, `.months` e `.years` entra no catálogo. `%` desconhecido (ex. `%03`) continua fórmula para revisar.
- `present?` e documento `mutation` / `query` compilam. Repeat while pelo índice da lista vira loop. Lista vazia não entra.
- Passo desligado não entra no canvas. `stop` encerra o ramo. `valid` do passo mapeado segue só a prop obrigatória. `ADD` de lista aceita pill no valor.
- `migrador-workato-cliente-navegador-0.5.9.tgz`

## 0.5.8 — 23 set 2026

O tutor não muda. O motor traduz o que a 1.12.0 fechou no migrador oficial.

- `parse_csv` sai como Code JS com as colunas nomeadas. `create_csv_lines` continua no piece-csv.
- `piece-pipefy` sai em `0.2.4` e `piece-subflows` em `0.7.0`.
- `updateFieldsValues` com um `ADD` vira `updateListField`.
- Variável Workato vai para o Storage, escopo Run. Lista é `add_to_list` de strings JSON.
- `try/catch` vira um router no fim do bloco. A mensagem aponta para `['error']['message']`.
- Logger, lista vazia, XLSX lido em Python e busca de card com `include_done` false saem em Code JS puro.
- HTTP preenche headers, query e auth. Arquivo compactado usa a prop `file`.
- Fórmula com `#{...}` compila.
- `migrador-workato-cliente-navegador-0.5.8.tgz`

## 0.5.7 — 23 set 2026

Recipe function sai como subflow (`callableFlow`, `callFlow`, `returnResponse`) em mode `simple`. O `flowId` do call continua o id da Workato. Nota no canvas para trocar pelo externalId no iPaaS.

- `migrador-workato-cliente-navegador-0.5.7.tgz`

## 0.5.6 — 23 set 2026

No início, o agente compara o `VERSION` local com o arquivo `VERSION` em `main` no GitHub. Se o GitHub estiver mais novo, avisa e segue. Falha de rede não trava a instalação.

A doc pública (PT e EN) manda abrir esse repositório, sem fixar o nome de um `.tgz`.

- `migrador-workato-cliente-navegador-0.5.6.tgz`

## 0.5.5 — 23 set 2026

O tutor não muda. O diagrama em PNG sai só na máquina (`mmdc` + Chrome). O kit não envia o Mermaid para kroki.io. Sem Chrome ou sem `mmdc`, segue sem PNG.

- `migrador-workato-cliente-navegador-0.5.5.tgz`

## Descontinuado — kit sem navegador — 23 set 2026

O pack `migrador-workato-cliente` (print + clique) sai de linha. Última versão: **0.4.3**.

- Kit vigente: `migrador-workato-cliente-navegador-0.5.4.tgz`.
- `npm run pack-cliente` gera só o pack com navegador. `--variant sem` recusa.
- A skill `/migrador-workato-cliente` vira stub e manda para `/migrador-workato-cliente-navegador`.
- Playbook e README da variante sem navegador ficam no repo como histórico.

## 0.4.3 e 0.5.4 — 23 set 2026

Os dois kits. O tutor não muda. O motor é o da 1.8.0. O passo `Repeat while` → `LOOP_ON_ITEMS` fica no migrador oficial; este kit não traz essa skill.

- Sem navegador: `migrador-workato-cliente-0.4.3.tgz`
- Com navegador: `migrador-workato-cliente-navegador-0.5.4.tgz`
- `*` vira multiplicação numérica, com nota. No Ruby, string `*` n repete o texto.
- `.to_currency(unit:, precision:, separator:)` vira `replace(format_currency(valor; unidade); "."; separador)`, com nota. O milhar continua vírgula. `delimiter` diferente de vírgula não entra.
- `.match?` de texto literal, sem flag e sem metacaractere, vira `contains`.

## 0.4.2 e 0.5.3 — 23 set 2026

Os dois kits. O tutor não muda. O motor é o da 1.7.0.

- Sem navegador: `migrador-workato-cliente-0.4.2.tgz`
- Com navegador: `migrador-workato-cliente-navegador-0.5.3.tgz`
- Fórmula que fica `TODO_FORMULA` ganha nota com o texto da receita e o passo.
- Passo desligado sem app não vira piece TODO.
- Omie sem URL sai com o endpoint. Token literal vira variável do projeto.

## 0.4.1 e 0.5.2 — 22 set 2026

Os dois kits. O tutor não muda. O motor dentro do `.tgz` passa a gravar a datapill com colchetes.

- Sem navegador: `migrador-workato-cliente-0.4.1.tgz`
- Com navegador: `migrador-workato-cliente-navegador-0.5.2.tgz`
- Formato: `{{trigger['data']['card']['id']}}`, `{{trigger['data']['new_value']}}`, `{{step_1['data']['card']['current_phase']['id']}}`
- O import insere `['output']`. Ponto vira `{trigger['output'].data.card.id}` e quebra no GraphQL.

## 0.5.1 — 21 set 2026 — só com navegador

Empacotado de manhã. A variante sem navegador permanece 0.4.0.

- Datapill de Pipefy no `flow.json` passa a usar a chave `data`, com ponto: `{{trigger.data.card.id}}`, `{{trigger.data.new_value}}`, `{{step_1.data.card.current_phase.id}}`.
- No import, o iPaaS (Activepieces a partir de 0.85.4) coloca `['output']` em volta. A chave que o GraphQL lê continua `data`.
- O texto da skill desta versão ainda documenta esse formato com ponto.

## 0.5.0 — 18 set 2026 — só com navegador

Resposta ao uso real: o tutor devolvia clique para a pessoa mesmo depois de ela pedir para o agente fazer.

- A instalação só anuncia “kit pronto” depois do smoke (`examples/smoke.recipe.json`).
- Antes do Import, um diagnóstico lê a receita (gatilho, cron, pipes, fases, conexões) sem chamar a API do Pipefy.
- O agente traduz quando a pessoa pede. Pergunta aberta fica para decisão de efeito externo: abrir o Chrome, ligar o MCP, publicar.
- O Chrome do agente abre depois do ok. O MCP Pipefy entra depois do login, com um bloco que explica o que faz. Sem o ok, o tutor segue no print.
- Estado da sessão em cinco campos: arquivo gerado, importação confirmada, configuração incompleta, lógica pendente, teste validado.
- O diagrama sai em PNG (`mmdc`). O arquivo do flow tem nome legível (`<slug>.flow.json`) em `output/`.

## 0.4.0 — 18 set 2026 — os dois kits

- O chat aceita `Conexão: <id>` (id da conexão iPaaS). O `flow.json` já sai com `{{connections['<id>']}}`.
- Playbooks e as páginas públicas (PT e EN) passam a explicar esse atalho.
- O motor do pacote já traz variáveis Workato, delay e o recorte de fórmula Ruby (entraram em 0.3.0 e 0.2.0).

## 0.3.0 — 18 set 2026 — tutor e duas variantes

- O agente vira tutor da jornada inteira: instalar, idioma, chave ou arquivo, traduzir, importar, conexões, teste.
- A primeira pergunta humana é o idioma: português, English ou español.
- Dois packs: sem navegador (print e clique) e com navegador (Chrome do agente só depois do ok).
- MCP do Pipefy só se a pessoa entrar no Chrome e autorizar. O pack não leva Bituca, MCP de iPaaS nem Chrome DevTools.
- Variável Workato no motor do pacote: valor que não muda vira step CODE; escrita em cadeia reta aponta para a última escrita; escrita dentro de loop ou ramo usa Storage com escopo Run.

## 0.2.0 — 17 set 2026

- Ordem fixa: instala, pergunta a fonte, age.
- Chave do API client abre o `.env` no editor do sistema (Bloco de notas, TextEdit ou `xdg-open`). O token não entra no chat.
- Arquivo: a pessoa envia os `.json`.
- No fim, o agente mostra o print anotado: pipe, Integrations, Import.
- Entram as páginas para Help Center e Developers (`docs/migrar-receitas-workato.md` e `docs/migrate-workato-recipes.md` dentro do pack).
- `sleep` e `N.seconds.from_now` viram o delay do iPaaS. Um recorte de fórmula Ruby vira JavaScript no step. Ruby fora desse recorte continua marcado para revisão.

## 0.1.0 — 15 set 2026

Primeiro kit, no recorte da call com CS.

- Motor, mapas, skill e playbook num `.tgz`. Sem skills do pipe interno, sem `AGENTS.md`, sem `.env`.
- A pessoa manda um `.json` ou um id com `WORKATO_API_KEY`.
- Saída: `flow.json`, diagrama e descrição. A importação é manual, no pipe que ela escolher.
- A API usada é a do workspace (`GET /api/recipes`), com a chave dela.

## De onde saiu

Versões fechadas no chat Client version of migrator (`8fdc4335-9b7e-4ff0-87fb-2dfe5bd7624c`). O `Conexão: <id>` e o salto para 0.4.0 vieram de Connection setup and migration (`54e4a1e0-9672-4719-8f14-53912b359455`). A troca de `output` por `data` veio de Datapill mapping issue (`a47add13-c8d4-4ae9-aa5b-f66b9f37c953`).
