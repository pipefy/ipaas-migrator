// Constroi um export Activepieces a partir da receita Workato parseada.
// Schema calibrado contra um flow real exportado (schemaVersion "20").
// Marca com TODO tudo que exige revisao (Ruby, formulas complexas, ops nao mapeadas).

import type {
  Kb,
  MapEntry,
  MapTarget,
  ParsedStep,
  ParsedRecipe,
  PipePhase,
  SlimPiece,
  WorkatoCondition,
  WorkatoConditionsInput,
} from './types.ts';
import { collapseOpKey, lookupMap, withInheritedPropMap } from './collapse.ts';
import { InvalidCompositionInputError, InvalidFlowGraphError, isBlockingDiagnostic, uniqueDiagnostics, type MigrationDiagnostic } from './diagnostics.ts';
import { OMIE_APP_KEY, OMIE_APP_SECRET, omieActionName, omieHttpInput } from './omie-http.ts';
import { csvParseCode, csvParsePlan } from './csv-parse.ts';
import {
  CSV_PIECE,
  CSV_PIECE_VERSION,
  CSV_READ_ACTION,
  readCsvNativePlan,
  readFileContentLine,
  type ReadCsvNativePlan,
} from './read-csv-file.ts';
import { wrapJsEvalMain } from './js-eval.ts';
import { commissionPythonCode } from './commission-report.ts';
import {
  excelHeaderDetectCsvCode,
  isExcelHeaderDetectCsvPython,
  isXlsxToCsvPython,
  xlsxSheetName,
  xlsxToCsvPureCode,
} from './xlsx-csv.ts';
import { isTableRecordsPagePython, tableRecordsPageCode } from './table-records-page.ts';
import { resolveZeroPhaseInput } from './phase-id.ts';
import {
  PIPEFY_PIECE_VERSION,
  PIPEFY_PIPE_ID_MARKER,
  pipefyPropertySettings,
  publicExportPipeReport,
  replaceGraphqlQuery,
  updateListFieldFromGraphql,
  withPipefyCardFields,
} from './pipefy-piece.ts';
import type { UpdateListFieldAdd } from './pipefy-piece.ts';
import {
  dynamicPropertySettings,
  callableParameterNames,
  resultLabelsFromSchema,
  shapeCallFlow,
  shapeCallableFlow,
  shapeReturnResponse,
  SUBFLOW_PIECE_VERSION,
} from './subflow.ts';
import { parseRubyRandomSleep, parseRubySleep, randomSleepCode, resolveRubySleep, resolveWaitUntilTime } from './delay.ts';
import {
  convertPills,
  containsMigrationMarker,
  detectRubyMethods,
  hasPill,
  isRubyExpression,
  parseIncludeFormula,
  peelTrailingCaseMethod,
  CATCH_ERROR_TOKEN,
  stepBindingName,
  wrapApCase,
  bracketizePills,
  wrapApFormula,
  type JobContextHits,
  type StepBinding,
  type StepNameMap,
} from './datapills.ts';
import {
  compileRubyExpression,
  rubyFloatText,
  CURRENCY_NOTE,
  DECODE_B64_NOTE,
  EQ_NOTE,
  MULTIPLY_NOTE,
  PHONE_NOTE,
  newBindingRegistry,
  renderHelpers,
  type BindingRegistry,
} from './ruby-expr.ts';
import {
  hoistEmbeddedLookups,
  parseWholeLookupFormula,
  type ParsedLookup,
} from './lookup-formula.ts';
import { scheduleCronTodo, workatoScheduleToCron } from './schedule-cron.ts';
import {
  firstPill,
  indexVariables,
  isEmptyListDeclare,
  itemSuffix,
  parseVarName,
  readsOf,
  scalarFieldReads,
  scalarStorageKey,
  BATCH_INDEX_PILL,
  rewriteBatchIndex,
  SOURCE_KEY,
  VAR_PROVIDER,
  updateFields,
  variableOp,
  writesValue,
  type VarDecl,
  type VarIndex,
} from './variables.ts';
import {
  listBatchCode,
  listBatchFields,
  type ListBatchComputed,
  listItemCode,
  listItemJson,
  listReadCode,
  storeGetRef,
  variableCode,
  writtenFields,
  FIELDS_KEY,
  PREV_KEY,
  SOURCE_INPUT_KEY,
  STORE_PIECE,
  STORE_SCOPE,
} from './variable-steps.ts';

export interface BuildResult {
  flow: any; // wrapper de export do AP
  todos: string[];
  diagnostics: MigrationDiagnostic[];
}

interface LoopScope {
  /** template da colecao iterada, ex. `{{step_3.nodes}}`. */
  collection: string;
  /** referencia do item, ex. `loop_2.item`. */
  item: string;
}

interface Ctx {
  merged: Record<string, MapEntry>;
  kb: Map<string, SlimPiece>;
  asToName: StepNameMap;
  /** Duplicate source aliases cannot select a step unambiguously. */
  ambiguousAs: Set<string>;
  /** Origens desativadas: consumidor ativo recebe diagnostico, sem valor inventado. */
  skippedAs: Set<string>;
  /** Receita com Teams: passo `skip` entra no canvas com `skip: true`. */
  preserveSkipped: boolean;
  /** `as` do gatilho Workbot. Pills `parameters.*` viram `queryParams`. */
  teamsBotTriggerAs?: string;
  /** Saída do último find_team_member, para o envio da mensagem. */
  teamsUserPill?: string;
  /** `as` de workato_list que um foreach percorre. */
  loopedListLines: Set<string>;
  /**
   * Foreach abertos no ponto atual da construcao, de fora para dentro. Pills de
   * "item atual" resolvem contra o mais interno que itera aquela colecao.
   */
  loopScope: LoopScope[];
  piecesUsed: Set<string>;
  todos: string[];
  diagnostics: MigrationDiagnostic[];
  canvasNotes: PendingCanvasNote[];
  /** Nota de update vazio ainda sem passo seguinte para ancorar. */
  noteAnchorPending?: number;
  /** Nome e id da receita, para pills `job_context` que não apontam para um passo. */
  recipeName: string;
  recipeId?: string;
  jobContextHits: JobContextHits;
  jobContextNoted: JobContextHits;
  counter: { n: number };
  /** Sequência dos nomes gerados (`formula_1`, `var_get_2`). Zera a cada flow. */
  nameSeq: number;
  /** Nomes já reservados neste flow. O canvas do iPaaS usa `name` como id do nó. */
  takenNames: Set<string>;
  /**
   * Steps CODE de formula criados para o step que esta sendo montado. Quem
   * monta a cadeia (buildChain / gateOnTriggerFilter) os encadeia ANTES dele.
   */
  pendingCode: any[];
  /** Provenance of composed formula parts, tied to an exact generated object slot. */
  composedFormulas?: WeakMap<object, Map<string, ComposedFormula>>;
  /** Variaveis Workato da receita e a estrategia escolhida para cada uma. */
  vars: VarIndex;
  /** Cache linear de `store/get` ja emitidos no escopo atual (chave -> nome `var_get_*`). */
  storeGetCache: Map<string, string>;
  /** Valor dinamico (ex. array de split/Code) recem-gravado por `store/put` neste escopo linear. */
  storeRecentValue: Map<string, string>;
  /** Pilha de chaves gravadas dentro de blocos (router/loop/try) para invalidacao no escopo pai. */
  storeWriteTrackers: Set<string>[];
  /** Labels do result_schema da recipe function, para o returnResponse. */
  subflowResultLabels: Map<string, string>;
  /** Code no começo que lê os parâmetros do callable em `trigger`, sem a chave `parameters`. */
  callableParams?: { stepName: string; fields: string[] };
  /** Ação RecipeOps (`workato_app/*`) omitida: o callable ganha `execution_datetime`. */
  omittedRecipeOps?: boolean;
  /** `read_file` que alimenta Python/Ruby: vira file-helper `read_file` base64. */
  base64FileReads: WeakSet<ParsedStep>;
  /** Fases do schema Workato, para trocar phase_id "0" pelo id do formulário inicial. */
  phasesByPipe: PipePhase[];
  connectionsByProvider: Record<string, string>;
  /** Variavel iPaaS (`CLIENT_ID`) → origem (propriedade de projeto, token, Omie). */
  projectVariables: Map<string, string>;
  /** Ids de data table Workato que já ganharam sticky note neste flow. */
  notedDataTableIds: Set<string>;
  /** Lookup tables Workato usadas no flow (id ou nome) e o primeiro passo que as usa; uma nota de virada por flow. */
  lookupTables: Map<string, string>;
  /** Passos `tables-find-records` vindos de lookup table: o delete lê o primeiro registro por um check_found. */
  lookupFindSteps: Set<string>;
  /** Metadados dos passos TODO (opKey Workato), para notas de revisão. */
  todoStepMeta: Map<string, { opKey: string; displayName: string }>;
  /** `as` de create_list elidido por retargetSizedListForeach. */
  elidedSizedCreateLists: Set<string>;
  /** read_file que só alimenta upload_attachment: o upload recebe a URL e o passo sai. */
  absorbedSteps: Set<ParsedStep>;
  /** Uma nota por flow: organizationId do Pipefy só alimenta o dropdown. */
  pipefyOrgNoted?: boolean;
  /** Defaults Pipefy inferidos da própria receita (org/pipe únicos e mapa fase→pipe). */
  pipefyDefaults: { orgId?: string; pipeId?: string; phaseToPipe: Map<string, string> };
  /** Abas textuais do Google Sheets já anotadas neste flow. */
  notedSheetNames: Set<string>;
  /** Campos de catch sem equivalente (`retry_count`, `uuid`). */
  catchFieldGaps: Set<string>;
}

interface ComposedFormula {
  rendered: string;
  parts: string[];
  separator: string;
}

interface PendingCanvasNote {
  id: string;
  kind: 'CATCH' | 'STOP' | 'JOB' | 'SECRET' | 'FORMULA' | 'SUBFLOW' | 'EMAIL' | 'SMS' | 'SCHEDULE' | 'UPDATE' | 'CONNECTION' | 'MODAL' | 'VARS' | 'REPEAT' | 'LOOKUP' | 'TABLE' | 'TEMPLATE' | 'SOAP' | 'GRAPHQL' | 'MAPPER' | 'PROP' | 'DOCS' | 'SHEETS' | 'HTTP' | 'TRIGGER' | 'PHASE' | 'PIPEFY_API' | 'UNMAPPED';
  content: string;
  anchorStepName?: string;
}

/** Sentinel for piece/action/trigger names the transpiler could not resolve. */
const TODO_PIECE = 'TODO';

const PIPEFY_PIECE = '@activepieces/piece-pipefy';
const SUBFLOW_PIECE = '@activepieces/piece-subflows';
const PIPEFY_PAYLOAD_ROOT = 'data';
const PIPEFY_GET_CARD_PAYLOAD_ROOT = 'data.card';
const PIPEFY_GET_RECORD_PAYLOAD_ROOT = 'data.record';
const PIPEFY_CREATE_CARD_PAYLOAD_ROOT = 'data.createCard.card';
const PIPEFY_CREATE_RECORD_PAYLOAD_ROOT = 'data.createTableRecord.record';
// custom_api_call devolve o envelope HTTP ({ status, headers, body }), sem o
// `data` das outras ações; a resposta GraphQL fica em `body.data`.
const PIPEFY_HTTP_RESPONSE_ROOT = 'body.data';
/** Lista de registros da piece: `nodes`/`record_fields` da Workato. A propriedade (`report_value` ou `value`) fica. */
const RECORD_LIST_ALIAS: ReadonlyMap<string, string> = new Map([
  ['nodes', 'records'],
  ['record_fields', 'fields'],
]);

function pipefyOutputRoot(targetName: string | undefined): string {
  if (targetName === 'getCardById') return PIPEFY_GET_CARD_PAYLOAD_ROOT;
  if (targetName === 'getRecordById') return PIPEFY_GET_RECORD_PAYLOAD_ROOT;
  if (targetName === 'createCard') return PIPEFY_CREATE_CARD_PAYLOAD_ROOT;
  if (targetName === 'createRecord') return PIPEFY_CREATE_RECORD_PAYLOAD_ROOT;
  if (targetName === 'custom_api_call') return PIPEFY_HTTP_RESPONSE_ROOT;
  return PIPEFY_PAYLOAD_ROOT;
}

/** Foreach da lista do CSV nativo: `column_N` no item vira o nome do header. */
function csvForeachAlias(ctx: Ctx, source: string | undefined): ReadonlyMap<string, string> | undefined {
  const dp = source ? firstPill(source) : null;
  if (!dp?.line) return undefined;
  const binding = ctx.asToName.get(String(dp.line));
  if (!binding || typeof binding === 'string' || !binding.segmentAlias?.size) return undefined;
  return binding.segmentAlias;
}

const CODE_OUTPUT_OPS = new Set([
  'py_eval/invoke_custom_py_code',
  'js_eval/invoke_custom_js_code',
  'workato_custom_code/invoke_custom_ruby_code',
]);

function bindAs(ctx: Ctx, as: string | undefined, name: string, step: ParsedStep): void {
  const opKey = step.opKey ?? (step.provider && step.name ? `${step.provider}/${step.name}` : undefined);
  const target = opKey ? lookupMap(ctx.merged, opKey)?.target : undefined;
  if (target?.piece === SUBFLOW_PIECE && target.name === 'callableFlow' && name === 'trigger') {
    const fields = callableParameterNames(step.input);
    if (fields.length) {
      const stepName = reserveName(ctx, `step_${ctx.counter.n++}`);
      ctx.callableParams = { stepName, fields };
      if (as) ctx.asToName.set(as, { name: stepName, stripHead: 'parameters' });
    } else if (as) {
      ctx.asToName.set(as, { name, stripHead: 'parameters' });
    }
    return;
  }
  if (!as) return;
  const collapsed = opKey ? collapseOpKey(opKey) : undefined;
  if (collapsed === 'file_connector/read_file' && ctx.base64FileReads.has(step)) {
    ctx.asToName.set(as, { name });
    return;
  }
  if (collapsed === 'workato_list/create_list') {
    ctx.asToName.set(as, { name, headAlias: { from: 'list', to: 'items' } });
    return;
  }
  if (isJsonParseOp(collapsed) && splitDocumentSource(step.input ?? {})) {
    ctx.asToName.set(as, { name, headAlias: { from: 'document.array', to: 'itens' } });
    return;
  }
  if (collapsed === 'workato_list/accumulate_list_items' && ctx.loopedListLines.has(as)) {
    ctx.asToName.set(as, { name, headAlias: { from: 'list_items', to: 'items' } });
    return;
  }
  if (collapsed?.startsWith('graphql/')) {
    ctx.asToName.set(as, { name, outputRoot: pipefyOutputRoot(PIPEFY_GRAPHQL_TARGET.name) });
    return;
  }
  // O HTTP da Workato chama o payload de `response`. O send_request devolve em `body`.
  if (target?.piece === '@activepieces/piece-http' && target.name === 'send_request') {
    ctx.asToName.set(as, { name, headAlias: { from: 'response', to: 'body' } });
    return;
  }
  // O `output` do path Workato e o hash devolvido pelo codigo; no Code do iPaaS o retorno e o
  // proprio step, e o import v20 insere `['output']`. So o primeiro `output` sai.
  if (opKey && CODE_OUTPUT_OPS.has(collapsed ?? '') && lookupMap(ctx.merged, opKey)?.builtin === 'code') {
    ctx.asToName.set(as, { name, stripHead: 'output' });
    return;
  }
  if (collapsed === 'csv_parser/create_csv_lines' && csvLinesPlan(step.input)) {
    ctx.asToName.set(as, { name, headAlias: { from: 'csv_lines', to: 'csv' } });
    return;
  }
  if (collapsed === 'csv_parser/parse_csv') {
    const native = readCsvNativePlan(step.input);
    if (native) {
      ctx.asToName.set(as, {
        name,
        headAlias: { from: 'lines', to: 'rows' },
        ...(native.segmentAlias.size ? { segmentAlias: native.segmentAlias } : {}),
      });
      return;
    }
  }
  if (
    target?.piece === OUTLOOK_CALENDAR_PIECE &&
    (target.name === 'custom_api_call' ||
      (target.name === 'create_event' && outlookCreateEventNeedsCustomApiCall(step.input ?? {})))
  ) {
    ctx.asToName.set(as, {
      name,
      outputRoot: 'body',
      segmentAlias: OUTLOOK_GRAPH_OUTPUT_ALIAS,
    });
    return;
  }
  if (target?.piece === '@activepieces/piece-pipedrive') {
    if (target.name === 'create-deal' || target.name === 'update-deal' || target.name === 'create-note') {
      ctx.asToName.set(as, { name, outputRoot: 'data' });
      return;
    }
    if (target.name === 'custom_api_call') {
      ctx.asToName.set(as, { name, outputRoot: 'body' });
      return;
    }
  }
  const cardsByField =
    target?.name === 'getCardsByFieldValue' && !includeDoneIsFalse(step.input ?? {});
  const recordList = target?.name === 'getRecordsByFieldValue' || target?.name === 'getRecordsByFilter';
  ctx.asToName.set(
    as,
    target?.piece === PIPEFY_PIECE
      ? {
          name,
          outputRoot: pipefyOutputRoot(target.name),
          ...(cardsByField ? { actionName: 'getCardsByFieldValue' as const } : {}),
          ...(recordList ? { segmentAlias: RECORD_LIST_ALIAS } : {}),
        }
      : name,
  );
}

/**
 * `actionName` do marcador de `repeat`/`while`. Compartilha o `pieceName: TODO`
 * (o step tem de ficar invalido), mas se distingue de uma operacao que faltou
 * mapear: aqui a limitacao e da plataforma, o AP so itera colecao.
 */
const REPEAT_ACTION = 'REPEAT_UNSUPPORTED';

/** resolve pill de "item atual" contra o foreach mais interno da colecao. */
function loopItemResolver(ctx: Ctx) {
  return (collection: string): string | undefined => {
    for (let i = ctx.loopScope.length - 1; i >= 0; i--) {
      if (ctx.loopScope[i]!.collection === collection) return ctx.loopScope[i]!.item;
    }
    ctx.todos.push(
      `LISTA (${collection}): pill de "item atual" sem foreach correspondente; ` +
        'traduzida como primeiro item ([0]), igual ao Workato. Conferir se era para iterar.',
    );
    return undefined;
  };
}

function pills(input: string, ctx: Ctx, resolve = loopItemResolver(ctx)): string {
  return convertPills(input, ctx.asToName, resolve, {
    recipeName: ctx.recipeName,
    recipeId: ctx.recipeId,
    jobContextHits: ctx.jobContextHits,
    skippedAs: ctx.skippedAs,
    teamsBotTriggerAs: ctx.teamsBotTriggerAs,
    invalidAs: ctx.ambiguousAs,
    projectVariables: ctx.projectVariables,
    catchFieldGaps: ctx.catchFieldGaps,
  });
}

const ERR = () => ({
  retryOnFailure: { value: false },
  continueOnFailure: { value: false },
});

/** HTTP no host Pipefy vira a URL do GraphQL. ST fica no host do tenant, sem /resource. */
function pipefyGraphqlUrl(url: string): string | null {
  if (!/pipefy\.com/i.test(url)) return null;
  const host = url.match(/^(https?:\/\/[^/]*pipefy\.com)/i)?.[1];
  if (!host) return url;
  if (/\/\/api\.pipefy\.com/i.test(host) || /\/\/app\.pipefy\.com/i.test(host)) {
    return url.replace(/\/resource\b.*$/i, '/graphql');
  }
  return `${host}/graphql`;
}

const FLOW_HELPER_PIECE = '@activepieces/piece-flow-helper';

function isFallibleStep(step: any): boolean {
  return step?.type === 'PIECE' || step?.type === 'CODE';
}

// lastUpdatedDate e obrigatorio (z.string()) em trigger e em cada step (schema AP).
let NOW = '1970-01-01T00:00:00.000Z';

const TEAMS_PIECE = '@activepieces/piece-microsoft-teams';
const TEAMS_PIECE_VERSION = '0.7.3';

function pieceVersion(ctx: Ctx, pieceName: string): string {
  if (pieceName === PIPEFY_PIECE) return PIPEFY_PIECE_VERSION;
  if (pieceName === SUBFLOW_PIECE) return SUBFLOW_PIECE_VERSION;
  if (pieceName === TEAMS_PIECE) return TEAMS_PIECE_VERSION;
  return ctx.kb.get(pieceName)?.version ?? '~latest';
}

/** propertySettings: cada input vira {type:'MANUAL'} (como no export real). */
function propertySettings(input: Record<string, any>): Record<string, any> {
  const ps: Record<string, any> = {};
  for (const k of Object.keys(input)) ps[k] = { type: 'MANUAL' };
  return ps;
}

function subflowPropertySettings(actionName: string, input: Record<string, any>): Record<string, any> {
  const ps = propertySettings(input);
  if (actionName === 'callFlow' && input.flowProps?.payload && typeof input.flowProps.payload === 'object') {
    const defaultValue: Record<string, string> = {};
    for (const key of Object.keys(input.flowProps.payload)) defaultValue[key] = '1234';
    ps.flowProps = dynamicPropertySettings('flowProps', 'payload', 'Payload', defaultValue);
  }
  if (actionName === 'callableFlow') {
    ps.exampleData = dynamicPropertySettings('exampleData', 'sampleData', 'Sample Data');
  }
  if (actionName === 'returnResponse') {
    ps.response = dynamicPropertySettings('response', 'response', 'Response');
  }
  return ps;
}

function withDynamicDropdownSettings(
  ctx: Ctx,
  target: MapTarget,
  input: Record<string, any>,
  base: Record<string, any>,
): Record<string, any> {
  const propTypes = targetPropTypes(ctx, target);
  for (const [key, value] of Object.entries(input)) {
    const type = propTypes.get(key);
    if ((type === 'DROPDOWN' || type === 'MULTI_SELECT_DROPDOWN') && hasDynamicPillValue(value)) {
      base[key] = { type: 'DYNAMIC' };
    }
  }
  return base;
}

function settingsFor(
  pieceName: string,
  actionName: string,
  input: Record<string, any>,
  ctx?: Ctx,
  kind: 'action' | 'trigger' = 'action',
): Record<string, any> {
  const base = pieceName === SUBFLOW_PIECE ? subflowPropertySettings(actionName, input) : propertySettings(input);
  return ctx ? withDynamicDropdownSettings(ctx, { piece: pieceName, name: actionName, kind }, input, base) : base;
}

function jsItemPath(path: string[]): string {
  if (!path.length) return 'item';
  return `item?.${path.map((part) => `[${JSON.stringify(part)}]`).join('?.')}`;
}

interface BatchMapField {
  key: string;
  kind: 'item' | 'fixed';
  path?: string[];
  value?: unknown;
}

function legacyDataPillPath(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const m = value.trim().match(/^#\{_\('data\.([^']+)'\)\}$/);
  return m ? m[1]! : null;
}

function parseBatchObjectFields(
  obj: Record<string, unknown>,
  stripColPrefix: boolean,
): { source: string; fields: BatchMapField[] } | null {
  const explicit = obj[SOURCE_KEY];
  const source =
    typeof explicit === 'string' && (explicit.includes('_dp(') || legacyDataPillPath(explicit))
      ? explicit
      : inferBatchSource(obj);
  if (!source) return null;
  const legacySourcePath = legacyDataPillPath(source);
  const fields: BatchMapField[] = [];
  for (const [rawKey, value] of Object.entries(obj)) {
    if (rawKey === SOURCE_KEY || value === '=skip') continue;
    const key = stripColPrefix ? rawKey.replace(/^col_/, '') : rawKey;
    const suffix = itemSuffix(value);
    if (suffix && typeof value === 'string' && PURE_DP.test(value)) {
      fields.push({ key, kind: 'item', path: suffix });
      continue;
    }
    const legacyVal = legacySourcePath ? legacyDataPillPath(value) : null;
    if (legacyVal && legacyVal.startsWith(`${legacySourcePath}.first.`)) {
      const rest = legacyVal.slice(`${legacySourcePath}.first.`.length).split('.').filter(Boolean);
      if (rest.length) {
        fields.push({ key, kind: 'item', path: rest });
        continue;
      }
    }
    if (!blankProp(value)) {
      fields.push({ key, kind: 'fixed', value });
    }
  }
  return fields.length ? { source, fields } : null;
}

function buildBatchMapCodeStep(
  ctx: Ctx,
  display: string,
  entries: Array<{ outKey: string; source: string; fields: BatchMapField[] }>,
): string {
  const codeName = reserveName(ctx, `list_map_${++ctx.nameSeq}`);
  const rawInputs: Record<string, unknown> = {};
  const lines: string[] = [
    'export const code = async (inputs) => {',
    '  const toArray = (v) => {',
    "    if (Array.isArray(v)) return v;",
    "    if (typeof v === 'string' && v.trim().startsWith('[')) { try { return JSON.parse(v); } catch { return []; } }",
    '    return [];',
    '  };',
  ];
  const returnKeys: string[] = [];
  entries.forEach((entry, idx) => {
    const srcInputKey = entries.length === 1 ? 'source' : `source_${idx}`;
    rawInputs[srcInputKey] = entry.source;
    const props: string[] = [];
    entry.fields.forEach((f, fIdx) => {
      if (f.kind === 'item') {
        props.push(`      ${JSON.stringify(f.key)}: ${jsItemPath(f.path ?? [])},`);
      } else {
        const fixedKey = `fixed_${idx}_${fIdx}`;
        rawInputs[fixedKey] = f.value;
        props.push(`      ${JSON.stringify(f.key)}: inputs[${JSON.stringify(fixedKey)}],`);
      }
    });
    const varName = `list_${idx}`;
    lines.push(`  const ${varName} = toArray(inputs[${JSON.stringify(srcInputKey)}]).map((raw) => {`);
    lines.push("    const item = typeof raw === 'string' && raw.trim().startsWith('{') ? JSON.parse(raw) : raw;");
    lines.push('    return {');
    lines.push(...props);
    lines.push('    };');
    lines.push('  });');
    returnKeys.push(`    ${JSON.stringify(entry.outKey)}: ${varName},`);
  });
  lines.push('  return {');
  lines.push(...returnKeys);
  lines.push('  };');
  lines.push('};');

  const input = resolveFormulas(deepConvert(rawInputs, ctx), ctx, codeName, rawInputs);
  ctx.pendingCode.push(codeStep(codeName, display, input, lines.join('\n'), !hasTodoMarker(input)));
  return codeName;
}

/**
 * Converte objetos de lista com `____source` dentro de `callFlow`/`returnResponse`
 * em um passo Code `.map(...)` anterior, evitando vazar `____source` e `[0]`.
 */
function expandSubflowBatchLists(
  value: unknown,
  ctx: Ctx,
  stepName: string,
): unknown {
  const entries: Array<{ outKey: string; source: string; fields: BatchMapField[] }> = [];
  const placeholders = new Map<string, string>();
  const walk = (node: unknown, pathLabel: string): unknown => {
    if (Array.isArray(node)) return node.map((item, i) => walk(item, `${pathLabel}_${i}`));
    if (!node || typeof node !== 'object') return node;
    const obj = node as Record<string, unknown>;
    if (SOURCE_KEY in obj) {
      const parsed = parseBatchObjectFields(obj, false);
      if (parsed) {
        const outKey = pathLabel || `list_${entries.length}`;
        const token = `__SUBFLOW_LIST_PLACEHOLDER_${entries.length}__`;
        entries.push({ outKey, source: parsed.source, fields: parsed.fields });
        placeholders.set(token, outKey);
        return token;
      }
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) out[k] = walk(v, k);
    return out;
  };
  const replaced = walk(value, '');
  if (!entries.length) return value;
  const codeName = buildBatchMapCodeStep(ctx, `Montar listas (${stepName})`, entries);
  const substitute = (node: unknown): unknown => {
    if (typeof node === 'string' && placeholders.has(node)) {
      const outKey = placeholders.get(node)!;
      const escaped = outKey.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
      return `{{${codeName}['${escaped}']}}`;
    }
    if (Array.isArray(node)) return node.map(substitute);
    if (!node || typeof node !== 'object') return node;
    return Object.fromEntries(Object.entries(node as Record<string, unknown>).map(([k, v]) => [k, substitute(v)]));
  };
  return substitute(replaced);
}

function applySubflowAction(
  opKey: string,
  actionName: string,
  sourceInput: Record<string, any>,
  ctx: Ctx,
  name: string,
): Record<string, any> | null {
  if (!opKey.includes('recipe_function/')) return null;
  if (actionName === 'callFlow') {
    const asyncCall = opKey.endsWith('/call_recipe_async');
    const shaped = shapeCallFlow(sourceInput, asyncCall);
    if (shaped.flowIdNote) {
      ctx.todos.push(`SUBFLOW (${name}): ${shaped.flowIdNote}`);
      pushReviewNote(ctx, 'SUBFLOW', shaped.flowIdNote, '', name);
    }
    const expanded = expandSubflowBatchLists(shaped.input.flowProps, ctx, name);
    shaped.input.flowProps = resolveFormulas(deepConvert(expanded, ctx), ctx, name, sourceInput.parameters);
    return shaped.input;
  }
  if (actionName === 'returnResponse') {
    const shaped = shapeReturnResponse(sourceInput, ctx.subflowResultLabels);
    const expanded = expandSubflowBatchLists(shaped.response, ctx, name);
    shaped.response = resolveFormulas(deepConvert(expanded, ctx), ctx, name, sourceInput.result);
    return shaped;
  }
  return null;
}

/** `input` de if/elsif/while_condition e `filter` do trigger, sem assumir formato. */
function asConditionsInput(value: unknown): WorkatoConditionsInput | undefined {
  return value && typeof value === 'object' ? (value as WorkatoConditionsInput) : undefined;
}

function conditionsOf(input: WorkatoConditionsInput | undefined): WorkatoCondition[] {
  return Array.isArray(input?.conditions) ? input.conditions : [];
}

/** `as` do declare que este passo escreve, se ele for uma escrita de variavel. */
function writtenVariable(step: ParsedStep, ctx: Ctx): VarDecl | undefined {
  const op = variableOp(step);
  if (!op) return undefined;
  const as = op === 'declare' ? step.as : parseVarName(step.input?.name)?.declareAs;
  return as ? ctx.vars.decls.get(as) : undefined;
}

/**
 * pre-pass: nomeia cada action/trigger (resolve data pills por `as`) e anota,
 * em cada passo, qual step carrega o valor atual de cada variavel `linear`.
 *
 * `varState` e atualizado DEPOIS de tirar o snapshot: a propria escrita precisa
 * enxergar o valor anterior para fazer o merge.
 */
function assignNames(
  step: ParsedStep,
  ctx: Ctx,
  isRoot: boolean,
  varState: Map<string, string> = new Map(),
): void {
  if (step.skip && step.as && !ctx.preserveSkipped) ctx.skippedAs.add(step.as);

  if (isRoot) {
    step.apName = 'trigger';
    reserveName(ctx, step.apName);
    bindAs(ctx, step.as, 'trigger', step);
  } else if (step.keyword === 'foreach') {
    step.apName = `loop_${ctx.counter.n++}`;
    reserveName(ctx, step.apName);
    if (step.as) {
      const alias = csvForeachAlias(ctx, step.source);
      ctx.asToName.set(
        step.as,
        alias?.size ? { name: `${step.apName}.item`, segmentAlias: alias } : `${step.apName}.item`,
      );
    }
  } else if (step.keyword === 'if') {
    step.apName = `router_${ctx.counter.n++}`;
    reserveName(ctx, step.apName);
  } else if (step.keyword === 'repeat') {
    // Sem equivalente no AP, mas o `as` precisa de nome: o corpo referencia
    // `<as>.index`, e sem registro isso vazaria o hash cru no template.
    step.apName = `repeat_${ctx.counter.n++}`;
    reserveName(ctx, step.apName);
    if (step.as) ctx.asToName.set(step.as, step.apName);
  } else if (step.opKey && (step.keyword === 'action' || step.keyword === 'trigger') && !ctx.absorbedSteps.has(step)) {
    step.apName = `step_${ctx.counter.n++}`;
    reserveName(ctx, step.apName);
    bindAs(ctx, step.as, step.apName, step);
  }

  if (varState.size) step.varSnapshot = new Map(varState);
  const written = step.skip ? undefined : writtenVariable(step, ctx);
  if (written?.strategy === 'linear' && step.apName && writesValue(step)) varState.set(written.as, step.apName);

  step.children.forEach((c) => assignNames(c, ctx, false, varState));
}

function deepConvert(val: any, ctx: Ctx): any {
  if (typeof val === 'string') return pills(val, ctx);
  if (Array.isArray(val)) return val.map((v) => deepConvert(v, ctx));
  if (val && typeof val === 'object') {
    const o: Record<string, any> = {};
    for (const [k, v] of Object.entries(val)) o[k] = deepConvert(v, ctx);
    return o;
  }
  return val;
}

function getPath(obj: any, path: string): any {
  return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

function operationDef(ctx: Ctx, target: MapTarget | null | undefined) {
  if (!target) return undefined;
  const piece = ctx.kb.get(target.piece);
  const pool = target.kind === 'trigger' ? piece?.triggers : piece?.actions;
  return pool?.find((operation) => operation.name === target.name);
}

/** props validas (nomes) da action/trigger alvo, via KB. */
function validPropsOf(ctx: Ctx, target?: MapTarget | null): Set<string> {
  const set = new Set<string>();
  operationDef(ctx, target)?.props.forEach((prop) => set.add(prop.name));
  return set;
}

function targetPropTypes(ctx: Ctx, target?: MapTarget | null): Map<string, string | undefined> {
  const result = new Map<string, string | undefined>();
  operationDef(ctx, target)?.props.forEach((prop) => result.set(prop.name, prop.type));
  return result;
}

function filePropNames(ctx: Ctx, target?: MapTarget | null): Set<string> {
  const names = new Set<string>();
  for (const [name, type] of targetPropTypes(ctx, target)) {
    if (type === 'FILE') names.add(name);
  }
  return names;
}

function missingRequiredProps(ctx: Ctx, target: MapTarget, input: Record<string, any>): string[] {
  return (operationDef(ctx, target)?.props ?? [])
    .filter((prop) => prop.required && (input[prop.name] === undefined || input[prop.name] === ''))
    .map((prop) => prop.name);
}

/** Props que a receita Workato não traz nesse formato. Não inventa valor. */
function waivedMissing(
  target: MapTarget,
  input: Record<string, any>,
  sourceInput: Record<string, any>,
  missing: string[],
): string[] {
  let out = missing;
  if (target.piece === '@activepieces/piece-google-drive' && target.name === 'update_permissions') {
    const type = String(sourceInput.type ?? '').trim().toLowerCase();
    if (type === 'anyone' || type === 'domain') out = out.filter((name) => name !== 'user_email');
  }
  if (
    target.piece === PIPEFY_PIECE &&
    target.name === 'updateCard' &&
    !blankProp(input.cardId) &&
    !phaseFieldsBlank(input.phaseFields)
  ) {
    out = out.filter((name) => name !== 'organizationId' && name !== 'pipeId' && name !== 'phaseId');
  }
  if (target.piece === PIPEFY_PIECE && (target.name === 'cardFieldUpdated' || target.name === 'recordFieldUpdated')) {
    const raw = sourceInput.field_ids;
    if (raw == null || raw === '' || (Array.isArray(raw) && raw.length === 0)) {
      out = out.filter((name) => name !== 'fieldIds');
    }
  }
  if (
    target.piece === TABLES_PIECE &&
    input.table_id === '' &&
    (literalLookupId(sourceInput.lookup_table_id) || literalLookupId(sourceInput.table_id))
  ) {
    out = out.filter((name) => name !== 'table_id');
  }
  if (target.piece === PIPEFY_PIECE && target.name === 'getCardsByTitle') {
    out = out.filter((name) => name !== 'startFormFields');
  }
  // organizationId só refresca o dropdown de pipes. onEnable/run usam pipeId;
  // moveCard usa cardId e phaseId. A exceção é inviteUserToOrganization.
  if (target.piece === PIPEFY_PIECE && target.name !== 'inviteUserToOrganization') {
    out = out.filter((name) => name !== 'organizationId');
    if (target.name === 'moveCard' && !blankProp(input.cardId) && !blankProp(input.phaseId)) {
      out = out.filter((name) => name !== 'pipeId');
    }
    if (target.name === 'getCardsByPhase' && !blankProp(input.phaseId)) {
      out = out.filter((name) => name !== 'pipeId');
    }
  }
  return out;
}

const PIPEFY_ORG_NOTE =
  'Selecionar a organização no dropdown do iPaaS. A piece só usa organizationId para listar pipes.';

function noteWaivedPipefyOrg(ctx: Ctx, target: MapTarget, input: Record<string, any>, anchor: string): void {
  if (target.piece !== PIPEFY_PIECE || target.name === 'inviteUserToOrganization') return;
  if (anchor === 'trigger' && !blankProp(input.organizationId)) {
    // Os passos são montados antes do gatilho: a organização do gatilho já vale para eles.
    const pending = ctx.noteAnchorPending === undefined ? undefined : ctx.canvasNotes[ctx.noteAnchorPending];
    ctx.canvasNotes = ctx.canvasNotes.filter((note) => !note.content.includes(PIPEFY_ORG_NOTE));
    if (pending) {
      const index = ctx.canvasNotes.indexOf(pending);
      ctx.noteAnchorPending = index === -1 ? undefined : index;
    }
    ctx.pipefyOrgNoted = true;
    return;
  }
  if (!blankProp(input.organizationId) || ctx.pipefyOrgNoted) return;
  ctx.pipefyOrgNoted = true;
  pushReviewNote(ctx, 'PROP', PIPEFY_ORG_NOTE, '', anchor);
}

function normalizeTargetValue(value: any, propType?: string, src?: string): any {
  if (src === 'api_call' || src === 'input' || src === 'input.data') return asAdhocBody(value);
  if (src === 'verb' && typeof value === 'string') return value.toUpperCase();
  if (src === 'action' || propType === 'CHECKBOX') return asEnableFlag(value);
  if (src === 'attachments' && value && typeof value === 'object' && !Array.isArray(value)) {
    return [value];
  }
  const asList = Boolean(propType?.includes('MULTI_SELECT') || propType === 'ARRAY');
  if (!asList || Array.isArray(value)) return value;
  if (typeof value !== 'string') return [value];
  return splitListValue(value);
}

/**
 * Lista `ARRAY` / `MULTI_SELECT`. A virgula de um `_dp('{"a":1,"b":2}')` fica
 * dentro do pill; cortar ali emitia varios textos e o passo nao achava a linha.
 */
function splitListValue(value: string): string[] {
  const items: string[] = [];
  let start = 0;
  let i = 0;
  while (i < value.length) {
    if (value.startsWith("_dp('", i)) {
      const close = value.indexOf("')", i + 5);
      i = close === -1 ? value.length : close + 2;
      continue;
    }
    if (value[i] === ',') {
      const item = value.slice(start, i).trim();
      if (item) items.push(item);
      start = i + 1;
    }
    i++;
  }
  const last = value.slice(start).trim();
  if (last) items.push(last);
  return items;
}

/** Workato `input` / `input.data` do HTTP ad-hoc: o GraphQL mora em `data`. */
function asAdhocBody(value: any): any {
  let payload = value;
  if (payload && typeof payload === 'object' && !Array.isArray(payload) && 'data' in payload) {
    payload = payload.data;
  }
  if (typeof payload === 'string') {
    const trimmed = payload.trim();
    if (trimmed.startsWith('{') && /"query"\s*:/.test(trimmed)) {
      try {
        return JSON.parse(trimmed);
      } catch {
        return asGraphqlBody(payload);
      }
    }
  }
  return asGraphqlBody(payload);
}

/** `"true"` / `Enable` / pick-list `{action}` -> checkbox da piece. */
function asEnableFlag(value: any): any {
  if (typeof value === 'boolean') return value;
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const inner = value.action ?? value.value ?? value.label;
    if (inner !== undefined) return asEnableFlag(inner);
  }
  const flag = String(value).trim().toLowerCase();
  if (['true', 'enable', 'enabled', 'yes', '1'].includes(flag)) return true;
  if (['false', 'disable', 'disabled', 'no', '0'].includes(flag)) return false;
  return value;
}

/** Workato `api_call` e o documento GraphQL; a piece espera `{query}`. */
function asGraphqlBody(value: any): any {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (trimmed.startsWith('{') && /"query"\s*:/.test(trimmed)) return value;
  return { query: value };
}

/**
 * Props `DynamicProperties` guardam o valor dentro da sub-prop que o AP gera:
 * em runtime le `url['url']` e `body['data']`. Valor fora desse envelope e
 * trocado pelo default quando o step abre no editor (o campo aparece vazio) e
 * ignorado em runtime.
 */
const DYNAMIC_ENVELOPE: Record<string, string> = { url: 'url', body: 'data' };

/** metodos em que o AP desabilita `body_type` (e, com ele, o campo de body). */
const BODYLESS_METHODS = new Set(['GET', 'HEAD']);

function looksLikeJson(value: any): boolean {
  if (value && typeof value === 'object') return true;
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return trimmed.startsWith('{') || trimmed.startsWith('[');
}

/**
 * Aninha as props dinamicas e escolhe o `body_type` correspondente ao payload.
 * Sem `body_type` o AP nao renderiza campo de body nenhum, entao emitir o body
 * sozinho perderia o payload. Envelopa sempre: valor vindo da receita e um
 * payload Workato, mesmo quando a unica chave dele por acaso e `data`.
 */
function envelopeDynamicProps(out: Record<string, any>, ctx: Ctx, target?: MapTarget | null): void {
  const types = targetPropTypes(ctx, target);
  for (const [prop, key] of Object.entries(DYNAMIC_ENVELOPE)) {
    if (types.get(prop) !== 'DYNAMIC' || out[prop] === undefined) continue;
    const value = out[prop];
    const envelope = { [key]: value };
    const slots = ctx.composedFormulas?.get(out);
    const composed = slots?.get(prop);
    // Move provenance with the exact slot; never recover it by matching text.
    if (composed && composed.rendered === value) {
      ctx.composedFormulas!.set(envelope, new Map([[key, composed]]));
    }
    slots?.delete(prop);
    out[prop] = envelope;
  }

  if (types.get('body') !== 'DYNAMIC' || out.body === undefined) return;
  const method = typeof out.method === 'string' ? out.method.toUpperCase() : '';
  if (BODYLESS_METHODS.has(method)) {
    delete out.body_type;
    ctx.todos.push(
      `BODY (${target?.piece ?? '?'}/${target?.name ?? '?'}): a receita manda body em ${method}, ` +
        'metodo em que o Activepieces desabilita o campo — conferir o payload antes de abrir o step.',
    );
    return;
  }
  if (!types.has('body_type')) return;
  if (out.body_type === undefined) out.body_type = looksLikeJson(out.body.data) ? 'json' : 'raw';
}

/**
 * Monta o input do Activepieces:
 *  - propMap com chave em dot-path (ex. "request.url") le do input aninhado.
 *  - com propMap: emite os campos mapeados + carrega chaves que ja sejam props
 *    validas da piece (via KB), descartando ruido so-do-Workato.
 *  - sem propMap: converte tudo (menos =skip).
 */
function convInput(
  input: Record<string, any>,
  entry: MapEntry | undefined,
  ctx: Ctx,
): Record<string, any> {
  const out: Record<string, any> = {};
  const map = entry?.propMap ?? {};
  const fixed = entry?.fixedProps ?? {};
  const compose = entry?.composeProps ?? {};
  const hasMap =
    Object.keys(map).length > 0 || Object.keys(fixed).length > 0 || Object.keys(compose).length > 0;
  const targetTypes = targetPropTypes(ctx, entry?.target);

  if (!hasMap) {
    for (const [k, v] of Object.entries(input)) {
      if (v === '=skip') continue;
      out[k] = deepConvert(v, ctx);
    }
    envelopeDynamicProps(out, ctx, entry?.target);
    return out;
  }

  // 1) campos mapeados (suporta dot-path na origem)
  const consumedRoots = new Set<string>();
  for (const [src, apProp] of Object.entries(map)) {
    const v = getPath(input, src);
    if (v === undefined || v === '=skip') continue;
    // Normaliza o wrapper GraphQL/HTTP antes das pills: o `_dp` mora dentro
    // da string `query` e, com o JSON ainda escapado, o parse da pill falha.
    out[apProp] = deepConvert(
      normalizeTargetValue(v, targetTypes.get(apProp), src),
      ctx,
    );
    consumedRoots.add(src.split('.')[0]!);
  }
  for (const [apProp, value] of Object.entries(fixed)) {
    out[apProp] = deepConvert(value, ctx);
  }
  for (const [apProp, spec] of Object.entries(compose)) {
    const parts: string[] = [];
    for (const src of spec.parts) {
      const v = getPath(input, src);
      if (v === undefined || v === '=skip' || v === '') continue;
      const converted = deepConvert(v, ctx);
      if (typeof converted === 'string' || typeof converted === 'boolean' ||
          (typeof converted === 'number' && Number.isFinite(converted))) {
        parts.push(String(converted));
      } else throw new InvalidCompositionInputError();
      consumedRoots.add(src.split('.')[0]!);
    }
    if (parts.length) {
      const separator = spec.separator ?? '';
      out[apProp] = parts.join(separator);
      if (parts.some((part) => /^TODO_FORMULA\(/.test(part))) {
        ctx.composedFormulas ??= new WeakMap();
        const slots = ctx.composedFormulas.get(out) ?? new Map<string, ComposedFormula>();
        slots.set(apProp, { rendered: out[apProp], parts, separator });
        ctx.composedFormulas.set(out, slots);
      }
    }
  }

  // 2) carrega chaves que ja sao props validas da piece (nao mapeadas nem consumidas)
  const valid = validPropsOf(ctx, entry?.target);
  for (const [k, v] of Object.entries(input)) {
    if (v === '=skip' || consumedRoots.has(k) || k in out) continue;
    if (valid.has(k)) out[k] = deepConvert(v, ctx);
  }

  // Workato custom connectors expose dynamic Pipefy fields as top-level input
  // keys. Activepieces groups those fields under phaseFields/startFormFields.
  if (entry?.collectRemainingTo) {
    const ignored = new Set(entry.ignoreSourceProps ?? []);
    const collected: Record<string, any> = {};
    for (const [k, v] of Object.entries(input)) {
      if (v === '=skip' || consumedRoots.has(k) || valid.has(k) || ignored.has(k)) continue;
      collected[k] = deepConvert(v, ctx);
    }
    if (Object.keys(collected).length) out[entry.collectRemainingTo] = collected;
  }
  envelopeDynamicProps(out, ctx, entry?.target);
  return out;
}

function reserveName(ctx: Ctx, name: string): string {
  ctx.takenNames.add(name);
  return name;
}

function nextName(ctx: Ctx, prefix: string): string {
  let name = `${prefix}_${++ctx.nameSeq}`;
  while (ctx.takenNames.has(name)) name = `${prefix}_${++ctx.nameSeq}`;
  ctx.takenNames.add(name);
  return name;
}

function chainContains(head: any, target: any): boolean {
  const seen = new Set<any>();
  let cursor = head;
  while (cursor && !seen.has(cursor)) {
    if (cursor === target) return true;
    seen.add(cursor);
    cursor = cursor.nextAction;
  }
  return false;
}

function appendToChain(head: any | undefined, tail: any | undefined): any | undefined {
  if (!head) return tail;
  if (!tail || head === tail || chainContains(head, tail) || chainContains(tail, head)) return head;
  let last = head;
  const seen = new Set<any>([head]);
  while (last.nextAction && !seen.has(last.nextAction)) {
    last = last.nextAction;
    seen.add(last);
  }
  if (!last.nextAction) last.nextAction = tail;
  return head;
}

/**
 * Distribui a cadeia que vem depois do `if` nos ramos que NAO terminam em
 * `stop`. Com um unico ramo aberto (caso comum: `if ... stop` + `else`) a
 * semantica fica preservada. Com mais de um ramo aberto seria preciso duplicar
 * a cadeia — anexa no primeiro e avisa em vez de gerar nomes de step repetidos.
 */
function placeRestInOpenBranches(router: any, stops: boolean[], rest: any, ctx: Ctx): void {
  const open = stops.map((stopped, index) => (stopped ? -1 : index)).filter((index) => index >= 0);

  if (!open.length) {
    ctx.todos.push(
      `ROUTER (${router.name}): todos os ramos terminam em "stop" — os passos seguintes da receita nunca rodavam.`,
    );
    return;
  }
  router.children[open[0]!] = appendToChain(router.children[open[0]!], rest) ?? null;
  if (open.length > 1) {
    ctx.todos.push(
      `ROUTER (${router.name}): a cadeia depois do "if" tambem se aplica aos ramos ${open.slice(1).join(', ')} — duplicar manualmente.`,
    );
  }
}

/**
 * Encadeia os steps CODE de formula criados para `built` imediatamente antes
 * dele. Consome a fila: cada step resolve as suas proprias formulas.
 */
function prependPendingCode(built: any, ctx: Ctx, from = 0): any {
  const pending = ctx.pendingCode.splice(from);
  if (!pending.length) return built;
  let head = pending[0];
  for (const step of pending.slice(1)) appendToChain(head, step);
  appendToChain(head, built);
  return head;
}

function branchValueLabel(step: ParsedStep): string {
  const raw = step.input?.conditions;
  const list = Array.isArray(raw) ? raw : [];
  for (const item of list) {
    const rhs = item?.rhs;
    if (
      typeof rhs === 'string' &&
      rhs.trim() &&
      !rhs.includes('{{') &&
      !rhs.includes('_dp(') &&
      !rhs.includes("_('") &&
      !rhs.includes('_("') &&
      !rhs.startsWith('=')
    ) {
      return rhs.trim();
    }
  }
  return step.comment || 'Se verdadeiro';
}

/** O schema de Router no Activepieces exige firstValue/secondValue como string. */
function stringifyConditionGroups(groups: any[][]): any[][] {
  return groups.map((group) =>
    group.map((cell) => {
      if (!cell || typeof cell !== 'object') return cell;
      const out = { ...cell };
      if (out.firstValue != null && typeof out.firstValue !== 'string') out.firstValue = String(out.firstValue);
      if (out.secondValue != null && typeof out.secondValue !== 'string') out.secondValue = String(out.secondValue);
      return out;
    }),
  );
}

function actionClearsField(step: ParsedStep): boolean {
  const op = collapseOpKey(step.opKey ?? '');
  if (!op.endsWith('/update_card_field')) return false;
  return String(step.input?.new_value ?? '').includes('.clear');
}

function ifOnlyClearsField(step: ParsedStep): boolean {
  if (!isAllMatchSibling(step)) return false;
  const { branches } = splitBranches(step);
  const kids = (branches[0]?.children ?? []).filter((child) => !child.skip && child.keyword !== 'stop');
  return kids.length === 1 && kids[0]!.keyword === 'action' && actionClearsField(kids[0]!);
}

function isAllMatchSibling(step: ParsedStep): boolean {
  if (step.keyword !== 'if' || step.skip) return false;
  const { branches, elseChildren } = splitBranches(step);
  if (branches.length !== 1) return false;
  const activeElse = elseChildren.filter((child) => !child.skip);
  return activeElse.length === 0 || (activeElse.length === 1 && activeElse[0]!.keyword === 'stop');
}

interface SiblingWrites {
  /** `as` de passos ativos dentro de `if`s irmãos anteriores. */
  lines: Set<string>;
  /** `declareAs` de variáveis/listas escritas -> campos escalares ou `'*'` (toda a variável/lista). */
  vars: Map<string, Set<string> | '*'>;
  /** Chaves de Storage/lista/variável gravadas (`workato_list:<nome>`, `store` `key`, `input.name`). */
  storageKeys: Set<string>;
  /** Cards Pipefy mutados (`update_card`, `move_card`, `update_card_field`, etc.). */
  mutatedCards: Set<string>;
  /** Pipes Pipefy com cards mutados (para leituras por pipe). */
  mutatedPipes: Set<string>;
  /** Registros de database Pipefy mutados. */
  mutatedRecords: Set<string>;
  /** Lookup tables mutadas. */
  mutatedLookupTables: Set<string>;
}

const STORE_PROVIDERS = new Set(['store', 'storage', 'workato_storage', 'key_value', '@activepieces/piece-store']);
const STORE_WRITE_ACTIONS = new Set([
  'put',
  'set',
  'put_value',
  'set_value',
  'append',
  'add_to_list',
  'remove_value',
  'remove_from_list',
  'delete',
  'delete_value',
  'clear',
  'update',
]);
const STORE_READ_ACTIONS = new Set(['get', 'get_value', 'read', 'fetch', 'list', 'exists']);

const PIPEFY_CARD_MUTATIONS = new Set([
  'pipefy/update_card',
  'pipefy/update_card_field',
  'pipefy/update_fields_values',
  'pipefy/update_list_type_field',
  'pipefy/move_card',
  'pipefy/delete_card',
  'pipefy/card_done',
]);
const PIPEFY_CARD_READS = new Set([
  'pipefy/get_card_by_id',
  'pipefy/get_card',
  'pipefy/get_cards_by_field',
  'pipefy/get_cards_by_phase',
  'pipefy/find_cards',
]);
const PIPEFY_RECORD_MUTATIONS = new Set([
  'pipefy/update_record',
  'pipefy/update_record_field',
  'pipefy/delete_record',
]);
const PIPEFY_RECORD_READS = new Set([
  'pipefy/get_record_by_id',
  'pipefy/get_table_record',
  'pipefy/find_records',
]);
const LOOKUP_TABLE_WRITES = new Set([
  'lookup_table/add_entry',
  'lookup_table/add_batch_of_entries',
  'lookup_table/update_entry',
  'lookup_table/delete_entry',
  'lookup_table/delete_entries',
  'lookup_table/truncate',
]);
const LOOKUP_TABLE_READS = new Set([
  'lookup_table/get_entry',
  'lookup_table/get_entries',
  'lookup_table/search_entries',
]);

function newSiblingWrites(): SiblingWrites {
  return {
    lines: new Set(),
    vars: new Map(),
    storageKeys: new Set(),
    mutatedCards: new Set(),
    mutatedPipes: new Set(),
    mutatedRecords: new Set(),
    mutatedLookupTables: new Set(),
  };
}

function stepOpCollapsed(step: ParsedStep): string {
  const raw = step.opKey ?? (step.provider && step.name ? `${step.provider}/${step.name}` : '');
  return collapseOpKey(raw).toLowerCase();
}

function normalizeResourceKey(raw: unknown): string {
  if (raw == null) return '*';
  const text = String(raw).trim();
  if (!text) return '*';
  return text.replace(/^=\s*/, '').replace(/^#\{(.+)\}$/s, '$1').trim() || '*';
}

function pipefyCardResourceKey(step: ParsedStep): string {
  const raw =
    step.input?.card_id ??
    step.input?.cardId ??
    step.input?.id ??
    step.input?.node_ID ??
    step.input?.Node_Id ??
    step.input?.node_id;
  return normalizeResourceKey(raw);
}

function recordWrittenVar(writes: SiblingWrites, declareAs: string, fields?: string[]): void {
  if (!declareAs) return;
  if (!fields || fields.length === 0) {
    writes.vars.set(declareAs, '*');
    return;
  }
  const existing = writes.vars.get(declareAs);
  if (existing === '*') return;
  const set = existing ?? new Set<string>();
  for (const field of fields) set.add(field);
  writes.vars.set(declareAs, set);
}

function visitNestedStrings(node: unknown, visit: (s: string) => void): void {
  if (typeof node === 'string') visit(node);
  else if (Array.isArray(node)) {
    for (const item of node) visitNestedStrings(item, visit);
  } else if (node && typeof node === 'object') {
    for (const value of Object.values(node)) visitNestedStrings(value, visit);
  }
}

function collectReferencedLinesFromValue(value: unknown, out: Set<string>): void {
  visitNestedStrings(value, (s) => {
    for (const m of s.matchAll(/_dp\('(.+?)'\)/g)) {
      try {
        const dp = JSON.parse(m[1]!);
        if (dp?.line != null) out.add(String(dp.line));
      } catch {
        const fallback = m[1]!.match(/"line"\s*:\s*"([^"]+)"/);
        if (fallback?.[1]) out.add(fallback[1]);
      }
    }
    for (const m of s.matchAll(/_\('data\.[^.']+\.([^.')]+)/g)) {
      if (m[1]) out.add(m[1]);
    }
  });
}

function hasLookupFormulaCall(value: unknown): boolean {
  let found = false;
  visitNestedStrings(value, (s) => {
    if (!found && /\blookup\s*\(/i.test(s)) found = true;
  });
  return found;
}

function collectBranchWrites(steps: ParsedStep[], writes: SiblingWrites): void {
  for (const step of steps) {
    if (step.skip) continue;
    if (step.as && step.keyword !== 'comment') writes.lines.add(step.as);

    const op = stepOpCollapsed(step);
    const slash = op.indexOf('/');
    const provider = slash >= 0 ? op.slice(0, slash) : '';
    const action = slash >= 0 ? op.slice(slash + 1) : '';
    const vop = variableOp(step);

    if (vop) {
      if (vop === 'declare') {
        if (step.as) recordWrittenVar(writes, step.as);
        if (typeof step.input?.name === 'string' && step.input.name.trim()) {
          writes.storageKeys.add(step.input.name.trim());
        }
      } else {
        const ref = parseVarName(step.input?.name);
        if (ref?.declareAs) {
          if (vop === 'update') {
            if (ref.field) recordWrittenVar(writes, ref.declareAs, [ref.field]);
            else {
              const fields = Object.keys(updateFields(step));
              recordWrittenVar(writes, ref.declareAs, fields.length ? fields : undefined);
            }
          } else {
            recordWrittenVar(writes, ref.declareAs);
          }
        }
        if (typeof step.input?.name === 'string' && step.input.name.trim()) {
          writes.storageKeys.add(step.input.name.trim());
        }
      }
    } else if (step.name === 'put_variable' || op.endsWith('/put_variable')) {
      if (step.as) recordWrittenVar(writes, step.as);
      const ref = parseVarName(step.input?.name ?? step.input?.key);
      if (ref?.declareAs) recordWrittenVar(writes, ref.declareAs, ref.field ? [ref.field] : undefined);
      for (const rawKey of [step.input?.name, step.input?.key]) {
        if (typeof rawKey === 'string' && rawKey.trim()) writes.storageKeys.add(rawKey.trim());
      }
    } else if (op === 'workato_list/accumulate_list_items' || op === 'workato_list/create_list') {
      if (step.as) recordWrittenVar(writes, step.as);
      const listName = String(step.input?.name ?? '').trim() || 'list';
      writes.storageKeys.add(`workato_list:${listName}`);
      writes.storageKeys.add(listName);
    } else if (STORE_PROVIDERS.has(provider) && STORE_WRITE_ACTIONS.has(action)) {
      const key = String(step.input?.key ?? step.input?.name ?? '').trim();
      writes.storageKeys.add(key || '*');
    }

    if (PIPEFY_CARD_MUTATIONS.has(op)) {
      writes.mutatedCards.add(pipefyCardResourceKey(step));
      const pipeKey = normalizeResourceKey(step.input?.pipe_id ?? step.input?.pipeId);
      if (pipeKey !== '*') writes.mutatedPipes.add(pipeKey);
    }
    if (PIPEFY_RECORD_MUTATIONS.has(op)) {
      writes.mutatedRecords.add(normalizeResourceKey(step.input?.record_id ?? step.input?.recordId ?? step.input?.id));
    }
    if (LOOKUP_TABLE_WRITES.has(op)) {
      writes.mutatedLookupTables.add(normalizeResourceKey(step.input?.lookup_table_id ?? step.input?.table_id));
      if (step.sourceLabel?.trim()) writes.mutatedLookupTables.add(step.sourceLabel.trim());
    }

    collectBranchWrites(step.children, writes);
  }
}

function collectSiblingWrites(step: ParsedStep, writes: SiblingWrites): void {
  const { branches } = splitBranches(step);
  collectBranchWrites(branches[0]?.children ?? [], writes);
}

function stepReadsOrConflicts(step: ParsedStep, writes: SiblingWrites, isConditionOnly: boolean): boolean {
  const refs = new Set<string>();
  collectReferencedLinesFromValue(step.input, refs);
  if (step.source) collectReferencedLinesFromValue(step.source, refs);
  if (step.indexPairs?.length) collectReferencedLinesFromValue(step.indexPairs, refs);
  for (const line of refs) {
    if (writes.lines.has(line) || writes.vars.has(line)) return true;
  }

  for (const as of readsOf(step)) {
    if (writes.vars.has(as)) return true;
  }

  if (writes.mutatedLookupTables.size > 0 && hasLookupFormulaCall(step.input)) return true;
  if (isConditionOnly) return false;

  const op = stepOpCollapsed(step);
  const slash = op.indexOf('/');
  const provider = slash >= 0 ? op.slice(0, slash) : '';
  const action = slash >= 0 ? op.slice(slash + 1) : '';
  const vop = variableOp(step);

  if (vop && vop !== 'declare') {
    const ref = parseVarName(step.input?.name);
    if (ref?.declareAs && writes.vars.has(ref.declareAs)) {
      const prevFields = writes.vars.get(ref.declareAs)!;
      if (prevFields === '*' || vop !== 'update') return true;
      const nextFields = ref.field ? [ref.field] : Object.keys(updateFields(step));
      if (nextFields.length === 0 || nextFields.some((field) => prevFields.has(field))) return true;
    } else if (!ref && typeof step.input?.name === 'string' && writes.storageKeys.has(step.input.name.trim())) {
      return true;
    }
  } else if (step.name === 'put_variable' || op.endsWith('/put_variable')) {
    const ref = parseVarName(step.input?.name ?? step.input?.key);
    if (ref?.declareAs && writes.vars.has(ref.declareAs)) return true;
    for (const rawKey of [step.input?.name, step.input?.key]) {
      if (typeof rawKey === 'string' && writes.storageKeys.has(rawKey.trim())) return true;
    }
  } else if (op === 'workato_list/accumulate_list_items' || op === 'workato_list/create_list') {
    const listName = String(step.input?.name ?? '').trim() || 'list';
    if (writes.storageKeys.has(`workato_list:${listName}`) || writes.storageKeys.has(listName)) return true;
  } else if (STORE_PROVIDERS.has(provider) && (STORE_READ_ACTIONS.has(action) || STORE_WRITE_ACTIONS.has(action))) {
    const key = String(step.input?.key ?? step.input?.name ?? '').trim();
    if (writes.storageKeys.has('*') || !key || writes.storageKeys.has(key)) return true;
  }

  if (PIPEFY_CARD_READS.has(op) && writes.mutatedCards.size > 0) {
    if (op === 'pipefy/get_card_by_id' || op === 'pipefy/get_card') {
      const cardKey = pipefyCardResourceKey(step);
      if (cardKey === '*' || writes.mutatedCards.has('*') || writes.mutatedCards.has(cardKey)) return true;
    } else {
      const pipeKey = normalizeResourceKey(step.input?.pipe_id ?? step.input?.pipeId);
      if (pipeKey === '*' || writes.mutatedPipes.size === 0 || writes.mutatedPipes.has(pipeKey)) return true;
    }
  }
  if (PIPEFY_RECORD_READS.has(op) && writes.mutatedRecords.size > 0) {
    const recKey = normalizeResourceKey(step.input?.record_id ?? step.input?.recordId ?? step.input?.id);
    if (recKey === '*' || writes.mutatedRecords.has('*') || writes.mutatedRecords.has(recKey)) return true;
  }
  if (LOOKUP_TABLE_READS.has(op) && writes.mutatedLookupTables.size > 0) {
    const tableKey = normalizeResourceKey(step.input?.lookup_table_id ?? step.input?.table_id);
    if (
      tableKey === '*' ||
      writes.mutatedLookupTables.has('*') ||
      writes.mutatedLookupTables.has(tableKey) ||
      (step.sourceLabel?.trim() && writes.mutatedLookupTables.has(step.sourceLabel.trim()))
    ) {
      return true;
    }
  }

  return false;
}

function branchDependsOn(steps: ParsedStep[], writes: SiblingWrites): boolean {
  for (const step of steps) {
    if (step.skip) continue;
    if (stepReadsOrConflicts(step, writes, false)) return true;
    if (branchDependsOn(step.children, writes)) return true;
  }
  return false;
}

/**
 * Verdadeiro quando um `if` irmão posterior lê outputs, variáveis/Storage ou
 * recursos mutados por um `if` irmão anterior. Nesse caso não pode entrar no
 * mesmo `EXECUTE_ALL_MATCH` (que avalia todas as condições antes dos ramos).
 */
function siblingDependsOn(step: ParsedStep, writes: SiblingWrites): boolean {
  if (stepReadsOrConflicts(step, writes, true)) return true;
  const { branches } = splitBranches(step);
  return branchDependsOn(branches[0]?.children ?? [], writes);
}

/** IFs irmãos sem else (ou else que só para) e sem dependência entre si viram um router que roda todo ramo verdadeiro. */
function buildAllMatchRouter(group: ParsedStep[], ctx: Ctx): any {
  const name = nextName(ctx, 'router');
  const branches: any[] = [];
  const children: any[] = [];
  let review = false;
  for (const step of group) {
    const { branches: split } = splitBranches(step);
    const groups = stringifyConditionGroups(
      withOverlay(ctx, variableOverlay(step, ctx), () => {
        const built = buildConditionGroups(split[0]?.conditionsInput, ctx);
        review = review || built.review;
        return resolveFormulas(built.groups, ctx, name) as any[][];
      }),
    );
    review = review || hasTodoMarker(groups);
    branches.push({
      branchName: branchValueLabel(step),
      branchType: 'CONDITION',
      conditions: groups,
    });
    children.push(withStoreScope(ctx, true, () => buildChain(split[0]?.children ?? [], ctx) ?? null));
  }
  if (review) ctx.todos.push(`ROUTER (${name}): revisar condicoes do "if".`);
  return {
    name,
    skip: false,
    type: 'ROUTER',
    valid: !review,
    settings: { branches, executionType: 'EXECUTE_ALL_MATCH' },
    children,
    displayName: 'Condicoes irmas',
    lastUpdatedDate: NOW,
  };
}

/** IFs irmãos que só esvaziam campo viram um ramo com as condições em OU e uma mutation. */
function buildClearFieldsRouter(group: ParsedStep[], ctx: Ctx): any {
  const name = nextName(ctx, 'router');
  const groups: any[][] = [];
  const updates: { card: string; field: string }[] = [];
  for (const step of group) {
    const { branches } = splitBranches(step);
    const built = buildConditionGroups(branches[0]?.conditionsInput, ctx);
    const resolved = stringifyConditionGroups(resolveFormulas(built.groups, ctx, name) as any[][]);
    groups.push(...resolved);
    const action = (branches[0]?.children ?? []).find((child) => !child.skip && actionClearsField(child));
    updates.push({
      card: pills(String(action?.input?.card_id ?? action?.input?.cardId ?? ''), ctx),
      field: String(action?.input?.field_id ?? action?.input?.fieldId ?? ''),
    });
  }
  const lines = updates.map(
    (item, index) =>
      `  u${index}: updateCardField(input: {card_id: ${JSON.stringify(item.card)}, field_id: ${JSON.stringify(item.field)}, new_value: null}) { success }`,
  );
  const callName = nextName(ctx, 'step');
  ctx.piecesUsed.add(PIPEFY_PIECE);
  const input = {
    method: 'POST',
    url: { url: PIPEFY_GRAPHQL_URL },
    headers: {},
    queryParams: {},
    body_type: 'json',
    body: { data: { query: `mutation {\n${lines.join('\n')}\n}` } },
  };
  const call = {
    name: callName,
    skip: false,
    type: 'PIECE',
    valid: updates.every((item) => item.field) && !hasTodoMarker(input),
    settings: {
      input,
      pieceName: PIPEFY_PIECE,
      actionName: 'custom_api_call',
      pieceVersion: pieceVersion(ctx, PIPEFY_PIECE),
      propertySettings: propertySettings(input),
      errorHandlingOptions: { retryOnFailure: { value: true }, continueOnFailure: { value: false } },
    },
    displayName: 'Limpar campos',
    lastUpdatedDate: NOW,
  };
  return {
    name,
    skip: false,
    type: 'ROUTER',
    valid: !hasTodoMarker(groups),
    settings: {
      branches: [
        { branchName: 'Campo preenchido', branchType: 'CONDITION', conditions: groups },
        { branchName: 'Senao', branchType: 'FALLBACK' },
      ],
      executionType: 'EXECUTE_FIRST_MATCH',
    },
    children: [call, null],
    displayName: 'Limpar campos',
    lastUpdatedDate: NOW,
  };
}

function buildChain(children: ParsedStep[], ctx: Ctx): any | undefined {
  const steps: any[] = [];
  for (let i = 0; i < children.length; i++) {
    const child = children[i]!;
    const mark = ctx.pendingCode.length;
    const siblingGroup: ParsedStep[] = [];
    if (isAllMatchSibling(child)) {
      siblingGroup.push(child);
      const writes = newSiblingWrites();
      collectSiblingWrites(child, writes);
      while (
        i + 1 < children.length &&
        isAllMatchSibling(children[i + 1]!) &&
        !siblingDependsOn(children[i + 1]!, writes)
      ) {
        const next = children[++i]!;
        siblingGroup.push(next);
        collectSiblingWrites(next, writes);
      }
    }
    const rawBuilt =
      siblingGroup.length > 1 && siblingGroup.every(ifOnlyClearsField)
        ? buildClearFieldsRouter(siblingGroup, ctx)
        : siblingGroup.length > 1
          ? buildAllMatchRouter(siblingGroup, ctx)
          : buildStep(child, ctx);
    const built = rawBuilt ? prependPendingCode(rawBuilt, ctx, mark) : rawBuilt;
    // `stop` encerra este bloco. O passo emitido é stopFlow e os irmãos seguintes não entram.
    if (child.keyword === 'stop' && !child.skip) {
      if (built) steps.push(built);
      break;
    }

    if (!built) continue;
    const pendingNote = ctx.noteAnchorPending;
    if (pendingNote != null && ctx.canvasNotes[pendingNote] && !ctx.canvasNotes[pendingNote]!.anchorStepName) {
      ctx.canvasNotes[pendingNote]!.anchorStepName = built.name;
      ctx.noteAnchorPending = undefined;
    }
    steps.push(built);

    // `stop` do Workato encerra o job inteiro. Se algum ramo para, os passos
    // seguintes so rodam nos caminhos que NAO param.
    // O resto entra no ROUTER, nao no head da cadeia (que pode ser o CODE das
    // formulas do proprio router).
    if (rawBuilt.type === 'ROUTER' && child.keyword === 'if' && rawBuilt.settings?.executionType !== 'EXECUTE_ALL_MATCH') {
      const stops = branchStopFlags(child);
      if (!stops.some(Boolean)) continue;

      const rest = buildChain(children.slice(i + 1), ctx);
      if (rest) placeRestInOpenBranches(rawBuilt, stops, rest, ctx);
      break;
    }

    // O que vem depois do try só entra no sucesso. nextAction rodaria também na falha.
    // Monitor vazio não tem passo que falhe: o stop fica no ramo de falha e a
    // continuação segue no nextAction.
    if (child.keyword === 'try' && hasActiveCatch(child) && !catchOnlyStops(child)) {
      const rest = buildChain(children.slice(i + 1), ctx);
      if (rest) {
        if (emptyStopMonitors.has(built)) built.nextAction = rest;
        else if (catchFallsThrough.has(built)) appendToChain(built, rest);
        else attachRestToSuccessTails(built, rest, ctx);
      }
      break;
    }
  }
  // Encadeia no FIM de cada trecho, nao na raiz: `try` e `repeat` devolvem uma
  // cadeia com varios passos, e atribuir `nextAction` direto truncava tudo
  // depois do primeiro.
  for (let i = 0; i < steps.length - 1; i++) appendToChain(steps[i], steps[i + 1]);
  return steps[0];
}

/** formulas Workato (`=now + 24.hours`) que precisam de traducao manual. */
function collectFormulas(value: any, path: string, out: string[]): void {
  if (typeof value === 'string') {
    if (isRubyExpression(value)) out.push(`${path || 'campo'}="${value}"`);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => collectFormulas(item, `${path}[${index}]`, out));
    return;
  }
  if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      collectFormulas(item, path ? `${path}.${key}` : key, out);
    }
  }
}

/**
 * Metodo Ruby que sobreviveu a conversao (ex. `&.pluck('id')`). O `=` inicial
 * ja foi removido a essa altura, entao `isRubyExpression` nao o reconhece mais —
 * o que resta e procurar a chamada em si.
 */
function collectResidualRubyMethods(value: unknown, path: string, out: string[]): void {
  if (typeof value === 'string') {
    const methods = detectRubyMethods(value);
    if (methods.length) out.push(`${path || 'campo'} (${methods.join(', ')})`);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => collectResidualRubyMethods(item, `${path}[${index}]`, out));
    return;
  }
  if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      collectResidualRubyMethods(item, path ? `${path}.${key}` : key, out);
    }
  }
}

/**
 * Marcadores TODO_ que sobraram no input convertido (pill sem equivalente,
 * formula nao traduzida). Tambem invalidam o consumidor; props obrigatorias
 * preenchidas nao tornam uma referencia invalida executavel.
 */
function collectTodoMarkers(value: unknown, path: string, out: string[]): void {
  if (typeof value === 'string') {
    if (containsMigrationMarker(value)) out.push(path || 'campo');
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => collectTodoMarkers(item, `${path}[${index}]`, out));
    return;
  }
  if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (containsMigrationMarker(key)) out.push(path || 'campo');
      collectTodoMarkers(item, path ? `${path}.${key}` : key, out);
    }
  }
}

/**
 * Passo desativado na receita (`skip: true`). Nao executa no Workato, e migrar
 * como ativo faria o flow rodar justamente o que o autor desligou.
 *
 * Nao emite o step. `skip` no AP nao desliga de verdade: o passo ainda entra
 * no canvas (HTTP send_request sem url, valid:false). Bloco de controle
 * desativado sai inteiro, com TODO DESATIVADO.
 */
const CONTROL_FLOW_KEYWORDS = new Set([
  'if', 'elsif', 'elseif', 'else', 'foreach', 'repeat', 'while_condition', 'try', 'catch',
]);

function buildSkipped(step: ParsedStep, ctx: Ctx): any | null {
  if (ctx.preserveSkipped && (step.keyword === 'action' || step.keyword === 'foreach')) {
    const saved = step.skip;
    step.skip = false;
    try {
      const built = step.keyword === 'action' ? buildAction(step, ctx) : buildLoop(step, ctx);
      if (built && typeof built === 'object') built.skip = true;
      return built ?? null;
    } finally {
      step.skip = saved;
    }
  }
  if (CONTROL_FLOW_KEYWORDS.has(step.keyword)) {
    ctx.todos.push(
      `DESATIVADO (${step.comment || step.keyword}): bloco \`${step.keyword}\` estava ` +
        'desligado na receita e nao foi migrado.',
    );
  }
  return null;
}

function recordStoreWrite(key: unknown, ctx: Ctx): void {
  if (typeof key !== 'string' || !key) return;
  ctx.storeGetCache.delete(key);
  ctx.storeRecentValue.delete(key);
  for (const tracker of ctx.storeWriteTrackers) tracker.add(key);
}

function withStoreScope<T>(ctx: Ctx, inherit: boolean, fn: () => T): T {
  const savedGet = ctx.storeGetCache;
  const savedRecent = ctx.storeRecentValue;
  const written = new Set<string>();
  ctx.storeGetCache = inherit ? new Map(savedGet) : new Map();
  ctx.storeRecentValue = inherit ? new Map(savedRecent) : new Map();
  ctx.storeWriteTrackers.push(written);
  try {
    return fn();
  } finally {
    ctx.storeWriteTrackers.pop();
    ctx.storeGetCache = savedGet;
    ctx.storeRecentValue = savedRecent;
    for (const key of written) {
      ctx.storeGetCache.delete(key);
      ctx.storeRecentValue.delete(key);
    }
  }
}

function isDirectArrayExpr(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || hasTodoMarker(trimmed)) return false;
  if (/^\{\{var_get_\d+/.test(trimmed)) return false;
  return /^\{\{[^{}]+\}\}$/.test(trimmed) || /^ap-formula-v1::\{[\s\S]+\}::ap-formula-v1$/.test(trimmed);
}

function parsePureVarPill(source: unknown): { as: string; field?: string } | null {
  if (typeof source !== 'string') return null;
  let s = source.trim();
  if (s.startsWith('=')) s = s.slice(1).trim();
  if (s.startsWith('#{') && s.endsWith('}')) s = s.slice(2, -1).trim();

  const dpMatch = s.match(/^_dp\('((?:\\'|[^'])*)'\)$/);
  if (dpMatch) {
    const dp = dpPayload(dpMatch[1]!);
    if (dp?.provider !== VAR_PROVIDER || !dp?.line) return null;
    const path = Array.isArray(dp.path) ? dp.path : [];
    if (path.some((part: unknown) => typeof part !== 'string') || path.length > 1) return null;
    return { as: String(dp.line), field: typeof path[0] === 'string' ? path[0] : undefined };
  }

  const flatMatch = s.match(/^_\(['"]data\.workato_variable\.([^.'"]+)(?:\.([^.'"]+))?['"]\)$/);
  if (flatMatch) {
    return { as: flatMatch[1]!, field: flatMatch[2] };
  }
  return null;
}

/**
 * Foreach sobre variavel gravada no Storage no mesmo escopo a partir de um
 * array/split/Code: devolve a expressao direta do array para `LOOP_ON_ITEMS.items`.
 */
function directForeachVarSource(
  source: unknown,
  ctx: Ctx,
): { as: string; key: string; expr: string } | null {
  const ref = parsePureVarPill(source);
  if (!ref) return null;
  const decl = ctx.vars.decls.get(ref.as);
  if (!decl || decl.strategy === 'linear') return null;
  const key =
    decl.kind === 'list'
      ? decl.storeKey
      : decl.storeKey || (ref.field ? scalarStorageKey(ref.field) : '');
  if (!key) return null;
  const expr = ctx.storeRecentValue.get(key);
  if (!expr) return null;
  return { as: ref.as, key, expr };
}

/** Step `store/get`, encadeado ANTES do passo que le a variavel (com reuso no mesmo escopo linear). */
function injectStoreGet(key: string, label: string, ctx: Ctx): string {
  const cached = ctx.storeGetCache.get(key);
  if (cached) return cached;
  const name = nextName(ctx, 'var_get');
  const input = { key, store_scope: STORE_SCOPE };
  ctx.piecesUsed.add(STORE_PIECE);
  ctx.pendingCode.push({
    name,
    skip: false,
    type: 'PIECE',
    valid: true,
    settings: {
      input,
      pieceName: STORE_PIECE,
      actionName: 'get',
      pieceVersion: pieceVersion(ctx, STORE_PIECE),
      propertySettings: propertySettings(input),
      errorHandlingOptions: ERR(),
    },
    displayName: `Ler variavel "${label}"`,
    lastUpdatedDate: NOW,
  });
  ctx.storeGetCache.set(key, name);
  return name;
}

/**
 * Para onde as pills de variavel deste passo devem apontar.
 *
 * `linear` vem do snapshot do pre-pass. `store` precisa de um `get` antes do
 * passo — reutilizando o `get` anterior no mesmo escopo linear sem escrita intermediaria.
 */
function variableOverlay(step: ParsedStep, ctx: Ctx): Map<string, StepBinding> | null {
  if (!ctx.vars.decls.size) return null;
  const overlay = new Map<string, StepBinding>(step.varSnapshot ?? []);

  const directSource = step.keyword === 'foreach' ? directForeachVarSource(step.source, ctx) : null;
  const readOpts = directSource ? { ignoreSource: true } : undefined;
  const reads = readsOf(step, readOpts);
  const fieldsByAs = scalarFieldReads(step, readOpts);
  // As condicoes de `elsif` sao avaliadas no proprio router, mas moram nos
  // filhos: sem varrer aqui, a leitura delas ficaria sem `get`.
  if (step.keyword === 'if') {
    for (const child of step.children) {
      if (child.keyword !== 'elsif' && child.keyword !== 'elseif') continue;
      for (const as of readsOf(child)) reads.add(as);
      for (const [as, fields] of scalarFieldReads(child)) {
        const set = fieldsByAs.get(as) ?? new Set<string>();
        for (const field of fields) set.add(field);
        fieldsByAs.set(as, set);
      }
    }
  }

  for (const as of reads) {
    const decl = ctx.vars.decls.get(as);
    if (!decl || decl.strategy === 'linear') continue;
    if (decl.kind === 'list') {
      const getName = storeGetRef(injectStoreGet(decl.storeKey, decl.label, ctx));
      overlay.set(as, { name: getName, stripHead: 'list_items' });
      continue;
    }
    const fields = fieldsByAs.get(as);
    if (!fields?.size) {
      if (decl.storeKey) {
        overlay.set(as, storeGetRef(injectStoreGet(decl.storeKey, decl.label, ctx)));
      }
      continue;
    }
    const scalarFields = new Map<string, string>();
    for (const field of fields) {
      const key = decl.storeKey || scalarStorageKey(field);
      scalarFields.set(field, storeGetRef(injectStoreGet(key, decl.label || field, ctx)));
    }
    overlay.set(as, { name: scalarFields.values().next().value!, scalarFields });
  }
  return overlay.size ? overlay : null;
}

function withOverlay<T>(ctx: Ctx, overlay: Map<string, StepBinding> | null, build: () => T): T {
  if (!overlay) return build();
  const saved = new Map<string, StepBinding | undefined>();
  for (const [as, name] of overlay) {
    saved.set(as, ctx.asToName.get(as));
    ctx.asToName.set(as, name);
  }
  try {
    return build();
  } finally {
    for (const [as, previous] of saved) {
      if (previous === undefined) ctx.asToName.delete(as);
      else ctx.asToName.set(as, previous);
    }
  }
}

function buildStep(step: ParsedStep, ctx: Ctx): any | null {
  if (step.skip && !ctx.preserveSkipped) return buildStepInner(step, ctx);
  const savedGet = new Map(ctx.storeGetCache);
  const savedRecent = new Map(ctx.storeRecentValue);
  const mark = ctx.pendingCode.length;
  const built = withOverlay(ctx, variableOverlay(step, ctx), () => buildStepInner(step, ctx));
  if (!built) {
    ctx.storeGetCache = savedGet;
    ctx.storeRecentValue = savedRecent;
    ctx.pendingCode.length = mark;
  }
  return built;
}

function buildStepInner(step: ParsedStep, ctx: Ctx): any | null {
  if (step.skip) return buildSkipped(step, ctx);

  switch (step.keyword) {
    case 'action':
      return buildAction(step, ctx);
    case 'if':
      return buildRouter(step, ctx);
    case 'elsif':
    case 'elseif':
      return null; // agrupado como ramo do router do `if`
    case 'else':
      return null; // agrupado no if anterior
    case 'foreach':
      return buildLoop(step, ctx);
    case 'repeat':
      return buildRepeat(step, ctx);
    case 'while_condition':
      return null; // declara a saida do `repeat`, nao e acao
    case 'comment':
      return null;
    case 'try':
      return buildTry(step, ctx);
    case 'catch':
      return null;
    case 'stop':
      if (step.skip) return null;
      return stopFlowStep(ctx);
    default:
      // keyword desconhecida sem piece: comentario / wrapper. Encadeia filhos, nao emite TODO.
      if (!step.provider && !step.name) {
        return buildChain(step.children, ctx) ?? null;
      }
      return buildAction(step, ctx);
  }
}

function stepName(step: ParsedStep, ctx: Ctx): string {
  if (step.apName) return step.apName;
  const bound = stepBindingName(step.as ? ctx.asToName.get(step.as) : undefined);
  if (bound && !ctx.takenNames.has(bound)) return reserveName(ctx, bound);
  return nextName(ctx, 'step');
}

/**
 * Stub do step CODE. Embute o Ruby original (quando houver) como comentario,
 * com marcador AP-MIGRATION-TODO para a LLM da skill traduzir para JS.
 */
function codeLanguage(opKey: string): string {
  if (opKey.endsWith('/invoke_custom_py_code')) return 'Python';
  if (opKey.endsWith('/invoke_custom_js_code')) return 'JavaScript';
  if (opKey.endsWith('/invoke_custom_ruby_code')) return 'Ruby';
  return 'Workato';
}

function buildCodeStub(opKey: string, source: string, language = codeLanguage(opKey)): string {
  if (source.trim()) {
    const commented = source.split('\n').map((l) => ` * ${l}`).join('\n');
    const tag = language.toUpperCase();
    return [
      '/**',
      ` * AP-MIGRATION-TODO: traduzir o ${language} (Workato "${opKey}") para JavaScript.`,
      ' * Formato Activepieces: use `inputs.<campo>` (chaves de settings.input) e RETORNE o resultado final.',
      ' *',
      ` * --- ${tag} ORIGINAL (Workato) ---`,
      commented,
      ` * --- FIM ${tag} ---`,
      ' */',
      'export const code = async (inputs) => {',
      `  // TODO(LLM): implementar o equivalente do ${language} acima.`,
      '  return inputs;',
      '};',
    ].join('\n');
  }
  return [
    `// AP-MIGRATION-TODO: implementar em JS a logica Workato "${opKey}".`,
    '// Use inputs.<campo> (chaves de settings.input) e retorne o resultado.',
    'export const code = async (inputs) => {',
    '  return inputs;',
    '};',
  ].join('\n');
}

interface Harvest {
  /** Trigger configuration cannot depend on a CODE action running afterwards. */
  allowCode: boolean;
  /** Nome do step CODE, sorteado so quando ha formula de fato para traduzir. */
  name: () => string;
  registry: BindingRegistry;
  fields: { key: string; ruby: string; expr: string }[];
  helpers: Set<string>;
  approximations: string[];
  /** Formulas que o compilador recusou. Preferimos o texto da receita. */
  uncompiled: string[];
  composed?: WeakMap<object, Map<string, ComposedFormula>>;
}

/** Resolve pills Workato dentro do corpo antes do compilador Ruby ver `{{step}}`. */
function formulaBodyForCompile(body: string, ctx: Ctx): string {
  const trimmed = body.trim();
  const converted = pills(trimmed.startsWith('=') ? trimmed : `=${trimmed}`, ctx).trim();
  const nested = converted.match(/^TODO_FORMULA\((.*)\)$/s);
  if (nested) return nested[1]!.trim();
  if (converted.startsWith('=')) return converted.slice(1).trim();
  return converted;
}

function rubySourceForCompile(body: string, ctx: Ctx): string {
  const inner = formulaBodyForCompile(body, ctx);
  return inner.startsWith('=') ? inner : `=${inner}`;
}

/**
 * Troca cada `TODO_FORMULA(...)` residual por `{{<formula_N>.fX}}` e acumula a
 * expressao JS equivalente. O que o compilador nao entende fica como estava —
 * marcador visivel vale mais que valor errado em silencio.
 */
function stripFormulaQuotes(raw: string): string {
  const t = raw.trim();
  const q = t.match(/^(['"])([\s\S]*)\1$/);
  return q ? q[2]! : t;
}

function lookupPillRef(stepName: string, field: string): string {
  if (!field) return `{{${stepName}}}`;
  const esc = field.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  return `{{${stepName}[0]['${esc}']}}`;
}

function scheduleLookupStep(parsed: ParsedLookup, ctx: Ctx, harvest: Harvest): string {
  const name = nextName(ctx, 'lookup');
  const filters = parsed.filters.map((filter) => {
    const raw = pills(filter.value.startsWith('=') ? filter.value : `=${filter.value}`, ctx);
    const value = resolveFormulas(raw, ctx, name, filter.value);
    return { column: filter.column, value };
  });
  const table = stripFormulaQuotes(parsed.table);
  const found = lookupFindStep(name, { table, filters });
  found.settings.pieceVersion = pieceVersion(ctx, TABLES_PIECE);
  found.valid = !hasTodoMarker(found.settings.input);
  ctx.piecesUsed.add(TABLES_PIECE);
  ctx.pendingCode.push(found);
  registerLookupTable(ctx, table, name);
  ctx.todos.push(`LOOKUP (${name}): confirmar identidade da tabela/colunas importadas.`);
  ctx.diagnostics.push({
    category: 'MANUAL_REVIEW',
    reason: 'REVIEW_PENDING',
    action: 'MANUAL_REVIEW',
    severity: 'REVIEW',
    stepName: name,
  });
  return lookupPillRef(name, parsed.field);
}

function resolveTodoFormulaBody(
  rawBody: string,
  harvest: Harvest,
  source: any,
  ctx: Ctx,
  compositionPart: boolean,
): unknown {
    let body = rawBody;
    const hoisted = hoistEmbeddedLookups(body, (parsed) => scheduleLookupStep(parsed, ctx, harvest));
    body = hoisted;
    if (hoisted !== rawBody && !/\b(?:lookup|data_table_lookup)\s*\(/.test(body)) {
      const pillOnly = body.trim().replace(/^=\s*/, '');
      if (/^\{\{[^}]+\}\}[\w?.!]*$/.test(pillOnly)) {
        return compositionPart ? pillOnly : pillOnly;
      }
    }
    const lookup = parseWholeLookupFormula(body);
    if (lookup) {
      const pill = scheduleLookupStep(lookup, ctx, harvest);
      return lookup.suffix ? `${pill}${lookup.suffix}` : pill;
    }
    const compiled =
      compileRubyExpression(rubySourceForCompile(body, ctx), harvest.registry) ??
      compileRubyExpression(body, harvest.registry);
    if (!compiled) {
      const original = typeof source === 'string' && source.trim() ? source.trim() : body;
      const pillOnly = body.trim().replace(/^=\s*/, '');
      if (/^\{\{[^}]+\}\}[\w?.!]*$/.test(pillOnly)) {
        return compositionPart ? pillOnly : pillOnly;
      }
      if (harvest.allowCode) {
        const key = `f${harvest.fields.length + 1}`;
        harvest.fields.push({
          key,
          ruby: body,
          expr: '/* AP-MIGRATION-TODO: traduzir formula Ruby abaixo */\n    null',
        });
        harvest.uncompiled.push(original);
        return `{{${harvest.name()}.${key}}}`;
      }
      harvest.uncompiled.push(original);
      return `TODO_FORMULA(${rawBody})`;
    }
    if (compiled.constant) {
      if (compositionPart && compiled.value === null && harvest.allowCode) {
        const key = `f${harvest.fields.length + 1}`;
        harvest.fields.push({ key, ruby: rawBody, expr: 'null' });
        harvest.uncompiled.push(typeof source === 'string' ? source.trim() : rawBody);
        return `{{${harvest.name()}.${key}}}`;
      }
      if (
        compositionPart &&
        !['string', 'number', 'boolean'].includes(typeof compiled.value) &&
        compiled.value !== null
      ) {
        if (harvest.allowCode) {
          const key = `f${harvest.fields.length + 1}`;
          const expr =
            compiled.value === null
              ? 'null'
              : '/* AP-MIGRATION-TODO: traduzir formula Ruby abaixo */\n    null';
          harvest.fields.push({ key, ruby: rawBody, expr });
          harvest.uncompiled.push(typeof source === 'string' ? source.trim() : rawBody);
          return `{{${harvest.name()}.${key}}}`;
        }
        harvest.uncompiled.push(typeof source === 'string' ? source : rawBody);
        return `TODO_FORMULA(${rawBody})`;
      }
      harvest.approximations.push(...compiled.approximations);
      const evaluated = compiled.value;
      if (!compositionPart) return evaluated;
      return compiled.float && typeof evaluated === 'number' ? rubyFloatText(evaluated) : String(evaluated);
    }
    if (!harvest.allowCode || compiled.helpers.size === 0 && !/\(/.test(compiled.expr)) {
      harvest.approximations.push(...compiled.approximations);
      for (const helper of compiled.helpers) harvest.helpers.add(helper);
      if (compiled.helpers.size === 0 && !/\(/.test(compiled.expr)) {
        let expr = compiled.expr;
        const names = [...compiled.bindings.keys()].sort((a, b) => b.length - a.length);
        for (const binding of names) expr = expr.split(binding).join(String(compiled.bindings.get(binding)));
        return expr;
      }
      harvest.uncompiled.push(typeof source === 'string' && source.trim() ? source.trim() : rawBody);
      return wrapApFormula(compiled.expr);
    }
    const key = `f${harvest.fields.length + 1}`;
    const floatInText = compiled.float && compositionPart;
    const expr = floatInText ? `floatOut(${compiled.expr})` : compiled.expr;
    harvest.fields.push({ key, ruby: body, expr });
    if (floatInText) harvest.helpers.add('floatOut').add('floatText');
    for (const helper of compiled.helpers) harvest.helpers.add(helper);
    harvest.approximations.push(...compiled.approximations);
    return `{{${harvest.name()}.${key}}}`;
}

function replaceResidualRuby(value: any, harvest: Harvest, source: any, ctx: Ctx, compositionPart = false): any {
  if (typeof value === 'string') {
    const wrapped = value.match(/^TODO_FORMULA\((.*)\)$/s);
    if (!wrapped) return value;
    return resolveTodoFormulaBody(wrapped[1]!, harvest, source, ctx, compositionPart);
  }
  if (Array.isArray(value)) {
    return value.map((item, index) =>
      replaceResidualRuby(item, harvest, Array.isArray(source) ? source[index] : undefined, ctx),
    );
  }
  if (value && typeof value === 'object') {
    const out: Record<string, any> = {};
    const src = source && typeof source === 'object' && !Array.isArray(source) ? source : {};
    for (const [k, v] of Object.entries(value)) {
      const key = k.includes('TODO_FORMULA')
        ? String(replaceResidualRuby(k, harvest, (src as any)[k], ctx) ?? '')
        : k;
      const composed = harvest.composed?.get(value)?.get(k);
      out[key] = composed && composed.rendered === v
        ? composed.parts.map((part) => replaceResidualRuby(part, harvest, undefined, ctx, true)).join(composed.separator)
        : replaceResidualRuby(v, harvest, (src as any)[k], ctx);
    }
    return out;
  }
  return value;
}

const FOREACH_INDEX_PILL = /^\{\{(?:loop|repeat)_\d+\['index'\]\}\}$/;

/** Step CODE que resolve as formulas de um step: devolve um campo por formula. */
function formulaCodeStep(harvest: Harvest): any {
  const inputs = [...harvest.registry.bindings.keys()].filter((name) =>
    harvest.fields.some((field) => new RegExp(`\\b${name}\\b`).test(field.expr)),
  );
  const input: Record<string, any> = {};
  for (const name of inputs) input[name] = harvest.registry.bindings.get(name);
  const loopIndexes = inputs.filter((name) => FOREACH_INDEX_PILL.test(String(input[name] ?? '')));
  const plain = inputs.filter((name) => !loopIndexes.includes(name));

  const ruby = harvest.fields
    .map((field) => ` *   ${field.key}: ${field.ruby.replace(/\*\//g, '* /')}`)
    .join('\n');
  const helpers = renderHelpers(harvest.helpers);
  const code = [
    '/**',
    ' * Formulas Workato traduzidas para JavaScript pelo migrador.',
    ' * Original (Ruby/Workato):',
    ruby,
    ' */',
    ...(helpers ? [helpers, ''] : []),
    'export const code = async (inputs) => {',
    ...(plain.length ? [`  const { ${plain.join(', ')} } = inputs;`] : []),
    ...(loopIndexes.length ? ['  // O índice do loop do iPaaS começa em 1; a fórmula Workato conta de 0.'] : []),
    ...loopIndexes.map((name) => `  const ${name} = Number(inputs.${name}) - 1;`),
    '  return {',
    ...harvest.fields.map((field) => `    ${field.key}: ${field.expr},`),
    '  };',
    '};',
  ].join('\n');

  return {
    name: harvest.name(),
    skip: false,
    type: 'CODE',
    valid: true,
    settings: {
      input,
      sourceCode: { code, packageJson: '{}' },
      errorHandlingOptions: ERR(),
    },
    displayName: `Formulas Workato (${harvest.fields.length})`,
    lastUpdatedDate: NOW,
  };
}

/**
 * Converte as formulas residuais de um step em UM step CODE anterior a ele.
 * Devolve o valor com as referencias `{{formula_N.fX}}` no lugar.
 */
function formulaFieldKey(value: string, formulaName: string): string | null {
  const dotted = value.match(/^\{\{([A-Za-z0-9_]+)\.([A-Za-z0-9_]+)\}\}$/);
  if (dotted?.[1] === formulaName) return dotted[2]!;
  const bracket = value.match(/^\{\{([A-Za-z0-9_]+)\['([A-Za-z0-9_]+)'\]\}\}$/);
  if (bracket?.[1] === formulaName) return bracket[2]!;
  return null;
}

function ensureFormulaBinding(registry: BindingRegistry, pill: string): string {
  const known = registry.pillNames.get(pill);
  if (known) return known;
  for (const [name, bound] of registry.bindings) {
    if (bound === pill) return name;
  }
  const name = `v${registry.seq.n++}`;
  registry.bindings.set(name, pill);
  registry.pillNames.set(pill, name);
  return name;
}

function fileNameJs(fileName: unknown, harvest: Harvest): string {
  if (typeof fileName !== 'string' || !fileName.trim()) return '""';
  const key = formulaFieldKey(fileName, harvest.name());
  if (key) {
    const other = harvest.fields.find((field) => field.key === key);
    return other ? `(${other.expr})` : '""';
  }
  if (fileName.includes('{{')) return ensureFormulaBinding(harvest.registry, fileName);
  return JSON.stringify(fileName);
}

/**
 * Campo FILE do iPaaS consome URL ou data URI. `decode_base64` de PDF devolve
 * a string base64 crua quando há byte nulo; o upload não grava esse texto.
 * Aqui o passo devolve `data:<mime>;base64,<payload>`, com o mime do fileName.
 */
function liftFileDecode(harvest: Harvest, replaced: any, fileProps?: Set<string>): void {
  if (!fileProps?.size || !harvest.fields.length) return;
  if (!replaced || typeof replaced !== 'object' || Array.isArray(replaced)) return;
  const formulaName = harvest.name();
  const fileName = (replaced as Record<string, unknown>).fileName;
  for (const prop of fileProps) {
    const value = (replaced as Record<string, unknown>)[prop];
    if (typeof value !== 'string') continue;
    const key = formulaFieldKey(value, formulaName);
    if (!key) continue;
    const field = harvest.fields.find((item) => item.key === key);
    const decoded = field?.expr.match(/^decodeB64\((.*)\)$/s);
    if (!field || !decoded) continue;
    field.expr = `fileDataUri(${decoded[1]}, ${fileNameJs(fileName, harvest)})`;
    harvest.helpers.add('fileDataUri');
  }
  if (harvest.fields.some((field) => /\bdecodeB64\(/.test(field.expr))) return;
  harvest.helpers.delete('decodeB64');
  harvest.approximations = harvest.approximations.filter((note) => note !== DECODE_B64_NOTE);
}

function resolveFormulas(
  value: any,
  ctx: Ctx,
  owner: string,
  source?: any,
  allowCode = true,
  fileProps?: Set<string>,
): any {
  let assigned: string | undefined;
  const harvest: Harvest = {
    allowCode,
    name: () => (assigned ??= nextName(ctx, 'formula')),
    registry: newBindingRegistry(),
    fields: [],
    helpers: new Set(),
    approximations: [],
    uncompiled: [],
    composed: ctx.composedFormulas,
  };
  const replaced = replaceResidualRuby(value, harvest, source, ctx);
  liftFileDecode(harvest, replaced, fileProps);
  if (harvest.uncompiled.length) {
    ctx.diagnostics.push({ category: 'FORMULA', reason: 'UNCOMPILED_FORMULA', action: 'CHECK_DOCUMENTATION', stepName: owner, count: harvest.uncompiled.length });
    const formulas = [...new Set(harvest.uncompiled)].join('\n\n');
    pushReviewNote(
      ctx,
      'FORMULA',
      `Passo \`${owner}\`.\n\nFormula original:\n${formulas}`,
      owner,
      owner,
    );
  }
  if (JSON.stringify(replaced).includes('janeiro') && JSON.stringify(replaced).includes('switch(get_month(now())')) {
    pushReviewNote(
      ctx,
      'FORMULA',
      `Passo \`${owner}\`.\n\nget_month devolve o mês em inglês (January). O switch troca para janeiro–dezembro. Se o iPaaS mudar o nome do mês, a troca não acha a chave.`,
      owner,
      owner,
    );
  }
  const notes = [...new Set(harvest.approximations)];
  if (harvest.fields.length || notes.length) {
    ctx.diagnostics.push({ category: 'FORMULA', reason: 'FORMULA_REVIEW', action: notes.length ? 'CHECK_DOCUMENTATION' : 'MANUAL_REVIEW', stepName: owner, count: harvest.fields.length || notes.length });
  }
  const review = (note: string, step: string) => {
    if (
      note === MULTIPLY_NOTE ||
      note === CURRENCY_NOTE ||
      note === PHONE_NOTE ||
      note === EQ_NOTE ||
      note === DECODE_B64_NOTE
    ) {
      pushReviewNote(ctx, 'FORMULA', `Passo \`${owner}\`, step \`${step}\`.\n\n${note}`, step, step);
    }
  };
  if (!harvest.fields.length) {
    for (const note of notes) {
      ctx.todos.push(`FORMULA (${owner}): ${note}.`);
      review(note, owner);
    }
    return replaced;
  }

  ctx.pendingCode.push(formulaCodeStep(harvest));
  ctx.todos.push(
    `FORMULA (${owner}): ${harvest.fields.length} formula(s) Workato viraram JS no step ` +
      `${harvest.name()} — conferir a traducao.`,
  );
  for (const note of notes) {
    ctx.todos.push(`FORMULA (${harvest.name()}): ${note}.`);
    review(note, harvest.name());
  }
  return replaced;
}

function codeStep(
  name: string,
  displayName: string,
  input: Record<string, any>,
  code: string,
  valid = false,
  packageJson = '{}',
): any {
  return {
    name,
    skip: false,
    type: 'CODE',
    valid,
    settings: {
      input,
      sourceCode: { code, packageJson },
      errorHandlingOptions: ERR(),
    },
    displayName,
    lastUpdatedDate: NOW,
  };
}

/** Prefixos visiveis na sticky note. Skills e QA reconhecem por `id` / `content`. */
export const REVIEW_CATCH_LABEL = 'REVISAR: try/catch';
export const REVIEW_STOP_LABEL = 'REVISAR: stop_with_error';
export const REVIEW_JOB_CONTEXT_LABEL = 'REVISAR: job_context';
export const REVIEW_SECRET_LABEL = 'REVISAR: token';
export const REVIEW_FORMULA_LABEL = 'REVISAR: formula';
export const REVIEW_SUBFLOW_LABEL = 'REVISAR: subflow';
export const REVIEW_EMAIL_LABEL = 'REVISAR: email';
export const REVIEW_SMS_LABEL = 'REVISAR: sms';
export const REVIEW_SCHEDULE_LABEL = 'AVISO: agenda quinzenal';
export const REVIEW_EMPTY_UPDATE_LABEL = 'AVISO: update sem campos';
export const REVIEW_CONNECTION_LABEL = 'REVISAR: conexão';
export const REVIEW_MODAL_LABEL = 'AVISO: modal virou callback';
export const REVIEW_VARIABLES_LABEL = 'AVISO: variáveis';
export const REVIEW_REPEAT_LABEL = 'REVISAR: teto do repeat';
export const REVIEW_TEMPLATE_LABEL = 'REVISAR: message template';
export const REVIEW_TABLE_LABEL = 'REVISAR: data table';
export const REVIEW_LOOKUP_LABEL = 'ATENÇÃO NA VIRADA: lookup table';
export const REVIEW_SOAP_LABEL = 'REVISAR: soap';
export const REVIEW_GRAPHQL_LABEL = 'REVISAR: graphql';
export const REVIEW_MAPPER_LABEL = 'AVISO: mapper sem data';
export const REVIEW_SHEETS_LABEL = 'REVISAR: coluna do find_rows';
export const REVIEW_DOCS_LABEL = 'REVISAR: update_doc';
export const REVIEW_PROP_LABEL = 'REVISAR: prop ausente';
export const REVIEW_TRIGGER_LABEL = 'REVISAR: gatilho';
export const REVIEW_UNMAPPED_LABEL = 'REVISAR: operação sem mapa';
export const UNMAPPED_TRIGGER_PLACEHOLDER_SNIPPET = 'foi substituído por catch_webhook';
export const UNMAPPED_HTTP_NOTE =
  'Este conector não tem equivalente. O passo virou uma chamada HTTP. Confira o endereço e o método.';
export const UNMAPPED_CODE_NOTE =
  'Este conector não tem equivalente. Os dados de entrada ficaram neste passo para você completar.';
export const CHANNEL_HOLD_NOTE =
  'Não há envio equivalente. Os campos ficaram neste passo para você escolher o provedor.';
export const RECIPE_OPS_NOTE =
  'Este gatilho acompanha execução de receitas. Não há equivalente. Se ele monitora erro, refaça as receitas acompanhadas com tratamento de erro. Se ele liga ou desliga uma receita, use um agendamento e uma condição.';
export const REVIEW_RECIPE_OPS_LABEL = 'REVISAR: ação sem equivalente no iPaaS (RecipeOps)';
export const ERROR_MONITOR_LABEL = 'Erro do monitor';
const FILE_HELPER_PIECE = '@activepieces/piece-file-helper';
export const COLLECTION_QUERY_NOTE =
  'A consulta da collection não foi convertida. O passo ficou incompleto.';
const WEBHOOK_PIECE = '@activepieces/piece-webhook';
export const NEW_UPDATED_CARD_NOTE =
  'O gatilho Workato é new/updated card. O iPaaS não tem um gatilho que junte card criado e card atualizado. Este fluxo usa cardFieldUpdated, que dispara quando um campo muda. Conferir se a receita também precisava reagir a card criado.';
export const PUBSUB_WEBHOOK_NOTE =
  'O gatilho Workato é Pub/Sub (subscribe_to_topic) e virou catch_webhook. Atualize no sistema que publicava no tópico o endpoint novo deste webhook.';
export const REVIEW_HTTP_LABEL = 'REVISAR: HTTP sem url';
export const REVIEW_PHASE_LABEL = 'REVISAR: fase inicial';
export const REVIEW_PIPEFY_API_LABEL = 'REVISAR: API do Pipefy no código';
const PIPESIGN_GET_DOCUMENT = 'new_connector_4_connector_186728_1623952876/getDocument';

const SECRET_INPUT_KEY = /token|secret|password|api_key|apikey|authorization|bearer|access_token/i;

function secretVariableName(key: string, source: string, used: Set<string>): string {
  const host = source.match(/https?:\/\/(?:www\.)?(?:api\.)?([a-z0-9-]+)\./i);
  const provider = host?.[1]?.replace(/[^a-z0-9]+/gi, '_').toUpperCase();
  const field = key.replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_|_$/g, '').toUpperCase() || 'TOKEN';
  let name = provider && field === 'TOKEN' ? `${provider}_TOKEN` : provider ? `${provider}_${field}` : field;
  if (!/^[A-Za-z]/.test(name)) name = `CODE_${name}`;
  const base = name;
  let n = 2;
  while (used.has(name)) name = `${base}_${n++}`;
  used.add(name);
  return name;
}

/** Literal de token no input do step CODE vira `{{variables['NOME']}}`. O valor nao entra na nota. */
function liftCodeSecrets(
  input: Record<string, any>,
  source: string,
  ctx: Ctx,
  anchorStepName: string,
): { input: Record<string, any>; source: string } {
  const used = new Set<string>();
  const found: { raw: string; name: string }[] = [];
  const walk = (value: any): any => {
    if (Array.isArray(value)) return value.map(walk);
    if (!value || typeof value !== 'object') return value;
    const out: Record<string, any> = {};
    for (const [key, inner] of Object.entries(value)) {
      if (
        typeof inner === 'string' &&
        SECRET_INPUT_KEY.test(key) &&
        inner.trim().length >= 8 &&
        !inner.includes('{{')
      ) {
        const name = secretVariableName(key, source, used);
        found.push({ raw: inner, name });
        if (!ctx.projectVariables.has(name)) ctx.projectVariables.set(name, 'token no código');
        out[key] = `{{variables['${name}']}}`;
      } else {
        out[key] = walk(inner);
      }
    }
    return out;
  };
  const lifted = walk(input) as Record<string, any>;
  const scrub = (value: any): any => {
    if (typeof value === 'string') {
      let next = value;
      for (const item of found) {
        if (next.includes(item.raw)) next = next.split(item.raw).join(`{{variables['${item.name}']}}`);
      }
      return next;
    }
    if (Array.isArray(value)) return value.map(scrub);
    if (value && typeof value === 'object') {
      const out: Record<string, any> = {};
      for (const [key, inner] of Object.entries(value)) out[key] = scrub(inner);
      return out;
    }
    return value;
  };
  let redacted = source;
  if (found.length) {
    for (const item of found) redacted = redacted.split(item.raw).join(`{{variables['${item.name}']}}`);
    const names = found.map((item) => item.name).join(', ');
    pushReviewNote(
      ctx,
      'SECRET',
      `Token na variavel ${names} do projeto (seguranca). Criar no iPaaS; nao fica no flow.`,
      '',
      anchorStepName,
    );
  }
  return { input: scrub(lifted), source: redacted };
}

const SECRET_FIELD_KEY = /token|secret|password|passwd|api[_-]?key|authorization|bearer|access[_-]?key/i;
const AUTH_SCHEME = /^(Bearer|Basic|Token)\s+(\S{8,})$/i;
/** Segredo dentro de um texto (JSON, GraphQL, header). Com `keyed`, o grupo 1 é a chave e o 2 o valor. */
const INLINE_SECRETS: { re: RegExp; keyed: boolean }[] = [
  { re: /\bBearer\s+([A-Za-z0-9._~+/=-]{16,})/g, keyed: false },
  { re: /\b(eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]+)?)/g, keyed: false },
  { re: /\b(xox[abprs]-[A-Za-z0-9-]{10,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\b/g, keyed: false },
  {
    re: /\b(\w*?(?:token|secret|password|passwd|api[_-]?key|apikey|access_token|client_secret))\\?["']?\s*[:=]\s*\\?["']([A-Za-z0-9_\-./+=]{12,})\\?["']/gi,
    keyed: true,
  },
];

function literalSecretValue(key: string, value: string): string | null {
  const text = value.trim();
  if (!SECRET_FIELD_KEY.test(key) || text.length < 8 || text.includes('{{')) return null;
  if (/^https?:\/\//i.test(text) || /^[a-z_ ]+$/i.test(text) || /^(?:true|false|null)$/i.test(text)) return null;
  if (/\s/.test(text) && !AUTH_SCHEME.test(text)) return null;
  return text;
}

/**
 * Segredo literal em qualquer passo (header, body, `__campos`, prop de piece) vira
 * `{{variables['NOME']}}`. O valor não vai para nota, comentário nem código.
 */
function liftFlowSecrets(trigger: any, ctx: Ctx): void {
  const used = new Set(ctx.projectVariables.keys());
  const byRaw = new Map<string, string>();
  const nameFor = (raw: string, key: string, source: string): string => {
    const known = byRaw.get(raw);
    if (known) return known;
    const name = secretVariableName(key, source, used);
    byRaw.set(raw, name);
    ctx.projectVariables.set(name, 'token no passo');
    return name;
  };
  const steps: any[] = [];
  const collect = (step: any): void => {
    if (!step || typeof step !== 'object') return;
    steps.push(step);
    collect(step.nextAction);
    collect(step.firstLoopAction);
    for (const child of step.children ?? []) collect(child);
    collect(step.onFailureAction);
    collect(step.continueOnFailureBranches?.onSuccess);
    collect(step.continueOnFailureBranches?.onFailure);
  };
  collect(trigger);
  for (const step of steps) {
    if (step.type === 'CODE' && step.settings && !step.settings.input) step.settings.input = {};
    const input = step.settings?.input;
    if (!input || typeof input !== 'object') continue;
    const source = String(input.url ?? '');
    const names = new Set<string>();
    const inline = (text: string): string => {
      let next = text;
      for (const { re, keyed } of INLINE_SECRETS) {
        next = next.replace(re, (whole: string, first: string, second: unknown) => {
          const raw = keyed ? String(second) : first;
          if (raw.includes('{{')) return whole;
          const name = nameFor(raw, keyed ? first : 'TOKEN', source);
          names.add(name);
          return whole.split(raw).join(`{{variables['${name}']}}`);
        });
      }
      return next;
    };
    const walk = (value: any, key: string): any => {
      if (typeof value === 'string') {
        const raw = literalSecretValue(key, value);
        if (!raw) return inline(value);
        const scheme = AUTH_SCHEME.exec(raw);
        const secret = scheme ? scheme[2]! : raw;
        const name = nameFor(secret, key, source);
        names.add(name);
        return scheme ? `${scheme[1]} {{variables['${name}']}}` : `{{variables['${name}']}}`;
      }
      if (Array.isArray(value)) return value.map((item) => walk(item, key));
      if (!value || typeof value !== 'object') return value;
      return Object.fromEntries(Object.entries(value).map(([inner, item]) => [inner, walk(item, inner)]));
    };
    step.settings.input = walk(input, '');
    const code = step.settings.sourceCode;
    if (step.type === 'CODE' && code && typeof code.code === 'string') {
      // O fonte original fica em comentário no stub; o segredo dele vira input para o JS ler.
      const before = new Set(names);
      code.code = code.code
        .replace(/\/\*[\s\S]*?\*\//g, (block: string) => inline(block))
        .replace(/^[ \t]*\/\/.*$/gm, (line: string) => inline(line));
      for (const name of names) {
        if (!before.has(name) && !(name in step.settings.input)) step.settings.input[name] = `{{variables['${name}']}}`;
      }
    }
    if (!names.size) continue;
    if (code && typeof code.code === 'string') {
      for (const [raw, name] of byRaw) code.code = code.code.split(raw).join(`{{variables['${name}']}}`);
    }
    pushReviewNote(
      ctx,
      'SECRET',
      `Token na variavel ${[...names].join(', ')} do projeto (seguranca). Criar no iPaaS; nao fica no flow.`,
      '',
      step.name,
    );
  }
  if (!byRaw.size) return;
  for (const note of ctx.canvasNotes) {
    for (const [raw, name] of byRaw) note.content = note.content.split(raw).join(`{{variables['${name}']}}`);
  }
}

const SLACK_PIECE = '@activepieces/piece-slack';
const SLACK_SEND_ACTIONS = new Set(['send_channel_message', 'send_direct_message']);

function emptyHits(): JobContextHits {
  return { name: 0, id: 0, link: 0, created: 0, run: 0 };
}

function jobContextParagraph(hits: JobContextHits, noted: JobContextHits): string {
  const parts: string[] = [];
  if (hits.name > noted.name) {
    parts.push(
      'O nome da receita no Slack foi gravado como texto nesta migracao. Se o fluxo for renomeado no iPaaS, a mensagem continua com o nome antigo.',
    );
  }
  if (hits.id > noted.id) {
    parts.push('O recipe_id foi gravado com o id da receita na Workato, nao com o id do fluxo no iPaaS.');
  }
  if (hits.link > noted.link) {
    parts.push(
      'recipe_url e job_url viraram o checkbox Mention Origin Flow: o Slack acrescenta um link para o fluxo, nao para a execucao que falhou.',
    );
  }
  return parts.join(' ');
}

function notePendingJobContext(ctx: Ctx, anchorStepName?: string): void {
  const paragraph = jobContextParagraph(ctx.jobContextHits, ctx.jobContextNoted);
  if (!paragraph) return;
  const catchNote = [...ctx.canvasNotes].reverse().find((note) => note.kind === 'CATCH');
  if (catchNote && !catchNote.content.includes(paragraph)) {
    catchNote.content += `\n\n${paragraph}`;
  } else if (!catchNote) {
    pushReviewNote(ctx, 'JOB', paragraph, '', anchorStepName);
  }
  ctx.jobContextNoted = { ...ctx.jobContextHits };
}

function slackSendWantsFlowLink(target: MapTarget, sourceInput: Record<string, any>): boolean {
  if (target.piece !== SLACK_PIECE || !SLACK_SEND_ACTIONS.has(target.name)) return false;
  const raw = JSON.stringify(sourceInput);
  return raw.includes('job_context') && (raw.includes('recipe_url') || raw.includes('job_url'));
}

const NOTE_STEP_STRIDE = 120;
const NOTE_X = 312;

function lastStepName(head: any | undefined): string | undefined {
  let last = head;
  while (last?.nextAction) last = last.nextAction;
  return last?.name;
}

function stepDepth(root: any, name: string | undefined): number | undefined {
  if (!name) return undefined;
  const seen = new Set<any>();
  const walk = (step: any, depth: number): number | undefined => {
    if (!step || typeof step !== 'object' || seen.has(step)) return undefined;
    seen.add(step);
    if (step.name === name) return depth;
    const next = walk(step.nextAction, depth + 1);
    if (next !== undefined) return next;
    if (step.firstLoopAction) {
      const inside = walk(step.firstLoopAction, depth + 1);
      if (inside !== undefined) return inside;
    }
    if (step.onFailureAction) {
      const fail = walk(step.onFailureAction, depth + 1);
      if (fail !== undefined) return fail;
    }
    const branches = step.continueOnFailureBranches;
    if (branches && typeof branches === 'object') {
      const onSuccess = walk(branches.onSuccess, depth + 1);
      if (onSuccess !== undefined) return onSuccess;
      const onFailure = walk(branches.onFailure, depth + 1);
      if (onFailure !== undefined) return onFailure;
    }
    for (const child of step.children ?? []) {
      const branch = walk(child, depth + 1);
      if (branch !== undefined) return branch;
    }
    return undefined;
  };
  return walk(root, 0);
}

function pushReviewNote(
  ctx: Ctx,
  kind:
    | 'CATCH'
    | 'STOP'
    | 'JOB'
    | 'SECRET'
    | 'FORMULA'
    | 'SUBFLOW'
    | 'EMAIL'
    | 'SMS'
    | 'SCHEDULE'
    | 'UPDATE'
    | 'CONNECTION'
    | 'MODAL'
    | 'VARS'
    | 'REPEAT'
    | 'LOOKUP'
    | 'TABLE'
    | 'TEMPLATE'
    | 'SOAP'
    | 'GRAPHQL'
    | 'MAPPER'
    | 'PROP'
    | 'DOCS'
    | 'SHEETS'
    | 'HTTP'
    | 'TRIGGER'
    | 'PHASE'
    | 'PIPEFY_API'
    | 'UNMAPPED',
  message: string,
  lost = '',
  anchorStepName?: string,
): void {
  const label =
    kind === 'PIPEFY_API'
      ? REVIEW_PIPEFY_API_LABEL
      : kind === 'PHASE'
      ? REVIEW_PHASE_LABEL
      : kind === 'UNMAPPED'
      ? REVIEW_UNMAPPED_LABEL
      : kind === 'TRIGGER'
      ? REVIEW_TRIGGER_LABEL
      : kind === 'HTTP'
        ? REVIEW_HTTP_LABEL
        : kind === 'PROP'
          ? REVIEW_PROP_LABEL
          : kind === 'DOCS'
            ? REVIEW_DOCS_LABEL
            : kind === 'SHEETS'
              ? REVIEW_SHEETS_LABEL
              : kind === 'MAPPER'
      ? REVIEW_MAPPER_LABEL
      : kind === 'GRAPHQL'
      ? REVIEW_GRAPHQL_LABEL
      : kind === 'SOAP'
      ? REVIEW_SOAP_LABEL
      : kind === 'LOOKUP'
      ? REVIEW_LOOKUP_LABEL
      : kind === 'TABLE'
        ? REVIEW_TABLE_LABEL
        : kind === 'REPEAT'
      ? REVIEW_REPEAT_LABEL
      : kind === 'CATCH'
      ? REVIEW_CATCH_LABEL
      : kind === 'STOP'
        ? REVIEW_STOP_LABEL
        : kind === 'SECRET'
          ? REVIEW_SECRET_LABEL
          : kind === 'FORMULA'
            ? REVIEW_FORMULA_LABEL
            : kind === 'SUBFLOW'
              ? REVIEW_SUBFLOW_LABEL
              : kind === 'EMAIL'
                ? REVIEW_EMAIL_LABEL
              : kind === 'SMS'
                ? REVIEW_SMS_LABEL
                : kind === 'SCHEDULE'
                  ? REVIEW_SCHEDULE_LABEL
                  : kind === 'UPDATE'
                    ? REVIEW_EMPTY_UPDATE_LABEL
                    : kind === 'CONNECTION'
                      ? REVIEW_CONNECTION_LABEL
                      : kind === 'MODAL'
                        ? REVIEW_MODAL_LABEL
                        : kind === 'VARS'
                          ? REVIEW_VARIABLES_LABEL
                          : kind === 'TEMPLATE'
                            ? REVIEW_TEMPLATE_LABEL
                            : REVIEW_JOB_CONTEXT_LABEL;
  const prefix =
    kind === 'PIPEFY_API'
      ? 'review_pipefy_api'
      : kind === 'PHASE'
      ? 'review_phase'
      : kind === 'UNMAPPED'
      ? 'review_unmapped'
      : kind === 'TRIGGER'
        ? 'review_trigger'
        : kind === 'HTTP'
          ? 'review_http'
          : kind === 'PROP'
            ? 'review_prop'
            : kind === 'DOCS'
              ? 'review_docs'
              : kind === 'SHEETS'
                ? 'review_sheets'
                : kind === 'MAPPER'
      ? 'review_mapper'
      : kind === 'GRAPHQL'
      ? 'review_graphql'
      : kind === 'SOAP'
      ? 'review_soap'
      : kind === 'LOOKUP'
      ? 'review_lookup'
      : kind === 'TABLE'
        ? 'review_table'
        : kind === 'REPEAT'
      ? 'review_repeat'
      : kind === 'CATCH'
      ? 'review_catch'
      : kind === 'STOP'
        ? 'review_stop'
        : kind === 'SECRET'
          ? 'review_secret'
          : kind === 'FORMULA'
            ? 'review_formula'
            : kind === 'SUBFLOW'
              ? 'review_subflow'
              : kind === 'EMAIL'
                ? 'review_email'
                : kind === 'SMS'
                  ? 'review_sms'
                  : kind === 'SCHEDULE'
                    ? 'review_schedule'
                    : kind === 'UPDATE'
                      ? 'review_update'
                      : kind === 'CONNECTION'
                        ? 'review_connection'
                        : kind === 'MODAL'
                          ? 'review_modal'
                          : kind === 'VARS'
                            ? 'review_variables'
                            : kind === 'TEMPLATE'
                              ? 'review_template'
                              : 'review_job';
  const suffix = lost ? ` — ${lost}` : '';
  const title = `${label}${suffix}`.slice(0, 120);
  ctx.canvasNotes.push({
    id: nextName(ctx, prefix),
    kind,
    content: `**${title}**\n\n${message}`,
    anchorStepName,
  });
}

/** Uma nota por `table_id`. A piece Tables continua mapeada; a nota avisa que as linhas não vieram. */
function isDataTableOp(opKey: string): boolean {
  return collapseOpKey(opKey).startsWith('workato_db_table/');
}

/** O id da data table não vale no iPaaS; o nome dela fica no passo para escolher a Table. */
function dataTableDisplay(opKey: string, step: ParsedStep, display: string): string {
  const label = isDataTableOp(opKey) ? step.sourceLabel : undefined;
  return label && !display.includes(label) ? `${display} (Table ${label})` : display;
}

function noteWorkatoDataTable(ctx: Ctx, step: ParsedStep, anchorStepName: string): void {
  const opKey = collapseOpKey(step.opKey ?? `${step.provider ?? ''}/${step.name ?? ''}`);
  if (!isDataTableOp(opKey)) return;
  const raw = step.input?.table_id;
  const tableId = raw == null ? '' : String(raw).trim();
  if (!tableId || ctx.notedDataTableIds.has(tableId)) return;
  ctx.notedDataTableIds.add(tableId);
  pushReviewNote(
    ctx,
    'TABLE',
    [
      `Data table Workato \`${tableId}\`.`,
      'A Table do iPaaS não herda esse id e não inclui as linhas originais. Selecione a Table em cada passo de tabela; o `table_id` fica vazio.',
      'O migrador não gerou um arquivo com as linhas dessa data table para importação. Exporte essa data table na Workato.',
    ].join('\n\n'),
    '',
    anchorStepName,
  );
}

/**
 * `phaseId` "0" é o formulário inicial na Workato. O id real da fase só sai de uma consulta ao
 * pipe, que o motor não faz: o valor fica e a nota pede a troca.
 */
function noteStartFormPhase(trigger: any, ctx: Ctx): void {
  const names: string[] = [];
  const visit = (step: any): void => {
    if (!step || typeof step !== 'object') return;
    const input = step.settings?.input;
    if (step.settings?.pieceName === PIPEFY_PIECE && input && String(input.phaseId ?? '').trim() === '0') {
      names.push(step.name);
    }
    visit(step.nextAction);
    visit(step.firstLoopAction);
    for (const child of step.children ?? []) visit(child);
    visit(step.onFailureAction);
    visit(step.continueOnFailureBranches?.onSuccess);
    visit(step.continueOnFailureBranches?.onFailure);
  };
  visit(trigger);
  if (!names.length) return;
  pushReviewNote(
    ctx,
    'PHASE',
    [
      `Na Workato a fase \`0\` é o formulário inicial do pipe. Passos: ${names.join(', ')}.`,
      'Troque `0` pelo id da fase inicial (start form) do pipe de cada passo antes de ligar; sem isso o iPaaS não carrega os campos da fase.',
    ].join('\n\n'),
    '',
    names[0],
  );
}

/**
 * Google Sheets no Activepieces converte `sheetId` com `Number(inputSheetId)`.
 * A Workato exporta o nome da aba ("Página1"), o que vira NaN em runtime.
 */
function noteGoogleSheetsTextSheetId(trigger: any, ctx: Ctx): void {
  const hits: Array<{ step: string; sheet: string }> = [];
  const visit = (step: any): void => {
    if (!step || typeof step !== 'object') return;
    const input = step.settings?.input;
    if (step.settings?.pieceName === GOOGLE_SHEETS_PIECE && input && typeof input.sheetId === 'string') {
      const sheet = input.sheetId.trim();
      if (sheet && !/^\d+$/.test(sheet) && !sheet.includes('{{')) {
        hits.push({ step: step.name, sheet });
      }
    }
    visit(step.nextAction);
    visit(step.firstLoopAction);
    for (const child of step.children ?? []) visit(child);
    visit(step.onFailureAction);
    visit(step.continueOnFailureBranches?.onSuccess);
    visit(step.continueOnFailureBranches?.onFailure);
  };
  visit(trigger);
  if (!hits.length) return;
  const list = hits.map((h) => `${h.step} ("${h.sheet}")`).join(', ');
  pushReviewNote(
    ctx,
    'PROP',
    [
      `Google Sheets exige o ID numérico da aba (\`sheetId\`, ex.: \`0\`), mas a Workato exportou o nome textual: ${list}.`,
      'Abra cada passo no iPaaS e selecione a aba no dropdown antes de ligar; texto gera `NaN` em runtime.',
    ].join('\n\n'),
    '',
    hits[0]!.step,
  );
}

/**
 * Pipedrive `custom_api_call` usa base `/api/v2`. Endpoints de arquivos (`/files`) pertencem à `/api/v1`
 * e uploads `form_data` precisam conferência da URL completa e do campo de arquivo.
 */
function notePipedriveCustomApiV1(trigger: any, ctx: Ctx): void {
  const hits: string[] = [];
  const visit = (step: any): void => {
    if (!step || typeof step !== 'object') return;
    const input = step.settings?.input;
    if (step.settings?.pieceName === '@activepieces/piece-pipedrive' && step.settings?.actionName === 'custom_api_call' && input) {
      const url = typeof input.url === 'string' ? input.url : String(input.url?.url ?? '');
      if (input.body_type === 'form_data' || /(^|\/)files(\?|$)/i.test(url)) {
        hits.push(step.name);
      }
    }
    visit(step.nextAction);
    visit(step.firstLoopAction);
    for (const child of step.children ?? []) visit(child);
    visit(step.onFailureAction);
    visit(step.continueOnFailureBranches?.onSuccess);
    visit(step.continueOnFailureBranches?.onFailure);
  };
  visit(trigger);
  if (!hits.length) return;
  pushReviewNote(
    ctx,
    'HTTP',
    [
      `Pipedrive \`custom_api_call\` usa \`/api/v2\` como base, mas os passos ${hits.join(', ')} chamam endpoint de arquivos (\`/files\`, API v1) ou upload multipart.`,
      'Confirme a URL completa (`https://<dominio>.pipedrive.com/api/v1/...`) e o payload de arquivo (ou troque pela ação nativa Attach File) antes de ligar.',
    ].join('\n\n'),
    '',
    hits[0],
  );
}

/**
 * Código Workato recebia o índice do foreach contando de 0; o `['index']` do loop do iPaaS conta de 1.
 * O Code pronto volta o input para base 0 antes do corpo. Stub fica para a tradução.
 */
function rebaseForeachIndexInCode(trigger: any): void {
  const visit = (step: any): void => {
    if (!step || typeof step !== 'object') return;
    const source = step.settings?.sourceCode;
    const code = String(source?.code ?? '');
    if (step.type === 'CODE' && code && !code.includes('AP-MIGRATION-TODO')) {
      const keys = Object.entries(step.settings.input ?? {})
        .filter(([key, value]) => FOREACH_INDEX_PILL.test(String(value)) && !code.includes(`Number(inputs.${key}) - 1`))
        .map(([key]) => key);
      const opening = code.match(/export const code = async \((\w+)\) => \{\n/);
      if (keys.length && opening) {
        const param = opening[1]!;
        const shifted = keys.map((key) => `${JSON.stringify(key)}: Number(${param}[${JSON.stringify(key)}]) - 1`).join(', ');
        source.code = code.replace(
          opening[0],
          `${opening[0]}  // O índice do loop do iPaaS começa em 1; o código Workato conta de 0.\n  ${param} = { ...${param}, ${shifted} };\n`,
        );
      }
    }
    visit(step.nextAction);
    visit(step.firstLoopAction);
    for (const child of step.children ?? []) visit(child);
    visit(step.onFailureAction);
    visit(step.continueOnFailureBranches?.onSuccess);
    visit(step.continueOnFailureBranches?.onFailure);
  };
  visit(trigger);
}

/** Stub cujo fonte original chama a API do Pipefy: a chamada é passo de piece, não de Code. */
function notePipefyApiInCode(trigger: any, ctx: Ctx): void {
  const visit = (step: any): void => {
    if (!step || typeof step !== 'object') return;
    const code = String(step.settings?.sourceCode?.code ?? '');
    if (step.type === 'CODE' && code.includes('AP-MIGRATION-TODO') && /api\.pipefy\.com/i.test(code)) {
      pushReviewNote(
        ctx,
        'PIPEFY_API',
        'O código original chama a API do Pipefy com token próprio. Recrie essa chamada na piece Pipefy, com a conexão do pipe; o Code não leva o token.',
        '',
        step.name,
      );
    }
    visit(step.nextAction);
    visit(step.firstLoopAction);
    for (const child of step.children ?? []) visit(child);
    visit(step.onFailureAction);
    visit(step.continueOnFailureBranches?.onSuccess);
    visit(step.continueOnFailureBranches?.onFailure);
  };
  visit(trigger);
}

function noteProjectVariables(ctx: Ctx, anchorStepName?: string): void {
  if (!ctx.projectVariables.size) return;
  const lines = [...ctx.projectVariables.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([name, origin]) => `- \`${name}\` — ${origin}`);
  pushReviewNote(
    ctx,
    'VARS',
    `A receita usa variáveis do projeto. Criar no iPaaS:\n\n${lines.join('\n')}`,
    '',
    anchorStepName,
  );
}

function findStepByName(root: any, name: string | undefined, seen = new Set<any>()): any | undefined {
  if (!root || typeof root !== 'object' || !name || seen.has(root)) return undefined;
  seen.add(root);
  if (root.name === name) return root;
  const branches = root.continueOnFailureBranches;
  return (
    findStepByName(root.nextAction, name, seen) ??
    findStepByName(root.firstLoopAction, name, seen) ??
    findStepByName(root.onFailureAction, name, seen) ??
    (branches && typeof branches === 'object'
      ? findStepByName(branches.onSuccess, name, seen) ?? findStepByName(branches.onFailure, name, seen)
      : undefined) ??
    (root.children ?? []).map((child: any) => findStepByName(child, name, seen)).find(Boolean)
  );
}

/**
 * Nota só com pendência real. Descarta (a) nota igual a outra já emitida e
 * (b) nota "consulta da collection não convertida" ancorada num passo que o motor converteu
 * (válido e sem marcador TODO): ela contradiria o flow.
 */
function pruneContradictoryNotes(trigger: any, ctx: Ctx): void {
  const seen = new Set<string>();
  ctx.canvasNotes = ctx.canvasNotes.filter((note) => {
    const key = `${note.kind}\u0000${note.anchorStepName ?? ''}\u0000${note.content}`;
    if (seen.has(key)) return false;
    seen.add(key);
    // Só a nota de consulta de collection descreve conversão incompleta; as de HTTP/Code pedem conferência.
    if (note.kind !== 'UNMAPPED' || !note.anchorStepName || !note.content.includes(COLLECTION_QUERY_NOTE)) return true;
    const anchor = findStepByName(trigger, note.anchorStepName);
    const settings = anchor?.settings;
    const converted =
      anchor?.valid === true &&
      settings?.pieceName !== 'TODO' &&
      !String(settings?.sourceCode?.code ?? '').includes('AP-MIGRATION-TODO') &&
      !String(settings?.sourceCode?.code ?? '').includes('rows: []');
    return !converted;
  });
}

function placeCanvasNotes(trigger: any, pending: PendingCanvasNote[]): any[] {
  return pending.map((note, index) => {
    const depth =
      stepDepth(trigger, note.anchorStepName) ??
      stepDepth(trigger, lastStepName(trigger)) ??
      index + 1;
    return {
      id: note.id,
      content: note.content,
      ownerId: null,
      color: 'yellow',
      position: { x: NOTE_X, y: depth * NOTE_STEP_STRIDE + index * 220 },
      size: {
        width: note.kind === 'FORMULA' ? 360 : 280,
        height:
          note.kind === 'STOP'
            ? 200
            : note.kind === 'FORMULA'
              ? Math.min(640, Math.max(280, 120 + Math.ceil(note.content.length / 2)))
              : note.content.length > 280
                ? 360
                : 240,
      },
      createdAt: NOW,
      updatedAt: NOW,
    };
  });
}

function todoPieceStep(
  name: string,
  displayName: string,
  input: Record<string, any>,
  ctx: Ctx,
  opKey = '',
): any {
  if (opKey) ctx.todoStepMeta.set(name, { opKey, displayName });
  const converted = resolveFormulas(deepConvert(input, ctx), ctx, name, input);
  return {
    name,
    skip: false,
    type: 'PIECE',
    valid: false,
    settings: {
      input: converted,
      pieceName: TODO_PIECE,
      actionName: TODO_PIECE,
      pieceVersion: '~latest',
      propertySettings: {},
      errorHandlingOptions: ERR(),
    },
    displayName,
    lastUpdatedDate: NOW,
  };
}

function storeActionStep(
  name: string,
  actionName: string,
  input: Record<string, any>,
  displayName: string,
  valid: boolean,
  skip: boolean,
  ctx: Ctx,
): any {
  ctx.piecesUsed.add(STORE_PIECE);
  if (!skip && actionName !== 'get') recordStoreWrite(input?.key, ctx);
  return {
    name,
    skip,
    type: 'PIECE',
    valid,
    settings: {
      input,
      pieceName: STORE_PIECE,
      actionName,
      pieceVersion: pieceVersion(ctx, STORE_PIECE),
      propertySettings: propertySettings(input),
      errorHandlingOptions: ERR(),
    },
    displayName,
    lastUpdatedDate: NOW,
  };
}

function resolvedWrite(
  step: ParsedStep,
  op: NonNullable<ReturnType<typeof variableOp>>,
  decl: VarDecl,
  ctx: Ctx,
  name: string,
): { fields: Record<string, any>; valid: boolean } {
  const fields = resolveFormulas(convInput(writtenFields(step, op), undefined, ctx), ctx, name);
  const ruby: string[] = [];
  collectResidualRubyMethods(fields, '', ruby);
  if (ruby.length) {
    ctx.todos.push(
      `FORMULA (${name}): a escrita de "${decl.label}" carrega formula Workato sem equivalente ` +
        `em template AP: ${ruby.join(', ')}. Traduzir para JS dentro do step.`,
    );
  }
  return { fields, valid: !ruby.length && !hasTodoMarker(fields) };
}

/** Declare escalar sem valor: o passo nao vira Storage nem stub CODE. */
const OMIT_STEP = Symbol('omit-variable-step');

/**
 * Variavel Workato vira piece-store, escopo RUN, quando acumula em loop ou
 * cruza ramo. Escalar `linear` vira um Code que devolve o objeto da variavel;
 * a leitura e a datapill desse step.
 *
 * Escalar no Storage: um `put` por campo com valor. Chave = nome do campo,
 * valor = escalar. Declare vazio nao emite `put`. Update grava so o campo novo.
 *
 * Lista: declare vazio nao emite step (dentro de loop, `remove_value` zera a
 * lista a cada volta). Clear e `put` de `[]`. Insert e `add_to_list` com um
 * array de strings JSON; item com datapill passa por um Code com
 * `JSON.stringify`. Lote com `current_item` calcula as strings num Code.
 */
function buildVariableStep(step: ParsedStep, ctx: Ctx): any | null | typeof OMIT_STEP {
  const op = variableOp(step);
  const decl = writtenVariable(step, ctx);
  // Escrita sem declare correspondente na receita: sem saber a forma do valor,
  // o caminho antigo (stub CODE + TODO) continua sendo a resposta honesta.
  if (!op || !decl) return null;

  const name = stepName(step, ctx);
  const skip = step.skip === true;
  const display =
    step.comment ||
    (decl.kind === 'list' ? `Gravar lista "${decl.label}"` : `Gravar variavel "${decl.label}"`);

  if (decl.kind === 'scalar' && decl.strategy === 'linear') {
    return buildScalarLinear(step, op, decl, ctx, name, display, skip);
  }
  if (decl.kind === 'scalar') return buildScalarStore(step, op, decl, ctx, name, display, skip);
  return buildListStore(step, op, decl, ctx, name, display, skip);
}

function buildScalarLinear(
  step: ParsedStep,
  op: NonNullable<ReturnType<typeof variableOp>>,
  decl: VarDecl,
  ctx: Ctx,
  name: string,
  display: string,
  skip: boolean,
): any {
  const { fields, valid } = resolvedWrite(step, op, decl, ctx, name);
  const entries = Object.entries(fields).filter(([, value]) => value != null);
  if (!entries.length) return OMIT_STEP;
  const { code, needsPrev } = variableCode(decl, op, step, true);
  const input: Record<string, any> = { [FIELDS_KEY]: Object.fromEntries(entries) };
  const previous = step.varSnapshot?.get(decl.as);
  if (needsPrev && previous) input[PREV_KEY] = `{{${previous}}}`;
  const built = codeStep(name, display, input, code, valid);
  built.skip = skip;
  return built;
}

function buildScalarStore(
  step: ParsedStep,
  op: NonNullable<ReturnType<typeof variableOp>>,
  decl: VarDecl,
  ctx: Ctx,
  name: string,
  display: string,
  skip: boolean,
): any {
  const { fields, valid } = resolvedWrite(step, op, decl, ctx, name);
  const entries = Object.entries(fields).filter(([, value]) => value != null);
  if (!entries.length) return OMIT_STEP;

  let head: any;
  for (const [index, [field, value]] of entries.entries()) {
    const key = decl.storeKey || scalarStorageKey(field);
    const put = storeActionStep(
      index === 0 ? name : nextName(ctx, 'var_put'),
      'put',
      { key, value, store_scope: STORE_SCOPE },
      entries.length === 1 ? display : `Gravar variavel "${field}"`,
      valid,
      skip,
      ctx,
    );
    if (!skip && valid && isDirectArrayExpr(value)) {
      ctx.storeRecentValue.set(key, value.trim());
    }
    head = appendToChain(head, put);
  }
  return head;
}

function buildListStore(
  step: ParsedStep,
  op: NonNullable<ReturnType<typeof variableOp>>,
  decl: VarDecl,
  ctx: Ctx,
  name: string,
  display: string,
  skip: boolean,
): any {
  if (String(step.input?.location ?? 'end') === 'start') {
    ctx.todos.push(
      `LISTA (${name}): insert no inicio da lista "${decl.label}". O Storage add_to_list so acrescenta no fim.`,
    );
  }

  const batch = op === 'insert_batch' || op === 'declare' ? listBatchFields(step) : [];
  const hasSource = Boolean(step.input?.list_items?.[SOURCE_KEY]);
  if (hasSource && batch.length >= 0 && (op === 'insert_batch' || op === 'declare')) {
    return buildListBatch(step, op, decl, ctx, name, display, skip, batch);
  }

  const { fields, valid } = resolvedWrite(step, op, decl, ctx, name);
  if (op === 'declare' && (isEmptyListDeclare(step) || !Object.keys(fields).length)) {
    if (!ctx.vars.inLoop.has(step)) return OMIT_STEP;
    return storeActionStep(
      name,
      'remove_value',
      { key: decl.storeKey, store_scope: STORE_SCOPE },
      display,
      true,
      skip,
      ctx,
    );
  }

  if (op === 'clear') {
    return storeActionStep(
      name,
      'put',
      { key: decl.storeKey, value: '[]', store_scope: STORE_SCOPE },
      display,
      valid,
      skip,
      ctx,
    );
  }

  if (!JSON.stringify(fields).includes('{{')) {
    return storeActionStep(
      name,
      'add_to_list',
      {
        key: decl.storeKey,
        value: [listItemJson(fields)],
        ignore_if_exists: false,
        store_scope: STORE_SCOPE,
      },
      display,
      valid,
      skip,
      ctx,
    );
  }

  const codeName = nextName(ctx, 'var_item');
  const code = codeStep(codeName, `Item JSON "${decl.label}"`, { [FIELDS_KEY]: fields }, listItemCode(), valid);
  code.skip = skip;
  code.nextAction = storeActionStep(
    name,
    'add_to_list',
    {
      key: decl.storeKey,
      value: [`{{${codeName}['linha']}}`],
      ignore_if_exists: false,
      store_scope: STORE_SCOPE,
    },
    display,
    valid,
    skip,
    ctx,
  );
  return code;
}

function buildListBatch(
  step: ParsedStep,
  op: NonNullable<ReturnType<typeof variableOp>>,
  decl: VarDecl,
  ctx: Ctx,
  name: string,
  display: string,
  skip: boolean,
  batch: ReturnType<typeof listBatchFields>,
): any {
  const codeName = nextName(ctx, 'var_items');
  const indexed = compileListBatchIndexes(step, ctx);
  const pending = writtenFields(step, op);
  for (const field of indexed.fields) delete pending[field];
  const input: Record<string, any> = {};
  const fields = convInput(pending, undefined, ctx);
  if (Object.keys(fields).length) input[FIELDS_KEY] = fields;
  input[SOURCE_INPUT_KEY] = deepConvert(step.input?.list_items?.[SOURCE_KEY], ctx);
  Object.assign(input, indexed.inputs);
  const resolved = resolveFormulas(input, ctx, codeName);
  const ruby: string[] = [];
  collectResidualRubyMethods(resolved, '', ruby);
  if (ruby.length) {
    ctx.todos.push(
      `FORMULA (${name}): a escrita de "${decl.label}" carrega formula Workato sem equivalente ` +
        `em template AP: ${ruby.join(', ')}. Traduzir para JS dentro do step.`,
    );
  }
  const valid = !ruby.length && !hasTodoMarker(resolved) && indexed.computed.every((slot) => !slot.expr.includes('TODO_'));
  if (indexed.computed.length) {
    ctx.todos.push(`FORMULA (${codeName}): revisar CODE de indice em lote.`);
    ctx.diagnostics.push({ category: 'FORMULA', reason: 'FORMULA_REVIEW', action: 'MANUAL_REVIEW', severity: 'REVIEW', stepName: codeName });
  }
  for (const note of indexed.approximations) {
    if (note === MULTIPLY_NOTE) {
      pushReviewNote(ctx, 'FORMULA', `Passo \`${codeName}\`.\n\n${note}`, codeName, codeName);
    }
  }
  const code = codeStep(
    codeName,
    `Itens JSON "${decl.label}"`,
    resolved,
    listBatchCode(batch, indexed.computed, {
      prelude: indexed.prelude,
      locals: Object.keys(indexed.inputs),
    }),
    valid,
  );
  code.skip = skip;
  code.nextAction = storeActionStep(
    name,
    'add_to_list',
    {
      key: decl.storeKey,
      value: `{{${codeName}}}`,
      ignore_if_exists: false,
      store_scope: STORE_SCOPE,
    },
    display,
    valid,
    skip,
    ctx,
  );
  return code;
}

const HTTP_PIECE = '@activepieces/piece-http';
const HTTP_SEND_TARGET: MapTarget = { piece: HTTP_PIECE, name: 'send_request', kind: 'action' };
const AUTENTIQUE_GRAPHQL_URL = 'https://api.autentique.com.br/v2/graphql';

/** PipeSign getDocument: POST GraphQL na Autentique. extractText exige file e so recebe id. */
function buildPipesignGetDocument(
  name: string,
  display: string,
  sourceInput: Record<string, any>,
  ctx: Ctx,
): any {
  ctx.piecesUsed.add(HTTP_PIECE);
  const id = convertedField(sourceInput.id, ctx, name, '');
  const input: Record<string, any> = {
    method: 'POST',
    url: AUTENTIQUE_GRAPHQL_URL,
    headers: {},
    queryParams: {},
    authType: 'none',
    body_type: 'json',
    body: { query: `{ document(id: "${id}") { id name files { original signed } } }` },
  };
  envelopeDynamicProps(input, ctx, HTTP_SEND_TARGET);
  return {
    name,
    skip: false,
    type: 'PIECE',
    valid: missingRequiredProps(ctx, HTTP_SEND_TARGET, input).length === 0 && !hasTodoMarker(input),
    settings: {
      input,
      pieceName: HTTP_PIECE,
      actionName: 'send_request',
      pieceVersion: pieceVersion(ctx, HTTP_PIECE),
      propertySettings: settingsFor(HTTP_PIECE, 'send_request', input),
      errorHandlingOptions: ERR(),
    },
    displayName: display,
    lastUpdatedDate: NOW,
  };
}

function httpUrlString(url: unknown): string {
  if (url && typeof url === 'object' && 'url' in url) return String((url as { url?: unknown }).url ?? '').trim();
  return String(url ?? '').trim();
}

const ABSOLUTE_HTTP = /^https?:\/\/\S+$/i;

/** Endereço literal da receita. Pill e texto com marcador não viram URL. */
function literalHttpUrl(value: unknown, depth = 0): string | null {
  if (depth > 4 || value == null) return null;
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text || text.includes('{{') || text.includes('TODO_')) return null;
    return ABSOLUTE_HTTP.test(text) ? text : null;
  }
  if (typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  for (const key of ['url', 'endpoint', 'uri']) {
    if (key in record) {
      const hit = literalHttpUrl(record[key], depth + 1);
      if (hit) return hit;
    }
  }
  const request = record.request;
  if (request && typeof request === 'object' && 'url' in request) {
    return literalHttpUrl((request as { url?: unknown }).url, depth + 1);
  }
  return null;
}

function httpVerb(source: Record<string, any>): string {
  const request = source.request;
  const raw = String(
    source.method ?? source.verb ?? (request && typeof request === 'object' ? request.method : '') ?? 'POST',
  ).toUpperCase();
  return ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(raw) ? raw : 'POST';
}

const UNMAPPED_HOLD_CODE = `export const code = async (inputs) => {
  return {
    pending: true,
    reason: 'Este conector não tem equivalente. Os dados de entrada ficaram aqui para você completar.',
    inputs,
  };
};
`;

function omitRecipeOps(step: ParsedStep, anchorHint: string, ctx: Ctx): null {
  ctx.omittedRecipeOps = true;
  const action = step.comment || step.name || 'RecipeOps';
  const recipeId = step.input?.recipe_id != null ? String(step.input.recipe_id).trim() : '';
  const recipeName = step.sourceLabel || '';
  const target = recipeName || recipeId;
  const param = ctx.callableParams?.fields[0] || 'job_id';
  const lines = [
    `Na receita do Workato este fluxo usava a ação RecipeOps '${action}'${
      target ? `, na receita '${recipeName || recipeId}'${recipeId ? ` (id ${recipeId})` : ''}` : ''
    }.`,
    'O iPaaS não tem essa ação, por isso este flow não inclui esse passo. O gatilho e os passos que têm equivalente permanecem.',
  ];
  if (ctx.callableParams) {
    lines.push(
      `Neste flow, ${param} passa a ser o ID da execução (run ID) no iPaaS. Também foi incluído execution_datetime, a data e hora dessa execução. Quem chama este subflow deve enviar os dois.`,
    );
  }
  lines.push(
    'O que fazer: adicione a ação que fizer mais sentido, por exemplo enviar um e-mail, enviar uma mensagem ou criar um card com o ID e a data e hora da execução, para que a pessoa encontre a execução no iPaaS e a repita manualmente, se quiser.',
  );
  ctx.canvasNotes.push({
    id: nextName(ctx, 'review_recipe_ops'),
    kind: 'UNMAPPED',
    content: `**${REVIEW_RECIPE_OPS_LABEL}**\n\n${lines.join(' ')}`,
    anchorStepName: anchorHint,
  });
  ctx.noteAnchorPending = ctx.canvasNotes.length - 1;
  return null;
}

/** file-helper `read_file` com saída base64. A opção existe na piece (`filesOutput.Base64`). */
function buildReadFileBase64(name: string, display: string, sourceInput: Record<string, any>, ctx: Ctx): any {
  ctx.piecesUsed.add(FILE_HELPER_PIECE);
  const input = {
    file: pills(String(sourceInput.url ?? ''), ctx),
    readOptions: 'base64',
  };
  return {
    name,
    skip: false,
    type: 'PIECE',
    valid: Boolean(String(input.file).trim()) && !hasTodoMarker(input),
    settings: {
      input,
      pieceName: FILE_HELPER_PIECE,
      actionName: 'read_file',
      pieceVersion: pieceVersion(ctx, FILE_HELPER_PIECE),
      propertySettings: propertySettings(input),
      errorHandlingOptions: ERR(),
    },
    displayName: display,
    lastUpdatedDate: NOW,
  };
}

const CHANNEL_HOLD_CODE = `export const code = async (inputs) => {
  return {
    sent: false,
    reason: 'Não há envio equivalente. Escolha o provedor e use estes campos.',
    ...inputs,
  };
};
`;

/** Conector sem mapa que já traz um endereço absoluto vira send_request. */
function buildUnmappedHttp(
  name: string,
  display: string,
  sourceInput: Record<string, any>,
  ctx: Ctx,
  url: string,
): any {
  ctx.piecesUsed.add(HTTP_PIECE);
  const request = sourceInput.request;
  const body =
    sourceInput.body ??
    (request && typeof request === 'object' ? request.body : undefined) ??
    sourceInput;
  const input: Record<string, any> = {
    method: httpVerb(sourceInput),
    url,
    headers: sourceInput.headers ?? {},
    queryParams: {},
    body_type: 'json',
    body: resolveFormulas(deepConvert(body, ctx), ctx, name),
    timeout: 30,
    followRedirects: true,
    response_is_binary: false,
  };
  envelopeDynamicProps(input, ctx, HTTP_SEND_TARGET);
  const missing = missingRequiredProps(ctx, HTTP_SEND_TARGET, input);
  ctx.todos.push(`HTTP (${name}): conector sem mapa virou chamada HTTP. Conferir endereço e método.`);
  ctx.diagnostics.push({
    category: 'MANUAL_REVIEW',
    reason: 'REVIEW_PENDING',
    action: 'MANUAL_REVIEW',
    severity: 'REVIEW',
    stepName: name,
  });
  pushReviewNote(ctx, 'UNMAPPED', UNMAPPED_HTTP_NOTE, '', name);
  return {
    name,
    skip: false,
    type: 'PIECE',
    valid: missing.length === 0 && !hasTodoMarker(input),
    settings: {
      input,
      pieceName: HTTP_PIECE,
      actionName: 'send_request',
      pieceVersion: pieceVersion(ctx, HTTP_PIECE),
      propertySettings: settingsFor(HTTP_PIECE, 'send_request', input),
      errorHandlingOptions: ERR(),
    },
    displayName: display,
    lastUpdatedDate: NOW,
  };
}

const TEAMS_GRAPH = 'https://graph.microsoft.com/v1.0';

const TEAMS_DYNAMIC_DROPDOWN_PROPS = new Set([
  'teamId',
  'members',
  'channelId',
  'chatId',
  'transcriptId',
  'recordingId',
]);

function hasDynamicPillValue(value: unknown): boolean {
  if (typeof value === 'string') return value.includes('{{');
  if (Array.isArray(value)) return value.some(hasDynamicPillValue);
  if (value && typeof value === 'object') return Object.values(value).some(hasDynamicPillValue);
  return false;
}

function teamsPropertySettings(
  ctx: Ctx,
  actionName: string,
  input: Record<string, any>,
): Record<string, any> {
  const ps = propertySettings(input);
  const propTypes = targetPropTypes(ctx, { piece: TEAMS_PIECE, name: actionName, kind: 'action' });
  for (const [key, value] of Object.entries(input)) {
    const type = propTypes.get(key);
    const isDropdown =
      type === 'DROPDOWN' ||
      type === 'MULTI_SELECT_DROPDOWN' ||
      TEAMS_DYNAMIC_DROPDOWN_PROPS.has(key);
    if (isDropdown && hasDynamicPillValue(value)) {
      ps[key] = { type: 'DYNAMIC' };
    }
  }
  if (actionName === 'microsoft_teams_create_chat_and_send_message' && 'members' in input) {
    ps.members = { type: 'DYNAMIC' };
  }
  return ps;
}

function teamsActiveRecord(input: Record<string, any>): Record<string, any> {
  const type = String(input.block_type ?? '').trim();
  const active = type && input[type] && typeof input[type] === 'object' && !Array.isArray(input[type])
    ? input[type] as Record<string, any>
    : null;
  return active ?? input;
}

function teamsIsCard(input: Record<string, any>, active: Record<string, any>): boolean {
  const type = String(input.block_type ?? '').toLowerCase();
  if (type === 'text_block' || type === 'header_text') return false;
  if (type.includes('button') || type.includes('fact') || type.includes('card')) return true;
  return Boolean(
    active.button_title ||
    active.link_to_open ||
    active.open_url ||
    active.fact_set ||
    active.facts ||
    active.action_show_card,
  );
}

function teamsPieceStep(
  name: string,
  display: string,
  actionName: string,
  input: Record<string, any>,
  ctx: Ctx,
): any {
  ctx.piecesUsed.add(TEAMS_PIECE);
  const target: MapTarget = { piece: TEAMS_PIECE, name: actionName, kind: 'action' };
  envelopeDynamicProps(input, ctx, target);
  const missing = missingRequiredProps(ctx, target, input);
  return {
    name,
    skip: false,
    type: 'PIECE',
    valid: missing.length === 0 && !hasTodoMarker(input),
    settings: {
      input,
      pieceName: TEAMS_PIECE,
      actionName,
      pieceVersion: TEAMS_PIECE_VERSION,
      propertySettings: teamsPropertySettings(ctx, actionName, input),
      errorHandlingOptions: ERR(),
    },
    displayName: display,
    lastUpdatedDate: NOW,
  };
}

const TEAMS_CHAT_CODE = `export const code = async (inputs) => {
  const userId = String(inputs.userId ?? '').trim();
  if (!userId) throw new Error('userId vazio');
  const raw = inputs.chats;
  const list = raw && raw.body && Array.isArray(raw.body.value) ? raw.body.value
    : raw && Array.isArray(raw.value) ? raw.value
    : raw && raw.body && Array.isArray(raw.body) ? raw.body
    : raw;
  if (!Array.isArray(list)) throw new Error('lista de chats em formato inesperado');
  const found = list.find((chat) => chat && chat.chatType === 'oneOnOne' && String(chat.id ?? '').includes(userId));
  return { chat_id: found && found.id ? String(found.id) : '' };
};
`;

const TEAMS_CARD_CODE = `export const code = async (inputs) => {
  const webhook = (raw, cardId) => {
    const text = String(raw ?? '').trim();
    if (!text) return '';
    if (!/^https?:\\/\\//i.test(text)) throw new Error('Cole a URL do webhook publicado');
    if (/\\/test\\/?$/i.test(text)) throw new Error('Use a URL do webhook publicado, não a de teste');
    const q = text.indexOf('?');
    const base = (q === -1 ? text : text.slice(0, q)).replace(/\\/+$/, '').replace(/\\/sync$/, '');
    const params = q === -1 ? '' : text.slice(q + 1);
    const url = base + '/sync' + (params ? '?' + params : '');
    if (!cardId) return url;
    return url + (url.includes('?') ? '&' : '?') + 'cardid=' + encodeURIComponent(String(cardId));
  };
  const body = [];
  if (inputs.header) body.push({ type: 'TextBlock', text: String(inputs.header), weight: 'Bolder', size: 'Large', wrap: true });
  if (inputs.text) body.push({ type: 'TextBlock', text: String(inputs.text), wrap: true });
  const facts = Array.isArray(inputs.facts) ? inputs.facts.filter((fact) => fact && String(fact.value ?? '').trim() !== '') : [];
  if (facts.length) body.push({ type: 'FactSet', facts });
  const actions = [];
  if (inputs.buttonTitle || inputs.buttonUrl) {
    actions.push({ type: 'Action.OpenUrl', title: String(inputs.buttonTitle || 'Abrir'), url: String(inputs.buttonUrl || '') });
  }
  if (inputs.urlResposta) {
    actions.push({ type: 'Action.OpenUrl', title: String(inputs.tituloResposta || 'Responder'), url: webhook(inputs.urlResposta, inputs.cardId) });
  }
  const card = { type: 'AdaptiveCard', version: '1.4', body, actions };
  return {
    message: {
      body: { contentType: 'html', content: '<attachment id="1"></attachment>' },
      attachments: [{ id: '1', contentType: 'application/vnd.microsoft.card.adaptive', content: JSON.stringify(card) }],
    },
  };
};
`;

function teamsGraphStep(name: string, display: string, method: string, url: string, body: unknown, ctx: Ctx): any {
  ctx.piecesUsed.add(TEAMS_PIECE);
  const upperMethod = method.toUpperCase();
  const isGet = upperMethod === 'GET';
  const input: Record<string, any> = {
    method: upperMethod,
    url,
    headers: {},
    queryParams: {},
    body_type: isGet ? 'none' : 'json',
    failsafe: false,
    followRedirects: false,
    response_is_binary: false,
  };
  if (!isGet && body !== undefined) input.body = body;
  const target: MapTarget = { piece: TEAMS_PIECE, name: 'custom_api_call', kind: 'action' };
  envelopeDynamicProps(input, ctx, target);
  if (isGet) {
    input.body_type = 'none';
    input.body = {};
  }
  return {
    name,
    skip: false,
    type: 'PIECE',
    valid: !hasTodoMarker(input),
    settings: {
      input,
      pieceName: TEAMS_PIECE,
      actionName: 'custom_api_call',
      pieceVersion: TEAMS_PIECE_VERSION,
      propertySettings: propertySettings(input),
      errorHandlingOptions: ERR(),
    },
    displayName: display,
    lastUpdatedDate: NOW,
  };
}

function buildTeamsMessage(name: string, display: string, sourceInput: Record<string, any>, ctx: Ctx): any {
  const active = teamsActiveRecord(sourceInput);
  const teamId = deepConvert(sourceInput.team_id ?? sourceInput.teamId ?? '', ctx);
  const rawMembers = ctx.teamsUserPill || deepConvert(sourceInput.user_id ?? sourceInput.userId ?? active.user_id ?? '', ctx);
  const members = Array.isArray(rawMembers) ? String(rawMembers[0] ?? '') : rawMembers;
  if (blankProp(teamId)) {
    pushReviewNote(ctx, 'PROP', 'Falta o teamId do Teams. O campo ficou vazio. Não inventar valor.', '', name);
  }
  if (!teamsIsCard(sourceInput, active)) {
    const text = deepConvert(active.text ?? active.header_text ?? sourceInput.text ?? sourceInput.message ?? '', ctx);
    return teamsPieceStep(name, display, 'microsoft_teams_create_chat_and_send_message', {
      teamId: teamId || '',
      members,
      contentType: 'text',
      content: text,
    }, ctx);
  }
  const userId = members || '';
  const me = teamsGraphStep(name, 'Conta do Teams', 'GET', `${TEAMS_GRAPH}/me`, undefined, ctx);
  const chats = teamsGraphStep(nextName(ctx, 'step'), 'Chats do Teams', 'GET', `${TEAMS_GRAPH}/chats`, undefined, ctx);
  const finder = codeStep(nextName(ctx, 'step'), 'Achar chat', {
    userId,
    chats: `{{${chats.name}}}`,
  }, TEAMS_CHAT_CODE, true);
  const cardInput: Record<string, any> = {};
  const header = active.header_text ?? active.header;
  const text = active.text ?? active.text_block;
  if (header != null && header !== '') cardInput.header = deepConvert(header, ctx);
  if (text != null && text !== '') cardInput.text = deepConvert(typeof text === 'object' ? text.text ?? '' : text, ctx);
  if (active.button_title) cardInput.buttonTitle = deepConvert(active.button_title, ctx);
  if (active.link_to_open || active.open_url || active.url) {
    cardInput.buttonUrl = deepConvert(active.link_to_open ?? active.open_url ?? active.url, ctx);
  }
  const raw = JSON.stringify(sourceInput);
  if (/bot_command|action_submit|action_show_card/.test(raw)) {
    cardInput.urlResposta = 'COLE_A_URL_DO_WEBHOOK';
    cardInput.tituloResposta = deepConvert(active.button_title ?? 'Responder', ctx);
    pushReviewNote(
      ctx,
      'PROP',
      `Importar primeiro o flow do webhook e colar a URL publicada no passo ${name}. O Code acrescenta /sync e recusa a URL de teste.`,
      '',
      name,
    );
  }
  const card = codeStep(nextName(ctx, 'step'), 'Card do Teams', cardInput, TEAMS_CARD_CODE, !hasTodoMarker(cardInput));
  const post = (stepName: string, chatId: string) => teamsGraphStep(
    stepName,
    'Enviar card',
    'POST',
    `${TEAMS_GRAPH}/chats/${chatId}/messages`,
    `{{${card.name}['message']}}`,
    ctx,
  );
  const existing = post(nextName(ctx, 'step'), `{{${finder.name}['chat_id']}}`);
  const created = teamsGraphStep(nextName(ctx, 'step'), 'Criar chat', 'POST', `${TEAMS_GRAPH}/chats`, {
    chatType: 'oneOnOne',
    members: [
      { '@odata.type': '#microsoft.graph.aadUserConversationMember', roles: ['owner'], 'user@odata.bind': `${TEAMS_GRAPH}/users/{{${me.name}['id']}}` },
      { '@odata.type': '#microsoft.graph.aadUserConversationMember', roles: ['owner'], 'user@odata.bind': `${TEAMS_GRAPH}/users('${userId}')` },
    ],
  }, ctx);
  const createdPost = post(nextName(ctx, 'step'), `{{${created.name}['id']}}`);
  appendToChain(created, createdPost);
  const router = {
    name: nextName(ctx, 'router'),
    skip: false,
    type: 'ROUTER',
    valid: true,
    settings: {
      branches: [
        {
          branchName: 'Chat existe',
          branchType: 'CONDITION',
          conditions: [[{ firstValue: `{{${finder.name}['chat_id']}}`, operator: 'EXISTS' }]],
        },
        { branchName: 'Criar chat', branchType: 'FALLBACK' },
      ],
      executionType: 'EXECUTE_FIRST_MATCH',
    },
    children: [existing, created],
    displayName: 'Chat do Teams',
    lastUpdatedDate: NOW,
  };
  appendToChain(me, chats);
  appendToChain(chats, finder);
  appendToChain(finder, card);
  appendToChain(card, router);
  return me;
}

const TEAMS_CARD_ID_CODE = `export const code = async (inputs) => {
  const cardid = String(inputs.cardid ?? '').trim();
  if (!/^\\d+$/.test(cardid)) throw new Error('cardid inválido');
  return { cardid };
};
`;

const WEBHOOK_CONFIRM_HTML =
  '<!doctype html><meta charset="utf-8"><title>Confirmado</title><p>Confirmado.</p>';

function webhookReturnStep(
  name: string,
  ctx: Ctx,
  body = WEBHOOK_CONFIRM_HTML,
  displayName = 'Página de confirmação',
): any {
  ctx.piecesUsed.add(WEBHOOK_PIECE);
  const input = {
    responseType: 'raw',
    respond: 'respond',
    fields: {
      status: '200',
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-cache',
      },
      body,
    },
  };
  return {
    name,
    skip: false,
    type: 'PIECE',
    valid: true,
    settings: {
      input,
      pieceName: WEBHOOK_PIECE,
      actionName: 'return_response',
      pieceVersion: pieceVersion(ctx, WEBHOOK_PIECE),
      propertySettings: {
        respond: { type: 'MANUAL' },
        responseType: { type: 'MANUAL' },
        fields: {
          type: 'MANUAL',
          schema: {
            body: { type: 'LONG_TEXT', required: true, displayName: 'Raw Body' },
            status: { type: 'NUMBER', required: false, displayName: 'Status', defaultValue: 200 },
            headers: { type: 'OBJECT', required: false, displayName: 'Headers' },
          },
        },
      },
      errorHandlingOptions: ERR(),
    },
    displayName,
    lastUpdatedDate: NOW,
  };
}

interface TeamsBotTextParam {
  key: string;
  label: string;
}

function normalizeTeamsBotParamKey(raw: string): string {
  return raw.trim().toLowerCase().replace(/_/g, '');
}

function humanizeTeamsBotParam(raw: string): string {
  const cleaned = raw.trim().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');
  return cleaned ? cleaned[0]!.toUpperCase() + cleaned.slice(1) : 'Motivo';
}

function escapeTeamsHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function collectTeamsSchemaParams(raw: unknown, out: Map<string, TeamsBotTextParam>): void {
  if (raw == null) return;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return;
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
      try {
        collectTeamsSchemaParams(JSON.parse(trimmed), out);
        return;
      } catch {
        // segue para divisão por separador
      }
    }
    for (const token of trimmed.split(/[\s,;]+/)) {
      const key = normalizeTeamsBotParamKey(token);
      if (!key || key === 'cardid' || !/^[a-z][a-z0-9-]*$/.test(key)) continue;
      if (!out.has(key)) out.set(key, { key, label: humanizeTeamsBotParam(token) });
    }
    return;
  }
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string') {
        collectTeamsSchemaParams(item, out);
      } else if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>;
        if (rec.text_input !== undefined) collectTeamsSchemaParams(rec.text_input, out);
        const rawName = rec.name ?? rec.id ?? rec.key ?? rec.parameter_name;
        if (typeof rawName === 'string' && rawName.trim()) {
          const key = normalizeTeamsBotParamKey(rawName);
          if (key && key !== 'cardid' && /^[a-z][a-z0-9-]*$/.test(key)) {
            const label = typeof rec.label === 'string' && rec.label.trim()
              ? rec.label.trim()
              : typeof rec.title === 'string' && rec.title.trim()
                ? rec.title.trim()
                : humanizeTeamsBotParam(rawName);
            out.set(key, { key, label });
          }
        }
      }
    }
    return;
  }
  if (typeof raw === 'object') {
    const rec = raw as Record<string, unknown>;
    if (rec.text_input !== undefined || rec.parameters !== undefined || rec.params !== undefined) {
      if (rec.text_input !== undefined) collectTeamsSchemaParams(rec.text_input, out);
      if (rec.parameters !== undefined) collectTeamsSchemaParams(rec.parameters, out);
      if (rec.params !== undefined) collectTeamsSchemaParams(rec.params, out);
      return;
    }
    const singleName = rec.name ?? rec.id ?? rec.key ?? rec.parameter_name;
    if (typeof singleName === 'string' && singleName.trim()) {
      collectTeamsSchemaParams([rec], out);
      return;
    }
    for (const k of Object.keys(rec)) {
      const key = normalizeTeamsBotParamKey(k);
      if (!key || key === 'cardid' || !/^[a-z][a-z0-9-]*$/.test(key)) continue;
      if (!out.has(key)) out.set(key, { key, label: humanizeTeamsBotParam(k) });
    }
  }
}

function collectTeamsBodyQueryParams(
  node: unknown,
  out: Map<string, TeamsBotTextParam>,
  seen = new WeakSet<object>(),
): void {
  if (typeof node === 'string') {
    for (const match of node.matchAll(/trigger\['queryParams'\]\['([^']+)'\]/g)) {
      const raw = match[1] ?? '';
      const key = normalizeTeamsBotParamKey(raw);
      if (!key || key === 'cardid' || !/^[a-z][a-z0-9-]*$/.test(key)) continue;
      if (!out.has(key)) out.set(key, { key, label: humanizeTeamsBotParam(raw) });
    }
    return;
  }
  if (!node || typeof node !== 'object') return;
  if (seen.has(node)) return;
  seen.add(node);
  if (Array.isArray(node)) {
    for (const item of node) collectTeamsBodyQueryParams(item, out, seen);
    return;
  }
  for (const value of Object.values(node)) collectTeamsBodyQueryParams(value, out, seen);
}

function collectTeamsRawChildParams(
  node: unknown,
  triggerAs: string | undefined,
  out: Map<string, TeamsBotTextParam>,
  seen = new WeakSet<object>(),
): void {
  if (typeof node === 'string') {
    for (const match of node.matchAll(/_dp\('([^']+)'\)/g)) {
      try {
        const parsed = JSON.parse(match[1]!) as { line?: unknown; path?: unknown[] };
        if (triggerAs && parsed.line != null && String(parsed.line) !== triggerAs) continue;
        if (Array.isArray(parsed.path) && parsed.path[0] === 'parameters' && typeof parsed.path[1] === 'string') {
          const raw = parsed.path[1];
          const key = normalizeTeamsBotParamKey(raw);
          if (!key || key === 'cardid' || !/^[a-z][a-z0-9-]*$/.test(key)) continue;
          if (!out.has(key)) out.set(key, { key, label: humanizeTeamsBotParam(raw) });
        }
      } catch {
        // ignora datapill malformada
      }
    }
    return;
  }
  if (!node || typeof node !== 'object') return;
  if (seen.has(node)) return;
  seen.add(node);
  if (Array.isArray(node)) {
    for (const item of node) collectTeamsRawChildParams(item, triggerAs, out, seen);
    return;
  }
  for (const value of Object.values(node)) collectTeamsRawChildParams(value, triggerAs, out, seen);
}

function detectTeamsBotTextParam(root: ParsedStep | undefined, body: any | undefined): TeamsBotTextParam | null {
  const found = new Map<string, TeamsBotTextParam>();
  const src = root?.input ?? {};
  for (const field of [
    'parameters',
    'params',
    'command_parameters',
    'parameters_schema',
    'parameters_json',
    'input_schema',
    'text_input',
    'action_show_card',
  ]) {
    if (src[field] !== undefined) collectTeamsSchemaParams(src[field], found);
  }
  if (root?.children?.length) {
    collectTeamsRawChildParams(root.children, root.as, found);
  }
  collectTeamsBodyQueryParams(body, found);
  if (found.size === 0) {
    if (src.action_show_card === true || src.text_input === true) {
      return { key: 'motivo', label: 'Motivo' };
    }
    return null;
  }
  const candidates = [...found.values()];
  const preferred = candidates.find((p) => /motivo|justificativa|reason|observa|coment|comment|text|desc/.test(p.key));
  return preferred ?? candidates[0]!;
}

function teamsTextInputCheckCode(paramKey: string): string {
  const k = JSON.stringify(paramKey);
  return [
    'export const code = async (inputs) => {',
    `  const valor = String(inputs[${k}] ?? '').trim();`,
    `  return { hasMotivo: valor.length > 0 ? 'true' : 'false', [${k}]: valor };`,
    '};',
    '',
  ].join('\n');
}

function teamsTextInputFormHtml(paramKey: string, label: string, cardIdStepName: string): string {
  const safeLabel = escapeTeamsHtml(label);
  const safeName = escapeTeamsHtml(paramKey);
  return [
    '<!doctype html>',
    `<html lang="pt-BR"><head><meta charset="utf-8"><title>${safeLabel}</title></head>`,
    '<body>',
    '<form method="GET">',
    `<input type="hidden" name="cardid" value="{{${cardIdStepName}['cardid']}}">`,
    `<label for="${safeName}">${safeLabel}</label><br>`,
    `<textarea id="${safeName}" name="${safeName}" rows="4" required></textarea><br>`,
    '<button type="submit">Confirmar</button>',
    '</form>',
    '</body></html>',
  ].join('');
}

function wrapTeamsBotReply(body: any | undefined, ctx: Ctx, root?: ParsedStep): any {
  const check = codeStep(
    nextName(ctx, 'step'),
    'Validar cardid',
    { cardid: "{{trigger['queryParams']['cardid']}}" },
    TEAMS_CARD_ID_CODE,
    true,
  );
  const page = webhookReturnStep(nextName(ctx, 'step'), ctx);
  const textParam = detectTeamsBotTextParam(root, body);
  let chain: any;
  if (textParam) {
    const checkParam = codeStep(
      nextName(ctx, 'step'),
      `Verificar ${textParam.key}`,
      { [textParam.key]: `{{trigger['queryParams']['${textParam.key}']}}` },
      teamsTextInputCheckCode(textParam.key),
      true,
    );
    const confirmChain = appendToChain(body, page) ?? page;
    const formPage = webhookReturnStep(
      nextName(ctx, 'step'),
      ctx,
      teamsTextInputFormHtml(textParam.key, textParam.label, check.name),
      `Formulário de ${textParam.label}`,
    );
    const paramRouter = {
      name: nextName(ctx, 'router'),
      skip: false,
      type: 'ROUTER',
      valid: true,
      settings: {
        branches: [
          {
            branchName: `Com ${textParam.key}`,
            branchType: 'CONDITION',
            conditions: [[{
              firstValue: `{{${checkParam.name}['hasMotivo']}}`,
              operator: 'TEXT_EXACTLY_MATCHES',
              secondValue: 'true',
              caseSensitive: true,
            }]],
          },
          { branchName: 'Mostrar formulário', branchType: 'FALLBACK' },
        ],
        executionType: 'EXECUTE_FIRST_MATCH',
      },
      children: [confirmChain, formPage],
      displayName: `Verificar ${textParam.key}`,
      lastUpdatedDate: NOW,
    };
    chain = appendToChain(appendToChain(check, checkParam), paramRouter) ?? check;
  } else {
    chain = appendToChain(appendToChain(check, body), page) ?? check;
  }
  pushReviewNote(
    ctx,
    'TRIGGER',
    'Gatilho bot_command virou Catch Webhook. Chamada sem user-agent não faz nada. O cardid vem de queryParams e a resposta é uma página HTML.',
    '',
    'trigger',
  );
  return {
    name: nextName(ctx, 'router'),
    skip: false,
    type: 'ROUTER',
    valid: true,
    settings: {
      branches: [
        {
          branchName: 'Navegador',
          branchType: 'CONDITION',
          conditions: [[{ firstValue: "{{trigger['headers']['user-agent']}}", operator: 'EXISTS' }]],
        },
        { branchName: 'Sem user-agent', branchType: 'FALLBACK' },
      ],
      executionType: 'EXECUTE_FIRST_MATCH',
    },
    children: [chain, null],
    displayName: 'Ignorar pré-visualização',
    lastUpdatedDate: NOW,
  };
}

/** Conector sem mapa e sem endereço: o passo guarda a entrada e continua incompleto. */
function buildUnmappedCode(
  name: string,
  display: string,
  sourceInput: Record<string, any>,
  ctx: Ctx,
): any {
  const input = resolveFormulas(deepConvert(sourceInput, ctx), ctx, name, sourceInput);
  ctx.diagnostics.push({
    category: 'UNSUPPORTED_OPERATION',
    reason: 'UNMAPPED_OPERATION',
    action: 'CHECK_DOCUMENTATION',
    stepName: name,
  });
  pushReviewNote(ctx, 'UNMAPPED', UNMAPPED_CODE_NOTE, '', name);
  return codeStep(name, display, input, UNMAPPED_HOLD_CODE, false);
}

/** textToPdf exige `text`. Se a receita já trouxe o conteúdo em outro campo, usa esse texto. */
function fillPdfText(target: MapTarget, input: Record<string, any>, sourceInput: Record<string, any>): void {
  if (!target.piece.endsWith('/piece-pdf') || target.name !== 'textToPdf') return;
  if (String(input.text ?? '').trim()) return;
  for (const key of ['html', 'content', 'body', 'html_content', 'document_text']) {
    const current = input[key];
    if (typeof current === 'string' && current.trim()) {
      input.text = current;
      return;
    }
    const source = sourceInput[key];
    if (typeof source === 'string' && source.trim()) {
      input.text = source;
      return;
    }
  }
}

/**
 * Conector Omie sem `request.url`: o input da receita e o `param` do POST.
 * So preenche quando o mapa ja mandou para HTTP e a URL ficou vazia.
 */
function fillOmieHttp(
  opKey: string,
  target: MapTarget,
  input: Record<string, any>,
  sourceInput: Record<string, any>,
  ctx: Ctx,
  name: string,
): Record<string, any> | null {
  if (target.piece !== HTTP_PIECE || target.name !== 'send_request') return null;
  const action = omieActionName(collapseOpKey(opKey));
  if (!action || httpUrlString(input.url)) return null;
  const param = resolveFormulas(deepConvert(sourceInput, ctx), ctx, name);
  const filled = omieHttpInput(action, param);
  if (!filled) {
    ctx.todos.push(`OMIE (${name}): "${action}" sem endpoint na API publica — URL continua vazia.`);
    return null;
  }
  envelopeDynamicProps(filled, ctx, target);
  ctx.projectVariables.set(OMIE_APP_KEY, 'credencial Omie');
  ctx.projectVariables.set(OMIE_APP_SECRET, 'credencial Omie');
  if (!ctx.canvasNotes.some((note) => note.content.includes(OMIE_APP_KEY))) {
    pushReviewNote(
      ctx,
      'SECRET',
      `Credencial Omie nas variaveis ${OMIE_APP_KEY} e ${OMIE_APP_SECRET} do projeto (seguranca). Criar no iPaaS; nao fica no flow.`,
      '',
      name,
    );
  }
  return filled;
}

function convertedField(value: unknown, ctx: Ctx, owner: string, fallback: string): any {
  if (typeof value !== 'string') return value == null || value === '' ? fallback : value;
  const converted = resolveFormulas(pills(value, ctx), ctx, owner, value);
  return converted === '' ? fallback : converted;
}

/** parse_csv não usa piece-csv: o Code devolve { lines } com as colunas da receita. */
function buildParseCsv(
  name: string,
  display: string,
  sourceInput: Record<string, any>,
  ctx: Ctx,
): any {
  const plan = csvParsePlan(sourceInput);
  const input = {
    csv: convertedField(sourceInput.csv_content, ctx, name, ''),
    separator: convertedField(sourceInput.col_sep, ctx, name, plan.separator),
    quote: convertedField(sourceInput.quote_char, ctx, name, plan.quote),
    skipFirstLine: plan.skipFirstLine,
  };
  return codeStep(name, display, input, csvParseCode(plan.columns), true);
}

/** Arquivo CSV: piece nativa. `file` é a URL; as linhas saem em `rows`. */
function buildReadCsvFile(
  name: string,
  display: string,
  sourceInput: Record<string, any>,
  plan: ReadCsvNativePlan,
  ctx: Ctx,
): any {
  ctx.piecesUsed.add(CSV_PIECE);
  const input = {
    file: convertedField(sourceInput.csv_content, ctx, name, ''),
    has_header_row: plan.hasHeaderRow,
    delimiter: plan.delimiter,
  };
  const unresolved = String(input.file).includes('TODO');
  return {
    name,
    skip: false,
    type: 'PIECE',
    valid: input.file !== '' && !unresolved,
    settings: {
      input,
      pieceName: CSV_PIECE,
      actionName: CSV_READ_ACTION,
      pieceVersion: CSV_PIECE_VERSION,
      propertySettings: propertySettings(input),
      errorHandlingOptions: ERR(),
    },
    displayName: display || 'Read CSV File',
    lastUpdatedDate: NOW,
  };
}

type CsvLineColumn = { kind: 'item'; path: string[] } | { kind: 'fixed'; value: unknown } | { kind: 'empty' };

interface CsvLinesPlan {
  source: string;
  labels: string[];
  header: boolean;
  separator: string;
  quoteAll: boolean;
  columns: CsvLineColumn[];
}

const PURE_DP = /^\s*=?\s*(?:#\{)?\s*_dp\('((?:\\'|[^'])*)'\)\s*\}?\s*$/;

function csvSeparator(raw: unknown): string {
  const value = String(raw ?? '').trim();
  const named: Record<string, string> = { comma: ',', semicolon: ';', tab: '\t', pipe: '|', space: ' ' };
  if (named[value.toLowerCase()]) return named[value.toLowerCase()]!;
  if (value === '\\t') return '\t';
  return value || ',';
}

/**
 * Quando um objeto de lote Workato omite `____source` mas suas colunas usam pills
 * `current_item` da mesma coleção, sintetiza a pill da coleção-base.
 */
function inferBatchSource(obj: Record<string, unknown>): string | null {
  const explicit = obj[SOURCE_KEY];
  if (typeof explicit === 'string' && explicit.includes('_dp(')) return explicit;
  let sharedKey: string | null = null;
  let sharedPill: string | null = null;
  for (const [key, value] of Object.entries(obj)) {
    if (key === SOURCE_KEY || typeof value !== 'string') continue;
    const match = value.match(/_dp\('(.+?)'\)/);
    if (!match) continue;
    try {
      const dp = JSON.parse(match[1]!);
      if (!Array.isArray(dp?.path)) continue;
      const at = dp.path.findIndex(
        (p: unknown) => p && typeof p === 'object' && (p as any).path_element_type === 'current_item',
      );
      if (at < 0) continue;
      const prefix = dp.path.slice(0, at);
      const sig = JSON.stringify({ provider: dp.provider, line: dp.line, path: prefix });
      if (sharedKey && sharedKey !== sig) return null;
      sharedKey = sig;
      sharedPill = `#{_dp('${JSON.stringify({ pill_type: 'output', provider: dp.provider, line: dp.line, path: prefix })}')}`;
    } catch {
      continue;
    }
  }
  return sharedPill;
}

/**
 * `lines.____source` repete a linha por item da lista; `var_get[0]` leria só o primeiro.
 * Coluna com texto e `current_item` misturados não cabe no map: segue no piece-csv.
 */
function csvLinesPlan(input: Record<string, any> | undefined): CsvLinesPlan | null {
  const lines = input?.lines;
  if (!lines || typeof lines !== 'object' || Array.isArray(lines)) return null;
  const source = inferBatchSource(lines as Record<string, unknown>);
  if (!source) return null;
  const rawLabels = String(input?.column_labels ?? '');
  const labels = rawLabels === '' ? [] : rawLabels.split(/\r?\n/);
  const slots: CsvLineColumn[] = [];
  for (const [key, value] of Object.entries(lines as Record<string, unknown>)) {
    if (key === SOURCE_KEY) continue;
    const numbered = key.match(/^column_(\d+)$/);
    let index = numbered ? Number(numbered[1]) : labels.indexOf(key);
    if (index < 0) index = Math.max(labels.length, slots.length);
    if (blankProp(value) || value === '=skip') {
      slots[index] = { kind: 'empty' };
      continue;
    }
    const path = itemSuffix(value);
    if (path) {
      if (typeof value !== 'string' || !PURE_DP.test(value)) return null;
      slots[index] = { kind: 'item', path };
      continue;
    }
    slots[index] = { kind: 'fixed', value };
  }
  const width = Math.max(labels.length, slots.length);
  const columns = Array.from({ length: width }, (_, i): CsvLineColumn => slots[i] ?? { kind: 'empty' });
  const flag = (raw: unknown) => raw === true || String(raw ?? '').trim().toLowerCase() === 'true';
  return {
    source,
    labels: Array.from({ length: width }, (_, i) => labels[i] ?? ''),
    header: labels.length > 0 && flag(input?.create_header_line),
    separator: csvSeparator(input?.column_separator),
    quoteAll: flag(input?.force_quotes),
    columns,
  };
}

function csvLinesCode(plan: CsvLinesPlan): string {
  const cells = plan.columns.map((column, i) => {
    if (column.kind === 'empty') return "      '',";
    if (column.kind === 'fixed') return `      inputs[${JSON.stringify(`col_${i}`)}],`;
    if (!column.path.length) return '      item,';
    return `      item?.${column.path.map((part) => `[${JSON.stringify(part)}]`).join('?.')},`;
  });
  return [
    'export const code = async (inputs) => {',
    "  const bruto = typeof inputs.source === 'string' && inputs.source.trim().startsWith('[') ? JSON.parse(inputs.source) : inputs.source;",
    "  if (!Array.isArray(bruto)) throw new Error('create_csv_lines: a lista de origem não é um array.');",
    "  const fonte = bruto.map((item) => (typeof item === 'string' && item.trim().startsWith('{') ? JSON.parse(item) : item));",
    `  const separador = ${JSON.stringify(plan.separator)};`,
    `  const aspasSempre = ${plan.quoteAll};`,
    '  const celula = (valor) => {',
    "    const texto = valor == null ? '' : typeof valor === 'object' ? JSON.stringify(valor) : String(valor);",
    "    if (!aspasSempre && !/[\"\\r\\n]/.test(texto) && !texto.includes(separador)) return texto;",
    "    return '\"' + texto.split('\"').join('\"\"') + '\"';",
    '  };',
    '  const linha = (valores) => valores.map(celula).join(separador);',
    '  const linhas = fonte.map((item) => linha([',
    ...cells,
    '  ]));',
    ...(plan.header ? [`  linhas.unshift(linha(${JSON.stringify(plan.labels)}));`] : []),
    "  const csv = linhas.map((texto) => texto + '\\n').join('');",
    '  const bytes = unescape(encodeURIComponent(csv));',
    "  const alfabeto = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';",
    "  let base64 = '';",
    '  for (let i = 0; i < bytes.length; i += 3) {',
    '    const a = bytes.charCodeAt(i);',
    '    const b = i + 1 < bytes.length ? bytes.charCodeAt(i + 1) : 0;',
    '    const c = i + 2 < bytes.length ? bytes.charCodeAt(i + 2) : 0;',
    '    const n = (a << 16) | (b << 8) | c;',
    '    base64 += alfabeto[(n >>> 18) & 63] + alfabeto[(n >>> 12) & 63];',
    "    base64 += i + 1 < bytes.length ? alfabeto[(n >>> 6) & 63] : '=';",
    "    base64 += i + 2 < bytes.length ? alfabeto[n & 63] : '=';",
    '  }',
    "  const fileName = 'arquivo.csv';",
    "  return { csv, fileName, dataUri: 'data:text/csv;base64,' + base64 };",
    '};',
  ].join('\n');
}

/** create_csv_lines com `____source`: o Code devolve `{ csv, fileName, dataUri }` com uma linha por item. */
function buildCsvLines(name: string, display: string, plan: CsvLinesPlan, ctx: Ctx): any {
  const raw: Record<string, unknown> = { source: plan.source };
  plan.columns.forEach((column, i) => {
    if (column.kind === 'fixed') raw[`col_${i}`] = column.value;
  });
  const input = resolveFormulas(deepConvert(raw, ctx), ctx, name, raw);
  return codeStep(name, display, input, csvLinesCode(plan), !hasTodoMarker(input));
}

/** Message template do Workato: o corpo fica na conta, fora da receita. */
function templateInputFields(value: unknown): Record<string, any> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out: Record<string, any> = {};
  for (const [key, item] of Object.entries(value as Record<string, any>)) {
    if (item === '=skip' || key === '') continue;
    out[key] = item;
  }
  return out;
}

function messageTemplateCode(keys: string[]): string {
  const lines = keys.map((key) => `    ${JSON.stringify(key)}: inputs[${JSON.stringify(key)}],`);
  return ['export const code = async (inputs) => {', '  return {', ...lines, '  };', '};'].join('\n');
}

function messageTemplateNote(templateId: unknown): string {
  const id = templateId == null || String(templateId).trim() === ''
    ? 'O id do message template não veio na receita.'
    : `Message template do Workato, id ${String(templateId).trim()}.`;
  return [
    id,
    'O corpo do template não está na receita, então o texto não foi montado. Copie o template no Workato.',
  ].join('\n\n');
}

function buildMessageTemplate(
  name: string,
  display: string,
  sourceInput: Record<string, any>,
  ctx: Ctx,
): any {
  const fields = templateInputFields(sourceInput.template_input);
  const input = resolveFormulas(convInput(fields, undefined, ctx), ctx, name, fields);
  if (sourceInput.template_id != null && String(sourceInput.template_id).trim() !== '') {
    input.template_id = String(sourceInput.template_id).trim();
  }
  return codeStep(name, display, input, messageTemplateCode(Object.keys(input)), !hasTodoMarker(input));
}

/** SOAP tools by Workato monta o XML a partir do template. O corpo não vem na receita. */
function soapCreateMessageNote(templateId: unknown): string {
  const id = templateId == null || String(templateId).trim() === ''
    ? 'O id do template SOAP não veio na receita.'
    : `Template SOAP do Workato, id ${String(templateId).trim()}.`;
  return [
    id,
    'O corpo do template SOAP não veio na receita, então o XML do request não foi montado. Copie o template no Workato.',
  ].join('\n\n');
}

function buildSoapCreateMessage(
  name: string,
  display: string,
  sourceInput: Record<string, any>,
  ctx: Ctx,
): any {
  const fields = templateInputFields(sourceInput.template_input);
  const input = resolveFormulas(convInput(fields, undefined, ctx), ctx, name, fields);
  pushReviewNote(ctx, 'SOAP', soapCreateMessageNote(sourceInput.template_id), '', name);
  return codeStep(name, display, input, messageTemplateCode(Object.keys(input)), !hasTodoMarker(input));
}

function includeDoneIsFalse(input: Record<string, any>): boolean {
  const raw = input.include_done ?? input.includeDone;
  return raw === false || raw === 0 || /^(false|no|0)$/i.test(String(raw ?? '').trim());
}

function buildLogger(name: string, display: string, sourceInput: Record<string, any>, ctx: Ctx): any {
  const message = resolveFormulas(pills(String(sourceInput.message ?? ''), ctx), ctx, name, sourceInput.message);
  const code = [
    'export const code = async (inputs) => {',
    '  return { message: inputs.message };',
    '};',
  ].join('\n');
  return codeStep(name, display, { message }, code, !hasTodoMarker({ message }));
}

const CREATE_LIST_CODE = 'export const code = async (inputs) => { return { items: [] }; };';

/** Payload de itens no input. `size` sozinho nao e item — a lista sai vazia. */
function createListPayload(source: Record<string, any>): unknown | undefined {
  const keys = Object.keys(source).filter((key) => {
    if (key === 'size') return false;
    const value = source[key];
    return value != null && value !== '' && value !== '=skip';
  });
  if (!keys.length) return undefined;
  if (keys.length === 1) return source[keys[0]!];
  return Object.fromEntries(keys.map((key) => [key, source[key]]));
}

function accumulateItem(raw: unknown): unknown {
  let value = raw;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        value = JSON.parse(trimmed);
      } catch {
        return raw;
      }
    }
  }
  if (value && typeof value === 'object' && !Array.isArray(value) && 'data' in value) {
    return (value as Record<string, unknown>).data;
  }
  return value;
}

/**
 * Lists by Workato `create_list` vira Code com array em `items`.
 * Storage `[]` quebra o Loop on items. `size` sozinho (forma real das receitas) devolve `[]`.
 */
/**
 * `size` = `pill.split(sep).length` não é uma lista vazia: os itens são o split.
 * Tamanho literal, ou `.length` de um array, continua no caminho de cima.
 */
function splitLengthSource(input: Record<string, any>): { pill: string; separator: string } | null {
  const keys = Object.keys(input).filter((key) => {
    const value = input[key];
    return value != null && value !== '' && value !== '=skip';
  });
  if (keys.length !== 1 || keys[0] !== 'size') return null;
  const raw = String(input.size).trim().replace(/^=\s*/, '');
  const match = raw.match(
    /^(?:#\{)?(_dp\('(?:\\'|[^'])*'\))\}?\.split\(\s*(["'])([\s\S]*?)\2\s*\)\.(?:length|size|count)(?:\(\))?$/,
  );
  if (!match) return null;
  const payload = match[1]!.replace(/^_dp\('/, '').replace(/'\)$/, '');
  if (!dpPayload(payload)) return null;
  return { pill: match[1]!, separator: match[3]! };
}

const SPLIT_LIST_CODE = [
  'export const code = async (inputs) => {',
  "  const items = String(inputs.source ?? '').split(String(inputs.separator ?? ''));",
  '  return { items };',
  '};',
].join('\n');

function isJsonParseOp(collapsed: string | undefined): boolean {
  return collapsed === 'json_parser/parse_json' || collapsed === 'json_parser/parse_json_v2';
}

/** `document` que é só `<pill>.split("x")`: a entrada já é lista, não texto JSON. */
function splitDocumentSource(input: Record<string, any>): { pill: string; separator: string } | null {
  const raw = String(input.document ?? '').trim();
  if (!raw.startsWith('=')) return null;
  const match = raw
    .slice(1)
    .trim()
    .match(/^(?:#\{)?(_dp\('(?:\\'|[^'])*'\))\}?\.split\(\s*(["'])([\s\S]*?)\2\s*\)$/);
  if (!match) return null;
  const payload = match[1]!.replace(/^_dp\('/, '').replace(/'\)$/, '');
  if (!dpPayload(payload)) return null;
  return { pill: match[1]!, separator: match[3]! };
}

/** Ruby `split`: `" "` corta em qualquer espaço e os vazios do fim saem. */
const SPLIT_DOCUMENT_CODE = [
  'export const code = async (inputs) => {',
  "  const texto = String(inputs.source ?? '');",
  "  const separador = String(inputs.separator ?? '');",
  "  const itens = separador === ' ' ? texto.trim().split(/\\s+/) : texto.split(separador);",
  "  while (itens.length && itens[itens.length - 1] === '') itens.pop();",
  '  return { itens };',
  '};',
].join('\n');

function buildSplitDocument(
  name: string,
  display: string,
  split: { pill: string; separator: string },
  ctx: Ctx,
): any {
  const source = resolveFormulas(deepConvert(`#{${split.pill}}`, ctx), ctx, name);
  return codeStep(
    name,
    display,
    { source, separator: split.separator },
    SPLIT_DOCUMENT_CODE,
    !hasTodoMarker({ source }),
  );
}

const SIZED_FROM_SOURCE_CODE = [
  'export const code = async (inputs) => {',
  '  const raw = inputs.source;',
  '  const len = Array.isArray(raw) ? raw.length : Math.max(0, Math.floor(Number(raw) || 0));',
  '  const items = Array.from({ length: len }, (_, i) => ({ seq_no: i + 1 }));',
  '  return { items };',
  '};',
].join('\n');

const SIZED_FROM_SIZE_CODE = [
  'export const code = async (inputs) => {',
  '  const raw = inputs.size;',
  '  const len = Array.isArray(raw) ? raw.length : Math.max(0, Math.floor(Number(raw) || 0));',
  '  const items = Array.from({ length: len }, (_, i) => ({ seq_no: i + 1 }));',
  '  return { items };',
  '};',
].join('\n');

function buildCreateList(name: string, display: string, step: ParsedStep, ctx: Ctx): any {
  const input = step.input ?? {};
  const split = splitLengthSource(input);
  if (split) {
    const source = resolveFormulas(deepConvert(`#{${split.pill}}`, ctx), ctx, name);
    return codeStep(
      name,
      display,
      { source, separator: split.separator },
      SPLIT_LIST_CODE,
      !hasTodoMarker({ source }),
    );
  }
  const payload = createListPayload(input);
  if (payload === undefined) {
    const sized = sizedArrayLength(input);
    if (sized) {
      const source = resolveFormulas(deepConvert(`#{_dp('${sized.raw}')}`, ctx), ctx, name);
      return codeStep(
        name,
        display,
        { source },
        SIZED_FROM_SOURCE_CODE,
        !hasTodoMarker({ source }),
      );
    }
    if (input.size != null && hasPill(String(input.size))) {
      const size = resolveFormulas(deepConvert(input.size, ctx), ctx, name, input.size);
      return codeStep(
        name,
        display,
        { size },
        SIZED_FROM_SIZE_CODE,
        !hasTodoMarker({ size }),
      );
    }
    return codeStep(name, display, {}, CREATE_LIST_CODE, true);
  }
  const items = resolveFormulas(deepConvert(payload, ctx), ctx, name);
  const code = [
    'export const code = async (inputs) => {',
    '  const raw = inputs.items;',
    '  const items = Array.isArray(raw) ? raw : raw == null || raw === "" ? [] : [raw];',
    '  return { items };',
    '};',
  ].join('\n');
  return codeStep(name, display, { items }, code, !hasTodoMarker({ items }));
}

/**
 * `accumulate_list_items` que alimenta um foreach: o loop le o array deste Code.
 * Acumulo que ninguem percorre continua no caminho generico.
 */
function buildAccumulateList(name: string, display: string, step: ParsedStep, ctx: Ctx): any {
  const item = resolveFormulas(deepConvert(accumulateItem(step.input?.list_item), ctx), ctx, name);
  const code = [
    'export const code = async (inputs) => {',
    '  if (Array.isArray(inputs.item)) return { items: inputs.item };',
    '  if (inputs.item == null || inputs.item === "") return { items: [] };',
    '  return { items: [inputs.item] };',
    '};',
  ].join('\n');
  return codeStep(name, display, { item }, code, !hasTodoMarker({ item }));
}

const ACCUMULATE_LIST_CODE = [
  'export const code = async (inputs) => {',
  '  const raw = inputs.previous;',
  '  const anterior = Array.isArray(raw) ? raw : raw && Array.isArray(raw.list_items) ? raw.list_items : [];',
  '  const item = inputs.item;',
  '  const novos = Array.isArray(item) ? item : item == null || item === "" ? [] : [item];',
  '  return { list_items: [...anterior, ...novos] };',
  '};',
].join('\n');

/**
 * `accumulate_list_items` fora de um foreach que lê a própria lista.
 * Cada execução lê a lista no Storage (escopo RUN), acrescenta o item e devolve
 * `list_items` — o mesmo formato da pill Workato. O passo seguinte enxerga o
 * acumulado da última volta.
 */
function buildAccumulateListAppend(name: string, display: string, step: ParsedStep, ctx: Ctx): any {
  const listName = String(step.input?.name ?? '').trim() || 'list';
  const key = `workato_list:${listName}`;
  const item = resolveFormulas(deepConvert(accumulateItem(step.input?.list_item), ctx), ctx, name);
  const valid = !hasTodoMarker({ item });
  const getName = nextName(ctx, 'var_get');
  const get = storeActionStep(
    getName,
    'get',
    { key, store_scope: STORE_SCOPE },
    `Ler lista "${listName}"`,
    true,
    step.skip === true,
    ctx,
  );
  const code = codeStep(
    name,
    display,
    { previous: `{{${storeGetRef(getName)}}}`, item },
    ACCUMULATE_LIST_CODE,
    valid,
  );
  code.skip = step.skip === true;
  const put = storeActionStep(
    nextName(ctx, 'var_put'),
    'put',
    { key, value: `{{${name}['list_items']}}`, store_scope: STORE_SCOPE },
    `Gravar lista "${listName}"`,
    valid,
    step.skip === true,
    ctx,
  );
  get.nextAction = code;
  code.nextAction = put;
  return get;
}

/**
 * Python que lê `seconds`, dorme esse tanto e devolve status/slept_seconds.
 * Outro corpo fica no stub.
 */
function isPythonSecondsSleep(python: string): boolean {
  return (
    collapsePythonSpace(python) ===
    'import time def main(input): seconds = float(input["seconds"]) time.sleep(seconds) return { "status": "done", "slept_seconds": seconds }'
  );
}

function pythonSecondsSleepCode(): string {
  return [
    '// py_eval/invoke_custom_py_code',
    'export const code = async (inputs) => {',
    '  const seconds = Number(inputs.seconds);',
    '  await new Promise((resolve) => setTimeout(resolve, seconds * 1000));',
    '  return { status: "done", slept_seconds: seconds };',
    '};',
  ].join('\n');
}

function buildPythonSecondsSleep(name: string, display: string, step: ParsedStep, ctx: Ctx): any {
  const raw = (step.input?.code_input?.data ?? {}) as Record<string, any>;
  const input = resolveFormulas(convInput(raw, undefined, ctx), ctx, name);
  return codeStep(name, display, input, pythonSecondsSleepCode(), !hasTodoMarker(input));
}

/**
 * Python que compara hire date com agora em America/Sao_Paulo e devolve status F/P.
 * Outro corpo fica no stub.
 */
function isHireStatusPython(python: string): boolean {
  return (
    compactCustomCode(python) ===
    'from datetime import datetime, timezone import pytz def main(input): brazil_tz = pytz.timezone("America/Sao_Paulo") last_hire_date_str = input["lastHireDate"] code = input["fullTimeOrPartTimeCode"] last_hire_date = datetime.fromisoformat(last_hire_date_str) if last_hire_date.tzinfo is None: last_hire_date = last_hire_date.replace(tzinfo=timezone.utc) last_hire_date_br = last_hire_date.astimezone(brazil_tz) now_utc = datetime.now(timezone.utc) now_br = now_utc.astimezone(brazil_tz) days_diff = (now_br - last_hire_date_br).days if code == "F": if days_diff >= 29: result = "Full Time" else: result = "New hire - Not renewal eligible" elif code == "P": if days_diff >= 29: result = "Part Time" else: result = "New hire - Not renewal eligible" else: result = "Invalid code" return { "status": result, "lastHireDate_brazil_tz": last_hire_date_br.isoformat(), "currentDate_brazil_tz": now_br.isoformat(), "days_difference": days_diff }'
  );
}

function hireStatusCode(): string {
  return [
    '// py_eval/invoke_custom_py_code',
    'export const code = async (inputs) => {',
    '  const last_hire_date_str = inputs.lastHireDate;',
    '  const employmentCode = inputs.fullTimeOrPartTimeCode;',
    '  const hireMs = parseHireInstant(last_hire_date_str);',
    '  const nowMs = Date.now();',
    '  const days_diff = Math.floor((nowMs - hireMs) / 86400000);',
    '  let status;',
    '  if (employmentCode === "F") {',
    '    status = days_diff >= 29 ? "Full Time" : "New hire - Not renewal eligible";',
    '  } else if (employmentCode === "P") {',
    '    status = days_diff >= 29 ? "Part Time" : "New hire - Not renewal eligible";',
    '  } else {',
    '    status = "Invalid code";',
    '  }',
    '  return {',
    '    status,',
    '    lastHireDate_brazil_tz: formatBrazilIso(hireMs),',
    '    currentDate_brazil_tz: formatBrazilIso(nowMs),',
    '    days_difference: days_diff,',
    '  };',
    '',
    '  function parseHireInstant(value) {',
    '    const match = String(value == null ? "" : value).trim().match(/^(\\d{4})-(\\d{2})-(\\d{2})(?:[T ](\\d{2}):(\\d{2})(?::(\\d{2})(?:\\.(\\d{1,6}))?)?)?(Z|[+-]\\d{2}:?\\d{2})?$/);',
    '    if (!match) throw new Error("lastHireDate");',
    '    const frac = match[7] == null ? 0 : Number(String(match[7]).padEnd(3, "0").slice(0, 3));',
    '    let ms = Date.UTC(',
    '      Number(match[1]),',
    '      Number(match[2]) - 1,',
    '      Number(match[3]),',
    '      match[4] == null ? 0 : Number(match[4]),',
    '      match[5] == null ? 0 : Number(match[5]),',
    '      match[6] == null ? 0 : Number(match[6]),',
    '      frac,',
    '    );',
    '    const zone = match[8];',
    '    if (zone && zone !== "Z") {',
    '      const sign = zone.startsWith("-") ? -1 : 1;',
    '      const digits = zone.slice(1).replace(":", "");',
    '      const offsetMin = sign * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2, 4) || "0"));',
    '      ms -= offsetMin * 60000;',
    '    }',
    '    return ms;',
    '  }',
    '',
    '  function formatBrazilIso(ms) {',
    '    const timeZone = "America/Sao_Paulo";',
    '    const formatted = new Intl.DateTimeFormat("en-US", {',
    '      timeZone,',
    '      year: "numeric",',
    '      month: "2-digit",',
    '      day: "2-digit",',
    '      hour: "2-digit",',
    '      minute: "2-digit",',
    '      second: "2-digit",',
    '      hourCycle: "h23",',
    '      fractionalSecondDigits: 3,',
    '    }).formatToParts(new Date(ms));',
    '    const parts = Object.fromEntries(formatted.map((part) => [part.type, part.value]));',
    '    let hour = Number(parts.hour);',
    '    if (hour === 24) hour = 0;',
    '    const wall = Date.UTC(',
    '      Number(parts.year),',
    '      Number(parts.month) - 1,',
    '      Number(parts.day),',
    '      hour,',
    '      Number(parts.minute),',
    '      Number(parts.second),',
    '      Number(parts.fractionalSecond || 0),',
    '    );',
    '    const offsetMin = Math.round((wall - ms) / 60000);',
    '    const sign = offsetMin >= 0 ? "+" : "-";',
    '    const abs = Math.abs(offsetMin);',
    '    const pad = (n, width) => String(n).padStart(width, "0");',
    '    const offset = `${sign}${pad(Math.floor(abs / 60), 2)}:${pad(abs % 60, 2)}`;',
    '    const fraction = Number(parts.fractionalSecond || 0);',
    '    const fractionText = fraction ? `.${pad(fraction, 3)}000` : "";',
    '    return `${parts.year}-${parts.month}-${parts.day}T${pad(hour, 2)}:${parts.minute}:${parts.second}${fractionText}${offset}`;',
    '  }',
    '};',
  ].join('\n');
}

function buildHireStatusPython(name: string, display: string, step: ParsedStep, ctx: Ctx): any {
  const raw = (step.input?.code_input?.data ?? {}) as Record<string, any>;
  const input = resolveFormulas(convInput(raw, undefined, ctx), ctx, name);
  return codeStep(name, display, input, hireStatusCode(), !hasTodoMarker(input));
}

/** Python que só importa `time` e dorme um literal. Outro corpo fica no stub. */
function pythonSleepMs(python: string): number | null {
  const lines = python
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));
  if (lines.length !== 3) return null;
  if (lines[0] !== 'import time') return null;
  if (!/^def\s+main\s*\(\s*[A-Za-z_]\w*\s*\)\s*:$/.test(lines[1]!)) return null;
  const sleep = lines[2]!.match(/^time\.sleep\(\s*(\d+(?:\.\d+)?)\s*\)$/);
  if (!sleep) return null;
  const ms = Math.round(Number(sleep[1]) * 1000);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Ruby do CAPEX que só avança N dias úteis (pula sáb/dom) e devolve
 * `data_resultado` como `YYYY-MM-DDT18:00:00`. Outro corpo fica no stub.
 */
function isBusinessDaysRuby(ruby: string): boolean {
  const compact = ruby
    .replace(/#.*$/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
  return (
    compact ===
    `data = Time.parse(input['data_base'].to_s) dias_uteis = (input['dias_uteis'] || 5).to_i while dias_uteis > 0 data = data + 1.day if data.wday != 0 && data.wday != 6 dias_uteis = dias_uteis - 1 end end { data_resultado: data.strftime("%Y-%m-%d") + "T18:00:00" }`
  );
}

function businessDaysCode(): string {
  return [
    'export const code = async (inputs) => {',
    '  const match = String(inputs.data_base == null ? "" : inputs.data_base).match(/(\\d{4})-(\\d{2})-(\\d{2})/);',
    '  if (!match) throw new Error("data_base");',
    '  const cursor = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));',
    '  let remaining = Number.parseInt(String(inputs.dias_uteis == null ? 5 : inputs.dias_uteis), 10);',
    '  if (!Number.isFinite(remaining)) remaining = 5;',
    '  while (remaining > 0) {',
    '    cursor.setUTCDate(cursor.getUTCDate() + 1);',
    '    const wday = cursor.getUTCDay();',
    '    if (wday !== 0 && wday !== 6) remaining -= 1;',
    '  }',
    '  const y = cursor.getUTCFullYear();',
    '  const m = String(cursor.getUTCMonth() + 1).padStart(2, "0");',
    '  const d = String(cursor.getUTCDate()).padStart(2, "0");',
    '  return { data_resultado: `${y}-${m}-${d}T18:00:00` };',
    '};',
  ].join('\n');
}

/**
 * Python que só importa `random`, sorteia `randint(100000000, 999999999)`
 * e devolve `random_number`. Comentário de amostra do Workato não conta.
 * Outro corpo fica no stub.
 */
function pythonRandomNineDigits(python: string): boolean {
  const lines = python
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));
  if (lines.length !== 4) return false;
  if (lines[0] !== 'import random') return false;
  if (!/^def\s+main\s*\(\s*[A-Za-z_]\w*\s*\)\s*:$/.test(lines[1]!)) return false;
  if (!/^random_number\s*=\s*random\.randint\(\s*100000000\s*,\s*999999999\s*\)$/.test(lines[2]!)) return false;
  return /^return\s+\{\s*['"]random_number['"]\s*:\s*random_number\s*\}$/.test(lines[3]!);
}

function pythonRandomNineDigitsCode(): string {
  return [
    '// py_eval/invoke_custom_py_code',
    'export const code = async () => {',
    '  const random_number = Math.floor(Math.random() * 900000000) + 100000000;',
    '  return { random_number };',
    '};',
  ].join('\n');
}

/** Linha inteira de comentário sai; `#{...}` no Ruby permanece. */
function compactCustomCode(source: string): string {
  const lines = source.split('\n').filter((line) => !line.trim().startsWith('#'));
  return lines.join('\n').replace(/\s+/g, ' ').trim();
}

/**
 * Ruby que só monta `1..n` a partir de um inteiro do input e devolve essa lista.
 * `sleep` e `import requests` não entram aqui.
 */
function pageRangeRuby(ruby: string): { count: string; list: string; field: string; fallback: string } | null {
  const match = compactCustomCode(ruby).match(
    /^([A-Za-z_]\w*) = \(input\[['"]([A-Za-z_]\w*)['"]\] \|\| (\d+)\)\.to_i ([A-Za-z_]\w*) = \1 > 0 \? \(1\.\.\1\)\.to_a : \[\] (?:result = )?\{ \4: \4 \}$/,
  );
  if (!match) return null;
  return { count: match[1]!, field: match[2]!, fallback: match[3]!, list: match[4]! };
}

function pageRangeCode(parsed: { count: string; list: string; field: string; fallback: string }): string {
  return [
    'export const code = async (inputs) => {',
    `  const ${parsed.count} = Number(inputs.${parsed.field} || ${parsed.fallback});`,
    `  const ${parsed.list} = ${parsed.count} > 0 ? Array.from({ length: ${parsed.count} }, (_, i) => i + 1) : [];`,
    `  return { ${parsed.list} };`,
    '};',
  ].join('\n');
}

/**
 * Ruby que lê `input['url']`, escolhe um de três formatos SharePoint
 * (`id=%2F`, `:b:/r/`, `:w:/r/`) e devolve file_path, site_relative_url e file_name.
 * Outro corpo fica no stub.
 */
function isSharePointFileUrlRuby(ruby: string): boolean {
  return (
    compactCustomCode(ruby) ===
    `url = input['url'] if url.include?('id=%2F') path = url.match(/id=%2F([^&]+)/)[1] decoded_path = path.gsub('%2F', '/').gsub('%2D', '-').gsub('%5F', '_').gsub('%2E', '.') elsif url.include?(':b:/r/') path = url.match(/https:\\/\\/[^\\/]+\\/:b:\\/r\\/(.+)\\?csf=1&web=1&e=.*/)[1] decoded_path = path.gsub('%2F', '/').gsub('%2D', '-').gsub('%5F', '_').gsub('%2E', '.') elsif url.include?(':w:/r/') path = url.match(/https:\\/\\/[^\\/]+\\/:w:\\/r\\/(.+)\\?d=[^&]+&csf=1&web=1&e=.*/)[1] decoded_path = path.gsub('%20', ' ').gsub('%2F', '/').gsub('%2D', '-').gsub('%5F', '_').gsub('%2E', '.').gsub('%5B', '[').gsub('%5D', ']') else decoded_path = '' end file_name = decoded_path.split('/').last site_relative_url = decoded_path[0...decoded_path.rindex('/')] { "file_path" => "/#{decoded_path}", "site_relative_url" => "/#{site_relative_url}", "file_name" => file_name }`
  );
}

function sharePointFileUrlCode(): string {
  return [
    '// workato_custom_code/invoke_custom_ruby_code',
    'export const code = async (inputs) => {',
    '  const url = inputs.url;',
    '  const decode = (path, word) => {',
    '    let out = String(path);',
    '    if (word) out = out.split("%20").join(" ");',
    '    out = out.split("%2F").join("/").split("%2D").join("-").split("%5F").join("_").split("%2E").join(".");',
    '    if (word) out = out.split("%5B").join("[").split("%5D").join("]");',
    '    return out;',
    '  };',
    '  let decoded_path = "";',
    '  if (String(url).includes("id=%2F")) {',
    '    decoded_path = decode(String(url).match(/id=%2F([^&]+)/)[1], false);',
    '  } else if (String(url).includes(":b:/r/")) {',
    '    decoded_path = decode(String(url).match(/https:\\/\\/[^/]+\\/:b:\\/r\\/(.+)\\?csf=1&web=1&e=.*/)[1], false);',
    '  } else if (String(url).includes(":w:/r/")) {',
    '    decoded_path = decode(String(url).match(/https:\\/\\/[^/]+\\/:w:\\/r\\/(.+)\\?d=[^&]+&csf=1&web=1&e=.*/)[1], true);',
    '  }',
    '  const segments = decoded_path === "" ? [] : decoded_path.split("/");',
    '  let end = segments.length;',
    '  while (end > 0 && segments[end - 1] === "") end -= 1;',
    '  const file_name = end > 0 ? segments[end - 1] : null;',
    '  const slash = decoded_path.lastIndexOf("/");',
    '  const site_relative_url = slash < 0 ? decoded_path : decoded_path.slice(0, slash);',
    '  return {',
    '    file_path: `/${decoded_path}`,',
    '    site_relative_url: `/${site_relative_url}`,',
    '    file_name,',
    '  };',
    '};',
  ].join('\n');
}

/**
 * Python que consulta o GraphQL do Pipefy, compara workflow_participants com
 * primary_designee e devolve reviewers create/delete. Outro corpo fica no stub.
 */
function isReviewerDiffPython(python: string): boolean {
  return (
    compactCustomCode(python) ===
    `import json import requests def main(input): url = "https://invenergy.pipefy.com/graphql" query = ''' query ($card_id: ID!, $pipe_id: ID!, $card_id_query: String!) { card(id: $card_id) { id fields { name array_value field { id } } } findCards(pipeId: $pipe_id, search: {fieldId: "workflow_card_id", fieldValue: $card_id_query}) { edges { node { id title fields { name value array_value field { id } } } } } } ''' variables = { 'card_id': input['card_id'], 'pipe_id': input['pipe_id'], 'card_id_query': input['card_id'], } headers = { 'Content-Type': 'application/json', 'Authorization': f"Bearer {input['PIPEFY_TOKEN']}", } r = requests.request("POST", url, headers=headers, json={'query': query, 'variables': variables}) response = r.json() main_pipe_ids = [ field for field in response['data']['card']['fields'] if field['field']['id'] == 'workflow_participants' ][0]['array_value'] sub_pipe_ids = [] match_card_id = {} for edge in response['data']['findCards']['edges']: reviewer_id = [ field for field in edge['node']['fields'] if field['field']['id'] == 'primary_designee' ][0]['array_value'][0] sub_pipe_ids.append(reviewer_id) match_card_id[reviewer_id] = edge['node']['id'] reviewers = [] for item in main_pipe_ids: if item not in sub_pipe_ids: reviewers.append({'reviewer_id': item, 'action': 'create'}) for item in sub_pipe_ids: if item not in main_pipe_ids: card_id = match_card_id[item] reviewers.append({'reviewer_id': item, 'action': 'delete', 'card_id': card_id}) return { 'reviewers': reviewers, }`
  );
}

function reviewerDiffPythonCode(): string {
  return [
    '// py_eval/invoke_custom_py_code',
    'export const code = async (inputs) => {',
    '  const query = `query ($card_id: ID!, $pipe_id: ID!, $card_id_query: String!) {',
    '    card(id: $card_id) {',
    '      id',
    '      fields { name array_value field { id } }',
    '    }',
    '    findCards(pipeId: $pipe_id, search: {fieldId: "workflow_card_id", fieldValue: $card_id_query}) {',
    '      edges { node { id title fields { name value array_value field { id } } } }',
    '    }',
    '  }`;',
    '  const response = await fetch("https://invenergy.pipefy.com/graphql", {',
    '    method: "POST",',
    '    headers: {',
    '      "Content-Type": "application/json",',
    '      Authorization: `Bearer ${inputs.PIPEFY_TOKEN}`,',
    '    },',
    '    body: JSON.stringify({',
    '      query,',
    '      variables: {',
    '        card_id: inputs.card_id,',
    '        pipe_id: inputs.pipe_id,',
    '        card_id_query: inputs.card_id,',
    '      },',
    '    }),',
    '  });',
    '  const payload = await response.json();',
    '  const mainPipeIds = payload.data.card.fields.filter((field) => field.field.id === "workflow_participants")[0].array_value;',
    '  const subPipeIds = [];',
    '  const matchCardId = {};',
    '  for (const edge of payload.data.findCards.edges) {',
    '    const reviewerId = edge.node.fields.filter((field) => field.field.id === "primary_designee")[0].array_value[0];',
    '    subPipeIds.push(reviewerId);',
    '    matchCardId[reviewerId] = edge.node.id;',
    '  }',
    '  const reviewers = [];',
    '  for (const item of mainPipeIds) {',
    '    if (!subPipeIds.includes(item)) reviewers.push({ reviewer_id: item, action: "create" });',
    '  }',
    '  for (const item of subPipeIds) {',
    '    if (!mainPipeIds.includes(item)) {',
    '      reviewers.push({ reviewer_id: item, action: "delete", card_id: matchCardId[item] });',
    '    }',
    '  }',
    '  return { reviewers };',
    '};',
  ].join('\n');
}

/**
 * Python que filtra assinantes sem nome/e-mail, deduplica por e-mail e reindexa Recipient ID.
 * Outro corpo fica no stub. `import requests` e `time.sleep` não entram aqui.
 */
function isSubscriberDedupePython(python: string): boolean {
  return (
    compactCustomCode(python) ===
    'def main(input): subscribers_list = input.get("subscribers_list", []) text_final = input.get("text_final", "") text_final_whp = input.get("text_final_whp", "") seen_emails = set() deduped_list = [] for subscriber in subscribers_list: name = (subscriber.get("Name") or "").strip() email_raw = (subscriber.get("Email") or "").strip() email_key = email_raw.lower() if not name or not email_key: continue if email_key in seen_emails: continue seen_emails.add(email_key) subscriber["Email"] = email_raw subscriber["Name"] = name deduped_list.append(subscriber) for idx, subscriber in enumerate(deduped_list): recipient_id = idx + 1 subscriber["Recipient ID"] = recipient_id email = (subscriber.get("Email") or "").lower() email_body = text_final_whp if "@whirlpool" in email else text_final subscriber.setdefault("emailNotification", {}) subscriber["emailNotification"]["emailBody"] = email_body tabs = subscriber.get("Tabs") or {} sign_here = tabs.get("Sign here tabs") or [] for tab in sign_here: tab["Recipient ID"] = recipient_id initial_here = tabs.get("Initial here") or [] for tab in initial_here: tab["Recipient ID"] = recipient_id return {"updated_list": deduped_list}'
  );
}

function subscriberDedupeCode(): string {
  return [
    '// py_eval/invoke_custom_py_code',
    'export const code = async (inputs) => {',
    '  const read = (obj, key, fallback) =>',
    '    obj != null && Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : fallback;',
    '  const subscribers_list = read(inputs, "subscribers_list", []);',
    '  const text_final = read(inputs, "text_final", "");',
    '  const text_final_whp = read(inputs, "text_final_whp", "");',
    '  const seen_emails = new Set();',
    '  const deduped_list = [];',
    '  for (const subscriber of subscribers_list) {',
    '    const nameValue = read(subscriber, "Name", undefined);',
    '    const emailValue = read(subscriber, "Email", undefined);',
    '    const name = (nameValue || "").trim();',
    '    const email_raw = (emailValue || "").trim();',
    '    const email_key = email_raw.toLowerCase();',
    '    if (!name || !email_key) continue;',
    '    if (seen_emails.has(email_key)) continue;',
    '    seen_emails.add(email_key);',
    '    subscriber.Email = email_raw;',
    '    subscriber.Name = name;',
    '    deduped_list.push(subscriber);',
    '  }',
    '  for (let idx = 0; idx < deduped_list.length; idx += 1) {',
    '    const subscriber = deduped_list[idx];',
    '    const recipient_id = idx + 1;',
    '    subscriber["Recipient ID"] = recipient_id;',
    '    const email = (read(subscriber, "Email", undefined) || "").toLowerCase();',
    '    const email_body = email.includes("@whirlpool") ? text_final_whp : text_final;',
    '    if (!Object.prototype.hasOwnProperty.call(subscriber, "emailNotification")) {',
    '      subscriber.emailNotification = {};',
    '    }',
    '    subscriber.emailNotification.emailBody = email_body;',
    '    const tabs = read(subscriber, "Tabs", undefined) || {};',
    '    const sign_here = read(tabs, "Sign here tabs", undefined) || [];',
    '    for (const tab of sign_here) tab["Recipient ID"] = recipient_id;',
    '    const initial_here = read(tabs, "Initial here", undefined) || [];',
    '    for (const tab of initial_here) tab["Recipient ID"] = recipient_id;',
    '  }',
    '  return { updated_list: deduped_list };',
    '};',
  ].join('\n');
}

function buildPythonSleep(name: string, display: string, step: ParsedStep, ctx: Ctx, ms: number): any {
  const raw = (step.input?.code_input?.data ?? {}) as Record<string, any>;
  const input = resolveFormulas(convInput(raw, undefined, ctx), ctx, name);
  const code = [
    '// py_eval/invoke_custom_py_code',
    'export const code = async (inputs) => {',
    `  await new Promise((resolve) => setTimeout(resolve, ${ms}));`,
    '  return inputs;',
    '};',
  ].join('\n');
  return codeStep(name, display, input, code, !hasTodoMarker(input));
}

function isNodeIdsPython(python: string): boolean {
  const compact = python.replace(/\s+/g, ' ');
  return (
    /nodes\s*=\s*input\[\s*["']nodes["']\s*\]/.test(compact) &&
    /\[\s*int\(\s*node\[\s*["']id["']\s*\]\s*\)\s+for\s+node\s+in\s+nodes\s*\]/.test(compact) &&
    /return\s*\{\s*["']ids["']\s*:\s*ids\s*\}/.test(compact)
  );
}

function buildNodeIdsPython(name: string, display: string, step: ParsedStep, ctx: Ctx): any {
  const raw = (step.input?.code_input?.data ?? {}) as Record<string, any>;
  const input = resolveFormulas(convInput(raw, undefined, ctx), ctx, name);
  const code = [
    '// py_eval/invoke_custom_py_code',
    'export const code = async (inputs) => {',
    '  const nodes = Array.isArray(inputs.nodes) ? inputs.nodes : [];',
    '  return { ids: nodes.map((node) => Number(node && node.id)) };',
    '};',
  ].join('\n');
  return codeStep(name, display, input, code, !hasTodoMarker(input));
}

/** Só espaço some. `#ddd` dentro de string HTML não é comentário. */
function collapsePythonSpace(python: string): string {
  return python.replace(/\s+/g, ' ').trim();
}

/**
 * `requests.post(...).json()` com url, corpo e headers literais.
 * Qualquer outro Python continua no stub.
 */
function pythonRequestsPost(python: string): { urlKey: string; bodyKey: string; headers: Record<string, string> } | null {
  const text = collapsePythonSpace(python);
  const match = text.match(
    /^import requests(?:\s+([A-Za-z_]\w*)\s*=\s*(\{.*?\}))?\s+def main\(input\):\s+(?:[A-Za-z_]\w*\s*=\s*)?requests\.post\(\s*input\[\s*["']([A-Za-z_]\w*)["']\s*\]\s*,\s*json\s*=\s*input\[\s*["']([A-Za-z_]\w*)["']\s*\]\s*,\s*headers\s*=\s*([A-Za-z_]\w*|\{.*?\})\s*,?\s*\)\.json\(\)\s+return\s+[A-Za-z_]\w*\s*$/,
  );
  if (!match) return null;
  const headerName = match[1];
  const headerLiteral = match[2];
  const headersRaw = match[5]!;
  let headersJson = headersRaw;
  if (headersRaw.startsWith('{')) headersJson = headersRaw;
  else if (headerName && headersRaw === headerName && headerLiteral) headersJson = headerLiteral;
  else return null;
  let headers: Record<string, string>;
  try {
    const parsed = JSON.parse(headersJson.replace(/,\s*([}\]])/g, '$1'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    headers = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value !== 'string') return null;
      headers[key] = value;
    }
  } catch {
    return null;
  }
  return { urlKey: match[3]!, bodyKey: match[4]!, headers };
}

function buildPythonRequestsPost(
  name: string,
  display: string,
  step: ParsedStep,
  ctx: Ctx,
  post: { urlKey: string; bodyKey: string; headers: Record<string, string> },
): any {
  const raw = (step.input?.code_input?.data ?? {}) as Record<string, any>;
  const input = resolveFormulas(convInput(raw, undefined, ctx), ctx, name);
  const code = [
    '// py_eval/invoke_custom_py_code',
    'export const code = async (inputs) => {',
    '  const res = await fetch(inputs.url, {',
    "    method: 'POST',",
    `    headers: ${JSON.stringify(post.headers)},`,
    '    body: JSON.stringify(inputs.body ?? {}),',
    '  });',
    '  const text = await res.text();',
    '  try {',
    '    return JSON.parse(text);',
    '  } catch {',
    '    return { status: res.status, body: text };',
    '  }',
    '};',
  ].join('\n');
  const mapped: Record<string, any> = {};
  if (post.urlKey in input) mapped.url = input[post.urlKey];
  if (post.bodyKey in input) mapped.body = input[post.bodyKey];
  return codeStep(name, display, mapped, code, !hasTodoMarker(mapped));
}

const SMART_LIST_CODE = [
  'export const code = async (inputs) => {',
  '  const raw = inputs.list_source;',
  "  const items = Array.isArray(raw) ? raw : raw == null || raw === '' ? [] : [raw];",
  '  return { items, list_name: inputs.list_name, rows: items };',
  '};',
].join('\n');

const SMART_QUERY_CODE = [
  'export const code = async (inputs) => {',
  '  const rows = Array.isArray(inputs.rows) ? inputs.rows : [];',
  '  const text = (value) => String(value ?? "").toLowerCase();',
  '  const conditions = Array.isArray(inputs.conditions) && inputs.conditions.length',
  '    ? inputs.conditions',
  '    : [{ field: inputs.where_field, op: "not_like", value: inputs.pattern }];',
  '  const matches = (row, cond) => {',
  '    const cell = text(row?.[cond.field]);',
  '    const wanted = text(cond.value);',
  '    if (cond.op === "like") return cell.includes(wanted);',
  '    if (cond.op === "not_like") return !cell.includes(wanted);',
  '    if (cond.op === "eq") return cell === wanted;',
  '    return cell !== wanted;',
  '  };',
  '  const kept = rows.filter((row) => conditions.every((cond) => !cond.field || matches(row, cond)));',
  '  const aggregate = inputs.aggregate || "max";',
  '  if (aggregate === "none") {',
  '    return { rows: kept.map((row) => ({ columns: row?.[inputs.select_field] })) };',
  '  }',
  '  let best = null;',
  '  for (const row of kept) {',
  '    const value = row?.[inputs.select_field];',
  "    if (value == null || value === '') continue;",
  '    if (best == null || (aggregate === "min" ? String(value) < String(best) : String(value) > String(best))) best = value;',
  '  }',
  '  return { max: best, rows: best == null ? [] : [{ columns: best }] };',
  '};',
].join('\n');

function dpColumn(fragment: string): string | null {
  const match = fragment.match(/_dp\('((?:\\'|[^'])*)'\)/);
  if (!match) return /^[A-Za-z_][\w]*$/.test(fragment.trim()) ? fragment.trim() : null;
  try {
    const dp = JSON.parse(match[1]!.replace(/\\'/g, "'"));
    const path = Array.isArray(dp.path) ? dp.path.filter((part: unknown) => typeof part === 'string') : [];
    const at = path.indexOf('columns');
    const name = at >= 0 ? path[at + 1] : path.at(-1);
    return typeof name === 'string' && name ? name : null;
  } catch {
    return null;
  }
}

type SmartListCondition = { field: string; op: 'like' | 'not_like' | 'eq' | 'neq'; value: string };

function compileSmartListQuery(sql: string): {
  select: string;
  aggregate: 'max' | 'min' | 'none';
  conditions: SmartListCondition[];
  fromLine: string;
} | null {
  const match = sql.trim().match(
    /^SELECT\s+(?:(MAX|MIN)\(\s*([\s\S]+?)\s*\)|([\s\S]+?))\s+FROM\s+(\S+?(?:_dp\('(?:\\'|[^'])*'\)\}?)?|[\s\S]+?)(?:\s+WHERE\s+([\s\S]+?))?\s*$/i,
  );
  if (!match) return null;
  const aggregate = match[1] ? (match[1].toLowerCase() as 'max' | 'min') : 'none';
  const select = dpColumn((match[2] ?? match[3])!.trim());
  const from = match[4]!.match(/_dp\('((?:\\'|[^'])*)'\)/);
  if (!select || !from) return null;
  const conditions: SmartListCondition[] = [];
  if (match[5]) {
    for (const part of match[5].split(/\s+AND\s+(?=(?:#\{)?_dp\(|[A-Za-z_])/i)) {
      const cond = part.trim().match(
        /^([\s\S]+?)\s+(NOT\s+LIKE|LIKE|!=|<>|=)\s+'%?([^'%]*)%?'$/i,
      );
      if (!cond) return null;
      const field = dpColumn(cond[1]!.trim());
      if (!field) return null;
      const operator = cond[2]!.toUpperCase().replace(/\s+/g, ' ');
      const op = operator === 'NOT LIKE' ? 'not_like' : operator === 'LIKE' ? 'like' : operator === '=' ? 'eq' : 'neq';
      conditions.push({ field, op, value: cond[3]! });
    }
  }
  try {
    const dp = JSON.parse(from[1]!.replace(/\\'/g, "'"));
    if (!dp.line) return null;
    return { select, aggregate, conditions, fromLine: String(dp.line) };
  } catch {
    return null;
  }
}

function buildSmartListCreate(name: string, display: string, step: ParsedStep, ctx: Ctx): any {
  const source = step.input ?? {};
  const input = resolveFormulas(
    convInput({ list_source: source.list_source, list_name: source.list_name }, undefined, ctx),
    ctx,
    name,
  );
  return codeStep(name, display, input, SMART_LIST_CODE, !hasTodoMarker(input));
}

function buildSmartListQuery(name: string, display: string, step: ParsedStep, ctx: Ctx): any {
  const sql = String(step.input?.sql ?? '');
  const compiled = compileSmartListQuery(sql);
  const fromName = compiled ? stepBindingName(ctx.asToName.get(compiled.fromLine)) : undefined;
  if (!compiled || !fromName) {
    ctx.todos.push(`COLLECTION (${name}): consulta sem conversao.`);
    ctx.diagnostics.push({
      category: 'CODE_TRANSLATION_REQUIRED',
      reason: 'UNTRANSLATED_CODE',
      action: 'SKIP_LLM',
      stepName: name,
      severity: 'ERROR',
    });
    pushReviewNote(ctx, 'UNMAPPED', COLLECTION_QUERY_NOTE, '', name);
    return codeStep(name, display, {}, 'export const code = async () => ({ rows: [] });', false);
  }
  const single = compiled.conditions.length === 1 && compiled.conditions[0]!.op === 'not_like' ? compiled.conditions[0]! : null;
  const input: Record<string, any> = {
    rows: `{{${fromName}['items']}}`,
    select_field: compiled.select,
    ...(compiled.aggregate !== 'max' ? { aggregate: compiled.aggregate } : {}),
    ...(single ? { where_field: single.field, pattern: single.value } : { conditions: compiled.conditions }),
  };
  return codeStep(name, display, input, SMART_QUERY_CODE, true);
}

/**
 * Python que só lê `sites` e devolve cada item como string em `ids`.
 * Outro corpo fica no stub.
 */
function isSitesStringIdsPython(python: string): boolean {
  return (
    collapsePythonSpace(python) ===
    'def main(input): sites = input["sites"] ids = [str(site) for site in sites] return {"ids": ids}'
  );
}

function sitesStringIdsCode(): string {
  return [
    '// py_eval/invoke_custom_py_code',
    'export const code = async (inputs) => {',
    '  const sites = inputs.sites;',
    '  const ids = sites.map((site) => String(site));',
    '  return { ids };',
    '};',
  ].join('\n');
}

function buildSitesStringIdsPython(name: string, display: string, step: ParsedStep, ctx: Ctx): any {
  const raw = (step.input?.code_input?.data ?? {}) as Record<string, any>;
  const input = resolveFormulas(convInput(raw, undefined, ctx), ctx, name);
  return codeStep(name, display, input, sitesStringIdsCode(), !hasTodoMarker(input));
}

/**
 * Python que lê `phases` e devolve id, name e duração `HH:MM:SS`.
 * Outro corpo fica no stub.
 */
function isPhaseDurationPython(python: string): boolean {
  return (
    compactCustomCode(python) ===
    'def main(input): phases = input["phases"] formatted_phases = [] for phase_data in phases: duration_seconds = phase_data["duration"] phase_id = phase_data["phase"]["id"] phase_name = phase_data["phase"]["name"] hours = duration_seconds // 3600 minutes = (duration_seconds % 3600) // 60 seconds = duration_seconds % 60 formatted_time = f"{hours:02}:{minutes:02}:{seconds:02}" formatted_phases.append({ "id": phase_id, "name": phase_name, "formatted_time": formatted_time }) return {"phases": formatted_phases}'
  );
}

function phaseDurationCode(): string {
  return [
    '// py_eval/invoke_custom_py_code',
    'export const code = async (inputs) => {',
    '  const phases = inputs.phases;',
    '  const formatted_phases = [];',
    '  for (const phase_data of phases) {',
    '    const duration_seconds = phase_data.duration;',
    '    const phase_id = phase_data.phase.id;',
    '    const phase_name = phase_data.phase.name;',
    '    const hours = Math.floor(duration_seconds / 3600);',
    '    const minutes = Math.floor((duration_seconds % 3600) / 60);',
    '    const seconds = duration_seconds % 60;',
    '    const pad = (part) => String(part).padStart(2, "0");',
    '    formatted_phases.push({',
    '      id: phase_id,',
    '      name: phase_name,',
    '      formatted_time: `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`,',
    '    });',
    '  }',
    '  return { phases: formatted_phases };',
    '};',
  ].join('\n');
}

function buildPhaseDurationPython(name: string, display: string, step: ParsedStep, ctx: Ctx): any {
  const raw = (step.input?.code_input?.data ?? {}) as Record<string, any>;
  const input = resolveFormulas(convInput(raw, undefined, ctx), ctx, name);
  return codeStep(name, display, input, phaseDurationCode(), true);
}

/**
 * Python que monta a tabela HTML de aprovação (site, approver, status vazio, comments vazio).
 * Outro corpo fica no stub.
 */
function isApprovalTablePython(python: string): boolean {
  return (
    collapsePythonSpace(python) ===
    'import html def main(input_data): try: existing_html = input_data.get("existing_html", "") site_name = input_data.get("site_name", "") approver_email = input_data.get("approver", "") status = "" comments = "" if \'@\' in approver_email: parts = approver_email.split(\'@\', 1) part1_escaped = html.escape(parts[0]) part2_escaped = html.escape(parts[1]) approver_html = f"{part1_escaped}<br>@{part2_escaped}" else: approver_html = html.escape(approver_email) site_name_escaped = html.escape(site_name) new_row = ( f"<tr>" f"<td style=\'padding:8px;border:1px solid #ddd;text-align:left;\'>{site_name_escaped}</td>" f"<td style=\'padding:8px;border:1px solid #ddd;text-align:left;\'>{approver_html}</td>" f"<td style=\'padding:8px;border:1px solid #ddd;text-align:left;\'>{status}</td>" f"<td style=\'padding:8px;border:1px solid #ddd;text-align:left;\'>{comments}</td>" f"</tr>" ) if not existing_html or "<table" not in existing_html: html_table = ( "<table style=\'border-collapse:collapse;width:100%;border:1px solid #ddd;font-family:Arial,sans-serif;border-radius:8px;overflow:hidden;\'>" "<thead>" "<tr style=\'background-color:#0097A9;color:white;\'>" "<th style=\'padding:8px;border:1px solid #ddd;text-align:left;\'>Site Name</th>" "<th style=\'padding:8px;border:1px solid #ddd;text-align:left;\'>Approver</th>" "<th style=\'padding:8px;border:1px solid #ddd;text-align:left;\'>Status</th>" "<th style=\'padding:8px;border:1px solid #ddd;text-align:left;white-space:nowrap;\'>Comments</th>" "</tr>" "</thead>" "<tbody>" f"{new_row}" "</tbody></table>" ) else: if "</tbody>" in existing_html: html_table = existing_html.replace("</tbody>", f"{new_row}</tbody>") else: html_table = existing_html.replace("</table>", f"{new_row}</table>") return {"html_table": html_table, "success": True} except Exception as e: print(f"Ocorreu um erro: {e}") return {"success": False, "error_message": str(e)}'
  );
}

function approvalTableCode(): string {
  return [
    '// py_eval/invoke_custom_py_code',
    'export const code = async (inputs) => {',
    '  const escapeHtml = (value) => {',
    '    if (typeof value !== "string") throw new TypeError("html.escape");',
    '    return value',
    '      .replace(/&/g, "&amp;")',
    '      .replace(/</g, "&lt;")',
    '      .replace(/>/g, "&gt;")',
    '      .replace(/"/g, "&quot;")',
    "      .replace(/'/g, \"&#x27;\");",
    '  };',
    '  const read = (key) => (Object.prototype.hasOwnProperty.call(inputs, key) ? inputs[key] : "");',
    '  try {',
    '    const existing_html = read("existing_html");',
    '    const site_name = read("site_name");',
    '    const approver_email = read("approver");',
    '    const status = "";',
    '    const comments = "";',
    '    let approver_html;',
    '    if (typeof approver_email === "string" && approver_email.includes("@")) {',
    '      const at = approver_email.indexOf("@");',
    '      const part1 = approver_email.slice(0, at);',
    '      const part2 = approver_email.slice(at + 1);',
    '      approver_html = `${escapeHtml(part1)}<br>@${escapeHtml(part2)}`;',
    '    } else {',
    '      approver_html = escapeHtml(approver_email);',
    '    }',
    '    const site_name_escaped = escapeHtml(site_name);',
    '    const new_row =',
    '      "<tr>" +',
    '      `<td style=\'padding:8px;border:1px solid #ddd;text-align:left;\'>${site_name_escaped}</td>` +',
    '      `<td style=\'padding:8px;border:1px solid #ddd;text-align:left;\'>${approver_html}</td>` +',
    '      `<td style=\'padding:8px;border:1px solid #ddd;text-align:left;\'>${status}</td>` +',
    '      `<td style=\'padding:8px;border:1px solid #ddd;text-align:left;\'>${comments}</td>` +',
    '      "</tr>";',
    '    let html_table;',
    '    if (!existing_html || typeof existing_html !== "string" || !existing_html.includes("<table")) {',
    '      if (existing_html && typeof existing_html !== "string") throw new TypeError("existing_html");',
    '      html_table =',
    '        "<table style=\'border-collapse:collapse;width:100%;border:1px solid #ddd;font-family:Arial,sans-serif;border-radius:8px;overflow:hidden;\'>" +',
    '        "<thead>" +',
    '        "<tr style=\'background-color:#0097A9;color:white;\'>" +',
    '        "<th style=\'padding:8px;border:1px solid #ddd;text-align:left;\'>Site Name</th>" +',
    '        "<th style=\'padding:8px;border:1px solid #ddd;text-align:left;\'>Approver</th>" +',
    '        "<th style=\'padding:8px;border:1px solid #ddd;text-align:left;\'>Status</th>" +',
    '        "<th style=\'padding:8px;border:1px solid #ddd;text-align:left;white-space:nowrap;\'>Comments</th>" +',
    '        "</tr>" +',
    '        "</thead>" +',
    '        "<tbody>" +',
    '        new_row +',
    '        "</tbody></table>";',
    '    } else if (existing_html.includes("</tbody>")) {',
    '      html_table = existing_html.split("</tbody>").join(`${new_row}</tbody>`);',
    '    } else {',
    '      html_table = existing_html.split("</table>").join(`${new_row}</table>`);',
    '    }',
    '    return { html_table, success: true };',
    '  } catch (error) {',
    '    const message = error instanceof Error ? error.message : String(error);',
    '    console.log(`Ocorreu um erro: ${message}`);',
    '    return { success: false, error_message: message };',
    '  }',
    '};',
  ].join('\n');
}

function buildApprovalTablePython(name: string, display: string, step: ParsedStep, ctx: Ctx): any {
  const raw = (step.input?.code_input?.data ?? {}) as Record<string, any>;
  const input = resolveFormulas(convInput(raw, undefined, ctx), ctx, name);
  return codeStep(name, display, input, approvalTableCode(), !hasTodoMarker(input));
}

function buildXlsxPython(name: string, display: string, step: ParsedStep, ctx: Ctx): any {
  const raw = (step.input?.code_input?.data ?? {}) as Record<string, any>;
  const input = resolveFormulas(convInput(raw, undefined, ctx), ctx, name);
  const sheet = xlsxSheetName(String(step.input?.code ?? ''));
  return codeStep(name, display, input, xlsxToCsvPureCode(sheet), !hasTodoMarker(input));
}

function buildExcelHeaderDetectCsvPython(name: string, display: string, step: ParsedStep, ctx: Ctx): any {
  const raw = (step.input?.code_input?.data ?? {}) as Record<string, any>;
  const input = resolveFormulas(convInput(raw, undefined, ctx), ctx, name);
  return codeStep(name, display, input, excelHeaderDetectCsvCode(), !hasTodoMarker(input));
}

function buildOpenCardsSearch(name: string, display: string, sourceInput: Record<string, any>, ctx: Ctx): any {
  const input = {
    pipeId: convertedField(sourceInput.pipe_id, ctx, name, ''),
    fieldId: convertedField(sourceInput.field_id, ctx, name, ''),
    fieldValue: convertedField(sourceInput.field_value, ctx, name, ''),
  };
  const code = [
    'export const code = async (inputs) => {',
    '  const query = `query ($pipeId: ID!, $after: String) {',
    '    cards(pipe_id: $pipeId, first: 50, after: $after, search: { include_done: false }) {',
    '      pageInfo { hasNextPage endCursor }',
    '      edges { node { id title done finished_at fields { name value field { id } } } }',
    '    }',
    '  }`;',
    '  const cards = [];',
    '  let after = null;',
    '  for (let page = 0; page < 20; page++) {',
    '    const response = await fetch("https://api.pipefy.com/graphql", {',
    '      method: "POST",',
    '      headers: { "Content-Type": "application/json", Authorization: inputs.authorization || "" },',
    '      body: JSON.stringify({ query, variables: { pipeId: inputs.pipeId, after } }),',
    '    });',
    '    const payload = await response.json();',
    '    const block = payload && payload.data && payload.data.cards;',
    '    for (const edge of (block && block.edges) || []) {',
    '      if (edge && edge.node) cards.push(edge.node);',
    '    }',
    '    if (!block || !block.pageInfo || !block.pageInfo.hasNextPage) break;',
    '    after = block.pageInfo.endCursor;',
    '  }',
    '  const fieldId = String(inputs.fieldId == null ? "" : inputs.fieldId);',
    '  const fieldValue = String(inputs.fieldValue == null ? "" : inputs.fieldValue);',
    '  const open = cards.filter((card) => {',
    '    if (!card || card.done === true || card.finished_at) return false;',
    '    return (card.fields || []).some((field) => {',
    '      const id = field && field.field ? field.field.id : "";',
    '      const name = field && field.name ? field.name : "";',
    '      return (id === fieldId || name === fieldId) && String(field.value == null ? "" : field.value) === fieldValue;',
    '    });',
    '  });',
    '  return { cards: open };',
    '};',
  ].join('\n');
  return codeStep(name, display, { ...input, authorization: '' }, code, !hasTodoMarker(input));
}

function workatoHeaders(raw: unknown, ctx: Ctx): Record<string, any> {
  if (!Array.isArray(raw)) return {};
  const headers: Record<string, any> = {};
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const key = String((item as any).header ?? (item as any).name ?? '').trim();
    if (!key) continue;
    headers[key] = deepConvert((item as any).value, ctx);
  }
  return headers;
}

const GOOGLE_SHEETS_PIECE = '@activepieces/piece-google-sheets';

/** Workato `columns` usa `col_<cabeçalho>`. A piece lê o nome do cabeçalho. */
function sheetHeaderValues(value: unknown): Record<string, any> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const out: Record<string, any> = {};
  for (const [key, item] of Object.entries(value as Record<string, any>)) {
    if (item === '=skip') continue;
    const name = key.startsWith('col_') ? key.slice(4) : key;
    if (!name) continue;
    out[name] = item;
  }
  return Object.keys(out).length ? out : undefined;
}

/** Workato `is_top_left` + `col_N` sem `column_headers` = colunas posicionais. */
function sheetsTopLeftCols(sourceInput: Record<string, any>): boolean {
  if (asEnableFlag(sourceInput.is_top_left) !== true) return false;
  const headers = sourceInput.column_headers;
  if (headers != null && headers !== '' && headers !== '=skip') return false;
  const data = sourceInput.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  return Object.keys(data).some((key) => /^col_\d+$/i.test(key));
}

function blankProp(value: unknown): boolean {
  return value == null || value === '';
}

function firstOwn(value: unknown, ...keys: string[]): unknown {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  for (const key of keys) {
    if (record[key] != null && record[key] !== '' && record[key] !== '=skip') return record[key];
  }
  for (const item of Object.values(record)) {
    if (item && typeof item === 'object') {
      const hit = firstOwn(item, ...keys);
      if (hit !== undefined) return hit;
    }
  }
  return undefined;
}

function phaseFieldsBlank(value: unknown): boolean {
  if (blankProp(value)) return true;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === 'object') return Object.keys(value as Record<string, unknown>).length === 0;
  return false;
}

/**
 * O webhook de campo atualizado só aceita id numérico.
 * `phase_<id>` faz o LOCK_AND_PUBLISH devolver TRIGGER_UPDATE_STATUS.
 * Pill fica como está. Sem id numérico, o campo sai.
 */
function webhookFieldIds(value: unknown): string | string[] | undefined {
  if (typeof value === 'string' && (value.includes('{{') || value.includes('_dp('))) return value;
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) return String(value);
  const items = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : [];
  const ids = items.map((item) => String(item).trim()).filter((item) => /^\d+$/.test(item));
  if (!ids.length) return undefined;
  if (!Array.isArray(value) && ids.length === 1) return ids[0];
  return ids;
}

function copyProp(input: Record<string, any>, dest: string, ...sources: string[]): void {
  if (!blankProp(input[dest])) return;
  for (const source of sources) {
    if (!blankProp(input[source]) && input[source] !== '=skip') {
      input[dest] = input[source];
      return;
    }
  }
}

/** Renomeia props Workato para o nome obrigatório da piece quando o valor já está no input. */
/** create_record do Pipedrive vira a action do objeto (organization, person, deal). */
function retargetPipedriveCreate(
  entry: MapEntry | undefined,
  opKey: string,
  source: Record<string, any>,
): MapEntry | undefined {
  if (!entry?.target || collapseOpKey(opKey) !== 'pipedrive/create_record') return entry;
  const object = String(source.object ?? '').trim().toLowerCase();
  const name =
    object === 'organization' ? 'create-organization'
    : object === 'person' ? 'create-person'
    : object === 'deal' ? 'create-deal'
    : '';
  if (!name) return { ...entry, target: null };
  return {
    ...entry,
    target: { piece: '@activepieces/piece-pipedrive', name, kind: 'action' },
    propMap: { ...(entry.propMap ?? {}), name: 'name', title: 'title' },
  };
}

/**
 * `file_list` com `____source` e campos `current_item` é um map, não o primeiro item.
 * Cada campo precisa ser só o sufixo do item; mistura com literal fica no caminho antigo.
 */
function zipListBatch(fileList: unknown): { source: unknown; rows: { key: string; path: string[] }[] } | null {
  if (!fileList || typeof fileList !== 'object' || Array.isArray(fileList)) return null;
  const record = fileList as Record<string, unknown>;
  const source = record[SOURCE_KEY];
  if (typeof source !== 'string' || !source.includes('_dp(')) return null;
  const rows: { key: string; path: string[] }[] = [];
  for (const [key, value] of Object.entries(record)) {
    if (key === SOURCE_KEY) continue;
    const path = itemSuffix(value);
    if (!path) return null;
    rows.push({ key, path });
  }
  if (!rows.length) return null;
  return { source, rows };
}

const ZIP_FILES_PROPS = new Set(['files', 'outputFileName', 'usePassword', 'passwordOptions']);

/** O zipFiles baixa cada URL; o Code só tira a URL (`file_contents`) de cada item. */
function zipBatchCode(path: string[]): string {
  const access = path.length ? `item?.${path.map((part) => `[${JSON.stringify(part)}]`).join('?.')}` : 'item';
  return [
    'export const code = async (inputs) => {',
    "  const bruto = typeof inputs.source === 'string' && inputs.source.trim().startsWith('[') ? JSON.parse(inputs.source) : inputs.source;",
    "  if (!Array.isArray(bruto)) throw new Error('compress_file: a lista de arquivos não é um array.');",
    "  const fonte = bruto.map((item) => (typeof item === 'string' && item.trim().startsWith('{') ? JSON.parse(item) : item));",
    `  const urls = fonte.map((item) => ${access}).filter((url) => url != null && url !== '');`,
    '  return { urls };',
    '};',
  ].join('\n');
}

/** `file_list` fora do map: objeto ou lista de `{ file_name, file_contents }`. Só o conteúdo (URL) entra no zip. */
function zipFileUrls(fileList: unknown, ctx: Ctx): unknown {
  if (fileList == null || fileList === '' || fileList === '=skip') return undefined;
  const contents = (entry: unknown) =>
    entry && typeof entry === 'object' && !Array.isArray(entry)
      ? (entry as Record<string, unknown>).file_contents ?? (entry as Record<string, unknown>).file
      : entry;
  if (Array.isArray(fileList)) return fileList.map((entry) => deepConvert(contents(entry), ctx));
  if (typeof fileList === 'object') return [deepConvert(contents(fileList), ctx)];
  return deepConvert(fileList, ctx);
}

const OUTLOOK_CALENDAR_PIECE = '@activepieces/piece-microsoft-outlook-calendar';
const OUTLOOK_GRAPH_BASE = 'https://graph.microsoft.com/v1.0';
const OUTLOOK_CUSTOM_API_TARGET: MapTarget = {
  piece: OUTLOOK_CALENDAR_PIECE,
  name: 'custom_api_call',
  kind: 'action',
};
const OUTLOOK_GRAPH_OUTPUT_ALIAS: ReadonlyMap<string, string> = new Map([
  ['ID', 'id'],
  ['Subject', 'subject'],
  ['Body', 'body'],
  ['Content', 'content'],
  ['ContentType', 'contentType'],
  ['Start', 'start'],
  ['End', 'end'],
  ['DateTime', 'dateTime'],
  ['TimeZone', 'timeZone'],
  ['Location', 'location'],
  ['DisplayName', 'displayName'],
  ['Attendees', 'attendees'],
  ['WebLink', 'webLink'],
  ['ICalUId', 'iCalUId'],
  ['IsAllDay', 'isAllDay'],
  ['IsOnlineMeeting', 'isOnlineMeeting'],
  ['OnlineMeetingUrl', 'onlineMeetingUrl'],
]);
const OUTLOOK_BODY_KEYS = ['Body', 'body', 'BodyContent', 'body_content', 'Description', 'description'] as const;
const OUTLOOK_ATTENDEE_KEYS = [
  'Attendees',
  'attendees',
  'RequiredAttendees',
  'required_attendees',
  'OptionalAttendees',
  'optional_attendees',
] as const;

function hasOutlookFieldValue(value: unknown): boolean {
  if (value === undefined || value === null || value === '=skip') return false;
  if (typeof value === 'string') return value.trim() !== '';
  if (Array.isArray(value)) return value.some((item) => hasOutlookFieldValue(item));
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if ('content' in obj || 'Content' in obj) {
      return hasOutlookFieldValue(obj.content ?? obj.Content);
    }
    return Object.entries(obj).some(([k, v]) => k !== 'contentType' && k !== 'ContentType' && hasOutlookFieldValue(v));
  }
  return true;
}

function outlookCreateEventNeedsCustomApiCall(sourceInput: Record<string, any> | undefined): boolean {
  if (!sourceInput || typeof sourceInput !== 'object') return false;
  for (const key of OUTLOOK_BODY_KEYS) {
    if (hasOutlookFieldValue(sourceInput[key])) return true;
  }
  for (const key of OUTLOOK_ATTENDEE_KEYS) {
    if (hasOutlookFieldValue(sourceInput[key])) return true;
  }
  return false;
}

function firstOutlookValue(obj: Record<string, any>, ...keys: string[]): any {
  for (const key of keys) {
    if (hasOutlookFieldValue(obj[key])) return obj[key];
  }
  return undefined;
}

function splitTopLevelEmails(text: string): string[] {
  const parts: string[] = [];
  let current = '';
  let braceDepth = 0;
  let inFormula = false;
  for (let i = 0; i < text.length; i++) {
    if (!inFormula && text.startsWith('ap-formula-v1::', i)) {
      inFormula = true;
      current += 'ap-formula-v1::';
      i += 'ap-formula-v1::'.length - 1;
      continue;
    }
    if (inFormula && text.startsWith('::ap-formula-v1', i)) {
      inFormula = false;
      current += '::ap-formula-v1';
      i += '::ap-formula-v1'.length - 1;
      continue;
    }
    if (!inFormula && text[i] === '{' && text[i + 1] === '{') {
      braceDepth++;
      current += '{{';
      i++;
      continue;
    }
    if (!inFormula && braceDepth > 0 && text[i] === '}' && text[i + 1] === '}') {
      braceDepth--;
      current += '}}';
      i++;
      continue;
    }
    if (!inFormula && braceDepth === 0 && (text[i] === ';' || text[i] === ',')) {
      const trimmed = current.trim();
      if (trimmed) parts.push(trimmed);
      current = '';
      continue;
    }
    current += text[i];
  }
  const trimmed = current.trim();
  if (trimmed) parts.push(trimmed);
  return parts;
}

function normalizeOutlookAttendeeType(rawType: unknown, defaultType: string, ctx: Ctx): any {
  if (!hasOutlookFieldValue(rawType)) return defaultType;
  if (typeof rawType === 'string' && !rawType.includes('_dp(') && !rawType.trim().startsWith('=')) {
    const lower = rawType.trim().toLowerCase();
    if (lower === 'required' || lower === 'optional' || lower === 'resource') return lower;
  }
  return deepConvert(rawType, ctx);
}

function normalizeOutlookAttendees(raw: unknown, defaultType: 'required' | 'optional', ctx: Ctx): Array<Record<string, any>> {
  if (!hasOutlookFieldValue(raw)) return [];
  if (Array.isArray(raw)) {
    return raw.flatMap((item) => normalizeOutlookAttendees(item, defaultType, ctx));
  }
  if (typeof raw === 'string') {
    const converted = deepConvert(raw, ctx);
    if (raw.trim().startsWith('=') || typeof converted !== 'string') {
      return [{ emailAddress: { address: converted }, type: defaultType }];
    }
    return splitTopLevelEmails(converted).map((address) => ({
      emailAddress: { address },
      type: defaultType,
    }));
  }
  if (typeof raw === 'object' && raw !== null) {
    const entry = raw as Record<string, any>;
    const emailObj = entry.emailAddress ?? entry.EmailAddress ?? entry.email_address;
    const address =
      emailObj && typeof emailObj === 'object' && !Array.isArray(emailObj)
        ? firstOutlookValue(emailObj, 'address', 'Address', 'email', 'Email')
        : firstOutlookValue(entry, 'address', 'Address', 'email', 'Email', 'EmailAddress', 'emailAddress', 'email_address');
    const name =
      emailObj && typeof emailObj === 'object' && !Array.isArray(emailObj)
        ? firstOutlookValue(emailObj, 'name', 'Name')
        : firstOutlookValue(entry, 'name', 'Name');
    const type = normalizeOutlookAttendeeType(entry.type ?? entry.Type, defaultType, ctx);
    if (address !== undefined) {
      const emailAddress: Record<string, any> = { address: deepConvert(address, ctx) };
      if (name !== undefined) emailAddress.name = deepConvert(name, ctx);
      return [{ emailAddress, type }];
    }
  }
  return [];
}

function buildOutlookDateTime(
  rawDate: unknown,
  rawZone: unknown,
  fallbackZone: unknown,
  ctx: Ctx,
): Record<string, any> | undefined {
  if (!hasOutlookFieldValue(rawDate)) return undefined;
  if (typeof rawDate === 'object' && rawDate !== null && !Array.isArray(rawDate)) {
    const obj = rawDate as Record<string, any>;
    const dt = firstOutlookValue(obj, 'dateTime', 'DateTime', 'date_time', 'start', 'end');
    if (dt === undefined) return undefined;
    const tz = firstOutlookValue(obj, 'timeZone', 'TimeZone', 'time_zone') ?? rawZone ?? fallbackZone;
    return {
      dateTime: deepConvert(dt, ctx),
      timeZone: tz !== undefined ? deepConvert(tz, ctx) : 'UTC',
    };
  }
  const tz = rawZone ?? fallbackZone;
  return {
    dateTime: deepConvert(rawDate, ctx),
    timeZone: tz !== undefined ? deepConvert(tz, ctx) : 'UTC',
  };
}

function outlookBoolValue(raw: unknown, ctx: Ctx): any {
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'string') {
    const lower = raw.trim().toLowerCase();
    if (lower === 'true') return true;
    if (lower === 'false') return false;
  }
  return deepConvert(raw, ctx);
}

function buildOutlookCalendarCustomApiInput(
  kind: 'create' | 'update',
  sourceInput: Record<string, any>,
  ctx: Ctx,
): Record<string, any> {
  const event: Record<string, any> = {};

  const subject = firstOutlookValue(sourceInput, 'Subject', 'subject', 'Title', 'title');
  if (subject !== undefined) event.subject = deepConvert(subject, ctx);

  const rawBody = firstOutlookValue(sourceInput, ...OUTLOOK_BODY_KEYS);
  const rawBodyType = firstOutlookValue(sourceInput, 'BodyContentType', 'body_content_type', 'ContentType', 'content_type');
  if (rawBody !== undefined) {
    if (typeof rawBody === 'object' && rawBody !== null && !Array.isArray(rawBody)) {
      const content = firstOutlookValue(rawBody, 'content', 'Content', 'body', 'Body');
      const contentType = firstOutlookValue(rawBody, 'contentType', 'ContentType') ?? rawBodyType;
      if (content !== undefined) {
        event.body = {
          contentType: contentType !== undefined ? deepConvert(contentType, ctx) : 'HTML',
          content: deepConvert(content, ctx),
        };
      }
    } else {
      event.body = {
        contentType: rawBodyType !== undefined ? deepConvert(rawBodyType, ctx) : 'HTML',
        content: deepConvert(rawBody, ctx),
      };
    }
  }

  const startTz = firstOutlookValue(sourceInput, 'StartTimeZone', 'startTimeZone', 'start_time_zone', 'TimeZone', 'timezone', 'time_zone');
  const endTz = firstOutlookValue(sourceInput, 'EndTimeZone', 'endTimeZone', 'end_time_zone');
  const start = buildOutlookDateTime(
    firstOutlookValue(sourceInput, 'Start', 'start', 'start_time', 'StartDateTime', 'startDateTime'),
    startTz,
    undefined,
    ctx,
  );
  if (start) event.start = start;
  const end = buildOutlookDateTime(
    firstOutlookValue(sourceInput, 'End', 'end', 'end_time', 'EndDateTime', 'endDateTime'),
    endTz,
    startTz,
    ctx,
  );
  if (end) event.end = end;

  const rawLocation = firstOutlookValue(sourceInput, 'Location', 'location');
  if (rawLocation !== undefined) {
    if (typeof rawLocation === 'object' && rawLocation !== null && !Array.isArray(rawLocation)) {
      const loc: Record<string, any> = {};
      for (const [k, v] of Object.entries(rawLocation)) {
        if (!hasOutlookFieldValue(v)) continue;
        loc[k === 'DisplayName' ? 'displayName' : k] = deepConvert(v, ctx);
      }
      if (Object.keys(loc).length) event.location = loc;
    } else {
      event.location = { displayName: deepConvert(rawLocation, ctx) };
    }
  }

  const attendees: Array<Record<string, any>> = [
    ...normalizeOutlookAttendees(firstOutlookValue(sourceInput, 'Attendees', 'attendees'), 'required', ctx),
    ...normalizeOutlookAttendees(firstOutlookValue(sourceInput, 'RequiredAttendees', 'required_attendees'), 'required', ctx),
    ...normalizeOutlookAttendees(firstOutlookValue(sourceInput, 'OptionalAttendees', 'optional_attendees'), 'optional', ctx),
  ];
  if (attendees.length) event.attendees = attendees;

  const isAllDay = firstOutlookValue(sourceInput, 'IsAllDay', 'isAllDay', 'is_all_day');
  if (isAllDay !== undefined) event.isAllDay = outlookBoolValue(isAllDay, ctx);
  const isOnlineMeeting = firstOutlookValue(sourceInput, 'IsOnlineMeeting', 'isOnlineMeeting', 'is_online_meeting');
  if (isOnlineMeeting !== undefined) event.isOnlineMeeting = outlookBoolValue(isOnlineMeeting, ctx);
  const onlineMeetingProvider = firstOutlookValue(sourceInput, 'OnlineMeetingProvider', 'onlineMeetingProvider', 'online_meeting_provider');
  if (onlineMeetingProvider !== undefined) event.onlineMeetingProvider = deepConvert(onlineMeetingProvider, ctx);
  const importance = firstOutlookValue(sourceInput, 'Importance', 'importance');
  if (importance !== undefined) event.importance = deepConvert(importance, ctx);
  const showAs = firstOutlookValue(sourceInput, 'ShowAs', 'showAs', 'show_as');
  if (showAs !== undefined) event.showAs = deepConvert(showAs, ctx);
  const sensitivity = firstOutlookValue(sourceInput, 'Sensitivity', 'sensitivity');
  if (sensitivity !== undefined) event.sensitivity = deepConvert(sensitivity, ctx);
  const categories = firstOutlookValue(sourceInput, 'Categories', 'categories');
  if (categories !== undefined) event.categories = deepConvert(categories, ctx);
  const isReminderOn = firstOutlookValue(sourceInput, 'IsReminderOn', 'isReminderOn', 'is_reminder_on');
  if (isReminderOn !== undefined) event.isReminderOn = outlookBoolValue(isReminderOn, ctx);
  const reminderMinutes = firstOutlookValue(
    sourceInput,
    'ReminderMinutesBeforeStart',
    'reminderMinutesBeforeStart',
    'reminder_minutes_before_start',
  );
  if (reminderMinutes !== undefined) event.reminderMinutesBeforeStart = deepConvert(reminderMinutes, ctx);

  let url: string | undefined;
  if (kind === 'create') {
    const rawCal = firstOutlookValue(sourceInput, 'Calendar', 'calendar', 'calendarId', 'calendar_id', 'CalendarId');
    const calendarId = rawCal !== undefined ? deepConvert(rawCal, ctx) : '';
    url = !blankProp(calendarId)
      ? `${OUTLOOK_GRAPH_BASE}/me/calendars/${calendarId}/events`
      : `${OUTLOOK_GRAPH_BASE}/me/events`;
  } else {
    const rawId = firstOutlookValue(sourceInput, 'ID', 'id', 'event_id', 'EventId', 'EventID', 'eventId');
    const eventId = rawId !== undefined ? deepConvert(rawId, ctx) : '';
    if (!blankProp(eventId)) {
      url = `${OUTLOOK_GRAPH_BASE}/me/events/${eventId}`;
    }
  }

  return {
    method: kind === 'create' ? 'POST' : 'PATCH',
    ...(url ? { url } : {}),
    headers: {},
    queryParams: {},
    body_type: 'json',
    body: event,
  };
}

function isBodyDataEnvelope(value: unknown): value is { data: unknown } {
  return Boolean(
    value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      'data' in value &&
      Object.keys(value as Record<string, unknown>).length === 1,
  );
}

function ensureOutlookCustomApiEnvelope(input: Record<string, any>, ctx: Ctx, freshlyBuilt: boolean): void {
  const types = targetPropTypes(ctx, OUTLOOK_CUSTOM_API_TARGET);
  if (freshlyBuilt) {
    envelopeDynamicProps(input, ctx, OUTLOOK_CUSTOM_API_TARGET);
    if (typeof input.url === 'string') input.url = { url: input.url };
    if (input.body !== undefined && types.get('body') !== 'DYNAMIC') {
      input.body = { data: input.body };
    }
  } else {
    if (typeof input.url === 'string') input.url = { url: input.url };
    if (input.body !== undefined && !isBodyDataEnvelope(input.body)) {
      input.body = { data: input.body };
    }
  }
  if (input.headers === undefined) input.headers = {};
  if (input.queryParams === undefined) input.queryParams = {};
  if (input.body !== undefined) {
    const method = typeof input.method === 'string' ? input.method.toUpperCase() : '';
    if (!BODYLESS_METHODS.has(method) && input.body_type === undefined) {
      input.body_type = looksLikeJson(input.body.data) ? 'json' : 'raw';
    }
  }
}

function fillKnownProps(
  target: MapTarget,
  input: Record<string, any>,
  sourceInput: Record<string, any>,
  ctx: Ctx,
): Record<string, any> {
  if (target.piece === '@activepieces/piece-microsoft-outlook' && target.name === 'send-email') {
    copyProp(input, 'subject', 'Subject');
    copyProp(input, 'body', 'Content');
    if (blankProp(input.recipients) && !blankProp(input.ToRecipients)) {
      const to = input.ToRecipients;
      input.recipients = Array.isArray(to) ? to : [to];
    }
    if (blankProp(input.bodyFormat) && !blankProp(input.ContentType)) {
      const kind = String(input.ContentType).toLowerCase();
      input.bodyFormat = kind.includes('html') ? 'html' : 'text';
    }
  }

  if (target.piece === GOOGLE_SHEETS_PIECE) {
    copyProp(input, 'spreadsheetId', 'spreadsheet', 'spreadsheet_id');
    copyProp(input, 'sheetId', 'sheet', 'sheet_name');
    if (blankProp(input.spreadsheetId) && !blankProp(sourceInput.spreadsheet_id)) input.spreadsheetId = sourceInput.spreadsheet_id;
    if (blankProp(input.sheetId) && !blankProp(sourceInput.sheet_name)) input.sheetId = sourceInput.sheet_name;
    if (
      typeof input.spreadsheetId === 'string' &&
      input.spreadsheetId.includes('/') &&
      !input.spreadsheetId.includes('{{')
    ) {
      const parts = input.spreadsheetId.split('/').filter(Boolean);
      if (parts.length >= 2) {
        input.spreadsheetId = parts[parts.length - 1];
        input.includeTeamDrives = true;
      }
    }
    if (typeof input.includeTeamDrives === 'string') {
      const drive = input.includeTeamDrives.trim().toLowerCase();
      if (!drive || drive === 'my_drive' || drive === 'false') {
        input.includeTeamDrives = false;
      } else if (!drive.includes('{{')) {
        input.includeTeamDrives = true;
      }
    }
    copyProp(input, 'values', 'data', 'rows');
    if (blankProp(input.values)) {
      const columns = sheetHeaderValues(input.columns ?? sourceInput.columns);
      if (columns) input.values = columns;
    }
    if (target.name === 'google-sheets-insert-multiple-rows') {
      if (blankProp(input.input_type)) input.input_type = 'column_names';
      if (blankProp(input.headerRow)) input.headerRow = 1;
    }
    if (
      (target.name === 'insert_row' || target.name === 'update_row' || target.name === 'get-many-rows') &&
      blankProp(input.first_row_headers)
    ) {
      input.first_row_headers = !(target.name === 'insert_row' && sheetsTopLeftCols(sourceInput));
    }
  }

  if (target.piece === '@activepieces/piece-date-helper' && target.name === 'get_current_date') {
    if (blankProp(input.timeZone)) input.timeZone = 'America/Sao_Paulo';
    if (blankProp(input.timeFormat)) input.timeFormat = 'yyyy-MM-dd HH:mm:ss';
  }

  if (target.piece === '@activepieces/piece-google-calendar' && target.name === 'google_calendar_get_events') {
    const raw = sourceInput.calendar_name;
    if (blankProp(input.calendar_id) && typeof raw === 'string' && raw.trim() && !/\s/.test(raw)) {
      input.calendar_id = deepConvert(raw, ctx);
    }
  }

  if (target.piece === '@activepieces/piece-snowflake' && target.name === 'insert-row') {
    const table = typeof sourceInput.table === 'string' ? sourceInput.table.trim() : '';
    const parts = table.split('.');
    if (parts.length === 3 && parts.every((part) => part.length > 0 && !/\s/.test(part))) {
      if (blankProp(input.database)) input.database = parts[0];
      if (blankProp(input.schema)) input.schema = parts[1];
      if (blankProp(input.table)) input.table = parts[2];
    }
  }

  if (target.piece === '@activepieces/piece-google-calendar' && target.name === 'create_google_calendar_event') {
    copySource(input, sourceInput, ctx, 'calendar_id', 'id', 'calendar_name');
    copyProp(input, 'title', 'summary');
    copySource(input, sourceInput, ctx, 'title', 'summary');
    copyProp(input, 'start_date_time', 'start');
    copySource(input, sourceInput, ctx, 'start_date_time', 'start');
    copyProp(input, 'send_notifications', 'sendNotifications');
    copySource(input, sourceInput, ctx, 'send_notifications', 'sendNotifications');
    delete input.sendNotifications;
    delete input.id;
    delete input.start;
    delete input.end_duration;
    delete input.time_zone;
    delete input.summary;
  }
  if (target.piece === '@activepieces/piece-google-calendar' && target.name === 'new_or_updated_event') {
    copyProp(input, 'calendar_id', 'id');
    if (blankProp(input.expandRecurringEvent)) input.expandRecurringEvent = false;
  }

  if (target.piece === '@activepieces/piece-google-drive' && target.name === 'update_permissions') {
    if (blankProp(input.send_invitation_email)) input.send_invitation_email = false;
  }

  if (target.piece === '@activepieces/piece-google-drive' && target.name === 'search-folder') {
    const kind = String(sourceInput.kind ?? input.kind ?? '').toLowerCase();
    copySource(input, sourceInput, ctx, 'parentFolder', 'folderId');
    if (!blankProp(input.parentFolder)) delete input.folderId;
    // Workato Name is a partial name match. Only this known source field
    // supplies the search selectors; a raw Query is not a name string.
    if (!blankProp(sourceInput.name) && blankProp(sourceInput.query)) {
      copySource(input, sourceInput, ctx, 'query', 'name');
      if (!blankProp(input.query)) {
        if (blankProp(input.queryTerm)) input.queryTerm = 'name';
        if (blankProp(input.operator)) input.operator = 'contains';
        delete input.name;
      }
    }
    if (blankProp(input.type) && (kind === 'folders' || kind === 'folder')) input.type = 'folder';
    if (blankProp(input.type) && (kind === 'files' || kind === 'file')) input.type = 'file';
    delete input.kind;
  }

  if (target.piece === '@activepieces/piece-microsoft-sharepoint' && target.name === 'microsoft_sharepoint_upload_file') {
    if (typeof input.parentFolder === 'string' && input.parentFolder.includes('%')) {
      try {
        input.parentFolder = decodeURIComponent(input.parentFolder);
      } catch {
        /* caminho ja esta legivel */
      }
    }
  }

  if (target.piece === '@activepieces/piece-google-drive' && target.name === 'upload_gdrive_file') {
    copyProp(input, 'fileName', 'name');
    copyProp(input, 'file', 'fileContent');
    if (blankProp(input.parentFolder) && !blankProp(input.parents)) {
      const parents = input.parents;
      if (Array.isArray(parents) && parents.length === 1) input.parentFolder = parents[0];
      else if (!Array.isArray(parents)) input.parentFolder = parents;
    }
  }

  if (target.piece === '@activepieces/piece-google-docs' && target.name === 'append_text') {
    copyProp(input, 'documentId', 'document_id');
    if (blankProp(input.text) && blankProp(input.requests) && !blankProp(sourceInput.requests)) {
      input.requests = sourceInput.requests;
    }
  }

  if (target.piece === OUTLOOK_CALENDAR_PIECE && target.name === 'create_event') {
    if (outlookCreateEventNeedsCustomApiCall(sourceInput)) {
      return buildOutlookCalendarCustomApiInput('create', sourceInput, ctx);
    }
    if (blankProp(input.timezone)) {
      const zone = sourceInput.StartTimeZone ?? sourceInput.startTimeZone ?? input.StartTimeZone;
      if (!blankProp(zone)) input.timezone = zone;
    }
  }

  if (
    target.piece === OUTLOOK_CALENDAR_PIECE &&
    target.name === 'custom_api_call' &&
    blankProp(sourceInput.url) &&
    blankProp(sourceInput.method)
  ) {
    return buildOutlookCalendarCustomApiInput('update', sourceInput, ctx);
  }

  if (target.piece === PIPEFY_PIECE && target.name === 'cardExpired') {
    copyProp(input, 'organizationId', 'organization_id');
    copyProp(input, 'pipeId', 'pipe_id');
    if (blankProp(input.phaseId) && !blankProp(input.on_phase_ids)) {
      const phases = input.on_phase_ids;
      if (Array.isArray(phases) && phases.length === 1) input.phaseId = phases[0];
      else if (typeof phases === 'string' && !phases.includes(',')) input.phaseId = phases;
    }
  }

  if (target.piece === PIPEFY_PIECE && target.name === 'cardLate') {
    copyProp(input, 'organizationId', 'organization_id');
    if (!blankProp(input.organizationId)) delete input.organization_id;
    copyProp(input, 'pipeId', 'pipe_id');
    if (!blankProp(input.pipeId)) delete input.pipe_id;
    if (blankProp(input.phaseId)) {
      const phases = input.on_phase_ids ?? sourceInput.on_phase_ids;
      if (Array.isArray(phases)) input.phaseId = phases.map((item) => String(item).trim()).filter(Boolean);
      else if (!blankProp(phases)) input.phaseId = String(phases).split(',').map((item) => item.trim()).filter(Boolean);
    }
    delete input.on_phase_ids;
    delete input.filter;
  }

  if (target.piece === '@activepieces/piece-pipedrive' && target.name === 'custom_api_call') {
    if (blankProp(input.url) && !blankProp(sourceInput.object)) {
      const obj = String(sourceInput.object).trim().replace(/^\/+/, '');
      const id = !blankProp(sourceInput.id) && sourceInput.id !== '=skip' ? deepConvert(sourceInput.id, ctx) : null;
      input.url = { url: id ? `/${obj}/${id}` : `/${obj}` };
      if (blankProp(input.method)) input.method = 'GET';
      if (input.headers === undefined) input.headers = {};
      if (input.queryParams === undefined) {
        const qp: Record<string, any> = {};
        if (!id && !blankProp(sourceInput.status) && sourceInput.status !== '=skip') qp.status = deepConvert(sourceInput.status, ctx);
        if (!id && !blankProp(sourceInput.limit) && sourceInput.limit !== '=skip') qp.limit = deepConvert(sourceInput.limit, ctx);
        input.queryParams = qp;
      }
      delete input.object;
      delete input.id;
      delete input.status;
      delete input.limit;
    }
    const rawUrl = typeof input.url === 'string' ? input.url : typeof input.url?.url === 'string' ? input.url.url : '';
    if (rawUrl) {
      let cleanUrl = rawUrl.trim();
      // Remove api_token literal da query: a conexão OAuth do Pipedrive já envia Authorization Bearer.
      cleanUrl = cleanUrl
        .replace(/([?&])api_token=[^&#{}]*/gi, '$1')
        .replace(/\?&/, '?')
        .replace(/[?&]$/, '');
      if (cleanUrl && !/^https?:\/\//i.test(cleanUrl) && !cleanUrl.startsWith('/') && !cleanUrl.startsWith('{{')) {
        cleanUrl = `/${cleanUrl}`;
      }
      input.url = { url: cleanUrl };
    }
    const method = typeof input.method === 'string' ? input.method.toUpperCase() : '';
    if (BODYLESS_METHODS.has(method) && input.body !== undefined) {
      const payload = isBodyDataEnvelope(input.body) ? input.body.data : input.body;
      if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
        const qp: Record<string, any> =
          input.queryParams && typeof input.queryParams === 'object' && !Array.isArray(input.queryParams)
            ? { ...input.queryParams }
            : {};
        for (const [k, v] of Object.entries(payload as Record<string, unknown>)) {
          if (v !== undefined && v !== '' && !(k in qp)) qp[k] = v;
        }
        input.queryParams = qp;
      }
      delete input.body;
      delete input.body_type;
    } else if (input.body !== undefined) {
      const reqType = String(sourceInput.request_type ?? '').trim().toLowerCase();
      if (reqType === 'multipart') {
        const payload = isBodyDataEnvelope(input.body) ? input.body.data : input.body;
        if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
          const flat: Record<string, any> = {};
          for (const [k, v] of Object.entries(payload as Record<string, any>)) {
            if (v && typeof v === 'object' && !Array.isArray(v) && 'value' in v) flat[k] = v.value;
            else flat[k] = v;
          }
          input.body = { data: flat };
        }
        input.body_type = 'form_data';
      } else {
        if (!isBodyDataEnvelope(input.body)) input.body = { data: input.body };
        if (blankProp(input.body_type)) input.body_type = looksLikeJson(input.body.data) ? 'json' : 'raw';
      }
    }
  }

  if (target.piece === PIPEFY_PIECE && target.name === 'cardDone') {
    copyProp(input, 'organizationId', 'organization_id');
    if (!blankProp(input.organizationId)) delete input.organization_id;
    copyProp(input, 'pipeId', 'pipe_id');
    if (!blankProp(input.pipeId)) delete input.pipe_id;
    if (blankProp(input.phaseId)) {
      const phases = input.on_phase_ids ?? input.filter ?? sourceInput.on_phase_ids ?? sourceInput.filter;
      if (Array.isArray(phases)) input.phaseId = phases;
      else if (!blankProp(phases)) input.phaseId = String(phases).split(',').map((item) => item.trim()).filter(Boolean);
      delete input.on_phase_ids;
      delete input.filter;
    }
  }

  if (target.piece === PIPEFY_PIECE && target.name === 'updateCard') {
    copyProp(input, 'cardId', 'node_ID', 'Node_Id', 'card_id');
    copyProp(input, 'phaseFields', 'Fields_to_update');
    copyProp(input, 'organizationId', 'organization_id');
    copyProp(input, 'pipeId', 'pipe_id');
    copyProp(input, 'phaseId', 'phase_id');
    const copyFromSource = (dest: string, ...keys: string[]) => {
      if (!blankProp(input[dest])) return;
      for (const key of keys) {
        const value = sourceInput[key];
        if (!blankProp(value) && value !== '=skip') {
          input[dest] = deepConvert(value, ctx);
          return;
        }
      }
    };
    copyFromSource('cardId', 'card_id', 'node_ID', 'Node_Id', 'node_id');
    copyFromSource('organizationId', 'organization_id');
    copyFromSource('pipeId', 'pipe_id');
    copyFromSource('phaseId', 'phase_id');
    if (phaseFieldsBlank(input.phaseFields)) {
      const fieldId = input.field_id ?? sourceInput.field_id;
      const value = input.new_value !== undefined ? input.new_value : sourceInput.new_value;
      if (!blankProp(fieldId) && value !== undefined && value !== '') {
        input.phaseFields = { [String(fieldId)]: value };
        delete input.field_id;
        delete input.new_value;
      }
    }
    if (phaseFieldsBlank(input.phaseFields)) {
      const meta = new Set([
        'organization_id', 'pipe_id', 'phase_id', 'card_id', 'id',
        'node_ID', 'Node_Id', 'node_id', 'field_id', 'new_value',
        'Fields_to_update', 'fields_to_update',
      ]);
      const fields: Record<string, any> = {};
      for (const [key, value] of Object.entries(sourceInput)) {
        if (meta.has(key) || blankProp(value) || value === '=skip') continue;
        if (typeof value === 'string' && /^=\s*(?:\(\s*\)|null|clear)?\s*$/i.test(value.trim())) continue;
        if (
          (key === 'phaseFields' || key === 'startFormFields' || key === 'start_form_fields') &&
          value &&
          typeof value === 'object' &&
          !Array.isArray(value)
        ) {
          for (const [field, fieldValue] of Object.entries(value as Record<string, unknown>)) {
            fields[field] = deepConvert(fieldValue, ctx);
          }
          continue;
        }
        fields[key] = deepConvert(value, ctx);
      }
      if (Object.keys(fields).length) input.phaseFields = fields;
    }
    if (input.phaseFields && typeof input.phaseFields === 'object' && !Array.isArray(input.phaseFields)) {
      const packed = input.phaseFields as Record<string, any>;
      const keys = Object.keys(packed);
      if (!blankProp(packed.field_id) && packed.new_value !== undefined && keys.every((key) => key === 'field_id' || key === 'new_value')) {
        input.phaseFields = { [String(packed.field_id)]: packed.new_value };
      }
    }
    // Workato manda [{fieldId, value}] em Fields_to_update. A piece espera { slug: valor }.
    if (Array.isArray(input.phaseFields)) {
      const fields: Record<string, any> = {};
      for (const item of input.phaseFields) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const id = item.fieldId ?? item.field_id;
        if (id == null || id === '') continue;
        fields[String(id)] = item.value;
      }
      if (Object.keys(fields).length) input.phaseFields = fields;
    }
  }

  if (target.piece === '@activepieces/piece-azure-ad' && target.name === 'get_user_by_id') {
    copyProp(input, 'userId', 'id');
    if (!blankProp(input.userId)) delete input.id;
  }

  if (target.piece === '@activepieces/piece-tableau' && target.name === 'download_view') {
    copyProp(input, 'viewId', 'view_id');
    if (!blankProp(input.viewId)) delete input.view_id;
    // Format: csv | image (Image PNG) | pdf | excel. view_type "image" é o value do dropdown.
    if (blankProp(input.format)) {
      const viewType = String(input.view_type ?? sourceInput.view_type ?? '').trim().toLowerCase();
      if (viewType === 'csv' || viewType === 'image' || viewType === 'pdf' || viewType === 'excel') {
        input.format = viewType;
      }
    }
    delete input.view_type;
  }

  if (target.piece === PIPEFY_PIECE && (target.name === 'updateRecord' || target.name === 'getRecordById')) {
    copyProp(input, 'recordId', 'Record_id', 'record_id', 'table_record_id', 'card_id');
    if (!blankProp(input.recordId)) {
      delete input.Record_id;
      delete input.record_id;
      delete input.table_record_id;
      delete input.card_id;
    }
    const fields = input.startFormFields;
    if (
      blankProp(input.recordId) &&
      fields &&
      typeof fields === 'object' &&
      !Array.isArray(fields) &&
      !blankProp(fields.card_id)
    ) {
      input.recordId = fields.card_id;
      delete fields.card_id;
    }
  }

  if (target.piece === '@activepieces/piece-airtable' && target.name === 'airtable_create_record') {
    const fields: Record<string, any> =
      input.fields && typeof input.fields === 'object' && !Array.isArray(input.fields)
        ? { ...input.fields }
        : {};
    for (const [key, value] of Object.entries(sourceInput)) {
      if (!/^fld[A-Za-z0-9]{14}$/.test(key) || value === undefined || value === '=skip') continue;
      fields[key] = deepConvert(value, ctx);
      delete input[key];
    }
    if (Object.keys(fields).length) input.fields = fields;
  }

  if (target.piece === PIPEFY_PIECE && target.name === 'createCard') {
    if (Array.isArray(input.startFormFields)) {
      const fields = fieldRowsToObject(input.startFormFields);
      if (fields) input.startFormFields = fields;
    }
  }

  if (target.piece === PIPEFY_PIECE && target.name === 'createRecord') {
    copyProp(input, 'organizationId', 'organization_id');
    if (!blankProp(input.organizationId)) delete input.organization_id;
    copyProp(input, 'pipeId', 'pipe_id', 'Table_ID', 'table_id');
    if (!blankProp(input.pipeId)) {
      delete input.pipe_id;
      delete input.Table_ID;
      delete input.table_id;
    }
    copyProp(input, 'startFormFields', 'Start_form_fields', 'start_form_fields');
    if (!blankProp(input.startFormFields)) {
      delete input.Start_form_fields;
      delete input.start_form_fields;
    }
    liftCreateRecordFields(input);
  }

  if (target.piece === PIPEFY_PIECE && target.name === 'inviteUserToPipe') {
    copyProp(input, 'organizationId', 'organization_id');
    if (!blankProp(input.organizationId)) delete input.organization_id;
    copyProp(input, 'usersAndRoles', 'emails');
    if (!blankProp(input.usersAndRoles)) delete input.emails;
  }

  if (target.name === 'zipFiles') {
    const batch = zipListBatch(sourceInput.file_list);
    const urlRow = batch?.rows.find((row) => row.key === 'file_contents') ?? batch?.rows.find((row) => row.key !== 'file_name');
    if (batch && urlRow) {
      const codeName = nextName(ctx, 'zip_files');
      const source = resolveFormulas(deepConvert(batch.source, ctx), ctx, codeName);
      const mapped = codeStep(codeName, 'Arquivos do zip', { source }, zipBatchCode(urlRow.path), !hasTodoMarker({ source }));
      ctx.pendingCode.push(mapped);
      input.files = { file: `{{${codeName}['urls']}}` };
    } else {
      const raw = blankProp(input.files) ? sourceInput.file_list : undefined;
      const urls = raw === undefined ? input.files : zipFileUrls(raw, ctx);
      if (!blankProp(urls)) {
        const isFileObject = urls && typeof urls === 'object' && !Array.isArray(urls) && 'file' in (urls as object);
        input.files = isFileObject ? urls : { file: urls };
      }
    }
    delete input.file_list;
    if (blankProp(input.usePassword)) input.usePassword = false;
    if (blankProp(input.passwordOptions)) input.passwordOptions = {};
    // compress_file da Workato nao traz nome de saida; zipFiles exige outputFileName.
    if (blankProp(input.outputFileName)) input.outputFileName = 'archive.zip';
    for (const key of Object.keys(input)) {
      if (!ZIP_FILES_PROPS.has(key)) delete input[key];
    }
  }

  fillTablesProps(target, input);

  if (target.piece === PIPEFY_PIECE && target.name === 'getRecordsByFilter') {
    // organization_id e table_id no proprio passo viram as props da piece.
    // Organizacao so no gatilho, e qual string vai em `order`, ficam em aberto.
    copyProp(input, 'organizationId', 'organization_id');
    if (!blankProp(input.organizationId)) delete input.organization_id;
    copyProp(input, 'databaseId', 'table_id');
    if (!blankProp(input.databaseId)) delete input.table_id;
    delete input.order_direction;
    if (blankProp(input.includeDone) && !blankProp(input.include_done)) {
      const flag = asEnableFlag(input.include_done);
      if (typeof flag === 'boolean') {
        input.includeDone = flag;
        delete input.include_done;
      }
    }
  }

  if (target.piece === '@activepieces/piece-quickbooks' && (target.name === 'find_customer' || target.name === 'find_vendor')) {
    copySource(input, sourceInput, ctx, 'search_term', 'DisplayName', 'CompanyName', 'Id');
  }
  if (target.piece === '@activepieces/piece-quickbooks' && target.name === 'create_expense') {
    copySource(input, sourceInput, ctx, 'lineItems', 'AccountLine');
    copySource(input, sourceInput, ctx, 'paymentType', 'PaymentMethodRef');
  }
  if (target.piece === '@activepieces/piece-slack' && target.name === 'invite-user-to-channel') {
    copySource(input, sourceInput, ctx, 'userId', 'user');
  }
  if (target.piece === '@activepieces/piece-zendesk' && target.name === 'find-tickets') {
    copySource(input, sourceInput, ctx, 'ticket_id', 'id');
    if (blankProp(input.search_type) && !blankProp(input.ticket_id)) input.search_type = 'ticket_id';
  }
  if (target.piece === '@activepieces/piece-zendesk' && target.name === 'update-ticket') {
    copySource(input, sourceInput, ctx, 'ticket_id', 'id');
    copySource(input, sourceInput, ctx, 'comment_body', 'comment');
  }
  if (target.piece === '@activepieces/piece-service-now' && target.name === 'update_record') {
    copySource(input, sourceInput, ctx, 'table', 'table');
    copySource(input, sourceInput, ctx, 'record', 'sys_id');
    copySource(input, sourceInput, ctx, 'fields', 'row');
  }
  if (target.piece === '@activepieces/piece-salesforce' && target.name === 'find_record' && blankProp(input.search_value)) {
    const reserved = new Set(['sobject_name', 'limit', 'field_list', 'object', 'field', 'search_value']);
    const extras = Object.entries(sourceInput).filter(
      ([key, value]) => !reserved.has(key) && !blankProp(value) && value !== '=skip',
    );
    if (extras.length === 1) {
      const [key, value] = extras[0]!;
      input.field = key;
      input.search_value = deepConvert(value, ctx);
    }
  }
  if (target.piece === '@activepieces/piece-salesforce' && target.name === 'add_file_to_record') {
    copySource(input, sourceInput, ctx, 'file_name', 'filename', 'title');
    copySource(input, sourceInput, ctx, 'file', 'body');
  }
  if (target.piece === '@activepieces/piece-jira-cloud' && target.name === 'create_issue') {
    const raw = sourceInput.project_issuetype;
    if (typeof raw === 'string' && raw.includes('--') && !raw.includes('#{')) {
      const [project, type] = raw.split('--');
      if (blankProp(input.projectId) && project) input.projectId = project;
      if (blankProp(input.issueTypeId) && type) input.issueTypeId = type;
    }
    if (blankProp(input.issueFields)) {
      const fields: Record<string, any> = {};
      for (const [key, value] of Object.entries(sourceInput)) {
        if (key === 'project_issuetype' || blankProp(value) || value === '=skip') continue;
        fields[key] = deepConvert(value, ctx);
      }
      if (Object.keys(fields).length) input.issueFields = fields;
    }
  }
  if (target.piece === '@activepieces/piece-google-drive' && target.name === 'save_file_as_pdf') {
    copySource(input, sourceInput, ctx, 'documentId', 'fileId', 'file_id');
  }
  if (target.piece === TEAMS_PIECE && target.name === 'microsoft_teams_find_team_member') {
    input.searchBy = 'email';
    delete input.principal_name;
    copySource(input, sourceInput, ctx, 'searchValue', 'principal_name', 'email', 'user_principal_name', 'userPrincipalName');
    copySource(input, sourceInput, ctx, 'teamId', 'team_id', 'teamId');
    if (blankProp(input.teamId)) {
      pushReviewNote(
        ctx,
        'PROP',
        'Falta o teamId do Teams. O campo ficou vazio. Não inventar valor.',
        '',
        'find_team_member',
      );
    }
  }
  if (target.piece === '@activepieces/piece-microsoft-teams' && target.name === 'microsoft_teams_send_channel_message') {
    copySource(input, sourceInput, ctx, 'channelId', 'channel');
    copySource(input, sourceInput, ctx, 'content', 'blocks');
  }
  if (target.piece === '@activepieces/piece-microsoft-teams' && target.name === 'microsoft_teams_reply_to_channel_message') {
    copySource(input, sourceInput, ctx, 'channelId', 'channel');
    copySource(input, sourceInput, ctx, 'messageId', 'first_message');
    copySource(input, sourceInput, ctx, 'content', 'blocks');
  }
  if (target.piece === PIPEFY_PIECE && target.name === 'updateListField') {
    copySource(input, sourceInput, ctx, 'nodeId', 'Node_Id', 'node_id');
    copySource(input, sourceInput, ctx, 'fieldId', 'Field_ID', 'field_id');
    copySource(input, sourceInput, ctx, 'fieldValue', 'Value', 'value');
    copySource(input, sourceInput, ctx, 'operation', 'Operation');
  }
  if (target.piece === PIPEFY_PIECE && target.name === 'moveCard') {
    copySource(input, sourceInput, ctx, 'cardId', 'card_id');
    copySource(input, sourceInput, ctx, 'phaseId', 'phase_id');
    copySource(input, sourceInput, ctx, 'pipeId', 'pipe_id');
    copySource(input, sourceInput, ctx, 'organizationId', 'organization_id');
  }
  if (target.piece === PIPEFY_PIECE && target.name === 'getCardsByPhase') {
    copySource(input, sourceInput, ctx, 'phaseId', 'phase_id');
    copySource(input, sourceInput, ctx, 'pipeId', 'pipe_id');
    copySource(input, sourceInput, ctx, 'organizationId', 'organization_id');
    if (!blankProp(input.phaseId)) delete input.phase_id;
    if (!blankProp(input.pipeId)) delete input.pipe_id;
    if (!blankProp(input.organizationId)) delete input.organization_id;
    if (blankProp(input.organizationId) && ctx.pipefyDefaults.orgId) {
      input.organizationId = ctx.pipefyDefaults.orgId;
    }
    if (blankProp(input.pipeId)) {
      const phaseKey = input.phaseId != null ? String(input.phaseId).trim() : '';
      const fromPhase = phaseKey ? ctx.pipefyDefaults.phaseToPipe.get(phaseKey) : undefined;
      if (fromPhase) input.pipeId = fromPhase;
      else if (ctx.pipefyDefaults.pipeId) input.pipeId = ctx.pipefyDefaults.pipeId;
    }
  }
  if (
    target.piece === PIPEFY_PIECE &&
    (target.name === 'cardFieldUpdated' || target.name === 'recordFieldUpdated') &&
    blankProp(input.organizationId) &&
    ctx.pipefyDefaults.orgId
  ) {
    input.organizationId = ctx.pipefyDefaults.orgId;
  }
  if (target.piece === PIPEFY_PIECE && target.name === 'deleteCard') {
    copySource(input, sourceInput, ctx, 'cardId', 'Card_ID', 'card_id');
    if (!blankProp(input.cardId)) {
      delete input.Card_ID;
      delete input.card_id;
    }
  }
  if (target.piece === '@activepieces/piece-microsoft-sharepoint' && target.name === 'microsoft_sharepoint_upload_file') {
    copySource(input, sourceInput, ctx, 'fileName', 'file_name');
    copySource(input, sourceInput, ctx, 'file', 'content');
    copySource(input, sourceInput, ctx, 'parentFolder', 'serverRelativeUrl');
  }

  if (target.piece === PIPEFY_PIECE && (target.name === 'cardFieldUpdated' || target.name === 'recordFieldUpdated')) {
    if (!blankProp(input.fieldIds)) {
      const ids = webhookFieldIds(input.fieldIds);
      if (ids === undefined) delete input.fieldIds;
      else input.fieldIds = ids;
    }
  }

  return input;
}

const TABLES_PIECE = '@activepieces/piece-tables';

/** `FROM {{lista}}` do Smart List. O id da tabela fica nessa referência, não no SQL inteiro. */
function tableRefFromSql(sql: unknown): string | undefined {
  if (typeof sql !== 'string') return undefined;
  const match = sql.match(/\bFROM\s+(\{\{[\s\S]+?\}\}|[^\s,;]+)/i);
  const ref = match?.[1]?.trim();
  return ref || undefined;
}

/**
 * Props da piece Tables. `parameters` de get_entry é filtro por coluna:
 * não vira `record_id`.
 */
function fillTablesProps(target: MapTarget, input: Record<string, any>): void {
  if (target.piece !== TABLES_PIECE) return;

  if (blankProp(input.table_id)) {
    copyProp(input, 'table_id', 'lookup_table_id', 'list_name');
  }
  if (target.name === 'tables-find-records' && blankProp(input.table_id)) {
    const ref = tableRefFromSql(input.sql);
    if (ref) input.table_id = ref;
  }

  if (target.name === 'tables-create-records' && blankProp(input.values)) {
    copyProp(input, 'values', 'parameters', 'list_source');
  }
  if (target.name === 'tables-update-record' && blankProp(input.values)) {
    copyProp(input, 'values', 'parameters');
  }

  if (
    (target.name === 'tables-get-record' || target.name === 'tables-update-record') &&
    blankProp(input.record_id)
  ) {
    copyProp(input, 'record_id', 'id');
  }
}

/** `[{field_id, field_value}]` da Workato vira `{ slug: valor }` da piece. */
function fieldRowsToObject(value: unknown): Record<string, any> | null {
  if (!Array.isArray(value) || !value.length) return null;
  const fields: Record<string, any> = {};
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const row = item as Record<string, any>;
    const id = row.field_id ?? row.fieldId ?? row.id;
    if (blankProp(id)) return null;
    fields[String(id)] = row.field_value !== undefined ? row.field_value : row.value;
  }
  return fields;
}

/**
 * `Table_ID` e `Start_form_fields` às vezes caem juntos em `startFormFields`
 * porque não são props da piece. `Table_ID` é o pipe. A organização, se não veio, fica vazia.
 */
function liftCreateRecordFields(input: Record<string, any>): void {
  if (Array.isArray(input.startFormFields)) {
    const fields = fieldRowsToObject(input.startFormFields);
    if (fields) input.startFormFields = fields;
    return;
  }
  const bag = input.startFormFields;
  if (!bag || typeof bag !== 'object') return;
  if (blankProp(input.pipeId) && !blankProp(bag.Table_ID ?? bag.table_id ?? bag.pipe_id)) {
    input.pipeId = bag.Table_ID ?? bag.table_id ?? bag.pipe_id;
    delete bag.Table_ID;
    delete bag.table_id;
    delete bag.pipe_id;
  }
  const rows = bag.Start_form_fields ?? bag.start_form_fields;
  if (rows == null) return;
  const fields = fieldRowsToObject(rows);
  input.startFormFields = fields ?? rows;
}

/** `update_document` manda `requests` de batchUpdate, não um texto para append. */
function googleDocsBatchUpdate(target: MapTarget, input: Record<string, any>): Record<string, any> | null {
  if (target.piece !== '@activepieces/piece-google-docs' || target.name !== 'append_text') return null;
  if (!blankProp(input.text) || blankProp(input.requests) || blankProp(input.documentId)) return null;
  return {
    method: 'POST',
    url: `https://docs.googleapis.com/v1/documents/${input.documentId}:batchUpdate`,
    headers: {},
    queryParams: {},
    body_type: 'json',
    body: { requests: input.requests },
  };
}

function fillSheetsInsertRow(
  target: MapTarget,
  input: Record<string, any>,
  sourceInput: Record<string, any>,
): Record<string, any> {
  if (target.piece !== GOOGLE_SHEETS_PIECE || target.name !== 'insert_row') return input;
  if (input.first_row_headers !== undefined) return input;
  if (sheetsTopLeftCols(sourceInput)) input.first_row_headers = false;
  return input;
}

/**
 * `google-sheets-insert-multiple-rows` lê `values.values` em runtime.
 * Quando a Workato manda `rows` com `____source` ou `current_item`, gera um passo Code
 * anterior que monta o array de objetos (`input_type: 'json'`, `values: { values: "{{code['rows']}}" }`).
 * Sem lista, envelopa o objeto de linha única em `values: { values: [...] }`.
 */
function fillSheetsBulkRows(
  target: MapTarget,
  input: Record<string, any>,
  sourceInput: Record<string, any>,
  ctx: Ctx,
  stepName: string,
): Record<string, any> {
  if (target.piece !== GOOGLE_SHEETS_PIECE || target.name !== 'google-sheets-insert-multiple-rows') return input;
  const rawRows = sourceInput.rows ?? sourceInput.data;
  if (rawRows && typeof rawRows === 'object' && !Array.isArray(rawRows)) {
    const parsed = parseBatchObjectFields(rawRows as Record<string, unknown>, true);
    if (parsed) {
      const codeName = buildBatchMapCodeStep(ctx, `Montar linhas da planilha (${stepName})`, [
        { outKey: 'rows', source: parsed.source, fields: parsed.fields },
      ]);
      input.input_type = 'json';
      input.values = { values: `{{${codeName}['rows']}}` };
      return input;
    }
    if (input.values && typeof input.values === 'object' && !Array.isArray(input.values) && !('values' in input.values)) {
      const row: Record<string, any> = {};
      for (const [k, v] of Object.entries(input.values as Record<string, any>)) {
        if (k === SOURCE_KEY) continue;
        row[k.replace(/^col_/, '')] = v;
      }
      input.values = { values: [row] };
    }
  }
  return input;
}

const JOB_NOW_CODE = `export const code = async () => {
  return { now: new Date().toISOString() };
};
`;

function jobNowStep(next: any | undefined): any {
  const step = codeStep('job_now', 'Data do job', {}, JOB_NOW_CODE, true);
  step.nextAction = next;
  return step;
}

/** Um `getRunId` no começo do flow. As pills `job_id` apontam para `{{job_run['id']}}`. */
function jobRunStep(next: any | undefined, ctx: Ctx): any {
  const input = {};
  ctx.piecesUsed.add(FLOW_HELPER_PIECE);
  const step = {
    name: 'job_run',
    skip: false,
    type: 'PIECE',
    valid: true,
    settings: {
      input,
      pieceName: FLOW_HELPER_PIECE,
      actionName: 'getRunId',
      pieceVersion: pieceVersion(ctx, FLOW_HELPER_PIECE),
      propertySettings: propertySettings(input),
      errorHandlingOptions: ERR(),
    },
    displayName: 'ID do job',
    lastUpdatedDate: NOW,
  };
  (step as any).nextAction = next;
  return step;
}

function prependJobContext(nextAction: any, ctx: Ctx): any {
  if (ctx.jobContextHits.created) nextAction = jobNowStep(nextAction);
  if (ctx.jobContextHits.run) nextAction = jobRunStep(nextAction, ctx);
  return nextAction;
}

function triggerParamPill(field: string): string {
  return `{{trigger['${field.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}']}}`;
}

/** Lê cada parâmetro do callable uma vez. No canvas isso é `trigger['output']`, sem `parameters`. */
function prependCallableParams(nextAction: any, ctx: Ctx): any {
  const planned = ctx.callableParams;
  if (!planned) return nextAction;
  const blob = JSON.stringify(nextAction ?? {});
  const used = blob.includes(`{{${planned.stepName}[`) || blob.includes(`"${planned.stepName}"`);
  if (!used) return nextAction;
  const input = Object.fromEntries(planned.fields.map((field) => [field, triggerParamPill(field)]));
  const step = codeStep(
    planned.stepName,
    'Parâmetros',
    input,
    `export const code = async (inputs) => {\n  return { ...inputs };\n};\n`,
    true,
  );
  step.nextAction = nextAction;
  return step;
}

/** Domingo 1970-01-04 mais o dia da semana do trigger (0 = domingo). */
function biweeklyAnchor(daysOfWeek: unknown): string {
  const raw = String(daysOfWeek ?? '0').split(/[,\s]+/)[0] ?? '0';
  const day = Number.parseInt(raw, 10);
  const shift = Number.isFinite(day) ? ((day % 7) + 7) % 7 : 0;
  const date = new Date(Date.UTC(1970, 0, 4 + shift));
  return date.toISOString().slice(0, 10);
}

function biweeklyWeeks(input: Record<string, any> | undefined): number | undefined {
  const unit = String(input?.time_unit ?? '').trim().toLowerCase();
  if (unit !== 'weeks' && unit !== 'week') return undefined;
  const n = Number.parseInt(String(input?.trigger_every ?? ''), 10);
  return Number.isFinite(n) && n > 1 ? n : undefined;
}

function biweeklyGate(next: any | undefined, weeks: number, anchor: string, timezone: string): any {
  const days = weeks * 7;
  const code = `export const code = async () => {
  // agenda: a cada ${weeks} semanas a partir de ${anchor}
  const primeiraExecucao = Date.parse('${anchor}T00:00:00Z');
  const hoje = new Intl.DateTimeFormat('sv-SE', {
    timeZone: '${timezone}',
  }).format(new Date());
  const dias = Math.round(
    (Date.parse(\`\${hoje}T00:00:00Z\`) - primeiraExecucao) / 86400000,
  );
  return { executar: dias >= 0 && dias % ${days} === 0 };
};
`;
  const check = codeStep('agenda_semana', 'Semana da agenda', {}, code, true);
  const router = {
    name: 'agenda_quinzena',
    skip: false,
    type: 'ROUTER',
    valid: true,
    settings: {
      branches: [
        {
          branchName: 'Semana da agenda',
          branchType: 'CONDITION',
          conditions: [[{
            firstValue: "{{agenda_semana['executar']}}",
            operator: 'BOOLEAN_IS_TRUE',
          }]],
        },
        { branchName: 'Outra semana', branchType: 'FALLBACK' },
      ],
      executionType: 'EXECUTE_FIRST_MATCH',
    },
    children: [next ?? null, null],
    displayName: 'Agenda a cada N semanas',
    lastUpdatedDate: NOW,
  };
  check.nextAction = router;
  return check;
}

function fillSheetsFindRows(
  target: MapTarget,
  input: Record<string, any>,
  sourceInput: Record<string, any>,
  ctx: Ctx,
): Record<string, any> {
  if (target.piece !== GOOGLE_SHEETS_PIECE || target.name !== 'find_rows') return input;
  const columns = sheetSearchColumns(sourceInput);
  if (columns.length === 1 && (input.columnName == null || input.columnName === '')) {
    input.columnName = columns[0]!.key;
    if (input.searchValue == null || input.searchValue === '') {
      input.searchValue = deepConvert(columns[0]!.value, ctx);
    }
  }
  if (input.matchCase == null || input.matchCase === '') input.matchCase = true;
  if (input.headerRow == null || input.headerRow === '') input.headerRow = true;
  return input;
}

const SLACK_VIEWS = 'https://slack.com/api/views.';

function slackPlain(text: unknown, ctx: Ctx): { type: 'plain_text'; text: unknown; emoji: true } | undefined {
  if (text == null || text === '') return undefined;
  return { type: 'plain_text', text: deepConvert(text, ctx), emoji: true };
}

function slackFlag(value: unknown): boolean | undefined {
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  return undefined;
}

function slackOptions(options: unknown, ctx: Ctx): Array<{ text: { type: 'plain_text'; text: unknown; emoji: true }; value: unknown }> | undefined {
  if (!Array.isArray(options) || !options.length) return undefined;
  return options.map((option) => ({
    text: slackPlain(option?.title ?? option?.value ?? '', ctx)!,
    value: deepConvert(option?.value ?? '', ctx),
  }));
}

function slackModalElement(block: Record<string, any>, ctx: Ctx): Record<string, any> {
  const actionId = block.block_id || 'action';
  if (block.block_type === 'plain_text_input' || block.block_type === 'multiline_plain_text_input') {
    const element: Record<string, any> = { type: 'plain_text_input', action_id: actionId };
    if (block.block_type === 'multiline_plain_text_input') element.multiline = true;
    const placeholder = slackPlain(block.placeholder_text, ctx);
    if (placeholder) element.placeholder = placeholder;
    if (block.max_length != null && block.max_length !== '') element.max_length = Number(block.max_length);
    return element;
  }
  if (block.block_type === 'datepicker_input') {
    const element: Record<string, any> = { type: 'datepicker', action_id: actionId };
    const placeholder = slackPlain(block.placeholder_text, ctx);
    if (placeholder) element.placeholder = placeholder;
    return element;
  }
  const menu = String(block.menu_type || (block.block_type === 'radio_buttons_input' ? 'radio_buttons' : 'static_select'));
  const element: Record<string, any> = {
    type: block.block_type === 'radio_buttons_input' ? 'radio_buttons' : menu,
    action_id: actionId,
  };
  const placeholder = slackPlain(block.placeholder_text, ctx);
  if (placeholder) element.placeholder = placeholder;
  const users = menu.includes('users');
  const external = menu.includes('external');
  if (!users && !external) {
    const options = slackOptions(block.options, ctx);
    if (options) element.options = options;
  }
  if (external) element.min_query_length = 0;
  if (block.max_selected_items != null && block.max_selected_items !== '') {
    element.max_selected_items = Number(block.max_selected_items);
  }
  return element;
}

function slackModalBlock(block: Record<string, any>, ctx: Ctx): Record<string, any> | undefined {
  if (!block || typeof block !== 'object') return undefined;
  if (block.block_type === 'divider') return { type: 'divider' };
  if (block.block_type === 'section_with_text') {
    return { type: 'section', text: { type: 'mrkdwn', text: deepConvert(block.section_text ?? '', ctx) } };
  }
  if (block.block_type === 'section_with_button') {
    return {
      type: 'section',
      text: { type: 'mrkdwn', text: deepConvert(block.section_text ?? '', ctx) },
      accessory: {
        type: 'button',
        text: slackPlain(block.button_title ?? 'Abrir', ctx),
        ...(block.url != null && block.url !== '' ? { url: deepConvert(block.url, ctx) } : {}),
        action_id: block.block_id || 'button',
      },
    };
  }
  const label = slackPlain(block.label_text, ctx);
  if (!label) return undefined;
  const input: Record<string, any> = {
    type: 'input',
    block_id: block.block_id,
    label,
    element: slackModalElement(block, ctx),
  };
  const optional = slackFlag(block.optional);
  if (optional != null) input.optional = optional;
  const hint = slackPlain(block.hint_text, ctx);
  if (hint) input.hint = hint;
  return input;
}

function slackModalView(view: Record<string, any>, ctx: Ctx): Record<string, any> {
  const submit = view.submit_view && typeof view.submit_view === 'object' ? view.submit_view : {};
  const out: Record<string, any> = {
    type: 'modal',
    title: slackPlain(view.modal_title ?? 'Modal', ctx),
    blocks: (Array.isArray(view.blocks) ? view.blocks : [])
      .map((block) => slackModalBlock(block, ctx))
      .filter(Boolean),
  };
  const submitText = slackPlain(submit.submit_text, ctx);
  if (submitText) out.submit = submitText;
  const closeText = slackPlain(submit.close_text, ctx);
  if (closeText) out.close = closeText;
  const notify = slackFlag(submit.notify_on_close);
  if (notify != null) out.notify_on_close = notify;
  const clear = slackFlag(submit.clear_on_close);
  if (clear != null) out.clear_on_close = clear;
  return out;
}

function triggerLine(ctx: Ctx): string | undefined {
  for (const [line, bound] of ctx.asToName) {
    const name = typeof bound === 'string' ? bound : bound.name;
    if (name === 'trigger') return line;
  }
  return undefined;
}

/** Workato `block_kit_modals` abre/atualiza um modal. Vira `views.open` / `views.update` / `views.push`. */
function fillSlackModal(input: Record<string, any>, sourceInput: Record<string, any>, ctx: Ctx): Record<string, any> {
  const action = String(sourceInput.modal_action_type || 'open');
  const urlAction = action === 'update' || action === 'push' ? action : 'open';
  let view = sourceInput.view;
  if (typeof view === 'string') {
    try {
      view = JSON.parse(view);
    } catch {
      view = {};
    }
  }
  const slackView = slackModalView(view && typeof view === 'object' ? view : {}, ctx);
  const body: Record<string, any> = { view: slackView };
  if (urlAction === 'update') {
    if (sourceInput.view_id != null && sourceInput.view_id !== '') body.view_id = deepConvert(sourceInput.view_id, ctx);
  } else {
    const triggerId = sourceInput.trigger_id;
    if (triggerId != null && triggerId !== '') body.trigger_id = deepConvert(triggerId, ctx);
    else {
      const line = triggerLine(ctx);
      if (line) {
        body.trigger_id = deepConvert(
          `#{_dp('${JSON.stringify({ pill_type: 'output', provider: 'slack_bot', line, path: ['context', 'trigger_id'] })}')}`,
          ctx,
        );
      }
    }
  }
  return {
    ...input,
    method: 'POST',
    url: `${SLACK_VIEWS}${urlAction}`,
    headers: { 'Content-Type': 'application/json' },
    queryParams: {},
    body_type: 'json',
    useUserToken: false,
    body,
  };
}

function fillHttpSend(input: Record<string, any>, sourceInput: Record<string, any>, ctx: Ctx): Record<string, any> {
  const request = sourceInput.request && typeof sourceInput.request === 'object' ? sourceInput.request : sourceInput;
  if (input.headers == null || (typeof input.headers === 'object' && !Object.keys(input.headers).length)) {
    input.headers = workatoHeaders(request.headers, ctx);
  }
  const contentType = request.content_type;
  if (contentType && contentType !== '=skip' && input.headers['Content-Type'] == null) {
    input.headers['Content-Type'] = deepConvert(contentType, ctx);
  }
  if (input.queryParams == null) input.queryParams = {};
  if (input.authType == null) input.authType = 'NONE';
  if (input.body && typeof input.body === 'object' && typeof input.body.data === 'string') {
    input.body_type = 'raw';
  }
  return input;
}

const PIPEFY_GRAPHQL_URL = 'https://api.pipefy.com/graphql';
const PIPEFY_GRAPHQL_TARGET: MapTarget = { piece: PIPEFY_PIECE, name: 'custom_api_call', kind: 'action' };

/**
 * Documentos do conector GraphQL da Workato. O objeto da receita é o campo
 * (`updateTableRecord{}` → updateTableRecord). `$input` recebe `argument_input`.
 */
const PIPEFY_GRAPHQL_DOCUMENTS: Record<string, { kind: 'query' | 'mutation'; document: string; variables: 'input' | 'id' }> = {
  updateTableRecord: {
    kind: 'mutation',
    variables: 'input',
    document: `mutation updateTableRecord($input: UpdateTableRecordInput!) {
  updateTableRecord(input: $input) {
    clientMutationId
    table_record { id title due_date }
  }
}`,
  },
  updateFieldsValues: {
    kind: 'mutation',
    variables: 'input',
    document: `mutation updateFieldsValues($input: UpdateFieldsValuesInput!) {
  updateFieldsValues(input: $input) {
    success
    clientMutationId
  }
}`,
  },
  card: {
    kind: 'query',
    variables: 'id',
    document: `query card($id: ID!) {
  card(id: $id) {
    id
    title
    current_phase { id name }
    fields { name value report_value }
    parent_relations { name cards { id title } }
  }
}`,
  },
  createInboxEmail: {
    kind: 'mutation',
    variables: 'input',
    document: `mutation createInboxEmail($input: CreateInboxEmailInput!) {
  createInboxEmail(input: $input) {
    clientMutationId
    inbox_email { id }
  }
}`,
  },
  createComment: {
    kind: 'mutation',
    variables: 'input',
    document: `mutation createComment($input: CreateCommentInput!) {
  createComment(input: $input) {
    clientMutationId
    comment { id text }
  }
}`,
  },
};

function graphqlObjectName(object: unknown): string {
  return String(object ?? '')
    .trim()
    .replace(/\{\}\s*$/, '')
    .trim();
}

function graphqlFieldName(objectName: string): string {
  const cleaned = objectName.replace(/[^A-Za-z0-9_]/g, '');
  if (!cleaned) return 'unknownOperation';
  if (/^[0-9]/.test(cleaned)) return `op_${cleaned}`;
  return cleaned;
}

function convertArgumentInput(raw: unknown, ctx: Ctx): Record<string, any> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, any> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value === '=skip') continue;
    out[key] = deepConvert(value, ctx);
  }
  return out;
}

/** Conector GraphQL da Workato usa a conexão do Pipefy, não o piece-graphql. */
function buildPipefyGraphql(
  name: string,
  display: string,
  opKey: string,
  sourceInput: Record<string, any>,
  ctx: Ctx,
): any {
  const objectName = graphqlObjectName(sourceInput.object);
  const known = PIPEFY_GRAPHQL_DOCUMENTS[objectName];
  const field = graphqlFieldName(objectName);
  const op = collapseOpKey(opKey).split('/')[1] ?? '';
  const kind = known?.kind ?? (op === 'query' ? 'query' : 'mutation');
  const variableMode = known?.variables ?? (kind === 'query' ? 'id' : 'input');
  const document =
    known?.document ??
    (kind === 'query'
      ? `query ${field}($id: ID) {\n  ${field}(id: $id) {\n    id\n  }\n}`
      : `mutation ${field}($input: JSON) {\n  ${field}(input: $input) {\n    clientMutationId\n  }\n}`);
  const args = convertArgumentInput(sourceInput.argument_input, ctx);
  const idRaw = sourceInput.argument_id;
  const id = idRaw != null && idRaw !== '' && idRaw !== '=skip' ? deepConvert(idRaw, ctx) : undefined;
  let variables: Record<string, any>;
  if (variableMode === 'id') variables = { id: id ?? args.id ?? '' };
  else {
    if (id != null && args.id == null) args.id = id;
    variables = { input: args };
  }
  if (!known) {
    const shown = objectName || '(vazio)';
    ctx.todos.push(`GRAPHQL (${name}): objeto "${shown}" sem documento conhecido.`);
    pushReviewNote(
      ctx,
      'GRAPHQL',
      `Passo \`${name}\`. Objeto GraphQL desconhecido: \`${shown}\`. O passo usa custom_api_call do Pipefy; conferir o schema antes de publicar.`,
      shown,
      name,
    );
  }
  ctx.piecesUsed.add(PIPEFY_PIECE);
  let input: Record<string, any> = {
    method: 'POST',
    url: PIPEFY_GRAPHQL_URL,
    headers: {},
    queryParams: {},
    body_type: 'json',
    body: { query: document, variables },
  };
  input = resolveFormulas(input, ctx, name, sourceInput);
  envelopeDynamicProps(input, ctx, PIPEFY_GRAPHQL_TARGET);
  const missing = missingRequiredProps(ctx, PIPEFY_GRAPHQL_TARGET, input);
  if (missing.length) {
    ctx.todos.push(`PROPS (${name}): preencher obrigatorias ausentes: ${missing.join(', ')}.`);
    ctx.diagnostics.push({ category: 'MISSING_PROPERTY', reason: 'MISSING_REQUIRED_PROPERTY', action: 'CHECK_DOCUMENTATION', stepName: name, count: missing.length });
  }
  return {
    name,
    skip: false,
    type: 'PIECE',
    valid: missing.length === 0,
    settings: {
      input,
      pieceName: PIPEFY_PIECE,
      actionName: 'custom_api_call',
      pieceVersion: pieceVersion(ctx, PIPEFY_PIECE),
      propertySettings: pipefyPropertySettings(input, undefined),
      errorHandlingOptions: ERR(),
    },
    displayName: display,
    lastUpdatedDate: NOW,
  };
}

function isDynamicFieldId(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed === '=skip') return false;
  return (
    trimmed.includes('{{') ||
    trimmed.includes('#{') ||
    trimmed.includes('_dp(') ||
    trimmed.startsWith('=')
  );
}

function hasDynamicUpdateCardFieldId(sourceInput: Record<string, any>, input: Record<string, any>): boolean {
  const packed =
    input.phaseFields && typeof input.phaseFields === 'object' && !Array.isArray(input.phaseFields)
      ? (input.phaseFields as Record<string, unknown>)
      : undefined;
  return (
    isDynamicFieldId(sourceInput.field_id) ||
    isDynamicFieldId(sourceInput.fieldId) ||
    isDynamicFieldId(input.field_id) ||
    isDynamicFieldId(input.fieldId) ||
    isDynamicFieldId(packed?.field_id) ||
    isDynamicFieldId(packed?.fieldId)
  );
}

/**
 * `update_card_field` com `field_id` dinâmico (pill/fórmula) usa GraphQL
 * `updateCardField` no `custom_api_call` do Pipefy, sem exigir fase nem chave
 * dinâmica dentro de `phaseFields`.
 */
function buildDynamicUpdateCardField(
  name: string,
  display: string,
  sourceInput: Record<string, any>,
  ctx: Ctx,
): any {
  const rawCardId =
    sourceInput.card_id ??
    sourceInput.cardId ??
    sourceInput.node_ID ??
    sourceInput.Node_Id ??
    sourceInput.node_id ??
    sourceInput.id;
  const rawFieldId = sourceInput.field_id ?? sourceInput.fieldId;
  const rawNewValue =
    sourceInput.new_value !== undefined
      ? sourceInput.new_value
      : sourceInput.newValue !== undefined
        ? sourceInput.newValue
        : sourceInput.value;
  const isClear =
    rawNewValue === null ||
    (typeof rawNewValue === 'string' && /^=\s*(?:\(\s*\)|null|\.clear|clear)\s*$/i.test(rawNewValue.trim()));

  const rawPayload: Record<string, any> = {
    card_id: rawCardId != null && rawCardId !== '=skip' ? rawCardId : '',
    field_id: rawFieldId,
    ...(isClear || rawNewValue === undefined || rawNewValue === '=skip' ? {} : { new_value: rawNewValue }),
  };
  const converted: Record<string, any> = {};
  for (const [k, v] of Object.entries(rawPayload)) {
    converted[k] = deepConvert(v, ctx);
  }
  const resolved = resolveFormulas(converted, ctx, name, rawPayload, true);

  const gqlCardId = JSON.stringify(String(resolved.card_id ?? ''));
  const gqlFieldId = JSON.stringify(String(resolved.field_id ?? ''));
  const gqlNewValue =
    isClear || resolved.new_value === undefined || resolved.new_value === null
      ? 'null'
      : JSON.stringify(resolved.new_value);
  const query = `mutation {\n  updateCardField(input: { card_id: ${gqlCardId}, field_id: ${gqlFieldId}, new_value: ${gqlNewValue} }) { success }\n}`;

  ctx.piecesUsed.add(PIPEFY_PIECE);
  const input: Record<string, any> = {
    method: 'POST',
    url: { url: PIPEFY_GRAPHQL_URL },
    headers: {},
    queryParams: {},
    body_type: 'json',
    body: { data: { query } },
  };
  const missing = missingRequiredProps(ctx, PIPEFY_GRAPHQL_TARGET, input);
  if (missing.length) {
    ctx.todos.push(`PROPS (${name}): preencher obrigatorias ausentes: ${missing.join(', ')}.`);
    ctx.diagnostics.push({
      category: 'MISSING_PROPERTY',
      reason: 'MISSING_REQUIRED_PROPERTY',
      action: 'CHECK_DOCUMENTATION',
      stepName: name,
      count: missing.length,
    });
  }
  const unresolved: string[] = [];
  collectTodoMarkers(input, '', unresolved);
  if (unresolved.length) {
    const formulas: string[] = [];
    collectFormulas(sourceInput, '', formulas);
    if (formulas.length) {
      ctx.todos.push(
        `FORMULA (${name}): traduzir formula Workato sem equivalente em template AP: ${formulas.join(', ')}.`,
      );
    }
    ctx.todos.push(`PILL (${name}): ${unresolved.length} referencia(s) nao resolvida(s) — revisar.`);
  }
  return {
    name,
    skip: false,
    type: 'PIECE',
    valid: missing.length === 0 && unresolved.length === 0,
    settings: {
      input,
      pieceName: PIPEFY_PIECE,
      actionName: 'custom_api_call',
      pieceVersion: pieceVersion(ctx, PIPEFY_PIECE),
      propertySettings: pipefyPropertySettings(input, undefined),
      errorHandlingOptions: { retryOnFailure: { value: true }, continueOnFailure: { value: false } },
    },
    displayName: display,
    lastUpdatedDate: NOW,
  };
}

const DATA_MAPPER_PIECE = '@activepieces/piece-data-mapper';

/**
 * Mapper by Workato: `input.data` é o mapa campo de saída → fórmula/pill.
 * Cada chave entra em `mapping`, inclusive quando a pill aponta para o Pipefy.
 */
function workatoMapperMapping(data: unknown, ctx: Ctx): { mapping: Record<string, any>; empty: boolean } {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { mapping: {}, empty: true };
  const mapping: Record<string, any> = {};
  for (const [key, value] of Object.entries(data as Record<string, any>)) {
    if (value === '=skip') continue;
    mapping[key] = deepConvert(value, ctx);
  }
  return { mapping, empty: Object.keys(mapping).length === 0 };
}

function waitForAsyncNote(sourceInput: Record<string, any>, ctx: Ctx): string {
  const timeout = sourceInput.timeout ?? '(ausente)';
  const calls = Array.isArray(sourceInput.async_calls) ? sourceInput.async_calls : [];
  const refs = calls.map((call) => {
    const ref = call && typeof call === 'object' ? (call as Record<string, unknown>).job_ref : call;
    if (ref == null || ref === '') return '(ausente)';
    const converted = deepConvert(ref, ctx);
    return typeof converted === 'string' ? converted : JSON.stringify(converted);
  });
  return [
    'A espera de jobs assíncronos não foi transportada. A piece Delay não espera outra receita terminar.',
    `timeout: ${timeout}`,
    `job_ref: ${refs.length ? refs.join('; ') : '(ausente)'}`,
  ].join('\n');
}

const DOCUSIGN_ENVELOPE_KEYS = new Set([
  'status',
  'templateId',
  'template_id',
  'emailSubject',
  'email_subject',
  'accountId',
  'account_id',
  'documents',
  'signers',
]);

function docusignRoleSigners(sourceInput: Record<string, any>, ctx: Ctx): Array<Record<string, any>> | undefined {
  const signers: Array<Record<string, any>> = [];
  for (const [role, value] of Object.entries(sourceInput)) {
    if (DOCUSIGN_ENVELOPE_KEYS.has(role) || !value || typeof value !== 'object' || Array.isArray(value)) continue;
    const row = value as Record<string, unknown>;
    if (blankProp(row.email) && blankProp(row.name)) continue;
    const signer: Record<string, any> = { roleName: role };
    if (!blankProp(row.email)) signer.email = deepConvert(row.email, ctx);
    if (!blankProp(row.name)) signer.name = deepConvert(row.name, ctx);
    signers.push(signer);
  }
  return signers.length ? signers : undefined;
}

function updateListFieldPiece(stepName: string, display: string, listAdd: UpdateListFieldAdd, ctx: Ctx): any {
  const listTarget: MapTarget = { piece: PIPEFY_PIECE, name: 'updateListField', kind: 'action' };
  const listMissing = missingRequiredProps(ctx, listTarget, listAdd);
  return {
    name: stepName,
    skip: false,
    type: 'PIECE',
    valid: listMissing.length === 0 && !JSON.stringify(listAdd).includes('TODO'),
    settings: {
      input: listAdd,
      pieceName: PIPEFY_PIECE,
      actionName: 'updateListField',
      pieceVersion: pieceVersion(ctx, PIPEFY_PIECE),
      propertySettings: propertySettings(listAdd),
      errorHandlingOptions: ERR(),
    },
    displayName: display,
    lastUpdatedDate: NOW,
  };
}

function buildAction(step: ParsedStep, ctx: Ctx): any {
  if (ctx.absorbedSteps.has(step)) return null;
  const variable = buildVariableStep(step, ctx);
  if (variable === OMIT_STEP) return null;
  if (variable) return variable;

  const opKey = step.opKey ?? `${step.provider}/${step.name}`;
  let entry = withInheritedPropMap(ctx.merged, opKey, lookupMap(ctx.merged, opKey));
  let sourceInput = resolveZeroPhaseInput(step.input ?? {}, step.phasePickLabel, ctx.phasesByPipe);
  entry = retargetPipedriveCreate(entry, opKey, sourceInput);
  if (entry?.target && collapseOpKey(opKey) === 'clock/wait_until_time') {
    const resolved = resolveWaitUntilTime(sourceInput, ctx.merged);
    entry = resolved.entry;
    sourceInput = resolved.input;
  }
  // Ruby que só dorme vira a Delay Utility; o resto segue para tradução manual.
  const rubySleep = opKey.endsWith('/invoke_custom_ruby_code')
    ? resolveRubySleep(sourceInput, ctx.merged)
    : null;
  if (rubySleep) {
    entry = rubySleep.entry;
    sourceInput = rubySleep.input;
  }
  const name = stepName(step, ctx);
  if (opKey.endsWith('/wait_for_async_jobs')) {
    pushReviewNote(ctx, 'SUBFLOW', waitForAsyncNote(sourceInput, ctx), '');
    ctx.noteAnchorPending = ctx.canvasNotes.length - 1;
    return null;
  }
  noteWorkatoDataTable(ctx, step, name);
  const display = dataTableDisplay(
    opKey,
    step,
    step.comment ||
      (collapseOpKey(opKey) === 'file_connector/read_file' ? 'Get file from URL' : step.name) ||
      opKey,
  );

  if (collapseOpKey(opKey).startsWith('workato_app/')) return omitRecipeOps(step, name, ctx);
  if (collapseOpKey(opKey) === 'file_connector/read_file' && ctx.base64FileReads.has(step)) {
    return buildReadFileBase64(name, display, sourceInput, ctx);
  }

  if (collapseOpKey(opKey) === 'csv_parser/parse_csv') {
    const native = readCsvNativePlan(sourceInput);
    if (native) return buildReadCsvFile(name, display, sourceInput, native, ctx);
    return buildParseCsv(name, display, sourceInput, ctx);
  }
  if (collapseOpKey(opKey) === 'csv_parser/create_csv_lines') {
    const plan = csvLinesPlan(sourceInput);
    if (plan) return buildCsvLines(name, display, plan, ctx);
  }
  if (collapseOpKey(opKey) === 'soap/create_message') {
    return buildSoapCreateMessage(name, display, sourceInput, ctx);
  }
  if (collapseOpKey(opKey) === 'workato_template/create_document') {
    return buildMessageTemplate(name, display, sourceInput, ctx);
  }
  if (collapseOpKey(opKey) === 'logger/log_message') {
    return buildLogger(name, display, sourceInput, ctx);
  }
  if (collapseOpKey(opKey) === 'workato_list/create_list') {
    return buildCreateList(name, display, step, ctx);
  }
  const splitDocument = isJsonParseOp(collapseOpKey(opKey)) ? splitDocumentSource(sourceInput) : null;
  if (splitDocument) return buildSplitDocument(name, display, splitDocument, ctx);
  if (collapseOpKey(opKey) === 'workato_smart_list/create_list') {
    return buildSmartListCreate(name, display, step, ctx);
  }
  if (collapseOpKey(opKey) === 'workato_smart_list/query_list') {
    return buildSmartListQuery(name, display, step, ctx);
  }
  if (
    collapseOpKey(opKey) === 'workato_list/accumulate_list_items' &&
    step.as &&
    ctx.loopedListLines.has(step.as)
  ) {
    return buildAccumulateList(name, display, step, ctx);
  }
  if (collapseOpKey(opKey) === 'workato_list/accumulate_list_items') {
    return buildAccumulateListAppend(name, display, step, ctx);
  }
  if (collapseOpKey(opKey) === 'py_eval/invoke_custom_py_code' && isExcelHeaderDetectCsvPython(String(step.input?.code ?? ''))) {
    return buildExcelHeaderDetectCsvPython(name, display, step, ctx);
  }
  if (collapseOpKey(opKey) === 'py_eval/invoke_custom_py_code' && isXlsxToCsvPython(String(step.input?.code ?? ''))) {
    return buildXlsxPython(name, display, step, ctx);
  }
  if (collapseOpKey(opKey) === 'py_eval/invoke_custom_py_code' && isNodeIdsPython(String(step.input?.code ?? ''))) {
    return buildNodeIdsPython(name, display, step, ctx);
  }
  if (collapseOpKey(opKey) === 'py_eval/invoke_custom_py_code' && isSitesStringIdsPython(String(step.input?.code ?? ''))) {
    return buildSitesStringIdsPython(name, display, step, ctx);
  }
  if (collapseOpKey(opKey) === 'py_eval/invoke_custom_py_code' && isApprovalTablePython(String(step.input?.code ?? ''))) {
    return buildApprovalTablePython(name, display, step, ctx);
  }
  if (collapseOpKey(opKey) === 'py_eval/invoke_custom_py_code' && isPhaseDurationPython(String(step.input?.code ?? ''))) {
    return buildPhaseDurationPython(name, display, step, ctx);
  }
  if (collapseOpKey(opKey) === 'py_eval/invoke_custom_py_code') {
    const python = String(step.input?.code ?? '');
    const httpPost = pythonRequestsPost(python);
    if (httpPost) return buildPythonRequestsPost(name, display, step, ctx, httpPost);
    if (pythonRandomNineDigits(python)) {
      return codeStep(name, display, {}, pythonRandomNineDigitsCode(), true);
    }
    const sleepMs = pythonSleepMs(python);
    if (sleepMs != null) return buildPythonSleep(name, display, step, ctx, sleepMs);
    if (isPythonSecondsSleep(python)) return buildPythonSecondsSleep(name, display, step, ctx);
    if (isHireStatusPython(python)) return buildHireStatusPython(name, display, step, ctx);
  }
  if (opKey.endsWith('/get_cards_by_field') && includeDoneIsFalse(sourceInput)) {
    return buildOpenCardsSearch(name, display, sourceInput, ctx);
  }
  if (opKey === PIPESIGN_GET_DOCUMENT) {
    return buildPipesignGetDocument(name, display, sourceInput, ctx);
  }

  const channelOp = collapseOpKey(opKey);
  if (channelOp === 'email/send_mail' || channelOp === 'sms/send_sms') {
    const email = channelOp === 'email/send_mail';
    ctx.todos.push(
      email
        ? `EMAIL (${name}): Email by Workato sem compatibilidade neste migrador. Envio nao convertido; receita incompleta.`
        : `SMS (${name}): SMS by Workato sem compatibilidade neste migrador. Envio nao convertido; receita incompleta.`,
    );
    ctx.diagnostics.push({ category: 'UNSUPPORTED_OPERATION', reason: 'UNSUPPORTED_CHANNEL', action: 'MANUAL_REVIEW', stepName: name });
    pushReviewNote(ctx, email ? 'EMAIL' : 'SMS', CHANNEL_HOLD_NOTE, '', name);
    const input = resolveFormulas(convInput(sourceInput, undefined, ctx), ctx, name, sourceInput);
    return codeStep(name, display, input, CHANNEL_HOLD_CODE, false);
  }

  // manual (Ruby) / builtin (code|loop|...) -> step CODE
  if (!rubySleep && (entry?.manual || entry?.builtin || opKey.endsWith('/invoke_custom_ruby_code'))) {
    const isRuby = opKey.endsWith('/invoke_custom_ruby_code');
    const isPython = opKey.endsWith('/invoke_custom_py_code');
    const isJs = opKey.endsWith('/invoke_custom_js_code');
    const language = codeLanguage(opKey);
    // Ruby e Python leem os campos reais em code_input.data. O stub achata isso em inputs.<campo>.
    const rawInput = isRuby || isPython || isJs ? (step.input?.code_input?.data ?? {}) : sourceInput;
    const kind = entry?.builtin === 'loop' ? 'acumulador/loop' : isRuby ? 'Ruby' : isPython ? 'Python' : 'logica';
    const codeInput = resolveFormulas(convInput(rawInput, undefined, ctx), ctx, name);
    const source = String(step.input?.code ?? '');
    const lifted = liftCodeSecrets(codeInput, source, ctx, name);
    if (isRuby && isBusinessDaysRuby(lifted.source)) {
      return codeStep(name, display, lifted.input, businessDaysCode(), !hasTodoMarker(lifted.input));
    }
    if (isRuby) {
      const pages = pageRangeRuby(lifted.source);
      if (pages) return codeStep(name, display, lifted.input, pageRangeCode(pages), !hasTodoMarker(lifted.input));
    }
    if (isPython && isSubscriberDedupePython(lifted.source)) {
      return codeStep(name, display, lifted.input, subscriberDedupeCode(), !hasTodoMarker(lifted.input));
    }
    if (isPython && isSignatureSummaryPython(lifted.source)) {
      ctx.todos.push(`REVIEW (${name}): revisar adaptador Python aprovado e contrato de entrada/saida.`);
      ctx.diagnostics.push({ category: 'MANUAL_REVIEW', reason: 'REVIEW_PENDING', action: 'MANUAL_REVIEW', severity: 'REVIEW', stepName: name });
      return codeStep(name, display, lifted.input, signatureSummaryCode(), !hasTodoMarker(lifted.input));
    }
    if (isPython && isAllCardsPagePython(lifted.source)) {
      ctx.todos.push(`REVIEW (${name}): revisar adaptador Python aprovado e contrato de entrada/saida.`);
      ctx.diagnostics.push({ category: 'MANUAL_REVIEW', reason: 'REVIEW_PENDING', action: 'MANUAL_REVIEW', severity: 'REVIEW', stepName: name });
      return codeStep(name, display, lifted.input, allCardsPageCode(lifted.source), !hasTodoMarker(lifted.input));
    }
    if (isPython && isSlaCardPython(lifted.source)) {
      ctx.todos.push(`REVIEW (${name}): revisar adaptador Python aprovado e contrato de entrada/saida.`);
      ctx.diagnostics.push({ category: 'MANUAL_REVIEW', reason: 'REVIEW_PENDING', action: 'MANUAL_REVIEW', severity: 'REVIEW', stepName: name });
      return codeStep(name, display, lifted.input, slaCardCode(), !hasTodoMarker(lifted.input));
    }
    if (isPython && isSlaBatchPython(lifted.source)) {
      ctx.todos.push(`REVIEW (${name}): revisar adaptador Python aprovado e contrato de entrada/saida.`);
      ctx.diagnostics.push({ category: 'MANUAL_REVIEW', reason: 'REVIEW_PENDING', action: 'MANUAL_REVIEW', severity: 'REVIEW', stepName: name });
      return codeStep(name, display, lifted.input, slaBatchCode(), !hasTodoMarker(lifted.input));
    }
    if (isPython && isFooterAnchorPython(lifted.source)) {
      ctx.todos.push(`REVIEW (${name}): revisar adaptador Python aprovado e contrato de entrada/saida.`);
      ctx.diagnostics.push({ category: 'MANUAL_REVIEW', reason: 'REVIEW_PENDING', action: 'MANUAL_REVIEW', severity: 'REVIEW', stepName: name });
      return codeStep(name, display, lifted.input, footerAnchorCode(), !hasTodoMarker(lifted.input));
    }
    if (isPython && isFooterDeleteRangesPython(lifted.source)) {
      ctx.todos.push(`REVIEW (${name}): revisar adaptador Python aprovado e contrato de entrada/saida.`);
      ctx.diagnostics.push({ category: 'MANUAL_REVIEW', reason: 'REVIEW_PENDING', action: 'MANUAL_REVIEW', severity: 'REVIEW', stepName: name });
      return codeStep(name, display, lifted.input, footerDeleteRangesCode(), !hasTodoMarker(lifted.input));
    }
    if (isRuby && isSharePointFileUrlRuby(lifted.source)) {
      return codeStep(name, display, lifted.input, sharePointFileUrlCode(), !hasTodoMarker(lifted.input));
    }
    if (isRuby) {
      const random = parseRubyRandomSleep(lifted.source);
      if (random) return codeStep(name, display, {}, randomSleepCode(random), true);
    }
    if (isPython && isReviewerDiffPython(lifted.source)) {
      return codeStep(name, display, lifted.input, reviewerDiffPythonCode(), !hasTodoMarker(lifted.input));
    }
    if (isPython && isTableRecordsPagePython(lifted.source)) {
      return codeStep(name, display, lifted.input, tableRecordsPageCode(), !hasTodoMarker(lifted.input));
    }
    if (isPython) {
      const commission = commissionPythonCode(lifted.source);
      if (commission) return codeStep(name, display, lifted.input, commission, !hasTodoMarker(lifted.input));
    }
    if (isJs) {
      const wrapped = wrapJsEvalMain(lifted.source);
      if (wrapped) {
        return codeStep(name, display, lifted.input, wrapped, !hasTodoMarker(lifted.input));
      }
    }
    ctx.todos.push(`CODE (${name}): traduzir "${opKey}" (${kind}) para JS. ${language} original embutido no step.`);
    ctx.diagnostics.push({ category: 'CODE_TRANSLATION_REQUIRED', reason: 'UNTRANSLATED_CODE', action: 'SKIP_LLM', stepName: name });
    return codeStep(name, display, lifted.input, buildCodeStub(opKey, lifted.source, language));
  }

  if (collapseOpKey(opKey).startsWith('graphql/')) {
    return buildPipefyGraphql(name, display, opKey, sourceInput, ctx);
  }

  if (collapseOpKey(opKey) === 'teams/post_blocks_message') {
    return buildTeamsMessage(name, display, sourceInput, ctx);
  }

  if (!entry || !entry.target) {
    // Passo desligado que nao tem piece: o cartao vazio do bloco de erro
    // ("Select an app and action", skip: true). Nao vira TODO no flow.
    if (step.skip) return null;
    // Word "Get document content" nao tem action com o mesmo provider e os
    // mesmos inputs. O passo sai do canvas; o que vem depois continua.
    if (collapseOpKey(opKey) === 'word/get_document_content') {
      return buildChain(step.children, ctx) ?? null;
    }
    ctx.todos.push(`NAO MAPEADA (${name}): "${collapseOpKey(opKey)}" -> definir mapa (add-map).`);
    const url = literalHttpUrl(sourceInput);
    if (url) return buildUnmappedHttp(name, display, sourceInput, ctx, url);
    return buildUnmappedCode(name, display, sourceInput, ctx);
  }

  let t = entry.target;
  ctx.piecesUsed.add(t.piece);
  noteLookupTable(ctx, opKey, sourceInput, name);
  const shaped = t.piece === SUBFLOW_PIECE ? applySubflowAction(opKey, t.name, sourceInput, ctx, name) : null;
  // callFlow/returnResponse ja resolvem a formula la dentro. Resolver de novo
  // criava um step CODE orfao. Nos outros passos a formula espera os fill*:
  // headers, searchValue e props copiadas entram no mesmo step CODE.
  let input = shaped ?? convInput(sourceInput, entry, ctx);
  if (
    t.piece === PIPEFY_PIECE &&
    (collapseOpKey(opKey) === 'pipefy/update_card_field' || opKey.endsWith('/update_card_field')) &&
    hasDynamicUpdateCardFieldId(sourceInput, input)
  ) {
    return buildDynamicUpdateCardField(name, display, sourceInput, ctx);
  }
  const omie = fillOmieHttp(opKey, t, input, sourceInput, ctx, name);
  if (omie) input = omie;
  if (t.piece === PIPEFY_PIECE) {
    const used = new Set<string>();
    const raw = JSON.stringify(sourceInput ?? {});
    for (const key of ['comments', 'assignees', 'attachments', 'inbox_emails', 'phases_history', 'child_relations', 'parent_relations', 'created_by']) {
      if (raw.includes(key)) used.add(key);
    }
    for (const key of ['url', 'due_date', 'uuid', 'creatorEmail']) {
      if (raw.includes(`"${key}"`) || raw.includes(`.${key}`)) used.add(key);
    }
    input = withPipefyCardFields(t.name, input, used);
  }
  if (collapseOpKey(opKey) === 'slack/block_kit_modals' && t.name === 'custom_api_call') {
    input = fillSlackModal(input, sourceInput, ctx);
    pushReviewNote(
      ctx,
      'MODAL',
      'A doc do Slack lista o trigger New Modal Interaction (new-modal-interaction): ele começa um flow quando o usuário envia (view_submission) ou fecha (view_closed) o modal. Não abre o modal. Este passo Workato abre o modal (block_kit_modals), então foi convertido para callback views.open/update/push. Os campos preenchidos saem nesse trigger, não na resposta do POST.',
      '',
      name,
    );
  }
  if (t.piece === '@activepieces/piece-http' && t.name === 'send_request') {
    input = fillHttpSend(input, sourceInput, ctx);
    const connection = ctx.connectionsByProvider[step.provider ?? ''];
    if (connection) {
      pushReviewNote(
        ctx,
        'CONNECTION',
        [
          `Passo Workato ${step.number ?? '?'} (${step.comment || step.name || opKey}) usava uma conexão HTTP (${connection}).`,
          'O piece HTTP do iPaaS não importa conexão: o flow sai com authType "none".',
          'Recriar a autenticação (Basic, Bearer ou headers) neste step. Credenciais não vêm na receita.',
        ].join('\n'),
        '',
        name,
      );
    }
  }
  if (t.piece === '@activepieces/piece-docusign' && t.name === 'createAndSendEnvelope' && blankProp(input.signers)) {
    const signers = docusignRoleSigners(sourceInput, ctx);
    if (signers) {
      input.signers = signers;
      for (const key of Object.keys(input)) {
        if (!DOCUSIGN_ENVELOPE_KEYS.has(key)) delete input[key];
      }
    }
  }
  input = fillSheetsInsertRow(t, input, sourceInput);
  input = fillSheetsBulkRows(t, input, sourceInput, ctx, name);
  input = fillSheetsFindRows(t, input, sourceInput, ctx);
  input = fillKnownProps(t, input, sourceInput, ctx);
  if (
    t.piece === '@activepieces/piece-microsoft-sharepoint' &&
    t.name === 'microsoft_sharepoint_upload_file' &&
    (blankProp(input.siteId) || blankProp(input.driveId))
  ) {
    const site = sourceInput.siteurl ?? sourceInput.siteUrl ?? sourceInput.site_url;
    const folder = input.parentFolder ?? sourceInput.serverRelativeUrl ?? '';
    pushReviewNote(
      ctx,
      'CONNECTION',
      [
        `SharePoint: a receita tem o site "${site ?? '(sem nome)'}" e o caminho "${folder}".`,
        'siteId e driveId não vêm na receita; escolher na conexão.',
      ].join('\n'),
      '',
      name,
    );
  }
  const tableFilters = columnFilters(input.parameters ?? sourceInput.parameters);
  const lookupByColumns =
    collapseOpKey(opKey) === 'lookup_table/get_entry' || collapseOpKey(opKey) === 'lookup_table/search_entries';
  if (lookupByColumns && tableFilters) {
    t = { piece: TABLES_PIECE, name: 'tables-find-records', kind: 'action' };
    ctx.piecesUsed.add(TABLES_PIECE);
    input.table_id = input.table_id ?? deepConvert(sourceInput.lookup_table_id, ctx);
    input.filters = { filters: tableFilters.map(item => ({ field: { id: item.field, type: 'TEXT', name: item.field }, operator: 'eq', value: deepConvert(item.value, ctx) })) };
    ctx.lookupFindSteps.add(name);
    delete input.parameters;
    delete input.record_id;
  }
  if (t.piece === GOOGLE_SHEETS_PIECE && t.name === 'find_rows') {
    const columns = sheetSearchColumns(sourceInput);
    if (columns.length > 1) return buildSheetsMultiFind(name, display, input, columns, ctx);
  }
  const workatoMapper = t.piece === DATA_MAPPER_PIECE && t.name === 'advanced_mapping';
  let mapperEmpty = false;
  if (workatoMapper) {
    const mapped = workatoMapperMapping(sourceInput.data, ctx);
    input = { mapping: mapped.mapping };
    mapperEmpty = mapped.empty;
  }
  if (!shaped && !omie) {
    input = resolveFormulas(
      input,
      ctx,
      name,
      workatoMapper ? { mapping: sourceInput.data } : sourceInput,
      true,
      filePropNames(ctx, t),
    );
  }
  if (mapperEmpty) {
    pushReviewNote(ctx, 'MAPPER', 'O Mapper by Workato não tinha data.', '', name);
  }
  const lookupId = isLookupTableOp(opKey) && t.piece === TABLES_PIECE ? literalLookupId(sourceInput.lookup_table_id) : null;
  if (lookupId) {
    // O id da Workato não existe no iPaaS: o `table_id` fica vazio até o import da tabela.
    input.table_id = '';
    if (t.name === 'tables-delete-record') redirectDeleteToFirstRecord(ctx, input);
  }
  if (isDataTableOp(opKey) && t.piece === TABLES_PIECE && literalLookupId(input.table_id)) {
    input.table_id = '';
  }
  const docsBatch = googleDocsBatchUpdate(t, input);
  if (docsBatch) {
    pushReviewNote(ctx, 'DOCS', 'update_doc preservado como documents.batchUpdate; append_text não foi usado.' + (step.comment ? ' Comentário: ' + step.comment : ''), '', name);
    const batchTarget: MapTarget = { piece: t.piece, name: 'custom_api_call', kind: 'action' };
    envelopeDynamicProps(docsBatch, ctx, batchTarget);
    const batchMissing = missingRequiredProps(ctx, batchTarget, docsBatch);
    if (batchMissing.length) {
      ctx.todos.push('PROPS (' + name + '): preencher obrigatorias ausentes.');
      ctx.diagnostics.push({ category: 'MISSING_PROPERTY', reason: 'MISSING_REQUIRED_PROPERTY', action: 'CHECK_DOCUMENTATION', stepName: name, count: batchMissing.length });
      noteMissingProps(ctx, name, batchTarget, batchMissing, sourceInput);
    }
    return {
      name,
      skip: false,
      type: 'PIECE',
      valid: batchMissing.length === 0 && !hasTodoMarker(docsBatch),
      settings: {
        input: docsBatch,
        pieceName: t.piece,
        actionName: 'custom_api_call',
        pieceVersion: pieceVersion(ctx, t.piece),
        propertySettings: settingsFor(t.piece, 'custom_api_call', docsBatch),
        errorHandlingOptions: ERR(),
      },
      displayName: step.name || display,
      lastUpdatedDate: NOW,
    };
  }
  const outlookPromoted =
    t.piece === OUTLOOK_CALENDAR_PIECE &&
    t.name === 'create_event' &&
    outlookCreateEventNeedsCustomApiCall(sourceInput);
  if (outlookPromoted) {
    t = OUTLOOK_CUSTOM_API_TARGET;
  }
  if (t.piece === OUTLOOK_CALENDAR_PIECE && t.name === 'custom_api_call') {
    const freshlyBuilt =
      outlookPromoted || (blankProp(sourceInput.url) && blankProp(sourceInput.method));
    ensureOutlookCustomApiEnvelope(input, ctx, freshlyBuilt);
  }
  if (t.piece === PIPEFY_PIECE && t.name === 'updateCard' && phaseFieldsBlank(input.phaseFields)) {
    const original = JSON.stringify(step.input ?? {}, null, 2);
    pushReviewNote(
      ctx,
      'UPDATE',
      [
        `Passo Workato ${step.number ?? '?'} (${step.comment || step.name || opKey}) nao foi transportado.`,
        'O update nao traz valor de campo. A Workato ignora os opcionais vazios e o card nao muda.',
        '',
        `${step.provider ?? ''}/${step.name ?? ''}`,
        original,
      ].join('\n'),
    );
    ctx.noteAnchorPending = ctx.canvasNotes.length - 1;
    return null;
  }
  if (collapseOpKey(opKey) === 'file_connector/uncompress_file') {
    if (input.file == null && input.file_contents != null) {
      input.file = input.file_contents;
      delete input.file_contents;
    }
    delete input.compression_format;
  }
  if (slackSendWantsFlowLink(t, sourceInput)) input.mentionOriginFlow = true;
  fillPdfText(t, input, sourceInput);
  const exportReport = t.piece === PIPEFY_PIECE && t.name === 'custom_api_call'
    ? publicExportPipeReport(input, sourceInput.path)
    : null;
  if (exportReport) {
    input = exportReport.input;
    pushReviewNote(
      ctx,
      'GRAPHQL',
      [
        `Passo \`${name}\`. O exportPipeReport usava a API interna do Pipefy e foi traduzido para a mutation pública.`,
        `Preencher o pipeId do pipe do relatório ${exportReport.pipeReportId ?? '(id do relatório não encontrado na receita)'} no lugar de \`${PIPEFY_PIPE_ID_MARKER}\`.`,
      ].join('\n'),
      'exportPipeReport',
      name,
    );
  }
  if (
    (t.name === 'custom_api_call' || t.name === 'send_request') &&
    JSON.stringify(sourceInput).includes('configurePublicPhaseFormLink')
  ) {
    t = { piece: PIPEFY_PIECE, name: 'configurePublicPhaseFormLink', kind: 'action' };
    ctx.piecesUsed.add(PIPEFY_PIECE);
    const cardId = firstOwn(sourceInput, 'card_id', 'cardId');
    input = { cardId: deepConvert(cardId ?? '', ctx), enable: true };
  }
  const missing = waivedMissing(t, input, sourceInput, missingRequiredProps(ctx, t, input));
  noteWaivedPipefyOrg(ctx, t, input, name);
  if (missing.length) {
    ctx.todos.push(`PROPS (${name}): preencher obrigatorias ausentes: ${missing.join(', ')}.`);
    ctx.diagnostics.push({ category: 'MISSING_PROPERTY', reason: 'MISSING_REQUIRED_PROPERTY', action: 'CHECK_DOCUMENTATION', stepName: name, count: missing.length });
    noteMissingProps(ctx, name, t, missing, sourceInput);
  }
  const unresolved: string[] = [];
  collectTodoMarkers(input, '', unresolved);
  if (unresolved.length) {
    // Formula que o compilador nao cobriu continua visivel no campo; o texto
    // Workato original ajuda quem for traduzir a mao.
    const formulas: string[] = [];
    collectFormulas(sourceInput, '', formulas);
    if (formulas.length) {
      ctx.todos.push(
        `FORMULA (${name}): traduzir formula Workato sem equivalente em template AP: ${formulas.join(', ')}.`,
      );
    }
    ctx.todos.push(
      `PILL (${name}): ${unresolved.length} referencia(s) nao resolvida(s) — revisar.`,
    );
  }
  const listSplit = t.name === 'custom_api_call' || t.name === 'send_request' ? updateListFieldFromGraphql(input) : null;
  if (listSplit?.adds.length) {
    ctx.piecesUsed.add(PIPEFY_PIECE);
    const head = updateListFieldPiece(name, display, listSplit.adds[0]!, ctx);
    let tail = head;
    for (const extra of listSplit.adds.slice(1)) {
      const next = updateListFieldPiece(nextName(ctx, 'step'), display, extra, ctx);
      tail.nextAction = next;
      tail = next;
    }
    if (listSplit.residualQuery) {
      const residualInput = replaceGraphqlQuery(input, listSplit.residualQuery);
      tail.nextAction = {
        name: nextName(ctx, 'step'),
        skip: false,
        type: 'PIECE',
        valid: missing.length === 0 && unresolved.length === 0,
        settings: {
          input: residualInput,
          pieceName: t.piece,
          actionName: t.name,
          pieceVersion: pieceVersion(ctx, t.piece),
          propertySettings:
            t.piece === PIPEFY_PIECE
              ? pipefyPropertySettings(residualInput, step.inputFields)
              : settingsFor(t.piece, t.name, residualInput),
          errorHandlingOptions: ERR(),
        },
        displayName: display,
        lastUpdatedDate: NOW,
      };
    }
    return head;
  }
  if (
    t.piece === '@activepieces/piece-http' &&
    t.name === 'send_request' &&
    input.response_is_binary !== true &&
    !httpUrlString(input.url)
  ) {
    pushReviewNote(
      ctx,
      'HTTP',
      [
        `Passo ${name} (${step.comment || step.name || opKey}).`,
        'Não foi possível encontrar a URL deste passo HTTP.',
        'Ela não existe na receita ou não foi encontrada.',
      ].join('\n'),
      '',
      name,
    );
  }
  if (t.piece === '@activepieces/piece-http' && t.name === 'send_request') {
    const graphql = pipefyGraphqlUrl(String(input.url ?? ''));
    if (graphql) {
      t = { piece: PIPEFY_PIECE, name: 'custom_api_call', kind: 'action' };
      input.url = { url: graphql };
      delete input.authType;
      delete input.authFields;
      ctx.piecesUsed.add(PIPEFY_PIECE);
    }
    if (/pdf/i.test(`${httpUrlString(input.url) ?? ''} ${display} ${opKey}`)) input.response_is_binary = true;
  }
  if (
    (t.name === 'tables-update-record' || t.name === 'tables-create-records') &&
    input.table_id === ''
  ) {
    const payload: Record<string, unknown> = {};
    if (input.record_id != null) payload.record_id = input.record_id;
    if (input.values && typeof input.values === 'object') Object.assign(payload, input.values);
    if (input.filters && typeof input.filters === 'object') payload.filters = input.filters;
    const storeInput = { key: `Valores para: ${name}`, value: payload, store_scope: STORE_SCOPE };
    ctx.piecesUsed.add(STORE_PIECE);
    ctx.pendingCode.push({
      name: nextName(ctx, 'step'),
      skip: false,
      type: 'PIECE',
      valid: true,
      settings: {
        input: storeInput,
        pieceName: STORE_PIECE,
        actionName: 'put',
        pieceVersion: pieceVersion(ctx, STORE_PIECE),
        propertySettings: {
          ...propertySettings(storeInput),
          value: { type: 'MANUAL', schema: Object.fromEntries(Object.keys(payload).map((key) => [key, { type: 'SHORT_TEXT' }])) },
        },
        errorHandlingOptions: ERR(),
      },
      displayName: `Valores para: ${name}`,
      lastUpdatedDate: NOW,
    });
  }
  const pipefyStep = t.piece === PIPEFY_PIECE;
  if (t.piece === TEAMS_PIECE && t.name === 'microsoft_teams_find_team_member') {
    ctx.teamsUserPill = `{{${name}['result'][0]['userId']}}`;
  }
  return {
    name,
    skip: false,
    type: 'PIECE',
    valid: missing.length === 0 && unresolved.length === 0,
    settings: {
      input,
      pieceName: t.piece,
      actionName: t.name,
      pieceVersion: pieceVersion(ctx, t.piece),
      propertySettings:
        t.piece === PIPEFY_PIECE
          ? withDynamicDropdownSettings(ctx, t, input, pipefyPropertySettings(input, step.inputFields))
          : t.piece === TEAMS_PIECE
            ? teamsPropertySettings(ctx, t.name, input)
            : settingsFor(t.piece, t.name, input, ctx, 'action'),
      errorHandlingOptions: pipefyStep
        ? { retryOnFailure: { value: true }, continueOnFailure: { value: false } }
        : ERR(),
    },
    displayName: lookupId ? `${display} - lookup ${lookupId}` : display,
    lastUpdatedDate: NOW,
  };
}

const WORKATO_OPERAND_TO_AP: Record<string, { operator: string; unary?: boolean; approximated?: boolean }> = {
  equals_to: { operator: 'TEXT_EXACTLY_MATCHES' },
  not_equals_to: { operator: 'TEXT_DOES_NOT_EXACTLY_MATCH' },
  contains: { operator: 'TEXT_CONTAINS' },
  not_contains: { operator: 'TEXT_DOES_NOT_CONTAIN' },
  does_not_contain: { operator: 'TEXT_DOES_NOT_CONTAIN' },
  starts_with: { operator: 'TEXT_START_WITH' },
  not_starts_with: { operator: 'TEXT_DOES_NOT_START_WITH' },
  ends_with: { operator: 'TEXT_ENDS_WITH' },
  not_ends_with: { operator: 'TEXT_DOES_NOT_END_WITH' },
  present: { operator: 'EXISTS', unary: true },
  is_present: { operator: 'EXISTS', unary: true },
  is_not_present: { operator: 'DOES_NOT_EXIST', unary: true },
  // `blank` do Workato e nil OU string vazia. No engine do AP,
  // DOES_NOT_EXIST e `undefined || null || ''` — equivalencia fiel.
  blank: { operator: 'DOES_NOT_EXIST', unary: true },
  is_blank: { operator: 'DOES_NOT_EXIST', unary: true },
  not_blank: { operator: 'EXISTS', unary: true },
  is_empty: { operator: 'DOES_NOT_EXIST', unary: true },
  empty: { operator: 'DOES_NOT_EXIST', unary: true },
  is_true: { operator: 'BOOLEAN_IS_TRUE', unary: true },
  is_false: { operator: 'BOOLEAN_IS_FALSE', unary: true },
  // Workato `is_not_true` tambem e verdadeiro para nil; BOOLEAN_IS_FALSE nao.
  is_not_true: { operator: 'BOOLEAN_IS_FALSE', unary: true, approximated: true },
  greater_than: { operator: 'NUMBER_IS_GREATER_THAN' },
  less_than: { operator: 'NUMBER_IS_LESS_THAN' },
};

function describeConditions(step: ParsedStep): string {
  const c = asConditionsInput(step.input)?.conditions;
  if (Array.isArray(c)) return c.map((x) => `${x.lhs} ${x.operand} ${x.rhs}`).join(' / ');
  return 'ver receita';
}

function cellGroups(
  condition: Record<string, any>,
  review: boolean,
): { groups: any[][]; review: boolean } {
  return { groups: [[condition]], review };
}

function productGroups(left: any[][], right: any[][]): any[][] {
  const out: any[][] = [];
  for (const a of left) {
    for (const b of right) out.push([...a, ...b]);
  }
  return out;
}

function convertCondition(
  raw: WorkatoCondition | undefined,
  ctx: Ctx,
): { groups: any[][]; review: boolean } {
  const operand = String(raw?.operand ?? '');
  const mapped = WORKATO_OPERAND_TO_AP[operand];
  const resolve = loopItemResolver(ctx);
  const include = parseIncludeFormula(String(raw?.lhs ?? ''));
  if (include && (operand === 'is_true' || operand === 'is_false')) {
    const firstValue = pills(include.needleRaw, ctx, resolve);
    // Template nao resolvido nao entra aqui: quem monta o router varre os
    // marcadores DEPOIS de tentar traduzir as formulas para step CODE.
    const review = false;
    const cells = include.values.map((value) => ({
      operator: operand === 'is_true' ? 'TEXT_EXACTLY_MATCHES' : 'TEXT_DOES_NOT_EXACTLY_MATCH',
      firstValue,
      secondValue: value,
      caseSensitive: !include.caseFold,
    }));
    if (operand === 'is_true') return { groups: cells.map((cell) => [cell]), review };
    return { groups: [cells], review };
  }

  const rawLhs = String(raw?.lhs ?? '');
  const rawRhs = String(raw?.rhs ?? '');
  const foldCase = !mapped || mapped.operator.startsWith('TEXT_');
  const peeledLhs = foldCase ? peelTrailingCaseMethod(rawLhs) : null;
  const peeledRhs = foldCase ? peelTrailingCaseMethod(rawRhs) : null;
  const caseMethod = peeledLhs?.method ?? peeledRhs?.method;
  const lhs = peeledLhs?.inner ?? rawLhs;
  const firstValue = pills(lhs, ctx, resolve);
  const wrapTextCase = (value: string, source: string) =>
    (caseMethod ? wrapApCase(value, caseMethod, isRubyExpression(source)) : value);
  if (!mapped) {
    const message = `OPERANDO (${operand || 'vazio'}): sem equivalente no AP; virou igualdade — revisar.`;
    ctx.todos.push(message);
    pushReviewNote(ctx, 'FORMULA', message);
    return cellGroups(
      {
        operator: 'TEXT_EXACTLY_MATCHES',
        firstValue: wrapTextCase(firstValue, lhs),
        secondValue: caseMethod
          ? wrapTextCase(pills(peeledRhs?.inner ?? rawRhs, ctx, resolve), peeledRhs?.inner ?? rawRhs)
          : pills(rawRhs, ctx, resolve),
        caseSensitive: false,
      },
      true,
    );
  }
  if (mapped.approximated) {
    const message = `OPERANDO (${operand}): traduzido como ${mapped.operator} — revisar o caso nil.`;
    ctx.todos.push(message);
    pushReviewNote(ctx, 'FORMULA', message);
  }
  if (mapped.unary) {
    return cellGroups({ operator: mapped.operator, firstValue }, false);
  }
  const condition: Record<string, any> = {
    operator: mapped.operator,
    firstValue: wrapTextCase(firstValue, lhs),
    secondValue: wrapTextCase(pills(peeledRhs?.inner ?? rawRhs, ctx, resolve), peeledRhs?.inner ?? rawRhs),
  };
  if (mapped.operator.startsWith('TEXT_')) condition.caseSensitive = !caseMethod;
  return cellGroups(condition, false);
}

/** Sobrou marcador `TODO_` em algum lugar do valor convertido? */
function hasTodoMarker(value: unknown): boolean {
  const found: string[] = [];
  collectTodoMarkers(value, '', found);
  return found.length > 0;
}

/** conditions do Workato (lista + operand and/or) -> DNF do Activepieces. */
function buildConditionGroups(
  rawInput: WorkatoConditionsInput | undefined,
  ctx: Ctx,
): { groups: any[][]; review: boolean } {
  const raw = conditionsOf(rawInput);
  const join = String(rawInput?.operand ?? 'and').toLowerCase();
  const converted = raw.map((item) => convertCondition(item, ctx));
  const review = converted.some((item) => item.review);
  if (!converted.length) return { groups: [[]], review: true };
  if (join === 'or') return { groups: converted.flatMap((item) => item.groups), review };
  let groups = converted[0]!.groups;
  for (const next of converted.slice(1)) groups = productGroups(groups, next.groups);
  return { groups, review };
}

interface IfBranch {
  conditionsInput: WorkatoConditionsInput | undefined;
  children: ParsedStep[];
}

/**
 * Reparte um `if` do Workato em ramos.
 *
 * Os `elsif` sao IRMAOS dentro do `block` do `if`, cada um carregando os
 * proprios filhos, e `else` e o ultimo irmao. O corpo do elsif mora em
 * `child.children` (o `block` do no); irmaos seguintes que nao sao elsif/else
 * ainda entram no ramo corrente, para cobrir as duas formas vistas no corpus.
 */
function splitBranches(step: ParsedStep): { branches: IfBranch[]; elseChildren: ParsedStep[] } {
  const branches: IfBranch[] = [{ conditionsInput: asConditionsInput(step.input), children: [] }];
  let elseChildren: ParsedStep[] = [];
  let seenElse = false;

  for (const child of step.children) {
    if (child.keyword === 'elsif' || child.keyword === 'elseif') {
      branches.push({
        conditionsInput: asConditionsInput(child.input),
        children: [...child.children],
      });
    } else if (child.keyword === 'else') {
      seenElse = true;
      elseChildren = child.children;
    } else if (!seenElse) {
      branches[branches.length - 1]!.children.push(child);
    }
  }
  return { branches, elseChildren };
}

/**
 * Para cada ramo do router (condicionais + fallback), diz se ele termina em
 * `stop`. Um ramo que para encerra o job: nada depois do `if` roda nesse caminho.
 */
function branchStopFlags(step: ParsedStep): boolean[] {
  const { branches, elseChildren } = splitBranches(step);
  return [
    ...branches.map((branch) => branchHasTerminatingStop(branch.children)),
    branchHasTerminatingStop(elseChildren),
  ];
}

/** `stop` desativado nao encerra nada: o ramo segue aberto. */
function stopsExecution(step: ParsedStep | undefined): boolean {
  return step?.keyword === 'stop' && !step.skip;
}

/** Qualquer `stop` ativo no ramo encerra o job; o que vier depois e morto. */
function branchHasTerminatingStop(children: ParsedStep[]): boolean {
  for (const child of children) {
    if (child.skip) continue;
    if (stopsExecution(child)) return true;
  }
  return false;
}

/** if / elsif... / else -> ROUTER com EXECUTE_FIRST_MATCH (mesma semantica). */
function peelNestedIf(branch: { conditionsInput: WorkatoConditionsInput | undefined; children: ParsedStep[] }): {
  conditionsInput: WorkatoConditionsInput | undefined;
  children: ParsedStep[];
} {
  const active = branch.children.filter((child) => !child.skip);
  if (active.length !== 1 || active[0]!.keyword !== 'if') return branch;
  const { branches, elseChildren } = splitBranches(active[0]!);
  const elseActive = elseChildren.filter((child) => !child.skip && child.keyword !== 'stop');
  if (branches.length !== 1 || elseActive.length) return branch;
  const inner = peelNestedIf(branches[0]!);
  const outer = branch.conditionsInput?.conditions ?? [];
  const nested = inner.conditionsInput?.conditions ?? [];
  return {
    conditionsInput: { operand: 'and', conditions: [...outer, ...nested] },
    children: inner.children,
  };
}

function buildRouter(step: ParsedStep, ctx: Ctx): any {
  const name = step.apName || nextName(ctx, 'router');
  const split = splitBranches(step);
  const branches = split.branches.map((branch) => peelNestedIf(branch));
  const { elseChildren } = split;
  const built = branches.map((branch) => buildConditionGroups(branch.conditionsInput, ctx));
  const groups = (
    resolveFormulas(
      built.map((item) => item.groups),
      ctx,
      name,
    ) as any[][][]
  ).map(stringifyConditionGroups);
  const conditions = groups.map((item) => ({ groups: item }));
  const review = built.some((item) => item.review) || hasTodoMarker(groups);

  if (review) {
    ctx.todos.push(`ROUTER (${name}): revisar condicoes do "if" (${describeConditions(step)}).`);
  }
  if (branches.length > 1) {
    ctx.todos.push(
      `ROUTER (${name}): ${branches.length - 1} "elsif" viraram ramos do router — conferir a ordem.`,
    );
  }

  const parentGet = ctx.storeGetCache;
  const parentRecent = ctx.storeRecentValue;
  const writtenInRouter = new Set<string>();
  const buildBranch = (branchChildren: ParsedStep[]) => {
    ctx.storeGetCache = new Map(parentGet);
    ctx.storeRecentValue = new Map(parentRecent);
    ctx.storeWriteTrackers.push(writtenInRouter);
    try {
      return buildChain(branchChildren, ctx) ?? null;
    } finally {
      ctx.storeWriteTrackers.pop();
      ctx.storeGetCache = parentGet;
      ctx.storeRecentValue = parentRecent;
    }
  };
  const routerChildren = [
    ...branches.map((branch) => buildBranch(branch.children)),
    buildBranch(elseChildren),
  ];
  for (const key of writtenInRouter) {
    ctx.storeGetCache.delete(key);
    ctx.storeRecentValue.delete(key);
  }

  return {
    name,
    skip: false,
    type: 'ROUTER',
    valid: !review,
    settings: {
      branches: [
        ...branches.map((_, index) => ({
          branchName: index === 0 ? 'Se verdadeiro' : `Senao se (${index})`,
          branchType: 'CONDITION' as const,
          conditions: conditions[index]!.groups,
        })),
        { branchName: 'Senao', branchType: 'FALLBACK' as const },
      ],
      executionType: 'EXECUTE_FIRST_MATCH',
    },
    children: routerChildren,
    displayName: step.comment || 'Condicao',
    lastUpdatedDate: NOW,
  };
}

function listDeclFromSource(source: unknown, ctx: Ctx): VarDecl | undefined {
  const pill = firstPill(source);
  if (!pill?.line) return undefined;
  const decl = ctx.vars.decls.get(String(pill.line));
  return decl?.kind === 'list' ? decl : undefined;
}

function buildLoop(step: ParsedStep, ctx: Ctx): any {
  const name = step.apName || nextName(ctx, 'loop');
  // A colecao e avaliada no escopo de FORA: o source de um loop aninhado
  // referencia o item do loop externo, nao o proprio.
  const directVar = directForeachVarSource(step.source, ctx);
  let items = directVar
    ? directVar.expr
    : step.source
      ? resolveFormulas(pills(step.source, ctx), ctx, name)
      : '{{TODO_lista}}';
  const listDecl = directVar ? undefined : listDeclFromSource(step.source, ctx);
  if (listDecl && !items.includes('TODO')) {
    const parsed = nextName(ctx, 'var_list');
    const code = codeStep(parsed, `Ler lista "${listDecl.label}"`, { list: items }, listReadCode(), true);
    ctx.pendingCode.push(code);
    items = `{{${parsed}}}`;
  }
  if (!step.source || items.includes('TODO')) {
    ctx.todos.push(`LOOP (${name}): definir a lista de itens (items).`);
    if (!step.source) {
      pushReviewNote(
        ctx,
        'REPEAT',
        `Passo \`${name}\`. O foreach da receita Workato não traz a lista de origem (\`source\` vazio). Definir o array a percorrer.`,
        '',
        name,
      );
    }
  }
  if (step.indexPairs?.length && step.source && !items.includes('TODO')) {
    const pairs = nextName(ctx, 'pares');
    const input: Record<string, any> = { [PAIR_ITEM_KEY]: items };
    for (const list of step.indexPairs) input[list.key] = resolveFormulas(pills(list.pill, ctx), ctx, pairs);
    const keys = step.indexPairs.map((list) => list.key);
    ctx.pendingCode.push(
      codeStep(pairs, 'Pares da lista do loop', input, indexPairsCode(keys), !hasTodoMarker(input)),
    );
    items = `{{${pairs}['pares']}}`;
  }

  ctx.loopScope.push({ collection: items, item: `${name}.item` });
  const firstLoopAction = withStoreScope(ctx, false, () => buildChain(step.children, ctx));
  ctx.loopScope.pop();

  return {
    name,
    skip: false,
    type: 'LOOP_ON_ITEMS',
    valid: Boolean(step.source) && !items.includes('TODO'),
    settings: { items },
    displayName: step.comment || 'Para cada item',
    firstLoopAction,
    lastUpdatedDate: NOW,
  };
}

/**
 * Expressao Workato em forma legivel, para texto de TODO.
 *
 * Nao serve para gerar template: o objetivo e a pessoa entender a condicao sem
 * reabrir a receita.
 */
function readableExpr(raw: unknown, ctx: Ctx): string {
  const out = pills(String(raw ?? ''), ctx).replace(
    /_dp\('(.+?)'\)/g,
    (_match, json: string) => {
      try {
        const dp = JSON.parse(json) as { line?: string; provider?: string; path?: unknown };
        const base = (dp.line && stepBindingName(ctx.asToName.get(dp.line))) || dp.provider || 'passo';
        const path = Array.isArray(dp.path)
          ? dp.path.filter((p): p is string => typeof p === 'string').join('.')
          : '';
        return path ? `${base}.${path}` : String(base);
      } catch {
        return 'passo';
      }
    },
  );
  return out
    .replace(/\{\{\s*TODO_FORMULA\((.*)\)\s*\}\}/gs, '$1')
    .replace(/TODO_FORMULA\((.*)\)/gs, '$1')
    .replace(/^=/, '')
    .trim();
}

function describeReadable(input: WorkatoConditionsInput | undefined, ctx: Ctx): string {
  const raw = conditionsOf(input);
  if (!raw.length) return 'sem condicao declarada';
  const join = String(input?.operand ?? 'and').toLowerCase() === 'or' ? ' OU ' : ' E ';
  return raw
    .map((item) =>
      `${readableExpr(item?.lhs, ctx)} ${item?.operand ?? '?'} ${readableExpr(item?.rhs, ctx)}`.trim(),
    )
    .join(join);
}

function countedBound(step: ParsedStep, exit: ParsedStep | undefined, ctx: Ctx): string | null {
  const conds = conditionsOf(asConditionsInput(exit?.input));
  if (conds.length !== 1) return null;

  const match = String(conds[0]?.lhs ?? '').match(/_dp\('(.+?)'\)/);
  if (!match) return null;
  try {
    const dp = JSON.parse(match[1]!) as { provider?: string; line?: string; path?: unknown };
    const selfIndex =
      dp.provider === 'repeat' &&
      dp.line === step.as &&
      Array.isArray(dp.path) &&
      dp.path.length === 1 &&
      dp.path[0] === 'index';
    if (!selfIndex) return null;
  } catch {
    return null;
  }
  return `${conds[0]?.operand} ${readableExpr(conds[0]?.rhs, ctx)}`.trim();
}

function loopHint(bound: string): string {
  const cut = bound.lastIndexOf('.length');
  if (cut <= 0) return 'No AP, um LOOP_ON_ITEMS sobre uma lista com esse numero de itens.';
  const list = bound.slice(bound.indexOf(' ') + 1, cut).trim();
  return `No AP, um LOOP_ON_ITEMS sobre ${list}.`;
}

function parseStructuredDp(raw: string): { provider?: string; line?: string; path: unknown[] } | null {
  try {
    const dp = JSON.parse(raw) as { provider?: string; line?: string; path?: unknown };
    return { provider: dp.provider, line: dp.line, path: Array.isArray(dp.path) ? dp.path : [] };
  } catch {
    return null;
  }
}

function isRepeatIndexDp(dp: { provider?: string; line?: string; path: unknown[] }, as?: string): boolean {
  return (
    dp.provider === 'repeat' &&
    (as == null || dp.line === as) &&
    dp.path.length === 1 &&
    dp.path[0] === 'index'
  );
}

function listDpKey(dp: { line?: string; path: unknown[] }): string {
  return JSON.stringify({ line: dp.line, path: dp.path });
}

/** `=_dp(lista).length - 1` — bound exclusivo do indice 0-based. */
function lengthMinusOneList(raw: unknown): { json: string; dp: { line?: string; path: unknown[] } } | null {
  const match = String(raw ?? '').match(/_dp\('(.+?)'\)\}?\.length\s*-\s*1\s*$/);
  if (!match) return null;
  const dp = parseStructuredDp(match[1]!);
  return dp ? { json: match[1]!, dp } : null;
}

function standaloneRepeatIndex(raw: unknown, as?: string): boolean {
  const match = String(raw ?? '').match(/^=?(?:#\{)?_dp\('(.+?)'\)\}?\s*$/);
  if (!match) return false;
  const dp = parseStructuredDp(match[1]!);
  return Boolean(dp && isRepeatIndexDp(dp, as));
}

/** Saida `lista.length - 1 != indice`, `indice < lista.length - 1` (ou o inverso). */
function indexedListExit(step: ParsedStep, exit: ParsedStep | undefined): string | null {
  const conds = conditionsOf(asConditionsInput(exit?.input));
  if (conds.length !== 1) return null;
  const cond = conds[0]!;
  const leftList = lengthMinusOneList(cond.lhs);
  const rightList = lengthMinusOneList(cond.rhs);
  const leftIndex = standaloneRepeatIndex(cond.lhs, step.as);
  const rightIndex = standaloneRepeatIndex(cond.rhs, step.as);
  if (cond.operand === 'not_equals_to') {
    if (leftList && rightIndex) return leftList.json;
    if (rightList && leftIndex) return rightList.json;
    return null;
  }
  if (cond.operand === 'less_than' && leftIndex && rightList) return rightList.json;
  if (cond.operand === 'greater_than' && leftList && rightIndex) return leftList.json;
  return null;
}

function stringIndexesList(raw: string, want: string, as?: string): boolean {
  const patterns: Array<{ re: RegExp; list: number; index: number }> = [
    { re: /_dp\('(.+?)'\)\}?\.pluck\('([^']+)'\)\[_dp\('(.+?)'\)\]/g, list: 1, index: 3 },
    { re: /_dp\('(.+?)'\)\[_dp\('(.+?)'\)\]/g, list: 1, index: 2 },
  ];
  for (const pattern of patterns) {
    pattern.re.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.re.exec(raw))) {
      const listDp = parseStructuredDp(match[pattern.list]!);
      const indexDp = parseStructuredDp(match[pattern.index]!);
      if (listDp && indexDp && listDpKey(listDp) === want && isRepeatIndexDp(indexDp, as)) {
        return true;
      }
    }
  }
  return false;
}

function bodyIndexesList(step: ParsedStep, listJson: string): boolean {
  const list = parseStructuredDp(listJson);
  if (!list) return false;
  const want = listDpKey(list);
  let found = false;
  const visit = (node: unknown): void => {
    if (found) return;
    if (typeof node === 'string') {
      found = stringIndexesList(node, want, step.as);
      return;
    }
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    if (node && typeof node === 'object') Object.values(node).forEach(visit);
  };
  for (const child of step.children) {
    if (child.keyword === 'while_condition') continue;
    visit(child);
  }
  return found;
}

function buildIndexedListRepeat(step: ParsedStep, ctx: Ctx, name: string, listJson: string): any {
  const listRaw = `#{_dp('${listJson}')}`;
  const directVar = directForeachVarSource(listRaw, ctx);
  const collection = directVar ? directVar.expr : pills(listRaw, ctx);
  let items = directVar ? directVar.expr : resolveFormulas(collection, ctx, name);
  const listDecl = directVar ? undefined : listDeclFromSource(listRaw, ctx);
  if (listDecl && !items.includes('TODO')) {
    const parsed = nextName(ctx, 'var_list');
    const code = codeStep(parsed, `Ler lista "${listDecl.label}"`, { list: items }, listReadCode(), true);
    ctx.pendingCode.push(code);
    items = `{{${parsed}}}`;
  }
  if (!collection || items.includes('TODO')) {
    ctx.todos.push(`LOOP (${name}): definir a lista de itens (items).`);
  }

  ctx.loopScope.push({ collection, item: `${name}['item']` });
  const firstLoopAction = withStoreScope(ctx, false, () => buildChain(step.children, ctx));
  ctx.loopScope.pop();

  return {
    name,
    skip: false,
    type: 'LOOP_ON_ITEMS',
    valid: Boolean(collection) && !items.includes('TODO'),
    settings: { items },
    displayName: step.comment || 'Para cada item',
    firstLoopAction,
    lastUpdatedDate: NOW,
  };
}

/**
 * `repeat` do Workato e loop por CONDICAO de saida; o AP so tem
 * `LOOP_ON_ITEMS`. Quando a saida e `lista.length - 1 != indice` (ou
 * `indice < lista.length - 1`) e o corpo indexa essa lista — direto ou via
 * `.pluck('campo')` — o laco e a propria lista. Lista vazia: o loop nao entra.
 * Sem lista e sem teto de voltas, o marcador `REPEAT_UNSUPPORTED` fica no lugar
 * do bloco e o corpo segue uma vez. Quem ja virou `LOOP_ON_ITEMS` nao ganha marcador.
 */
function noteRepeatAdapted(ctx: Ctx, anchor: string, message: string): void {
  pushReviewNote(ctx, 'REPEAT', `Conferir o teto de voltas. ${message}`, '', anchor);
}

const LOOKUP_TABLE_OPS = new Set([
  'get_entry',
  'search_entries',
  'add_entry',
  'add_batch_of_entries',
  'update_entry',
  'delete_entry',
  'delete_entries',
  'get_entries',
  'truncate',
]);

function lookupTableIdLabel(raw: unknown): string {
  if (raw == null || (typeof raw === 'string' && raw.trim() === '')) return '(ausente no passo)';
  if (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') return String(raw).trim();
  return JSON.stringify(raw);
}

/** Id numérico fixo da lookup table Workato; pill ou fórmula ficam como a receita trouxe. */
function literalLookupId(raw: unknown): string | null {
  const text = typeof raw === 'number' ? String(raw) : typeof raw === 'string' ? raw.trim() : '';
  return /^\d+$/.test(text) ? text : null;
}

const CHECK_FOUND_CODE = [
  'export const code = async (inputs) => {',
  '  const found = inputs.records;',
  '  const list = Array.isArray(found)',
  '    ? found',
  '    : Array.isArray(found?.records)',
  '      ? found.records',
  '      : Array.isArray(found?.data?.records)',
  '        ? found.data.records',
  '        : [];',
  '  const first = list[0];',
  "  if (!first) throw new Error('Registro não encontrado na lookup table');",
  '  return { id: first.id, record: first };',
  '};',
].join('\n');

/**
 * `find records` devolve lista; o `delete_entry` da Workato recebe o id de um registro e falha
 * quando não há (ignore not found = false). Um Code `check_found` entre os dois entrega o
 * primeiro registro ou interrompe com erro.
 */
function redirectDeleteToFirstRecord(ctx: Ctx, input: Record<string, any>): void {
  const raw = input.records_ids;
  const items: unknown[] = Array.isArray(raw) ? raw : raw == null ? [] : [raw];
  const sources = new Set<string>();
  for (const item of items) {
    for (const match of String(item).matchAll(/\{\{(\w+)\['id'\]\}\}/g)) {
      if (ctx.lookupFindSteps.has(match[1]!)) sources.add(match[1]!);
    }
  }
  if (!sources.size) return;
  const checks = new Map<string, string>();
  for (const source of sources) {
    const checkName = nextName(ctx, 'check');
    checks.set(source, checkName);
    ctx.pendingCode.push(
      codeStep(checkName, 'check_found', { records: `{{${source}}}` }, CHECK_FOUND_CODE, true),
    );
  }
  const rewrite = (item: unknown): unknown =>
    typeof item === 'string'
      ? item.replace(/\{\{(\w+)\['id'\]\}\}/g, (all, source: string) =>
          checks.has(source) ? `{{${checks.get(source)}['id']}}` : all,
        )
      : item;
  input.records_ids = Array.isArray(raw) ? raw.map(rewrite) : rewrite(raw);
}

function isLookupTableOp(opKey: string): boolean {
  const collapsed = collapseOpKey(opKey);
  return collapsed.startsWith('lookup_table/') && LOOKUP_TABLE_OPS.has(collapsed.slice('lookup_table/'.length));
}

/** Registra a lookup table do passo. A nota de virada sai uma vez por flow (`noteLookupHandover`). */
function noteLookupTable(ctx: Ctx, opKey: string, sourceInput: Record<string, any>, anchor: string): void {
  if (!isLookupTableOp(opKey)) return;
  registerLookupTable(ctx, lookupTableIdLabel(sourceInput.lookup_table_id), anchor);
}

function registerLookupTable(ctx: Ctx, table: string, anchor: string): void {
  if (!ctx.lookupTables.has(table)) ctx.lookupTables.set(table, anchor);
}

/**
 * Regra 4: receita com lookup table SEMPRE leva a nota de ATENÇÃO NA VIRADA, uma por flow,
 * citando todas as tabelas. O id da Workato não vale no iPaaS: o `table_id` sai vazio.
 */
function noteLookupHandover(ctx: Ctx): void {
  if (!ctx.lookupTables.size) return;
  const tables = [...ctx.lookupTables.keys()].map((table) => `- Workato lookup table: ${table}`);
  const anchor = [...ctx.lookupTables.values()][0];
  pushReviewNote(
    ctx,
    'LOOKUP',
    [
      'Tabelas usadas por este flow:',
      tables.join('\n'),
      'Importe o arquivo de cada tabela. Preencha os passos copiando de "Valores para…". Na virada, desligue a receita na Workato e ligue o flow no iPaaS. As tabelas são cópias separadas.',
      'Acima de 10 mil linhas o arquivo não entra: a pessoa transpõe a lógica, porque a Table do iPaaS não cobre esse volume. O `table_id` fica vazio até o import. Filtro e valor usam o nome da coluna.',
    ].join('\n\n'),
    '',
    anchor,
  );
}

function firstDpJson(raw: unknown): string | null {
  const match = String(raw ?? '').match(/_dp\('(.+?)'\)/);
  return match?.[1] ?? null;
}

function integerBound(raw: unknown): number | null {
  const match = String(raw ?? '').trim().match(/^=?(\d+)$/);
  return match ? Number(match[1]) : null;
}

/**
 * O índice do repeat da Workato começa em 0 e o `['index']` do loop do iPaaS começa em 1.
 * Nos loops por número de voltas o item é `0..n-1`: o índice da receita passa a ser o item.
 */
function rebaseRepeatIndex(node: any, loopName: string): void {
  const from = `${loopName}['index']`;
  const to = `${loopName}['item']`;
  const walk = (value: any): any => {
    if (typeof value === 'string') return value.includes(from) ? value.split(from).join(to) : value;
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === 'object') {
      for (const key of Object.keys(value)) value[key] = walk(value[key]);
    }
    return value;
  };
  walk(node);
}

/** A adaptação do repeat para lista não gera nota: a regra da receita está no flow (nota só com pendência). */
function loopOverKnownList(step: ParsedStep, ctx: Ctx, name: string, listJson: string, _message: string): any {
  return buildIndexedListRepeat(step, ctx, name, listJson);
}

function loopOverTurnCount(
  step: ParsedStep,
  ctx: Ctx,
  name: string,
  bound: string,
  extraOne: boolean,
  _message: string,
): any {
  const codeName = nextName(ctx, 'var_turns');
  const code = codeStep(
    codeName,
    'Voltas do repeat',
    resolveFormulas({ bound: pills(bound, ctx), extra: extraOne ? '1' : '0' }, ctx, codeName, { bound }),
    [
      'export const code = async (inputs) => {',
      '  const raw = Number(inputs.bound);',
      "  const extra = inputs.extra === '1' ? 1 : 0;",
      '  const count = Number.isFinite(raw) ? Math.max(0, Math.floor(raw) + extra) : 0;',
      '  return Array.from({ length: count }, (_, i) => i);',
      '};',
    ].join('\n'),
    true,
  );
  code.nextAction = {
    name,
    skip: false,
    type: 'LOOP_ON_ITEMS',
    valid: true,
    settings: { items: `{{${codeName}}}` },
    displayName: step.comment || 'Para cada volta',
    firstLoopAction: withStoreScope(ctx, false, () => buildChain(step.children, ctx)),
    lastUpdatedDate: NOW,
  };
  rebaseRepeatIndex(code.nextAction.firstLoopAction, name);
  return code;
}

const TURN_OPERANDS = new Set([
  'less_than',
  'greater_than',
  'not_equals_to',
  'less_than_or_equal',
  'greater_than_or_equal',
]);

function lengthJsonOf(raw: unknown): string | null {
  if (!/\.length\b/.test(String(raw ?? ''))) return null;
  return firstDpJson(raw);
}

function repeatBound(cond: { lhs?: unknown; rhs?: unknown; operand?: string }): { expr: string; extraOne: boolean; literal: number | null } | null {
  if (!TURN_OPERANDS.has(String(cond.operand ?? ''))) return null;
  const rightN = integerBound(cond.rhs);
  const leftN = integerBound(cond.lhs);
  if (rightN != null) {
    return { expr: String(rightN), extraOne: cond.operand === 'less_than', literal: rightN };
  }
  if (leftN != null) {
    return { expr: String(leftN), extraOne: false, literal: leftN };
  }
  if (lengthJsonOf(cond.lhs) || lengthJsonOf(cond.rhs)) return null;
  const expr = firstDpJson(cond.rhs) ? String(cond.rhs ?? '') : firstDpJson(cond.lhs) ? String(cond.lhs ?? '') : '';
  if (!expr) return null;
  return { expr, extraOne: cond.operand === 'less_than' && Boolean(firstDpJson(cond.rhs)), literal: null };
}

/**
 * Repeat while cuja saída descreve uma lista ou um teto de voltas.
 * Paginação, relatório e flag não entram aqui.
 */
function adaptRepeatToLoop(step: ParsedStep, exit: ParsedStep | undefined, ctx: Ctx, name: string): any | null {
  const conds = conditionsOf(asConditionsInput(exit?.input));
  if (!conds.length) return null;
  const size = conds.filter((cond) => repeatSizeClause(cond));
  const cond = size.find((item) => lengthJsonOf(item.lhs) || lengthJsonOf(item.rhs)) ?? size[0];
  if (!cond) return null;
  const extra =
    conds.length > 1
      ? ' As outras condições ficaram de fora do teto: o loop não para no meio; conferir um if dentro da volta.'
      : '';
  const listSide = [cond.lhs, cond.rhs].find((side) => lengthJsonOf(side));
  const listJson = listSide ? lengthJsonOf(listSide) : null;
  if (listJson) {
    const filtered = /\.(where|pluck|flatten)\b/.test(String(listSide));
    const minus = /length\s*-\s*1\s*$/.test(String(listSide));
    return loopOverKnownList(
      step,
      ctx,
      name,
      listJson,
      `O Repeat while comparava um índice com o tamanho da lista. Virou LOOP_ON_ITEMS dessa lista.${extra} ${minus ? 'Lista vazia: o Workato entra uma vez; o loop do iPaaS não entra.' : 'A condição usava .length, não .length - 1: conferir a última volta.'} O índice do iPaaS começa em 1.${filtered ? ' O .length vinha depois de where/pluck; a lista do loop é a lista base.' : ''}`,
    );
  }
  const bound = repeatBound(cond);
  if (!bound) return null;
  const turns = bound.literal != null && bound.extraOne ? bound.literal + 1 : bound.literal;
  return loopOverTurnCount(
    step,
    ctx,
    name,
    bound.expr,
    bound.extraOne,
    turns != null
      ? `O Repeat while tinha teto ${bound.literal}. A lista do LOOP_ON_ITEMS tem ${turns} voltas. O índice do iPaaS começa em 1.${extra}`
      : `O Repeat while tinha teto num campo. A lista do LOOP_ON_ITEMS usa esse valor${bound.extraOne ? ' mais um, porque N voltas se escreve Index < N - 1' : ''}. O índice do iPaaS começa em 1.${extra}`,
  );
}

function repeatSizeClause(cond: { lhs?: unknown; rhs?: unknown; operand?: string }): boolean {
  if (lengthJsonOf(cond.lhs) || lengthJsonOf(cond.rhs)) return true;
  return repeatBound(cond) != null;
}

/** Teto quando o while só diz "até conter done" e o JSON não traz número de voltas. */
const STATUS_POLL_ATTEMPTS = 20;

function doneWait(exit: ParsedStep | undefined): boolean {
  if (!exit) return false;
  return conditionsOf(asConditionsInput(exit.input)).some((cond) => {
    const operand = String(cond.operand ?? '');
    if (operand !== 'not_contains' && operand !== 'does_not_contain') return false;
    const rhs = String(cond.rhs ?? '').replace(/^=/, '').replace(/^"|"$/g, '').trim().toLowerCase();
    return rhs === 'done';
  });
}

function sleepSecondsIn(step: ParsedStep): number | null {
  for (const child of step.children) {
    if (child.keyword !== 'action' || child.skip) continue;
    const op = child.opKey ?? `${child.provider}/${child.name}`;
    if (!op.endsWith('/invoke_custom_ruby_code')) continue;
    const parsed = parseRubySleep(child.input?.code);
    if (parsed && 'seconds' in parsed) return parsed.seconds;
  }
  return null;
}

function buildStatusPoll(step: ParsedStep, ctx: Ctx, name: string, exit: ParsedStep, seconds: number): any {
  const codeName = nextName(ctx, 'var_turns');
  const code = codeStep(
    codeName,
    'Voltas do repeat',
    { bound: String(STATUS_POLL_ATTEMPTS), extra: '0' },
    [
      'export const code = async (inputs) => {',
      '  const raw = Number(inputs.bound);',
      "  const extra = inputs.extra === '1' ? 1 : 0;",
      '  const count = Number.isFinite(raw) ? Math.max(0, Math.floor(raw) + extra) : 0;',
      '  return Array.from({ length: count }, (_, i) => i);',
      '};',
    ].join('\n'),
    true,
  );
  const mark = ctx.pendingCode.length;
  const firstLoopAction = withStoreScope(ctx, false, () =>
    withOverlay(ctx, variableOverlay(exit, ctx), () => {
      const built = buildConditionGroups(asConditionsInput(exit.input), ctx);
      const groups = stringifyConditionGroups(resolveFormulas(built.groups, ctx, name) as any[][]);
      const body = buildChain(
        step.children.filter((child) => child.keyword !== 'while_condition'),
        ctx,
      );
      const router = {
        name: nextName(ctx, 'router'),
        skip: false,
        type: 'ROUTER',
        valid: !built.review && !hasTodoMarker(groups),
        settings: {
          branches: [
            {
              branchName: 'Ainda nao pronto',
              branchType: 'CONDITION' as const,
              conditions: groups,
            },
            { branchName: 'Pronto', branchType: 'FALLBACK' as const },
          ],
          executionType: 'EXECUTE_FIRST_MATCH',
        },
        children: [body ?? null, null],
        displayName: exit.comment || 'Enquanto o status nao contem done',
        lastUpdatedDate: NOW,
      };
      return prependPendingCode(router, ctx, mark);
    }),
  );
  code.nextAction = {
    name,
    skip: false,
    type: 'LOOP_ON_ITEMS',
    valid: true,
    settings: { items: `{{${codeName}}}` },
    displayName: step.comment || 'Esperar ate done',
    firstLoopAction,
    lastUpdatedDate: NOW,
  };
  rebaseRepeatIndex(code.nextAction.firstLoopAction, name);
  noteRepeatAdapted(
    ctx,
    name,
    `A consulta e a espera de ${seconds}s repetem enquanto o status nao contem "done", no maximo ${STATUS_POLL_ATTEMPTS} voltas. O JSON nao traz esse teto.`,
  );
  return code;
}

/** Repeat sem lista e sem teto: marcador no lugar do bloco, corpo em seguida uma vez. */
function repeatUnsupported(step: ParsedStep, ctx: Ctx, name: string): any {
  const input = step.input && typeof step.input === 'object' ? step.input : {};
  return {
    name,
    skip: false,
    type: 'PIECE',
    valid: true,
    settings: {
      input,
      pieceName: TODO_PIECE,
      actionName: REPEAT_ACTION,
      pieceVersion: '~latest',
      propertySettings: {},
      errorHandlingOptions: ERR(),
    },
    displayName: step.comment || 'Repetir enquanto (rever)',
    nextAction: buildChain(step.children, ctx),
    lastUpdatedDate: NOW,
  };
}

function buildRepeat(step: ParsedStep, ctx: Ctx): any {
  const name = stepName(step, ctx);
  const exit = step.children.find((child) => child.keyword === 'while_condition');
  const listJson = indexedListExit(step, exit);
  if (listJson && bodyIndexesList(step, listJson)) {
    return buildIndexedListRepeat(step, ctx, name, listJson);
  }
  if (listJson) {
    return loopOverKnownList(
      step,
      ctx,
      name,
      listJson,
      'O Repeat while contava voltas com Index e lista.length - 1, mas o corpo não lia lista[Index]. Virou LOOP_ON_ITEMS dessa lista. Lista vazia: o Workato entra uma vez; o loop do iPaaS não entra.',
    );
  }
  const adapted = adaptRepeatToLoop(step, exit, ctx, name);
  if (adapted) return adapted;
  const seconds = sleepSecondsIn(step);
  if (exit && doneWait(exit) && seconds != null) {
    return buildStatusPoll(step, ctx, name, exit, seconds);
  }
  if (exit && conditionsOf(asConditionsInput(exit.input)).length) {
    const reviewCap = 'REVIEW (' + name + '): conferir teto artificial da adaptacao condicional.';
    ctx.todos.push(reviewCap);
    ctx.diagnostics.push({ category: 'MANUAL_REVIEW', reason: 'REVIEW_PENDING', action: 'MANUAL_REVIEW', severity: 'REVIEW', stepName: name });
    return buildConditionalRepeat(step, ctx, name, exit);
  }
  return repeatUnsupported(step, ctx, name);
}

/** Router no fim de cada bloco monitor. O verificador reconhece pelo displayName. */
const CATCH_ROUTER_LABEL = 'Catch do monitor';

const claimedByCatch = new WeakSet<object>();
const emptyStopMonitors = new WeakSet<object>();
/** Catch com ações e sem stop: o que vem depois do try segue a cadeia, não só o sucesso. */
const catchFallsThrough = new WeakSet<object>();

/**
 * Passos falíveis deste try. Um monitor de dentro já reivindicou os seus:
 * a falha deles dispara o router interno, não o de fora.
 */
function claimCatchBody(head: any): string[] {
  const names: string[] = [];
  const seen = new Set<any>();
  const walk = (node: any) => {
    if (!node || seen.has(node)) return;
    seen.add(node);
    if (node.type === 'ROUTER' && node.displayName === CATCH_ROUTER_LABEL) {
      walk(node.nextAction);
      return;
    }
    if (isFallibleStep(node) && !claimedByCatch.has(node)) {
      claimedByCatch.add(node);
      if (node.settings?.errorHandlingOptions) {
        node.settings.errorHandlingOptions.continueOnFailure = { value: true };
      }
      names.push(node.name);
    }
    walk(node.nextAction);
    walk(node.firstLoopAction);
    for (const child of node.children ?? []) walk(child);
  };
  walk(head);
  return names;
}

function isStopOnlyCatch(handlers: ParsedStep[]): boolean {
  return handlers.length === 1 && handlers[0]!.keyword === 'stop';
}

function activeCatchHandlers(step: ParsedStep): ParsedStep[] {
  const catchNode = step.children.find((child) => child.keyword === 'catch');
  return (catchNode?.children ?? []).filter((handler) => handler.keyword !== 'catch' && handler.skip !== true);
}

function hasActiveCatch(step: ParsedStep): boolean {
  return activeCatchHandlers(step).length > 0;
}

function catchOnlyStops(step: ParsedStep): boolean {
  return isStopOnlyCatch(activeCatchHandlers(step));
}

function endsWithStopFlow(step: any): boolean {
  let cursor = step;
  const seen = new Set<any>();
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor);
    if (cursor.settings?.actionName === 'stopFlow') return true;
    cursor = cursor.nextAction ?? cursor.continueOnFailureBranches?.onSuccess;
  }
  return false;
}

/**
 * Ramo do router que não para e não tem step (o else vazio). O que vem depois
 * do try entra nesse ramo: `nextAction` do router rodaria também no ramo que para.
 */
function attachRestToOpenBranch(node: any, rest: any, ctx: Ctx): boolean {
  if (!node || node.settings?.actionName === 'stopFlow') return false;
  if (node.continueOnFailureBranches?.onSuccess) {
    return attachRestToOpenBranch(node.continueOnFailureBranches.onSuccess, rest, ctx);
  }
  if (node.type === 'LOOP_ON_ITEMS') {
    if (node.nextAction) return attachRestToOpenBranch(node.nextAction, rest, ctx);
    node.nextAction = rest;
    return true;
  }
  if (node.type === 'ROUTER' && node.displayName !== CATCH_ROUTER_LABEL && Array.isArray(node.children)) {
    const open = node.children
      .map((child: any, index: number) => ({ child, index }))
      .filter(({ child }: { child: any }) => !endsWithStopFlow(child));
    for (const slot of open) {
      if (slot.child && attachRestToOpenBranch(slot.child, rest, ctx)) return true;
    }
    const hole = open.find((slot: { child: any }) => slot.child == null);
    if (hole) {
      node.children[hole.index] = rest;
      if (open.length > 1) {
        ctx.todos.push(
          `STOP: a continuação depois do try também se aplica a ${open.length - 1} caminho(s) de sucesso — duplicar manualmente.`,
        );
      }
      return true;
    }
    if (node.nextAction && attachRestToOpenBranch(node.nextAction, rest, ctx)) return true;
    return false;
  }
  if (!isFallibleStep(node) && node.nextAction) {
    return attachRestToOpenBranch(node.nextAction, rest, ctx);
  }
  if (node.firstLoopAction && attachRestToOpenBranch(node.firstLoopAction, rest, ctx)) return true;
  for (const child of node.children ?? []) {
    if (child && !endsWithStopFlow(child) && attachRestToOpenBranch(child, rest, ctx)) return true;
  }
  if (!isFallibleStep(node) && !node.nextAction) {
    node.nextAction = rest;
    return true;
  }
  return false;
}

/** O resto do fluxo entra no fim do caminho de sucesso. O ramo de falha já termina em stopFlow. */
function attachRestToSuccessTails(step: any, rest: any, ctx: Ctx): void {
  const tails: any[] = [];
  const seen = new Set<any>();
  let attachedMonitor = false;
  const walk = (node: any) => {
    if (!node || seen.has(node)) return;
    seen.add(node);
    if (node.displayName === ERROR_MONITOR_LABEL) {
      if (attachedMonitor) {
        ctx.todos.push(
          `STOP (${node.name}): a continuação depois do try também se aplica a este monitor — duplicar manualmente.`,
        );
        return;
      }
      const branches = node.settings?.branches ?? [];
      const index = branches.findIndex((branch: { branchType?: string }) => branch.branchType === 'FALLBACK');
      if (index >= 0) node.children[index] = appendToChain(node.children[index], rest) ?? rest;
      attachedMonitor = true;
      return;
    }
    if (node.settings?.actionName === 'stopFlow') return;
    if (node.continueOnFailureBranches?.onSuccess) {
      walk(node.continueOnFailureBranches.onSuccess);
      return;
    }
    if (!isFallibleStep(node)) {
      if (node.nextAction) {
        walk(node.nextAction);
        return;
      }
      for (const child of node.children ?? []) {
        if (child && !endsWithStopFlow(child)) walk(child);
      }
      return;
    }
    tails.push(node);
  };
  walk(step);
  if (!tails.length) {
    attachRestToOpenBranch(step, rest, ctx);
    return;
  }
  const branches = tails[0].continueOnFailureBranches ?? {};
  tails[0].continueOnFailureBranches = { ...branches, onSuccess: rest };
  if (tails.length > 1) {
    ctx.todos.push(
      `STOP: a continuação depois do try também se aplica a ${tails.length - 1} caminho(s) de sucesso — duplicar manualmente.`,
    );
  }
}

/**
 * Try sem passos e catch que só dá stop. Não há step protegido para falhar.
 * O monitor é um CODE que segue, com stopFlow no ramo de falha. A continuação
 * fica no nextAction: este passo não falha, então o ramo de falha não corre.
 */
function stopOnlyEmptyMonitor(ctx: Ctx): any {
  const step = codeStep(
    nextName(ctx, 'catch'),
    'Monitor sem passos',
    {},
    'export const code = async () => {\n  return {};\n};',
    true,
  );
  step.settings.errorHandlingOptions.continueOnFailure = { value: true };
  step.continueOnFailureBranches = { onFailure: stopFlowStep(ctx) };
  claimedByCatch.add(step);
  emptyStopMonitors.add(step);
  return step;
}

function stopFlowStep(ctx: Ctx): any {
  const name = nextName(ctx, 'stop');
  const input = {};
  ctx.piecesUsed.add(FLOW_HELPER_PIECE);
  return {
    name,
    skip: false,
    type: 'PIECE',
    valid: true,
    settings: {
      input,
      pieceName: FLOW_HELPER_PIECE,
      actionName: 'stopFlow',
      pieceVersion: pieceVersion(ctx, FLOW_HELPER_PIECE),
      propertySettings: propertySettings(input),
      errorHandlingOptions: ERR(),
    },
    displayName: 'Parar',
    lastUpdatedDate: NOW,
  };
}

/**
 * Catch que só para o job. Cada Piece/Code do bloco ganha os ramos do step:
 * Success segue a cadeia, Failure chama stopFlow. `nextAction` do passo fica
 * vazio — o motor executa o ramo e depois ainda anda o `nextAction`.
 * Router e loop não têm ramo; os passos de dentro sim. Passo já reivindicado
 * por outro catch (router no fim, ou este mesmo tratamento) fica como está.
 */
function catchRetries(node: ParsedStep | undefined): boolean {
  const count = Number(node?.input?.max_retry_count ?? 0);
  return Number.isFinite(count) && count > 0;
}

function handlersIncludeStop(handlers: ParsedStep[]): boolean {
  const visit = (step: ParsedStep): boolean => {
    if (step.skip) return false;
    if (step.keyword === 'stop') return true;
    return step.children.some(visit);
  };
  return handlers.some(visit);
}

function findFirstUnclaimedFallible(step: any, seen = new Set<any>()): any {
  let node = step;
  while (node && !seen.has(node)) {
    seen.add(node);
    if (node.settings?.actionName === 'stopFlow') return null;
    if (node.displayName === CATCH_ROUTER_LABEL || node.displayName === ERROR_MONITOR_LABEL) return null;
    if (claimedByCatch.has(node) && node.continueOnFailureBranches?.onSuccess) {
      node = node.continueOnFailureBranches.onSuccess;
      continue;
    }
    if (isFallibleStep(node) && !claimedByCatch.has(node)) return node;
    if (node.firstLoopAction) {
      const inner = findFirstUnclaimedFallible(node.firstLoopAction, seen);
      if (inner) return inner;
    }
    node = node.nextAction;
  }
  return null;
}

function nestStopSuccess(step: any, ctx: Ctx, retry: boolean): any {
  if (!step) return step;
  if (step.settings?.actionName === 'stopFlow') return step;
  if (step.displayName === CATCH_ROUTER_LABEL || step.displayName === ERROR_MONITOR_LABEL) return step;
  if (claimedByCatch.has(step)) {
    if (step.continueOnFailureBranches?.onSuccess) {
      step.continueOnFailureBranches.onSuccess = nestStopSuccess(step.continueOnFailureBranches.onSuccess, ctx, retry);
    }
    step.nextAction = nestStopSuccess(step.nextAction, ctx, retry);
    return step;
  }
  if (step.type === 'ROUTER') {
    step.children = (step.children ?? []).map((child: any) => nestStopSuccess(child, ctx, retry));
    step.nextAction = nestStopSuccess(step.nextAction, ctx, retry);
    return step;
  }
  if (step.firstLoopAction) step.firstLoopAction = nestStopSuccess(step.firstLoopAction, ctx, retry);
  if (!isFallibleStep(step)) {
    step.nextAction = nestStopSuccess(step.nextAction, ctx, retry);
    return step;
  }
  const rest = step.nextAction ? nestStopSuccess(step.nextAction, ctx, retry) : undefined;
  step.nextAction = undefined;
  if (step.settings?.errorHandlingOptions) {
    step.settings.errorHandlingOptions.continueOnFailure = { value: true };
    if (retry) step.settings.errorHandlingOptions.retryOnFailure = { value: true };
  }
  if (rest) step.continueOnFailureBranches = { ...(step.continueOnFailureBranches ?? {}), onSuccess: rest };
  claimedByCatch.add(step);
  return step;
}

function fallibleNames(step: any, names: string[], seen = new Set<any>()): void {
  if (!step || seen.has(step)) return;
  seen.add(step);
  if (step.displayName === ERROR_MONITOR_LABEL || step.displayName === CATCH_ROUTER_LABEL) return;
  if (isFallibleStep(step) && step.settings?.actionName !== 'stopFlow' && step.name) names.push(step.name);
  fallibleNames(step.nextAction, names, seen);
  fallibleNames(step.continueOnFailureBranches?.onSuccess, names, seen);
  fallibleNames(step.firstLoopAction, names, seen);
  for (const child of step.children ?? []) fallibleNames(child, names, seen);
}

function errorMonitor(owners: string[], stop: any, ctx: Ctx): any {
  return {
    name: nextName(ctx, 'catch'),
    skip: false,
    type: 'ROUTER',
    valid: true,
    settings: {
      branches: [
        {
          branchName: 'Algum passo falhou',
          branchType: 'CONDITION',
          conditions: owners.map((owner) => [{ operator: 'EXISTS', firstValue: `{{${owner}['error']}}` }]),
        },
        { branchName: 'Seguiu', branchType: 'FALLBACK' },
      ],
      executionType: 'EXECUTE_FIRST_MATCH',
    },
    children: [stop, null],
    displayName: ERROR_MONITOR_LABEL,
    lastUpdatedDate: NOW,
  };
}

function armRouterStops(step: any, ctx: Ctx): any {
  if (!step || step.displayName === ERROR_MONITOR_LABEL) return step;
  if (step.type === 'ROUTER' && step.displayName !== CATCH_ROUTER_LABEL) {
    step.children = (step.children ?? []).map((child: any) => armRouterStops(child, ctx));
    const names: string[] = [];
    for (const child of step.children ?? []) fallibleNames(child, names);
    const next = armRouterStops(step.nextAction, ctx);
    if (names.length) {
      const monitor = errorMonitor(names, stopFlowStep(ctx), ctx);
      monitor.children[1] = next ?? null;
      step.nextAction = monitor;
    } else step.nextAction = next;
    return step;
  }
  step.nextAction = armRouterStops(step.nextAction, ctx);
  if (step.continueOnFailureBranches?.onSuccess) {
    step.continueOnFailureBranches.onSuccess = armRouterStops(step.continueOnFailureBranches.onSuccess, ctx);
  }
  if (step.firstLoopAction) step.firstLoopAction = armRouterStops(step.firstLoopAction, ctx);
  for (const child of step.children ?? []) armRouterStops(child, ctx);
  return step;
}

/**
 * Catch que só para o job. O stop fica na falha do primeiro passo; o resto vai
 * no sucesso, sem ramo de falha. Passos dentro de router não ganham falha:
 * depois do router, um IF para se algum deles teve erro.
 */
function rewireStopOnFailure(step: any, ctx: Ctx, retry = false): any {
  if (!step) return step;
  const first = findFirstUnclaimedFallible(step);
  if (!first) return armRouterStops(nestStopSuccess(step, ctx, retry), ctx);
  const rest = first.nextAction;
  first.nextAction = undefined;
  if (first.settings?.errorHandlingOptions) {
    first.settings.errorHandlingOptions.continueOnFailure = { value: true };
    if (retry) first.settings.errorHandlingOptions.retryOnFailure = { value: true };
  }
  const success = rest ? armRouterStops(nestStopSuccess(rest, ctx, retry), ctx) : undefined;
  first.continueOnFailureBranches = success
    ? { onSuccess: success, onFailure: stopFlowStep(ctx) }
    : { onFailure: stopFlowStep(ctx) };
  claimedByCatch.add(first);
  return step;
}

function countBuiltFallible(step: any, seen = new Set<any>()): number {
  if (!step || seen.has(step)) return 0;
  seen.add(step);
  if (step.displayName === CATCH_ROUTER_LABEL || step.displayName === ERROR_MONITOR_LABEL) return 0;
  const here = isFallibleStep(step) && step.settings?.actionName !== 'stopFlow' ? 1 : 0;
  return (
    here +
    countBuiltFallible(step.nextAction, seen) +
    countBuiltFallible(step.firstLoopAction, seen) +
    countBuiltFallible(step.continueOnFailureBranches?.onSuccess, seen) +
    (step.children ?? []).reduce((sum: number, child: any) => sum + countBuiltFallible(child, seen), 0)
  );
}

function builtHasRouter(step: any, seen = new Set<any>()): boolean {
  if (!step || seen.has(step)) return false;
  seen.add(step);
  if (step.type === 'ROUTER') return true;
  return (
    builtHasRouter(step.nextAction, seen) ||
    builtHasRouter(step.firstLoopAction, seen) ||
    builtHasRouter(step.continueOnFailureBranches?.onSuccess, seen) ||
    (step.children ?? []).some((child: any) => builtHasRouter(child, seen))
  );
}

function enableRetry(step: any, seen = new Set<any>()): void {
  if (!step || seen.has(step)) return;
  seen.add(step);
  if (step.displayName === CATCH_ROUTER_LABEL || step.displayName === ERROR_MONITOR_LABEL) return;
  if (claimedByCatch.has(step) && step.settings?.errorHandlingOptions && step.settings.actionName !== 'stopFlow') {
    step.settings.errorHandlingOptions.retryOnFailure = { value: true };
  }
  enableRetry(step.nextAction, seen);
  enableRetry(step.firstLoopAction, seen);
  enableRetry(step.continueOnFailureBranches?.onSuccess, seen);
  enableRetry(step.continueOnFailureBranches?.onFailure, seen);
  for (const child of step.children ?? []) enableRetry(child, seen);
}

function markLinearMonitor(step: any, retry: boolean, seen = new Set<any>()): void {
  if (!step || seen.has(step)) return;
  seen.add(step);
  if (step.displayName === CATCH_ROUTER_LABEL) return;
  if (isFallibleStep(step) && step.settings?.actionName !== 'stopFlow' && step.settings?.errorHandlingOptions) {
    step.settings.errorHandlingOptions.continueOnFailure = { value: true };
    if (retry) step.settings.errorHandlingOptions.retryOnFailure = { value: true };
    claimedByCatch.add(step);
  }
  markLinearMonitor(step.nextAction, retry, seen);
  markLinearMonitor(step.firstLoopAction, retry, seen);
  markLinearMonitor(step.continueOnFailureBranches?.onSuccess, retry, seen);
  for (const child of step.children ?? []) markLinearMonitor(child, retry, seen);
}

/** Primeira mensagem de erro entre os passos deste monitor. */
function catchMessageStep(owners: string[], ctx: Ctx): any {
  const name = nextName(ctx, 'catch_msg');
  const input: Record<string, string> = {};
  owners.forEach((owner, index) => {
    input[`e${index}`] = `{{${owner}['error']['message']}}`;
  });
  const reads = owners.map((_, index) => `inputs.e${index}`).join(', ');
  const code = [
    'export const code = async (inputs) => {',
    `  const messages = [${reads}];`,
    "  const message = messages.find((item) => item !== undefined && item !== null && String(item) !== '') ?? '';",
    '  return { message };',
    '};',
  ].join('\n');
  return codeStep(name, 'Mensagem do catch', input, code, true);
}

function bindCatchMessage(head: any, messagePill: string): any {
  const raw = JSON.stringify(head).split(CATCH_ERROR_TOKEN).join(messagePill);
  return JSON.parse(raw);
}

/** O iPaaS lê a falha no step monitorado, irmão de `output`. */
function catchErrorPill(owners: string[]): string {
  const steps = owners.filter((name) => /^step_\d+$/.test(name));
  const chosen = (steps.length ? steps : owners).filter(Boolean);
  if (!chosen.length) return '';
  if (chosen.length === 1) return `{{${chosen[0]}['error']['message']}}`;
  return chosen.map((name) => `{{${name}['error']['message']}}`).join('');
}

/**
 * O texto `erro` (ou um pill que só republica a mensagem do catch) não resolve
 * no iPaaS. O campo passa a ler `['error']['message']` do step monitorado.
 */
function rewriteCatchErrorLiterals(node: any, pill: string, seen = new Set<any>()): void {
  if (!node || !pill || seen.has(node)) return;
  seen.add(node);
  if (node.settings?.input) replaceErroValues(node.settings.input, pill);
  rewriteCatchErrorLiterals(node.nextAction, pill, seen);
  rewriteCatchErrorLiterals(node.firstLoopAction, pill, seen);
  for (const child of node.children ?? []) rewriteCatchErrorLiterals(child, pill, seen);
  rewriteCatchErrorLiterals(node.continueOnFailureBranches?.onSuccess, pill, seen);
  rewriteCatchErrorLiterals(node.continueOnFailureBranches?.onFailure, pill, seen);
}

function replaceErroValues(value: any, pill: string): void {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) replaceErroValues(item, pill);
    return;
  }
  for (const [key, item] of Object.entries(value)) {
    if (typeof item !== 'string') {
      replaceErroValues(item, pill);
      continue;
    }
    if (item.includes("['error']['message']")) continue;
    if (item === 'erro') {
      value[key] = pill;
      continue;
    }
    if (/:\s*erro\b/.test(item)) {
      value[key] = item.replace(/:\s*erro\b/g, `: ${pill}`);
      continue;
    }
    if (key === 'erro' && item.includes('{{')) value[key] = pill;
  }
}

/** Um router para o catch. As ações, e o stop quando existe, aparecem uma vez. Sem ação ativa o ramo fica vazio: passo com skip não entra. */
function sharedCatchRouter(owners: string[], handler: any | null, ctx: Ctx): any {
  let branch: any = null;
  if (handler) {
    const pill = catchErrorPill(owners);
    if (pill) {
      const bound = bindCatchMessage(handler, pill);
      rewriteCatchErrorLiterals(bound, pill);
      branch = bound;
    } else {
      const message = catchMessageStep(owners, ctx);
      branch = appendToChain(message, bindCatchMessage(handler, `{{${message.name}['message']}}`));
    }
  }
  return {
    name: nextName(ctx, 'catch'),
    skip: false,
    type: 'ROUTER',
    valid: true,
    settings: {
      branches: [
        {
          branchName: 'Cenario de erro',
          branchType: 'CONDITION',
          conditions: owners.map((owner) => [
            { operator: 'EXISTS', firstValue: `{{${owner}['error']['message']}}` },
          ]),
        },
        { branchName: 'Seguiu', branchType: 'FALLBACK' },
      ],
      executionType: 'EXECUTE_FIRST_MATCH',
    },
    children: [branch, null],
    displayName: CATCH_ROUTER_LABEL,
    lastUpdatedDate: NOW,
  };
}

/** Passos deste monitor. Um catch de dentro já ficou com a falha dele. */
function collectMonitorOwners(step: any, names: string[] = [], seen = new Set<any>()): string[] {
  if (!step || seen.has(step)) return names;
  seen.add(step);
  if (step.settings?.actionName === 'stopFlow') return names;
  if (step.displayName === CATCH_ROUTER_LABEL) return names;
  if (step.continueOnFailureBranches || claimedByCatch.has(step)) {
    collectMonitorOwners(step.continueOnFailureBranches?.onSuccess, names, seen);
    collectMonitorOwners(step.nextAction, names, seen);
    collectMonitorOwners(step.firstLoopAction, names, seen);
    return names;
  }
  if (step.firstLoopAction) collectMonitorOwners(step.firstLoopAction, names, seen);
  for (const child of step.children ?? []) collectMonitorOwners(child, names, seen);
  if (isFallibleStep(step) && step.name) names.push(step.name);
  collectMonitorOwners(step.nextAction, names, seen);
  return names;
}

/**
 * Catch com ações. Sucesso segue o bloco. A falha não leva os passos seguintes.
 * O router do cenário de erro fica uma vez, no nextAction do primeiro passo:
 * o motor anda esse nextAction depois do ramo, então qualquer falha da cadeia
 * volta nele. Passo já reivindicado por um monitor de dentro fica como está.
 */
function rewireOpenCatch(step: any, ctx: Ctx, fresh = new Set<any>()): any {
  if (!step) return step;
  if (step.settings?.actionName === 'stopFlow' || step.displayName === CATCH_ROUTER_LABEL) return step;
  if (claimedByCatch.has(step) && !step.continueOnFailureBranches) {
    if (step.nextAction) step.nextAction = rewireOpenCatch(step.nextAction, ctx, fresh);
    if (step.firstLoopAction) step.firstLoopAction = rewireOpenCatch(step.firstLoopAction, ctx, fresh);
    if (Array.isArray(step.children)) {
      step.children = step.children.map((child: any) => rewireOpenCatch(child, ctx, fresh));
    }
    return step;
  }
  if (step.continueOnFailureBranches || claimedByCatch.has(step)) {
    if (step.continueOnFailureBranches?.onSuccess) {
      step.continueOnFailureBranches.onSuccess = rewireOpenCatch(step.continueOnFailureBranches.onSuccess, ctx, fresh);
    }
    return step;
  }
  if (step.firstLoopAction) step.firstLoopAction = rewireOpenCatch(step.firstLoopAction, ctx, fresh);
  if (Array.isArray(step.children)) {
    step.children = step.children.map((child: any) => rewireOpenCatch(child, ctx, fresh));
  }
  const rest = step.nextAction ? rewireOpenCatch(step.nextAction, ctx, fresh) : undefined;
  if (!isFallibleStep(step)) {
    step.nextAction = rest;
    return step;
  }
  step.nextAction = undefined;
  if (step.settings?.errorHandlingOptions) {
    step.settings.errorHandlingOptions.continueOnFailure = { value: true };
  }
  if (rest) step.continueOnFailureBranches = { onSuccess: rest };
  claimedByCatch.add(step);
  fresh.add(step);
  return step;
}

/**
 * Declare escalar sem valor some no fluxo normal. No catch ele é o corpo:
 * um `put` vazio por campo, no ramo de falha do passo do try.
 */
function omittedCatchFailure(handlers: ParsedStep[], ctx: Ctx): any | undefined {
  const steps: any[] = [];
  for (const handler of handlers) {
    if (handler.skip === true) continue;
    const built = nilScalarDeclare(handler, ctx);
    if (built) steps.push(built);
  }
  for (let i = 0; i < steps.length - 1; i++) appendToChain(steps[i], steps[i + 1]);
  return steps[0];
}

function nilScalarDeclare(step: ParsedStep, ctx: Ctx): any | null {
  if (step.provider !== VAR_PROVIDER || step.name !== 'declare_variable') return null;
  const decl = writtenVariable(step, ctx);
  if (!decl || decl.kind !== 'scalar' || !decl.fields.length) return null;
  const name = stepName(step, ctx);
  const display = step.comment || `Gravar variavel "${decl.label}"`;
  let head: any;
  decl.fields.forEach((field, index) => {
    const put = storeActionStep(
      index === 0 ? name : nextName(ctx, 'var_put'),
      'put',
      { key: decl.storeKey || scalarStorageKey(field), value: '', store_scope: STORE_SCOPE },
      decl.fields.length === 1 ? display : `Gravar variavel "${field}"`,
      true,
      false,
      ctx,
    );
    head = appendToChain(head, put);
  });
  return head ?? null;
}

/** O corpo que o router não levou fica no ramo de falha do passo deste try. */
function attachCatchFailure(step: any, failure: any, seen = new Set<any>()): boolean {
  if (!step || seen.has(step) || step.displayName === CATCH_ROUTER_LABEL) return false;
  seen.add(step);
  const ownedByInner =
    step.continueOnFailureBranches?.onFailure || step.nextAction?.displayName === CATCH_ROUTER_LABEL;
  if (ownedByInner || claimedByCatch.has(step)) {
    return attachCatchFailure(step.continueOnFailureBranches?.onSuccess, failure, seen);
  }
  if (isFallibleStep(step)) {
    if (step.settings?.errorHandlingOptions) {
      step.settings.errorHandlingOptions.continueOnFailure = { value: true };
    }
    const branches = step.continueOnFailureBranches ?? {};
    step.continueOnFailureBranches = { ...branches, onFailure: failure };
    claimedByCatch.add(step);
    return true;
  }
  if (attachCatchFailure(step.nextAction, failure, seen)) return true;
  if (attachCatchFailure(step.firstLoopAction, failure, seen)) return true;
  if (attachCatchFailure(step.continueOnFailureBranches?.onSuccess, failure, seen)) return true;
  for (const child of step.children ?? []) {
    if (attachCatchFailure(child, failure, seen)) return true;
  }
  return false;
}

function buildTry(step: ParsedStep, ctx: Ctx): any | null {
  const catchNode = step.children.find((c) => c.keyword === 'catch');
  const handlers = (catchNode?.children ?? []).filter((c) => c.keyword !== 'catch');
  const activeHandlers = handlers.filter((handler) => handler.skip !== true);
  const tryChildren = step.children.filter((c) => c.keyword !== 'catch');
  const isolateTry = activeHandlers.length > 0 && !isStopOnlyCatch(activeHandlers);

  const first = isolateTry
    ? withStoreScope(ctx, true, () => buildChain(tryChildren, ctx))
    : buildChain(tryChildren, ctx);

  const retry = catchRetries(catchNode);
  if (isStopOnlyCatch(activeHandlers)) {
    if (retry && first) enableRetry(first);
    return first ?? null;
  }

  if (!activeHandlers.length) {
    if (!handlers.length) {
      claimCatchBody(first);
      return first ?? null;
    }
    const owners = collectMonitorOwners(first);
    const router = sharedCatchRouter(owners, null, ctx);
    const fresh = new Set<any>();
    const head = rewireOpenCatch(first, ctx, fresh);
    if (head) attachSharedRouter(head, router, new Set(), fresh);
    return head ?? router;
  }

  const handlerHead = withStoreScope(ctx, false, () => buildChain(activeHandlers, ctx));
  if (!handlerHead) {
    const failure = omittedCatchFailure(activeHandlers, ctx);
    if (failure && first) attachCatchFailure(first, failure);
    return first ?? null;
  }
  notePendingJobContext(ctx, lastStepName(first));

  const single = first && countBuiltFallible(first) === 1 && !builtHasRouter(first);
  if (single) {
    const owners = collectMonitorOwners(first);
    const pill = catchErrorPill(owners);
    const handler = pill ? bindCatchMessage(handlerHead, pill) : handlerHead;
    if (pill) rewriteCatchErrorLiterals(handler, pill);
    attachCatchFailure(first, handler);
    if (!handlersIncludeStop(activeHandlers)) catchFallsThrough.add(first);
    if (retry) enableRetry(first);
    return first;
  }

  const owners = collectMonitorOwners(first);
  const router = sharedCatchRouter(owners, handlerHead, ctx);
  if (handlersIncludeStop(activeHandlers)) {
    const fresh = new Set<any>();
    const head = rewireOpenCatch(first, ctx, fresh);
    if (!attachSharedRouter(head, router, new Set(), fresh)) appendToChain(head, router);
    if (retry && head) enableRetry(head);
    return head ?? router;
  }

  markLinearMonitor(first, retry);
  const head = appendToChain(first, router) ?? router;
  catchFallsThrough.add(head);
  return head;
}

/** O router do catch fica no nextAction do primeiro passo falível deste monitor. */
function attachSharedRouter(step: any, router: any, seen = new Set<any>(), fresh = new Set<any>()): boolean {
  if (!step || seen.has(step) || step === router || step.displayName === CATCH_ROUTER_LABEL) return false;
  seen.add(step);
  if (claimedByCatch.has(step) && !fresh.has(step)) {
    if (attachSharedRouter(step.nextAction, router, seen, fresh)) return true;
    if (attachSharedRouter(step.continueOnFailureBranches?.onSuccess, router, seen, fresh)) return true;
    if (attachSharedRouter(step.firstLoopAction, router, seen, fresh)) return true;
    for (const child of step.children ?? []) {
      if (attachSharedRouter(child, router, seen, fresh)) return true;
    }
    return false;
  }
  const ownedByInner =
    step.continueOnFailureBranches?.onFailure || step.nextAction?.displayName === CATCH_ROUTER_LABEL;
  if (ownedByInner) {
    return attachSharedRouter(step.continueOnFailureBranches?.onSuccess, router, seen, fresh);
  }
  if (isFallibleStep(step)) {
    step.nextAction = router;
    return true;
  }
  if (attachSharedRouter(step.nextAction, router, seen, fresh)) return true;
  if (attachSharedRouter(step.firstLoopAction, router, seen, fresh)) return true;
  if (attachSharedRouter(step.continueOnFailureBranches?.onSuccess, router, seen, fresh)) return true;
  for (const child of step.children ?? []) {
    if (attachSharedRouter(child, router, seen, fresh)) return true;
  }
  return false;
}

function describeFilter(filter: WorkatoConditionsInput | undefined): string {
  return (
    conditionsOf(filter)
      .map((item) => `${item?.lhs} ${item?.operand} ${item?.rhs}`)
      .join(' / ') || 'ver receita'
  );
}

/**
 * O `filter` do trigger Workato decide se o job roda. Nenhum piece trigger do
 * AP tem filtro proprio. A traducao fiel e envolver o corpo num ROUTER.
 */
function pureDpPayload(value: unknown): { path?: unknown[]; line?: string } | null {
  if (typeof value !== 'string') return null;
  const match = value.match(PURE_DP);
  if (!match?.[1]) return null;
  try {
    const parsed = JSON.parse(match[1].replace(/\\'/g, "'"));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

const FIELD_ID_EQUALS = new Set(['equals_to', 'equals', 'eq']);

/** `field.id equals <id>` do gatilho card_field_update cabe em fieldIds, não num router. */
function fieldIdEqualsLiteral(cond: WorkatoCondition, triggerAs: string | undefined): string | null {
  const dp = pureDpPayload(cond.lhs);
  if (!dp || !Array.isArray(dp.path)) return null;
  if (dp.path.map((part) => String(part)).join('.') !== 'field.id') return null;
  if (triggerAs && dp.line && String(dp.line) !== triggerAs) return null;
  if (!FIELD_ID_EQUALS.has(String(cond.operand ?? ''))) return null;
  const rhs = String(cond.rhs ?? '').trim();
  return /^\d+$/.test(rhs) ? rhs : null;
}

function hoistCardFieldIdFilter(root: ParsedStep): string[] {
  const conds = conditionsOf(root.filter);
  if (!conds.length) return [];
  const join = String(root.filter?.operand ?? 'and').toLowerCase();
  const ids: string[] = [];
  const rest: WorkatoCondition[] = [];
  for (const cond of conds) {
    const id = fieldIdEqualsLiteral(cond, root.as);
    if (id) ids.push(id);
    else rest.push(cond);
  }
  if (!ids.length) return [];
  if (rest.length && join !== 'and') return [];
  root.filter = rest.length ? { ...root.filter, conditions: rest } : undefined;
  return [...new Set(ids)];
}

function gateOnTriggerFilter(root: ParsedStep, nextAction: any | undefined, ctx: Ctx): any | undefined {
  if (!conditionsOf(root.filter).length) return nextAction;

  const built = buildConditionGroups(root.filter, ctx);
  const name = nextName(ctx, 'trigger_filter');
  const groups = stringifyConditionGroups(resolveFormulas(built.groups, ctx, name) as any[][]);
  const review = built.review || hasTodoMarker(groups);
  ctx.todos.push(
    `TRIGGER FILTER (${name}): a receita só dispara quando ${describeFilter(root.filter)} — ` +
      'virou router em volta do flow. Se a piece do trigger tiver prop equivalente, preferir a prop.',
  );

  const filter = {
    name,
    skip: false,
    type: 'ROUTER',
    valid: !review,
    settings: {
      branches: [
        { branchName: 'Filtro do gatilho', branchType: 'CONDITION', conditions: groups },
        { branchName: 'Senao', branchType: 'FALLBACK' },
      ],
      executionType: 'EXECUTE_FIRST_MATCH',
    },
    children: [nextAction ?? null, null],
    displayName: 'Filtro do gatilho (Workato)',
    lastUpdatedDate: NOW,
  };
  // O CODE das formulas do filtro tem de rodar antes do router, logo depois do
  // gatilho: nao ha onde encaixa-lo dentro do proprio router.
  return prependPendingCode(filter, ctx);
}

function buildTrigger(root: ParsedStep, ctx: Ctx): any {
  noteWorkatoDataTable(ctx, root, 'trigger');
  const opKey = root.opKey ?? `${root.provider}/${root.name}`;
  const entry = withInheritedPropMap(ctx.merged, opKey, lookupMap(ctx.merged, opKey));
  if (String(root.provider ?? '').includes('recipe_function') && root.name === 'execute') {
    ctx.subflowResultLabels = resultLabelsFromSchema(root.input?.result_schema_json);
  }
  const hoistedFieldIds = entry?.target?.name === 'cardFieldUpdated' ? hoistCardFieldIdFilter(root) : [];
  let nextAction = gateOnTriggerFilter(root, buildChain(root.children, ctx), ctx);
  if (collapseOpKey(opKey) === 'teams/bot_command' && entry?.target?.name === 'catch_webhook') {
    nextAction = wrapTeamsBotReply(nextAction, ctx, root);
  }

  if (entry?.target?.kind === 'trigger') {
    const t = entry.target;
    ctx.piecesUsed.add(t.piece);
    let input = convInput(
      resolveZeroPhaseInput(root.input ?? {}, root.phasePickLabel, ctx.phasesByPipe),
      entry,
      ctx,
    );
    if (t.piece === SUBFLOW_PIECE && t.name === 'callableFlow') {
      input = shapeCallableFlow(
        root.input ?? {},
        ctx.omittedRecipeOps ? { execution_datetime: '2026-01-01T00:00:00.000Z' } : {},
      );
    }
    input = fillKnownProps(t, input, root.input ?? {}, ctx);
    nextAction = prependJobContext(nextAction, ctx);
    nextAction = prependCallableParams(nextAction, ctx);
    if (collapseOpKey(opKey) === 'pipefy/new_updated_card' && t.name === 'cardFieldUpdated') {
      pushReviewNote(ctx, 'TRIGGER', NEW_UPDATED_CARD_NOTE, '', 'trigger');
    }
    if (hoistedFieldIds.length && t.name === 'cardFieldUpdated') {
      const current = webhookFieldIds(input.fieldIds);
      const currentIds = current == null ? [] : (Array.isArray(current) ? current : [String(current)]);
      const merged = [...new Set([...currentIds.filter((id) => /^\d+$/.test(id)), ...hoistedFieldIds])];
      if (merged.length === 1) input.fieldIds = merged[0];
      else if (merged.length) input.fieldIds = merged;
    }
    if (t.name === 'cardFieldUpdated' && blankProp(input.fieldIds)) {
      const rawFieldIds = String(root.input?.field_ids ?? '');
      if (/\bphase_\d+/i.test(rawFieldIds)) {
        pushReviewNote(
          ctx,
          'TRIGGER',
          `O gatilho Workato escutava \`${rawFieldIds}\` (fase, não id de campo). No iPaaS \`cardFieldUpdated\` exige id numérico de campo — selecione os campos ou troque o gatilho.`,
          '',
          'trigger',
        );
      } else if (root.sourceLabel) {
        pushReviewNote(
          ctx,
          'TRIGGER',
          `O campo observado pelo gatilho (${root.sourceLabel}) não está no flow. Confira se ele ainda existe no pipe. Se a conta não lê o pipe, peça o id da fase do formulário inicial.`,
          '',
          'trigger',
        );
      }
    }
    if (collapseOpKey(opKey) === 'workato_pub_sub/subscribe_to_topic' && t.name === 'catch_webhook') {
      pushReviewNote(ctx, 'TRIGGER', PUBSUB_WEBHOOK_NOTE, '', 'trigger');
    }
    if (opKey === 'clock/scheduled_event' && t.name === 'cron_expression') {
      const cron = workatoScheduleToCron(root.input);
      if (cron) input.cronExpression = pills(cron, ctx);
      const weeks = biweeklyWeeks(root.input);
      if (weeks) {
        const timezone = String(root.input?.timezone ?? input.timezone ?? 'America/Sao_Paulo');
        input.timezone = timezone;
        const anchor = biweeklyAnchor(root.input?.days_of_week);
        nextAction = biweeklyGate(nextAction, weeks, anchor, timezone);
        pushReviewNote(
          ctx,
          'SCHEDULE',
          `A agenda Workato é a cada ${weeks} semanas. O gatilho dispara toda semana (${cron ?? 'cron semanal'}) em ${timezone}. O passo agenda_semana só deixa seguir na semana certa, contada a partir de ${anchor}.`,
          '',
          'agenda_semana',
        );
      } else {
        if (!input.timezone) input.timezone = 'UTC';
        const note = scheduleCronTodo(root.input, cron ?? '');
        if (note) ctx.todos.push(note);
      }
    }
    // Only constants can be computed before this trigger fires. A pending CODE
    // after it would create a reference to a value unavailable at configuration.
    input = resolveFormulas(input, ctx, 'trigger', root.input, false);
    const missing = waivedMissing(t, input, root.input ?? {}, missingRequiredProps(ctx, t, input));
    noteWaivedPipefyOrg(ctx, t, input, 'trigger');
    if (missing.length) {
      ctx.todos.push(`PROPS (trigger): preencher obrigatorias ausentes: ${missing.join(', ')}.`);
      ctx.diagnostics.push({ category: 'MISSING_PROPERTY', reason: 'MISSING_REQUIRED_PROPERTY', action: 'CHECK_DOCUMENTATION', stepName: 'trigger', count: missing.length });
      noteMissingProps(ctx, 'trigger', t, missing, root.input ?? {});
    }
    return {
      name: 'trigger',
      valid: missing.length === 0,
      displayName: root.name || 'Gatilho',
      nextAction,
      type: 'PIECE_TRIGGER',
      settings: {
        propertySettings: settingsFor(t.piece, t.name, input, ctx, 'trigger'),
        pieceName: t.piece,
        pieceVersion: pieceVersion(ctx, t.piece),
        triggerName: t.name,
        input,
      },
      lastUpdatedDate: NOW,
    };
  }
  ctx.todos.push(`TRIGGER nao mapeado: "${opKey}" -> definir mapa.`);
  ctx.diagnostics.push({
    category: 'UNSUPPORTED_OPERATION',
    reason: 'UNMAPPED_OPERATION',
    action: 'CHECK_DOCUMENTATION',
    stepName: 'trigger',
  });
  const recipeOps = collapseOpKey(opKey).startsWith('workato_app/');
  ctx.piecesUsed.add(WEBHOOK_PIECE);
  pushReviewNote(
    ctx,
    'TRIGGER',
    recipeOps
      ? RECIPE_OPS_NOTE
      : `Gatilho Workato \`${collapseOpKey(opKey)}\` não tem equivalente; ${UNMAPPED_TRIGGER_PLACEHOLDER_SNIPPET}. Configure o sistema de origem para chamar este endpoint ou escolha o gatilho correto.`,
    '',
    'trigger',
  );
  nextAction = prependJobContext(nextAction, ctx);
  return {
    name: 'trigger',
    valid: !recipeOps,
    displayName: root.name || 'Gatilho',
    nextAction,
    type: 'PIECE_TRIGGER',
    settings: {
      propertySettings: { authType: { type: 'MANUAL' } },
      pieceName: WEBHOOK_PIECE,
      pieceVersion: pieceVersion(ctx, WEBHOOK_PIECE),
      triggerName: 'catch_webhook',
      input: { authType: 'none' },
    },
    lastUpdatedDate: NOW,
  };
}

function collectLoopedListLines(step: ParsedStep, out: Set<string>): void {
  if (step.keyword === 'foreach' && step.source) {
    const line = firstPill(step.source)?.line;
    if (line) out.add(String(line));
  }
  for (const child of step.children) collectLoopedListLines(child, out);
}

function collectAmbiguousAliases(root: ParsedStep): Set<string> {
  const seen = new Set<string>();
  const ambiguous = new Set<string>();
  const visit = (step: ParsedStep) => {
    if (step.as) {
      if (seen.has(step.as)) ambiguous.add(step.as);
      seen.add(step.as);
    }
    step.children.forEach(visit);
  };
  visit(root);
  return ambiguous;
}

/** Audit every generated consumer, including trigger, CODE and nested branches.
 * Only generated names and counts enter this diagnostic, never source payloads.
 */
/** Compiled formulas, trigger filters and compiled routers stay visible without failing the flow.
 * A broken condition still marks the generated step `valid: false`, which blocks separately.
 */
function isNonBlockingReviewTodo(todo: string): boolean {
  if (todo.startsWith('FORMULA (')) return true;
  if (todo.startsWith('LISTA (') && todo.includes('Conferir se era para iterar.')) return true;
  if (todo.startsWith('TRIGGER FILTER (')) return true;
  if (todo.startsWith('DESATIVADO (')) return true;
  if (todo.startsWith('OPERANDO (')) return true;
  if (todo.startsWith('LOOKUP (')) return true;
  if (todo.startsWith('SUBFLOW (')) return true;
  if (todo.startsWith('REVIEW (') && todo.includes('teto artificial da adaptacao condicional')) return true;
  if (
    todo.startsWith('ROUTER (') &&
    (todo.includes('"elsif" viraram ramos do router') ||
      todo.includes('todos os ramos terminam em "stop"') ||
      todo.includes('lê um passo de um if anterior'))
  ) {
    return true;
  }
  return false;
}

/** Steps with valid:false block the flow. Review-only diagnostics do not. */
function treeHasInvalidStep(step: any): boolean {
  if (!step) return false;
  if (step.valid === false) return true;
  const branches = step.continueOnFailureBranches;
  return treeHasInvalidStep(step.nextAction)
    || treeHasInvalidStep(step.firstLoopAction)
    || (step.children ?? []).some((child: any) => treeHasInvalidStep(child))
    || treeHasInvalidStep(step.onFailureAction)
    || treeHasInvalidStep(branches?.onSuccess)
    || treeHasInvalidStep(branches?.onFailure);
}

function stepHasTodoReviewNote(ctx: Ctx, stepName: string): boolean {
  const kinds = new Set<PendingCanvasNote['kind']>(['UNMAPPED', 'EMAIL', 'SMS', 'REPEAT']);
  return ctx.canvasNotes.some((note) => note.anchorStepName === stepName && kinds.has(note.kind));
}

function auditConversion(step: any, ctx: Ctx): void {
  if (!step) return;
  if (ctx.diagnostics.some((item) => item.stepName === step.name && item.category === 'CODE_TRANSLATION_REQUIRED')) {
    step.valid = false;
  }
  if (step.settings?.pieceName === TODO_PIECE) {
    const controlFlow = step.settings?.actionName === REPEAT_ACTION;
    if (!ctx.diagnostics.some((item) => item.stepName === step.name && item.category === 'UNSUPPORTED_OPERATION')) {
      ctx.diagnostics.push({
        category: 'UNSUPPORTED_OPERATION',
        reason: controlFlow ? 'CONTROL_FLOW_UNSUPPORTED' : 'UNMAPPED_OPERATION',
        action: controlFlow ? 'PRODUCT_DECISION' : 'CHECK_DOCUMENTATION',
        stepName: step.name,
      });
    }
    if (!controlFlow && !stepHasTodoReviewNote(ctx, step.name)) {
      const meta = ctx.todoStepMeta.get(step.name);
      const opKey = meta?.opKey || 'desconhecido';
      const display = meta?.displayName || step.displayName || step.name;
      pushReviewNote(
        ctx,
        'UNMAPPED',
        `Passo \`${step.name}\` (\`${display}\`). Operação Workato \`${opKey}\` não tem piece equivalente no iPaaS. O passo ficou como TODO; reimplementar manualmente.`,
        '',
        step.name,
      );
    }
  }
  const unresolved: string[] = [];
  collectTodoMarkers(step.settings?.input, '', unresolved);
  if (unresolved.length) {
    step.valid = false;
    ctx.todos.push(`CONVERSION (${step.name}): ${unresolved.length} referencia(s) nao resolvida(s); revisao obrigatoria.`);
    const hasKind = (value: unknown, kind: 'formula' | 'reference'): boolean => {
      if (typeof value === 'string') return containsMigrationMarker(value, kind);
      if (Array.isArray(value)) return value.some((item) => hasKind(item, kind));
      if (value && typeof value === 'object') {
        return Object.entries(value).some(([key, item]) => hasKind(key, kind) || hasKind(item, kind));
      }
      return false;
    };
    if (hasKind(step.settings?.input, 'reference')) {
      ctx.diagnostics.push({ category: 'DATAPILL_SCHEMA', reason: 'UNRESOLVED_REFERENCE', action: 'NEEDS_CONTEXT', stepName: step.name });
    }
    if (hasKind(step.settings?.input, 'formula')) {
      ctx.diagnostics.push({ category: 'FORMULA', reason: 'UNCOMPILED_FORMULA', action: 'CHECK_DOCUMENTATION', stepName: step.name });
    }
  }
  if (step.valid === false && !ctx.todos.length) {
    ctx.todos.push(`CONVERSION (${step.name}): etapa incompleta; revisao obrigatoria.`);
  }
  if (step.valid === false && !ctx.diagnostics.some((item) => item.stepName === step.name)) {
    ctx.diagnostics.push({ category: 'MANUAL_REVIEW', reason: 'INCOMPLETE_STEP', action: 'MANUAL_REVIEW', stepName: step.name });
  }
  auditConversion(step.nextAction, ctx);
  auditConversion(step.firstLoopAction, ctx);
  for (const child of step.children ?? []) auditConversion(child, ctx);
  auditConversion(step.onFailureAction, ctx);
  auditConversion(step.continueOnFailureBranches?.onSuccess, ctx);
  auditConversion(step.continueOnFailureBranches?.onFailure, ctx);
}

function dpPayload(fragment: string): any | null {
  try {
    const value = JSON.parse(fragment.replace(/\\'/g, "'"));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/** `size` que é `<array>.length` / `.size` / `.count` ou pill com `path_element_type: 'size'`. */
function sizedArrayLength(input: Record<string, any>): { raw: string; dp: any } | null {
  const keys = Object.keys(input).filter((key) => {
    const value = input[key];
    return value != null && value !== '' && value !== '=skip';
  });
  if (keys.length !== 1 || keys[0] !== 'size') return null;
  const raw = String(input.size).trim().replace(/^=\s*/, '');
  const methodMatch = raw.match(/^(?:#\{)?_dp\('((?:\\'|[^'])*)'\)\}?\.(?:length|size|count)(?:\(\))?$/);
  if (methodMatch) {
    const dp = dpPayload(methodMatch[1]!);
    if (!dp || !Array.isArray(dp.path)) return null;
    return { raw: methodMatch[1]!, dp };
  }
  const sizePillMatch = raw.match(/^(?:#\{)?_dp\('((?:\\'|[^'])*)'\)\}?$/);
  if (sizePillMatch) {
    const dp = dpPayload(sizePillMatch[1]!);
    if (!dp || !Array.isArray(dp.path) || !dp.path.length) return null;
    const last = dp.path[dp.path.length - 1];
    if (last && typeof last === 'object' && last.path_element_type === 'size') {
      const arrayDp = { ...dp, path: dp.path.slice(0, -1) };
      return { raw: JSON.stringify(arrayDp), dp: arrayDp };
    }
  }
  return null;
}

function sameDataPill(left: any, right: any): boolean {
  return !!left && !!right
    && left.pill_type === right.pill_type
    && left.provider === right.provider
    && String(left.line ?? '') === String(right.line ?? '')
    && JSON.stringify(left.path ?? null) === JSON.stringify(right.path ?? null);
}

function foreachSourceListLine(source: string | undefined): string | null {
  if (!source) return null;
  const match = source.match(/_dp\('((?:\\'|[^'])*)'\)/);
  if (!match) return null;
  const dp = dpPayload(match[1]!);
  if (!dp || !Array.isArray(dp.path) || dp.path[0] !== 'list') return null;
  return dp.line == null ? null : String(dp.line);
}

const LIST_INDEX_SUBSCRIPT = /_dp\('((?:\\'|[^'])*)'\)\[_dp\('((?:\\'|[^'])*)'\)\]/g;

function rewriteIndexSizedStrings(
  step: ParsedStep,
  foreachAs: string,
  arrayDp: any,
  itemPill: string,
  apply: boolean,
): { hits: number; foreign: boolean } {
  let hits = 0;
  let foreign = false;
  const visit = (value: string, set: (next: string) => void) => {
    const indexes = [...value.matchAll(/_dp\('((?:\\'|[^'])*)'\)/g)];
    for (const found of indexes) {
      const dp = dpPayload(found[1]!);
      if (dp?.pill_type === 'foreach_meta' && dp.key === 'index' && String(dp.line) === foreachAs) {
        const at = found.index ?? 0;
        const before = value.slice(0, at);
        if (!/_dp\('(?:\\'|[^'])*'\)\[$/.test(before)) foreign = true;
      }
    }
    LIST_INDEX_SUBSCRIPT.lastIndex = 0;
    const next = value.replace(LIST_INDEX_SUBSCRIPT, (whole, arrayRaw: string, indexRaw: string) => {
      const index = dpPayload(indexRaw);
      if (!(index?.pill_type === 'foreach_meta' && index.key === 'index' && String(index.line) === foreachAs)) {
        return whole;
      }
      if (!sameDataPill(dpPayload(arrayRaw), arrayDp)) {
        foreign = true;
        return whole;
      }
      hits += 1;
      return apply ? itemPill : whole;
    });
    if (apply && next !== value) set(next.replace(/^=\s*(#\{_dp\()/, '$1'));
  };
  const walkValue = (holder: any) => {
    if (typeof holder === 'string') return;
    if (Array.isArray(holder)) {
      holder.forEach((item, index) => {
        if (typeof item === 'string') visit(item, (next) => { holder[index] = next; });
        else walkValue(item);
      });
      return;
    }
    if (!holder || typeof holder !== 'object') return;
    for (const key of Object.keys(holder)) {
      const value = holder[key];
      if (typeof value === 'string') visit(value, (next) => { holder[key] = next; });
      else walkValue(value);
    }
  };
  for (const child of step.children) {
    walkValue(child.input);
    walkValue(child.filter);
    const nested = rewriteIndexSizedStrings(child, foreachAs, arrayDp, itemPill, apply);
    hits += nested.hits;
    foreign = foreign || nested.foreign;
  }
  return { hits, foreign };
}

function stepReferencesLine(step: ParsedStep, line: string, skip: ParsedStep): boolean {
  if (step !== skip) {
    const blob = JSON.stringify({ input: step.input, source: step.source, filter: step.filter });
    if (blob.includes(`"line":"${line}"`) || blob.includes(`\\"line\\":\\"${line}\\"`)) return true;
  }
  return step.children.some((child) => stepReferencesLine(child, line, skip));
}

function withPillPath(value: string, path: unknown[]): string | null {
  const match = value.match(PURE_DP);
  const dp = match ? dpPayload(match[1]!) : null;
  if (!dp) return null;
  return `#{_dp('${JSON.stringify({ ...dp, path }).replace(/'/g, "\\'")}')}`;
}

/**
 * `read_file` que só alimenta `parse_csv`: o `read_csv_file` baixa a URL e o GET sai.
 * O `csv_content` passa a ser a URL do `read_file`.
 */
function fileBase64Pill(line: string): string {
  return `#{_dp('${JSON.stringify({
    pill_type: 'output',
    provider: 'file_connector',
    line,
    path: ['base64'],
  })}')}`;
}

function rewriteFilePill(value: any, line: string): void {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      if (typeof item === 'string') {
        if (item.includes(line)) value[index] = fileBase64Pill(line);
      } else rewriteFilePill(item, line);
    });
    return;
  }
  for (const key of Object.keys(value)) {
    const item = value[key];
    if (typeof item === 'string') {
      if (item.includes(line)) value[key] = fileBase64Pill(line);
    } else rewriteFilePill(item, line);
  }
}

/** `read_file` cujo corpo alimenta Python ou Ruby vira file-helper base64. A opção `base64` existe na piece. */
function retargetCodeFileReads(root: ParsedStep, marked: WeakSet<ParsedStep>): void {
  const reads = new Map<string, ParsedStep>();
  const codes: ParsedStep[] = [];
  const walk = (step: ParsedStep) => {
    const op = step.opKey ? collapseOpKey(step.opKey) : '';
    if (!step.skip && step.as && op === 'file_connector/read_file') reads.set(step.as, step);
    if (!step.skip && (op.endsWith('/invoke_custom_py_code') || op.endsWith('/invoke_custom_ruby_code'))) {
      codes.push(step);
    }
    step.children.forEach(walk);
  };
  walk(root);
  for (const code of codes) {
    const blob = JSON.stringify(code.input?.code_input ?? {});
    for (const [line, read] of reads) {
      if (!blob.includes(line)) continue;
      marked.add(read);
      rewriteFilePill(code.input?.code_input, line);
    }
  }
}

function absorbReadFileIntoParseCsv(root: ParsedStep, absorbed: Set<ParsedStep>): void {
  const reads = new Map<string, ParsedStep>();
  const parses: ParsedStep[] = [];
  const walk = (step: ParsedStep) => {
    const op = step.opKey ? collapseOpKey(step.opKey) : '';
    if (
      !step.skip &&
      step.as &&
      op === 'file_connector/read_file' &&
      typeof step.input?.url === 'string' &&
      step.input.url.trim()
    ) {
      reads.set(step.as, step);
    }
    if (!step.skip && op === 'csv_parser/parse_csv') parses.push(step);
    step.children.forEach(walk);
  };
  walk(root);
  for (const parse of parses) {
    const line = readFileContentLine(parse.input?.csv_content);
    if (!line) continue;
    const read = reads.get(line);
    if (!read?.as) continue;
    parse.input = { ...(parse.input ?? {}), csv_content: read.input.url };
    if (!stepReferencesLine(root, read.as, read)) absorbed.add(read);
  }
}

/**
 * `uploadAttachment` aceita URL ou data URI, não o corpo binário do HTTP GET.
 * read_file que alimenta o upload: o `attachment` recebe a URL; o GET sai se ninguém mais lê o arquivo.
 * zipFiles e o Code de CSV já entregam o arquivo: o upload lê o step inteiro / o `dataUri`.
 */
function planFileTransport(root: ParsedStep, merged: Record<string, MapEntry>): Set<ParsedStep> {
  const reads = new Map<string, ParsedStep>();
  const zips = new Set<string>();
  const csvs = new Set<string>();
  const uploads: Array<{ step: ParsedStep; key: string }> = [];
  const walk = (step: ParsedStep) => {
    const op = step.opKey ? collapseOpKey(step.opKey) : '';
    if (!step.skip && step.as) {
      if (op === 'file_connector/read_file' && typeof step.input?.url === 'string' && step.input.url.trim()) reads.set(step.as, step);
      if (op === 'file_connector/compress_file') zips.add(step.as);
      if (op === 'csv_parser/create_csv_lines' && csvLinesPlan(step.input)) csvs.add(step.as);
    }
    const entry = step.opKey && !step.skip ? lookupMap(merged, step.opKey) : undefined;
    if (entry?.target?.piece === PIPEFY_PIECE && entry.target.name === 'uploadAttachment') {
      const key = Object.entries(entry.propMap ?? {}).find(([, prop]) => prop === 'attachment')?.[0] ?? 'attachment';
      uploads.push({ step, key });
    }
    step.children.forEach(walk);
  };
  walk(root);

  const fed = new Set<ParsedStep>();
  for (const { step, key } of uploads) {
    const value = step.input?.[key];
    if (typeof value !== 'string') continue;
    const match = value.match(PURE_DP);
    const dp = match ? dpPayload(match[1]!) : null;
    const line = dp?.line == null ? '' : String(dp.line);
    const read = reads.get(line);
    let next: string | null = null;
    if (read) {
      next = read.input.url;
      fed.add(read);
    } else if (zips.has(line)) {
      next = withPillPath(value, []);
    } else if (csvs.has(line)) {
      next = withPillPath(value, ['dataUri']);
    }
    if (next != null) step.input = { ...step.input, [key]: next };
  }
  const absorbed = new Set<ParsedStep>();
  for (const read of fed) {
    if (!stepReferencesLine(root, read.as!, read)) absorbed.add(read);
  }
  return absorbed;
}

/**
 * `create_list` só com `size = array.length` gera lista vazia. O foreach usa o
 * índice para ler `array[index]`. O loop passa a iterar o array e o índice vira o item.
 * Tamanho literal continua lista vazia: não há elementos para recuperar.
 */
function retargetSizedListForeach(root: ParsedStep): Set<string> {
  const elided = new Set<string>();
  const lists: Array<{ line: string; raw: string; dp: any; step: ParsedStep }> = [];
  const walk = (step: ParsedStep) => {
    const op = step.opKey ? collapseOpKey(step.opKey) : '';
    if (op === 'workato_list/create_list' && step.as && !step.skip) {
      const sized = sizedArrayLength(step.input ?? {});
      if (sized) lists.push({ line: step.as, raw: sized.raw, dp: sized.dp, step });
    }
    step.children.forEach(walk);
  };
  walk(root);
  for (const list of lists) {
    const foreaches: ParsedStep[] = [];
    const find = (step: ParsedStep) => {
      if (step.keyword === 'foreach' && foreachSourceListLine(step.source) === list.line) foreaches.push(step);
      step.children.forEach(find);
    };
    find(root);
    if (foreaches.length !== 1 || !foreaches[0]!.as) continue;
    const foreach = foreaches[0]!;
    const itemPill = `#{_dp('${JSON.stringify({
      pill_type: 'output',
      provider: 'foreach',
      line: foreach.as,
      path: [],
    })}')}`;
    const planned = rewriteIndexSizedStrings(foreach, foreach.as!, list.dp, itemPill, false);
    if (!planned.hits || planned.foreign) continue;
    rewriteIndexSizedStrings(foreach, foreach.as!, list.dp, itemPill, true);
    foreach.source = `#{_dp('${list.raw}')}`;
    if (!stepReferencesLine(root, list.line, list.step)) {
      list.step.skip = true;
      elided.add(list.line);
    }
  }
  return elided;
}

const PAIR_ITEM_KEY = 'item';

const GENERIC_LIST_SEGMENTS = new Set(['document', 'array', 'list', 'items', 'list_items', 'itens']);

/** Nome da lista no par: último segmento do path que não é envelope (`document.array`, `list`). */
function pairKey(dp: any, used: Set<string>, steps: Map<string, ParsedStep>): string {
  let path: unknown[] = Array.isArray(dp?.path) ? dp.path : [];
  const owner = dp?.line != null ? steps.get(String(dp.line)) : undefined;
  const split = owner?.opKey && isJsonParseOp(collapseOpKey(owner.opKey)) ? splitDocumentSource(owner.input ?? {}) : null;
  if (split) {
    const source = dpPayload(split.pill.replace(/^_dp\('/, '').replace(/'\)$/, ''));
    if (Array.isArray(source?.path)) path = source.path;
  }
  const segments = path.filter((seg): seg is string => typeof seg === 'string' && !GENERIC_LIST_SEGMENTS.has(seg));
  let key = String(segments.at(-1) ?? '').replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, '') || 'lista';
  if (/^\d/.test(key)) key = `lista_${key}`;
  let candidate = key;
  for (let n = 2; used.has(candidate); n++) candidate = `${key}_${n}`;
  used.add(candidate);
  return candidate;
}

/** Strings de input, filtro e source dos descendentes de `step`. */
function rewriteDescendantStrings(step: ParsedStep, visit: (value: string) => string): void {
  const walk = (holder: any) => {
    if (Array.isArray(holder)) {
      holder.forEach((item, index) => {
        if (typeof item === 'string') holder[index] = visit(item);
        else walk(item);
      });
      return;
    }
    if (!holder || typeof holder !== 'object') return;
    for (const key of Object.keys(holder)) {
      const value = holder[key];
      if (typeof value === 'string') holder[key] = visit(value);
      else walk(value);
    }
  };
  for (const child of step.children) {
    walk(child.input);
    walk(child.filter);
    if (typeof child.source === 'string') child.source = visit(child.source);
    rewriteDescendantStrings(child, visit);
  }
}

function isForeachIndex(raw: string, foreachAs: string): boolean {
  const index = dpPayload(raw);
  return index?.pill_type === 'foreach_meta' && index.key === 'index' && String(index.line) === foreachAs;
}

/**
 * Foreach que lê outra lista por `lista[Index]`. O Index do Workato começa em 0
 * e o do loop do iPaaS em 1: o loop passa a iterar pares `{ item, <lista>: lista[i] }`
 * e o corpo lê só o item. `create_list` que só dimensionava o foreach sai.
 */
function pairForeignIndexedLists(root: ParsedStep, elided: Set<string>): void {
  const sizedLists = new Map<string, { raw: string; dp: any; step: ParsedStep }>();
  const foreaches: ParsedStep[] = [];
  const steps = new Map<string, ParsedStep>();
  const walk = (step: ParsedStep) => {
    const op = step.opKey ? collapseOpKey(step.opKey) : '';
    if (step.as) steps.set(step.as, step);
    if (op === 'workato_list/create_list' && step.as && !step.skip) {
      const sized = sizedArrayLength(step.input ?? {});
      if (sized) sizedLists.set(step.as, { raw: sized.raw, dp: sized.dp, step });
    }
    if (step.keyword === 'foreach' && step.as && step.source && !step.skip) foreaches.push(step);
    step.children.forEach(walk);
  };
  walk(root);

  for (const foreach of foreaches) {
    const foreachAs = foreach.as!;
    const sourceMatch = foreach.source!.trim().match(/^(?:#\{)?_dp\('((?:\\'|[^'])*)'\)\}?$/);
    const sourceDp = sourceMatch ? dpPayload(sourceMatch[1]!) : null;
    if (!sourceMatch || !sourceDp) continue;
    const sizedLine = foreachSourceListLine(foreach.source);
    const sized = sizedLine ? sizedLists.get(sizedLine) : undefined;
    const baseRaw = sized ? sized.raw : sourceMatch[1]!;
    const baseDp = sized ? sized.dp : sourceDp;

    const foreign: Array<{ raw: string; dp: any }> = [];
    rewriteDescendantStrings(foreach, (value) => {
      for (const found of value.matchAll(LIST_INDEX_SUBSCRIPT)) {
        if (!isForeachIndex(found[2]!, foreachAs)) continue;
        const array = dpPayload(found[1]!);
        if (!array || sameDataPill(array, baseDp) || foreign.some((item) => sameDataPill(item.dp, array))) continue;
        foreign.push({ raw: found[1]!, dp: array });
      }
      return value;
    });
    if (!foreign.length) continue;

    const used = new Set([PAIR_ITEM_KEY]);
    const lists = foreign.map((item) => ({ ...item, key: pairKey(item.dp, used, steps) }));
    const itemPill = (path: unknown[]) =>
      `_dp('${JSON.stringify({ pill_type: 'output', provider: 'foreach', line: foreachAs, path })}')`;
    rewriteDescendantStrings(foreach, (value) => {
      let next = value.replace(/_dp\('((?:\\'|[^'])*)'\)(?!\[_dp\()/g, (whole, raw: string) => {
        const dp = dpPayload(raw);
        if (!dp || !Array.isArray(dp.path)) return whole;
        if (dp.pill_type === 'output' && dp.provider === 'foreach' && String(dp.line) === foreachAs) {
          // Lista de texto: a Workato chama o item de `value`; no par ele é o próprio item.
          const rest = dp.path.length === 1 && dp.path[0] === 'value' ? [] : dp.path;
          return itemPill([PAIR_ITEM_KEY, ...rest]);
        }
        const at = dp.path.findIndex((seg: any) => seg?.path_element_type === 'current_item');
        if (at >= 0 && sameDataPill({ ...dp, path: dp.path.slice(0, at) }, baseDp)) {
          return itemPill([PAIR_ITEM_KEY, ...dp.path.slice(at + 1)]);
        }
        return whole;
      });
      LIST_INDEX_SUBSCRIPT.lastIndex = 0;
      next = next.replace(LIST_INDEX_SUBSCRIPT, (whole, arrayRaw: string, indexRaw: string) => {
        if (!isForeachIndex(indexRaw, foreachAs)) return whole;
        const array = dpPayload(arrayRaw);
        if (sameDataPill(array, baseDp)) return itemPill([PAIR_ITEM_KEY]);
        const list = lists.find((item) => sameDataPill(item.dp, array));
        return list ? itemPill([list.key]) : whole;
      });
      if (next === value) return value;
      return next.replace(/^=\s*(_dp\('(?:\\'|[^'])*'\))\s*$/, '#{$1}');
    });

    foreach.indexPairs = lists.map((item) => ({ key: item.key, pill: `#{_dp('${item.raw}')}` }));
    foreach.source = `#{_dp('${baseRaw}')}`;
    if (sized && sizedLine && !stepReferencesLine(root, sizedLine, sized.step)) {
      sized.step.skip = true;
      elided.add(sizedLine);
    }
  }
}

function indexPairsCode(keys: string[]): string {
  return [
    '/**',
    ' * O Index do Workato começa em 0 e o do loop do iPaaS em 1.',
    ' * Cada item do loop já traz o valor da outra lista na mesma posição.',
    ' */',
    'export const code = async (inputs) => {',
    '  const lista = (valor) => {',
    '    let itens = valor;',
    "    if (typeof itens === 'string') {",
    "      try { itens = JSON.parse(itens); } catch { itens = itens === '' ? [] : [itens]; }",
    '    }',
    '    if (!Array.isArray(itens)) return itens == null ? [] : [itens];',
    '    return itens.map((item) => {',
    "      if (typeof item !== 'string' || !/^\\s*[[{]/.test(item)) return item;",
    '      try { return JSON.parse(item); } catch { return item; }',
    '    });',
    '  };',
    `  const base = lista(inputs[${JSON.stringify(PAIR_ITEM_KEY)}]);`,
    ...keys.map((key, i) => `  const lista${i + 1} = lista(inputs[${JSON.stringify(key)}]);`),
    '  const pares = base.map((item, i) => ({',
    `    ${JSON.stringify(PAIR_ITEM_KEY)}: item,`,
    ...keys.map((key, i) => `    ${JSON.stringify(key)}: lista${i + 1}[i],`),
    '  }));',
    '  return { pares };',
    '};',
  ].join('\n');
}

function recipeUsesTeams(step: ParsedStep): boolean {
  const op = collapseOpKey(step.opKey ?? `${step.provider ?? ''}/${step.name ?? ''}`);
  if (op.startsWith('teams/')) return true;
  return step.children?.some(recipeUsesTeams) ?? false;
}

function collectPipefyDefaults(
  root: ParsedStep,
  phasesByPipe: PipePhase[],
): { orgId?: string; pipeId?: string; phaseToPipe: Map<string, string> } {
  const orgs = new Set<string>();
  const pipes = new Set<string>();
  const phaseToPipe = new Map<string, string>();
  const phaseConflicts = new Set<string>();
  for (const entry of phasesByPipe) {
    const prev = phaseToPipe.get(entry.phaseId);
    if (prev && prev !== entry.pipeId) {
      phaseToPipe.delete(entry.phaseId);
      phaseConflicts.add(entry.phaseId);
    } else if (!phaseConflicts.has(entry.phaseId)) {
      phaseToPipe.set(entry.phaseId, entry.pipeId);
    }
  }
  const visit = (step: ParsedStep): void => {
    const op = collapseOpKey(step.opKey ?? `${step.provider ?? ''}/${step.name ?? ''}`);
    if (op.startsWith('pipefy/') && step.input) {
      const org = step.input.organization_id;
      if (org != null && String(org).trim() && !String(org).includes('#{')) orgs.add(String(org).trim());
      const pipe = step.input.pipe_id;
      if (pipe != null && String(pipe).trim() && !String(pipe).includes('#{')) pipes.add(String(pipe).trim());
    }
    step.children?.forEach(visit);
  };
  visit(root);
  return {
    ...(orgs.size === 1 ? { orgId: [...orgs][0] } : {}),
    ...(pipes.size === 1 ? { pipeId: [...pipes][0] } : {}),
    phaseToPipe,
  };
}

export function buildFlow(recipe: ParsedRecipe, merged: Record<string, MapEntry>, kb: Kb): BuildResult {
  NOW = new Date().toISOString();
  const ctx: Ctx = {
    merged,
    kb: new Map(kb.pieces.map((p) => [p.name, p])),
    asToName: new Map(),
    ambiguousAs: collectAmbiguousAliases(recipe.root),
    skippedAs: new Set(),
    preserveSkipped: recipeUsesTeams(recipe.root),
    teamsBotTriggerAs: collapseOpKey(`${recipe.root.provider ?? ''}/${recipe.root.name ?? ''}`) === 'teams/bot_command'
      ? recipe.root.as
      : undefined,
    loopedListLines: new Set(),
    loopScope: [],
    piecesUsed: new Set(),
    todos: [],
    diagnostics: [],
    canvasNotes: [],
    recipeName: recipe.name,
    recipeId: recipe.workatoId,
    jobContextHits: emptyHits(),
    jobContextNoted: emptyHits(),
    counter: { n: 1 },
    nameSeq: 0,
    takenNames: new Set(['job_now', 'job_run', 'agenda_semana', 'agenda_quinzena']),
    pendingCode: [],
    vars: indexVariables(recipe.root),
    storeGetCache: new Map(),
    storeRecentValue: new Map(),
    storeWriteTrackers: [],
    subflowResultLabels: new Map(),
    phasesByPipe: recipe.phasesByPipe ?? [],
    pipefyDefaults: collectPipefyDefaults(recipe.root, recipe.phasesByPipe ?? []),
    notedSheetNames: new Set(),
    connectionsByProvider: recipe.connectionsByProvider ?? {},
    projectVariables: new Map(),
    notedDataTableIds: new Set(),
    lookupTables: new Map(),
    lookupFindSteps: new Set(),
    todoStepMeta: new Map(),
    elidedSizedCreateLists: new Set(),
    absorbedSteps: new Set(),
    catchFieldGaps: new Set(),
    base64FileReads: new WeakSet(),
  };
  ctx.elidedSizedCreateLists = retargetSizedListForeach(recipe.root);
  pairForeignIndexedLists(recipe.root, ctx.elidedSizedCreateLists);
  collectLoopedListLines(recipe.root, ctx.loopedListLines);
  ctx.absorbedSteps = planFileTransport(recipe.root, merged);
  absorbReadFileIntoParseCsv(recipe.root, ctx.absorbedSteps);
  retargetCodeFileReads(recipe.root, ctx.base64FileReads);
  assignNames(recipe.root, ctx, true);
  if (ctx.ambiguousAs.size) {
    ctx.todos.push(`SOURCE: ${ctx.ambiguousAs.size} origem(ns) ambigua(s); aliases duplicados exigem revisao.`);
    ctx.diagnostics.push({ category: 'DATAPILL_SCHEMA', reason: 'AMBIGUOUS_SOURCE', action: 'NEEDS_CONTEXT', count: ctx.ambiguousAs.size });
  }
  const trigger = buildTrigger(recipe.root, ctx);
  liftFlowSecrets(trigger, ctx);
  noteStartFormPhase(trigger, ctx);
  noteGoogleSheetsTextSheetId(trigger, ctx);
  notePipedriveCustomApiV1(trigger, ctx);
  notePipefyApiInCode(trigger, ctx);
  rebaseForeachIndexInCode(trigger);
  notePendingJobContext(ctx, lastStepName(trigger));
  noteProjectVariables(ctx, lastStepName(trigger));
  auditConversion(trigger, ctx);
  noteLookupHandover(ctx);
  pruneContradictoryNotes(trigger, ctx);
  if (ctx.catchFieldGaps.size) {
    pushReviewNote(
      ctx,
      'CATCH',
      `Campos do catch sem equivalente no iPaaS (${[...ctx.catchFieldGaps].join(', ')}). O valor ficou vazio.`,
      '',
      lastStepName(trigger),
    );
  }
  if (ctx.todos.length && !ctx.diagnostics.length) {
    ctx.diagnostics.push({ category: 'MANUAL_REVIEW', reason: 'REVIEW_PENDING', action: 'MANUAL_REVIEW', count: ctx.todos.length });
  }

  const flow = {
    name: recipe.name,
    type: 'SHARED',
    summary: '',
    description: recipe.description ?? '',
    tags: [],
    blogUrl: '',
    metadata: {},
    author: 'workato-migration',
    categories: [],
    pieces: [...ctx.piecesUsed].sort(),
    flows: [
      {
        displayName: recipe.name,
        trigger,
        valid: !ctx.todos.some((todo) => !isNonBlockingReviewTodo(todo))
          && !ctx.diagnostics.some(isBlockingDiagnostic)
          && !treeHasInvalidStep(trigger),
        schemaVersion: '20',
        notes: placeCanvasNotes(trigger, ctx.canvasNotes),
      },
    ],
    status: 'PUBLISHED',
  };
  assertFlowGraphIntegrity(trigger);
  return { flow: bracketizePills(flow), todos: [...new Set(ctx.todos)], diagnostics: uniqueDiagnostics(ctx.diagnostics) };
}

const GRAPH_LINKS = ['nextAction', 'firstLoopAction', 'onFailureAction'] as const;

/** O canvas identifica o nó pelo `name`. Nome repetido, ciclo ou o mesmo objeto em dois pais não importa. */
export function assertFlowGraphIntegrity(trigger: any): void {
  const names: string[] = [];
  const seen = new Set<any>();
  const problems: string[] = [];
  const visit = (node: any, stack: Set<any>) => {
    if (!node || typeof node !== 'object') return;
    if (stack.has(node)) {
      problems.push('ciclo');
      return;
    }
    if (seen.has(node)) {
      problems.push('alias');
      return;
    }
    seen.add(node);
    if (node.type) {
      if (typeof node.name !== 'string' || !node.name.trim()) problems.push('passo sem nome');
      else names.push(node.name);
      if (node.type === 'ROUTER') {
        const branches = Array.isArray(node.settings?.branches) ? node.settings.branches.length : 0;
        const children = Array.isArray(node.children) ? node.children.length : 0;
        if (branches !== children) problems.push('router desalinhado');
      }
    }
    const next = new Set(stack);
    next.add(node);
    for (const key of GRAPH_LINKS) visit(node[key], next);
    const forks = node.continueOnFailureBranches;
    if (forks && typeof forks === 'object') {
      visit(forks.onSuccess, next);
      visit(forks.onFailure, next);
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) visit(child, next);
    }
  };
  visit(trigger, new Set());
  const counts = new Map<string, number>();
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
  const duplicated = [...counts.entries()].filter(([, count]) => count > 1).map(([name]) => name);
  if (duplicated.length) problems.push(`nome repetido: ${duplicated.join(', ')}`);
  if (problems.length) throw new InvalidFlowGraphError([...new Set(problems)].join('; '));
}

// CASE-067: approved engine extensions; current pipeline retained.
function noteMissingProps(
  ctx: Ctx,
  name: string,
  target: MapTarget,
  missing: string[],
  sourceInput: Record<string, any>,
): void {
  if (!missing.length) return;
  if (target.piece === '@activepieces/piece-microsoft-sharepoint' && target.name === 'microsoft_sharepoint_upload_file') {
    return;
  }
  const keys = Object.entries(sourceInput)
    .filter(([, value]) => !blankProp(value) && value !== '=skip')
    .map(([key]) => key)
    .slice(0, 12);
  const listed = keys.length ? ` Chaves no JSON: ${keys.join(', ')}.` : '';
  pushReviewNote(
    ctx,
    'PROP',
    `Passo ${name}. A piece pede ${missing.join(', ')} e o JSON não traz esse valor.${listed}`,
    '',
    name,
  );
}

function compileListBatchIndexes(
  step: ParsedStep,
  ctx: Ctx,
): {
  computed: ListBatchComputed[];
  inputs: Record<string, string>;
  prelude: string;
  fields: string[];
  approximations: string[];
} {
  const source = step.input?.list_items?.[SOURCE_KEY];
  const raw = (step.input?.list_items ?? {}) as Record<string, unknown>;
  const registry = newBindingRegistry();
  registry.bindings.set('index', BATCH_INDEX_PILL);
  registry.pillNames.set(BATCH_INDEX_PILL, 'index');
  const helpers = new Set<string>();
  const approximations: string[] = [];
  const computed: ListBatchComputed[] = [];
  const fields: string[] = [];

  for (const [field, value] of Object.entries(raw)) {
    if (field === SOURCE_KEY) continue;
    const rewritten = rewriteBatchIndex(value, source);
    if (!rewritten) continue;
    // Preserve the compiler-only index instead of letting native arithmetic
    // fast paths wrap it in an AP formula before the local map can bind it.
    const converted = rewritten.replace(/#\{_dp\('(.+?)'\)\}|_dp\('(.+?)'\)/g,
      (_full, wrapped, bare) => pills(`#{_dp('${wrapped ?? bare}')}`, ctx));
    const wrapped = converted.match(/^TODO_FORMULA\((.*)\)$/s);
    const body = wrapped ? wrapped[1]! : converted;
    if (containsMigrationMarker(body)) continue;
    const savedBindings = new Map(registry.bindings);
    const savedPills = new Map(registry.pillNames);
    const savedSeq = registry.seq.n;
    const compiled = compileRubyExpression(body, registry);
    if (!compiled || compiled.constant) {
      registry.bindings.clear();
      for (const [key, pill] of savedBindings) registry.bindings.set(key, pill);
      registry.pillNames.clear();
      for (const [key, name] of savedPills) registry.pillNames.set(key, name);
      registry.seq.n = savedSeq;
      continue;
    }
    computed.push({ field, expr: compiled.expr });
    fields.push(field);
    for (const helper of compiled.helpers) helpers.add(helper);
    approximations.push(...compiled.approximations);
  }

  const inputs: Record<string, string> = {};
  for (const [binding, pill] of registry.bindings) {
    if (pill === BATCH_INDEX_PILL) continue;
    inputs[binding] = pill;
  }

  return {
    computed,
    inputs,
    prelude: renderHelpers(helpers),
    fields,
    approximations: [...new Set(approximations)],
  };
}

function isAllCardsPagePython(source: string): boolean {
  const compact = compactCustomCode(source);
  return compact.includes('import requests') && compact.includes('allCards') && compact.includes('endCursor') && compact.includes('def main');
}

function allCardsPageCode(source: string): string {
  const operator = /operator:\s*gt,/.test(source) && !/operator:\s*gte,/.test(source) ? 'gt' : 'gte';
  return [
    '// py_eval/invoke_custom_py_code',
    'export const code = async (inputs) => {',
    '  const pipe_id = inputs.pipe_id;',
    '  const updated_at = inputs.updated_at;',
    '  const carga_inicial = inputs.carga_inicial;',
    '  const headers = { Authorization: `Bearer ${inputs.api_token}`, "Content-Type": "application/json" };',
    '  const card_ids = [];',
    '  let total_count = 0;',
    '  let has_next_page = true;',
    '  let after = "null";',
    '  while (has_next_page) {',
    '    const filter = carga_inicial ? "" : `filter: {field: \\"updated_at\\", operator: ' + operator + ', value: \\"${updated_at}\\"}`;',
    '    const query = `query MyQuery { allCards(pipeId: \\"${pipe_id}\\" ${filter} after: ${after}) { totalCount pageInfo { hasNextPage endCursor } edges { node { id } } } }`;',
    '    const response = await fetch("https://api.pipefy.com/graphql", { method: "POST", headers, body: JSON.stringify({ query }) });',
    '    const data = await response.json();',
    '    if (total_count === 0) total_count = data.data.allCards.totalCount;',
    '    for (const card of data.data.allCards.edges) card_ids.push(card.node.id);',
    '    const page_info = data.data.allCards.pageInfo;',
    '    has_next_page = page_info.hasNextPage;',
    '    after = has_next_page ? `"${page_info.endCursor}"` : "null";',
    '  }',
    '  return { card_ids, total_count };',
    '};',
  ].join('\n');
}

function isSlaCardPython(source: string): boolean {
  const compact = compactCustomCode(source);
  return compact.includes('client_credentials') && compact.includes('FetchCard') && compact.includes('elapsed_time_field_id') && compact.includes('def main');
}

function slaCardCode(): string {
  return [
    '// py_eval/invoke_custom_py_code',
    'export const code = async (inputs) => {',
    '  const card_id = String(inputs.card_id);',
    '  const from_id = String(inputs.from_id);',
    '  const phases_list = String(inputs.phases ?? "").split(/\\n/).map((p) => p.trim()).filter(Boolean);',
    '  const tokenResponse = await fetch(inputs.token_url, {',
    '    method: "POST",',
    '    headers: { "Content-Type": "application/x-www-form-urlencoded" },',
    '    body: new URLSearchParams({ grant_type: "client_credentials", client_id: inputs.client_id, client_secret: inputs.client_secret }),',
    '  });',
    '  if (!tokenResponse.ok) throw new Error(await tokenResponse.text());',
    '  const token = (await tokenResponse.json()).access_token;',
    '  const graphql_url = `https://${inputs.tenant}.pipefy.com/graphql`;',
    '  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };',
    '  const query = { query: `query FetchCard { card(id: \\"${card_id}\\") { id fields { field { id } value } phases_history { duration phase { id name } } } }` };',
    '  const response = await fetch(graphql_url, { method: "POST", headers, body: JSON.stringify(query) });',
    '  if (!response.ok) throw new Error(await response.text());',
    '  const card = (await response.json()).data.card;',
    '  const field_map = Object.fromEntries((card.fields ?? []).map((f) => [String(f.field.id), String(f.value)]));',
    '  let sla_value = null;',
    '  let elapsed_value = null;',
    '  let total_duration = 0;',
    '  for (const ph of card.phases_history) {',
    '    if (phases_list.includes(ph.phase.name)) total_duration += Number(ph.duration || 0);',
    '    if (String(ph.phase.id) === from_id) {',
    '      sla_value = { card_id, field_id: `sla_${from_id}_1`, value: String(Math.round((Number(ph.duration || 0) / 3600) * 100) / 100) };',
    '    }',
    '  }',
    '  if (total_duration > 0) {',
    '    elapsed_value = { card_id, field_id: String(inputs.elapsed_time_field_id), value: String(Math.round((total_duration / 3600) * 100) / 100) };',
    '  }',
    '  const mutation_blocks = [];',
    '  if (sla_value) mutation_blocks.push(sla_value);',
    '  mutation_blocks.push({ card_id, field_id: String(inputs.sla_aux_field_id), value: "0" });',
    '  if (elapsed_value) mutation_blocks.push(elapsed_value);',
    '  const execute = async (mutations) => {',
    '    const body = "mutation UpdateFields {\\n" + mutations.map((m, idx) => `n${idx + 1}: updateCardField(input: { card_id: \\"${m.card_id}\\", field_id: \\"${m.field_id}\\", new_value: \\"${m.value}\\" }) { clientMutationId }`).join("\\n") + "\\n}";',
    '    for (let attempt = 0; attempt < 3; attempt++) {',
    '      try {',
    '        const resp = await fetch(graphql_url, { method: "POST", headers, body: JSON.stringify({ query: body }) });',
    '        if (!resp.ok) throw new Error(await resp.text());',
    '        return true;',
    '      } catch (error) {',
    '        if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 5000));',
    '        else return false;',
    '      }',
    '    }',
    '    return false;',
    '  };',
    '  let failed_updates = [];',
    '  if (mutation_blocks.length && !(await execute(mutation_blocks))) failed_updates = mutation_blocks;',
    '  return { output: { updated_fields: mutation_blocks, failed_updates } };',
    '};',
  ].join('\n');
}

function isSlaBatchPython(source: string): boolean {
  const compact = compactCustomCode(source);
  return compact.includes('MAX_RUNTIME_SECONDS') && compact.includes('last_cursor') && compact.includes('def main');
}

function slaBatchCode(): string {
  return [
    '// py_eval/invoke_custom_py_code',
    'export const code = async (inputs) => {',
    '  const phase_names = String(inputs.phase_names ?? "").split(/\\n/).map((p) => p.trim()).filter(Boolean);',
    '  const tenant = inputs.tenant_endpoint || "app";',
    '  let cursor = inputs.last_cursor || "first";',
    '  const started = Date.now();',
    '  const tokenResponse = await fetch(inputs.oauth_token_url, {',
    '    method: "POST",',
    '    headers: { "Content-Type": "application/x-www-form-urlencoded" },',
    '    body: new URLSearchParams({ grant_type: "client_credentials", client_id: inputs.client_id, client_secret: inputs.client_secret }),',
    '  });',
    '  if (!tokenResponse.ok) throw new Error(await tokenResponse.text());',
    '  const token = (await tokenResponse.json()).access_token;',
    '  const graphql_url = `https://${tenant}.pipefy.com/graphql`;',
    '  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };',
    '  const one_year_ago = Date.now() - 365 * 24 * 60 * 60 * 1000;',
    '  let cards_updated = 0;',
    '  const errors = [];',
    '  while (Date.now() - started < 60000) {',
    '    const after_clause = cursor !== "first" && cursor !== "done" ? `, after: \\"${cursor}\\"` : "";',
    '    const query = { query: `query { phase(id: ${inputs.phase_id}) { cards(first: 30${after_clause}) { edges { node { id created_at current_phase { name } fields { name value } phases_history { duration phase { id name } } } cursor } } } }` };',
    '    let response;',
    '    try {',
    '      response = await fetch(graphql_url, { method: "POST", headers, body: JSON.stringify(query) });',
    '      if (!response.ok) throw new Error(await response.text());',
    '    } catch (error) {',
    '      return { cards_updated, errors: [`GraphQL query failed: ${error}`], last_cursor: cursor, pending_phases: [] };',
    '    }',
    '    const edges = (await response.json()).data.phase.cards.edges;',
    '    if (!edges.length) return { cards_updated, errors, last_cursor: "done", pending_phases: [] };',
    '    const card_ids = [];',
    '    const all_mutations = [];',
    '    for (const edge of edges) {',
    '      const node = edge.node;',
    '      const created = new Date(String(node.created_at).slice(0, 10)).getTime();',
    '      const reopened = (node.fields ?? []).find((field) => String(field.name).trim().toLowerCase() === "reopened flag");',
    '      if (created < one_year_ago || reopened?.value === "Yes") continue;',
    '      card_ids.push(node.id);',
    '      let total_duration = 0;',
    '      let current_phase_duration = null;',
    '      let current_phase_id_for_sla = null;',
    '      for (const ph of node.phases_history ?? []) {',
    '        const duration = Number(ph.duration || 0);',
    '        if (phase_names.includes(ph.phase.name)) total_duration += duration;',
    '        if (node.current_phase.name === ph.phase.name) {',
    '          current_phase_duration = Math.round((duration / 3600) * 100) / 100;',
    '          current_phase_id_for_sla = ph.phase.id;',
    '        }',
    '      }',
    '      if (current_phase_duration != null && current_phase_id_for_sla != null) {',
    '        all_mutations.push({ card_id: node.id, field_id: `sla_${current_phase_id_for_sla}_1`, value: String(current_phase_duration) });',
    '      }',
    '      if (total_duration > 0) {',
    '        all_mutations.push({ card_id: node.id, field_id: inputs.elapsed_time_field_id, value: String(Math.round((total_duration / 3600) * 100) / 100) });',
    '      }',
    '      all_mutations.push({ card_id: node.id, field_id: inputs.sla_aux_field_id, value: "0" });',
    '    }',
    '    const execute = async (mutations) => {',
    '      const body = "mutation UpdateFields {\\n" + mutations.map((m, idx) => `n${idx + 1}: updateCardField(input: { card_id: \\"${m.card_id}\\", field_id: \\"${m.field_id}\\", new_value: \\"${m.value}\\" }) { clientMutationId }`).join("\\n") + "\\n}";',
    '      try {',
    '        const resp = await fetch(graphql_url, { method: "POST", headers, body: JSON.stringify({ query: body }) });',
    '        if (!resp.ok) throw new Error(await resp.text());',
    '        return true;',
    '      } catch { return false; }',
    '    };',
    '    const success = await execute(all_mutations);',
    '    if (!success) {',
    '      await new Promise((resolve) => setTimeout(resolve, 2000));',
    '      const failed_cards = [...new Set(all_mutations.map((m) => m.card_id))];',
    '      errors.push(...failed_cards);',
    '      if (await execute(all_mutations.filter((m) => failed_cards.includes(m.card_id)))) {',
    '        cards_updated += new Set(all_mutations.filter((m) => failed_cards.includes(m.card_id)).map((m) => m.card_id)).size;',
    '      }',
    '    } else {',
    '      cards_updated += new Set(card_ids).size;',
    '    }',
    '    cursor = edges[edges.length - 1].cursor;',
    '    await new Promise((resolve) => setTimeout(resolve, 1000));',
    '  }',
    '  return { cards_updated, errors, last_cursor: cursor, pending_phases: [] };',
    '};',
  ].join('\n');
}

function isSignatureSummaryPython(python: string): boolean {
  return (
    compactCustomCode(python) ===
    'def summarize_signatures(signatures): summary = {"completed": [], "not_completed_or_sent": []} for signature in signatures: if isinstance(signature, dict): # Verifica se o elemento da lista é um dicionário name = signature.get("name") status = signature.get("status") if name and status: if status == "completed": summary["completed"].append(name) else: summary["not_completed_or_sent"].append(name) return summary def main(input): sign_info_list = input["code_input"] result = summarize_signatures(sign_info_list) completed_signers = "; ".join(result["completed"]) not_completed_signers = "; ".join(result["not_completed_or_sent"]) summary_text = ( "Assinaram:\\n" + completed_signers + "\\n\\n" "Não Assinaram:\\n" + not_completed_signers ) return { "completed": result["completed"], "not_completed_or_sent": result["not_completed_or_sent"], "summary_text": summary_text }'
  );
}

function signatureSummaryCode(): string {
  return [
    '// py_eval/invoke_custom_py_code',
    'export const code = async (inputs) => {',
    '  const read = (obj, key) =>',
    '    obj != null && Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;',
    '  const signatures = inputs.code_input;',
    '  const summary = { completed: [], not_completed_or_sent: [] };',
    '  for (const signature of signatures) {',
    '    if (signature == null || typeof signature !== "object" || Array.isArray(signature)) continue;',
    '    const name = read(signature, "name");',
    '    const status = read(signature, "status");',
    '    if (name && status) {',
    '      if (status === "completed") summary.completed.push(name);',
    '      else summary.not_completed_or_sent.push(name);',
    '    }',
    '  }',
    '  const completed_signers = summary.completed.join("; ");',
    '  const not_completed_signers = summary.not_completed_or_sent.join("; ");',
    '  const summary_text =',
    '    "Assinaram:\\n" + completed_signers + "\\n\\n" + "Não Assinaram:\\n" + not_completed_signers;',
    '  return {',
    '    completed: summary.completed,',
    '    not_completed_or_sent: summary.not_completed_or_sent,',
    '    summary_text,',
    '  };',
    '};',
  ].join('\n');
}

function isFooterAnchorPython(python: string): boolean {
  const compact = python
    .replace(/#.*$/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
  return (
    compact ===
    'def main(input): footers = input.get("footer", {}) or {} anchor = "<chancela>" for footer_id, footer in footers.items(): for content in footer.get("content", []) or []: paragraph = content.get("paragraph") or {} for element in paragraph.get("elements", []) or []: text_run = element.get("textRun") if not text_run: continue text = text_run.get("content", "") or "" if anchor in text: end_index = element.get("endIndex") or content.get("endIndex") return { "footer_id": footer_id, "end_index": end_index, "content": text } return { "footer_id": None, "end_index": None, "content": None }'
  );
}

function footerAnchorCode(): string {
  return [
    '// py_eval/invoke_custom_py_code',
    'export const code = async (inputs) => {',
    '  const footers = inputs.footer ?? {};',
    '  const anchor = "<chancela>";',
    '  for (const [footerId, footer] of Object.entries(footers)) {',
    '    for (const content of footer?.content ?? []) {',
    '      const paragraph = content?.paragraph ?? {};',
    '      for (const element of paragraph?.elements ?? []) {',
    '        const textRun = element?.textRun;',
    '        if (!textRun) continue;',
    '        const text = textRun.content ?? "";',
    '        if (String(text).includes(anchor)) {',
    '          return {',
    '            footer_id: footerId,',
    '            end_index: element?.endIndex ?? content?.endIndex ?? null,',
    '            content: text,',
    '          };',
    '        }',
    '      }',
    '    }',
    '  }',
    '  return { footer_id: null, end_index: null, content: null };',
    '};',
  ].join('\n');
}

function isFooterDeleteRangesPython(python: string): boolean {
  const compact = python
    .replace(/#.*$/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
  return (
    compact ===
    'def main(input): import json payload = input if isinstance(input.get("data"), str): payload = json.loads(input["data"]) doc = payload.get("doc") or {} footers = doc.get("footers") or {} requests = [] log = {"footer_ids_found": list(footers.keys()), "ranges": [], "skipped": []} for footer_id, footer in footers.items(): content = footer.get("content") or [] if not content: log["skipped"].append({"footerId": footer_id, "reason": "no_content"}) continue end_candidates = [] for el in content: ei = el.get("endIndex") if isinstance(ei, int): end_candidates.append(ei) if not end_candidates: log["skipped"].append({"footerId": footer_id, "reason": "no_endIndex"}) continue end = max(end_candidates) start = 1 end_minus_one = end - 1 if end_minus_one <= start: log["skipped"].append({"footerId": footer_id, "reason": "already_empty", "start": start, "end": end}) continue requests.append({ "deleteContentRange": { "range": { "segmentId": footer_id, "startIndex": start, "endIndex": end_minus_one } } }) log["ranges"].append({"footerId": footer_id, "start": start, "end": end_minus_one}) return { "requests": requests, "requests_count": len(requests), "log": log }'
  );
}

function footerDeleteRangesCode(): string {
  return [
    '// py_eval/invoke_custom_py_code',
    'export const code = async (inputs) => {',
    '  let payload = inputs;',
    '  if (typeof inputs?.data === "string") payload = JSON.parse(inputs.data);',
    '  const doc = payload?.doc ?? {};',
    '  const footers = doc?.footers ?? {};',
    '  const requests = [];',
    '  const log = { footer_ids_found: Object.keys(footers), ranges: [], skipped: [] };',
    '  for (const [footer_id, footer] of Object.entries(footers)) {',
    '    const content = footer?.content ?? [];',
    '    if (!content.length) {',
    '      log.skipped.push({ footerId: footer_id, reason: "no_content" });',
    '      continue;',
    '    }',
    '    const end_candidates = [];',
    '    for (const el of content) {',
    '      const ei = el?.endIndex;',
    '      if (Number.isInteger(ei)) end_candidates.push(ei);',
    '    }',
    '    if (!end_candidates.length) {',
    '      log.skipped.push({ footerId: footer_id, reason: "no_endIndex" });',
    '      continue;',
    '    }',
    '    const end = Math.max(...end_candidates);',
    '    const start = 1;',
    '    const end_minus_one = end - 1;',
    '    if (end_minus_one <= start) {',
    '      log.skipped.push({ footerId: footer_id, reason: "already_empty", start, end });',
    '      continue;',
    '    }',
    '    requests.push({',
    '      deleteContentRange: {',
    '        range: { segmentId: footer_id, startIndex: start, endIndex: end_minus_one },',
    '      },',
    '    });',
    '    log.ranges.push({ footerId: footer_id, start, end: end_minus_one });',
    '  }',
    '  return { requests, requests_count: requests.length, log };',
    '};',
  ].join('\n');
}

function copySource(
  input: Record<string, any>, source: Record<string, any>, ctx: Ctx,
  dest: string, ...keys: string[]
): void {
  if (!blankProp(input[dest])) return;
  const candidates = keys.flatMap(key => {
    const converted = !blankProp(input[key]) && input[key] !== '=skip' ? input[key] : undefined;
    const raw = !blankProp(source[key]) && source[key] !== '=skip' ? deepConvert(source[key], ctx) : undefined;
    return converted !== undefined ? [converted] : raw !== undefined ? [raw] : [];
  });
  if (!candidates.length) return;
  if (new Set(candidates.map(value => JSON.stringify(value))).size > 1) {
    ctx.todos.push('PROPS: aliases de origem conflitantes; conversao incompleta.');
    ctx.diagnostics.push({ category: 'MAPPING', reason: 'AMBIGUOUS_SOURCE', action: 'NEEDS_CONTEXT', count: candidates.length });
    return;
  }
  input[dest] = candidates[0];
}

function parseLookupFormula(source: string): { table: string; column: string; value: string; field: string } | null {
  const parsed = parseWholeLookupFormula(source);
  if (!parsed || parsed.filters.length !== 1) return null;
  const only = parsed.filters[0]!;
  return { table: stripFormulaQuotes(parsed.table), column: only.column, value: only.value, field: parsed.field };
}

function lookupFindStep(
  name: string,
  lookup: { table: string; filters: { column: string; value: string }[] },
): any {
  const input = {
    table_id: '',
    filters: {
      filters: lookup.filters.map((filter) => ({
        field: { id: filter.column, type: 'TEXT', name: filter.column },
        operator: 'eq',
        value: filter.value,
      })),
    },
  };
  return {
    name,
    skip: false,
    type: 'PIECE',
    valid: true,
    settings: {
      input,
      pieceName: TABLES_PIECE,
      actionName: 'tables-find-records',
      pieceVersion: '~latest',
      propertySettings: {},
      errorHandlingOptions: ERR(),
    },
    displayName: `Lookup ${lookup.table}`,
    lastUpdatedDate: NOW,
  };
}

function columnFilters(parameters: unknown): { field: string; value: unknown }[] | null {
  if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters)) return null;
  const entries = Object.entries(parameters as Record<string, unknown>).filter(([, value]) => !blankProp(value) && value !== '=skip');
  if (!entries.length) return null;
  return entries.map(([field, value]) => ({ field, value }));
}

function sheetSearchColumns(sourceInput: Record<string, any>): { key: string; header: string; value: unknown }[] {
  const data = sourceInput.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return [];
  const columns = [];
  for (const [key, value] of Object.entries(data)) {
    if (!key.startsWith('col_')) continue;
    if (value === '=skip' || value == null || value === '' || value === '=') continue;
    const header = key.slice(4);
    if (!header) continue;
    columns.push({ key, header, value });
  }
  return columns;
}

function buildSheetsMultiFind(
  name: string,
  display: string,
  input: Record<string, any>,
  columns: { header: string; value: unknown }[],
  ctx: Ctx,
): any {
  const rowsName = nextName(ctx, 'sheet_rows');
  const rowsInput: Record<string, any> = {
    spreadsheetId: input.spreadsheetId,
    sheetId: input.sheetId,
    first_row_headers: true,
  };
  if (!blankProp(input.includeTeamDrives)) rowsInput.includeTeamDrives = input.includeTeamDrives;
  const rowsTarget: MapTarget = { piece: GOOGLE_SHEETS_PIECE, name: 'get-many-rows', kind: 'action' };
  const filters = resolveFormulas(
    Object.fromEntries(columns.map((column) => [column.header, deepConvert(column.value, ctx)])),
    ctx,
    name,
  );
  const codeInput: Record<string, any> = {
    spreadsheet_id: input.spreadsheetId ?? '',
    rows: `{{${rowsName}}}`,
    filters,
    numberOfRows: input.numberOfRows ?? '',
  };
  const code = [
    'export const code = async (inputs) => {',
    '  const raw = inputs.rows;',
    '  const list = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.rows) ? raw.rows : []);',
    '  const filters = inputs.filters && typeof inputs.filters === "object" ? inputs.filters : {};',
    '  const matched = list.filter((item) => {',
    '    const values = item && item.values && typeof item.values === "object" ? item.values : {};',
    '    return Object.keys(filters).every((header) => {',
    '      const cell = values[header];',
    '      const expected = filters[header];',
    '      return String(cell == null ? "" : cell) === String(expected == null ? "" : expected);',
    '    });',
    '  });',
    '  const limit = Number(inputs.numberOfRows);',
    '  const taken = Number.isFinite(limit) && limit > 0 ? matched.slice(0, limit) : matched;',
    '  return {',
    '    spreadsheet_id: inputs.spreadsheet_id,',
    '    rows: taken.map((item) => ({',
    '      row_number: item && item.row != null ? item.row : item && item.row_number,',
    '      values: item && item.values ? item.values : {},',
    '    })),',
    '  };',
    '};',
  ].join('\n');
  const resolvedRows = resolveFormulas(rowsInput, ctx, rowsName);
  const resolvedCode = resolveFormulas(codeInput, ctx, name);
  const rowsMissing = missingRequiredProps(ctx, rowsTarget, resolvedRows);
  if (rowsMissing.length) {
    ctx.todos.push('PROPS (' + rowsName + '): preencher obrigatorias ausentes.');
    ctx.diagnostics.push({ category: 'MISSING_PROPERTY', reason: 'MISSING_REQUIRED_PROPERTY', action: 'CHECK_DOCUMENTATION', stepName: rowsName, count: rowsMissing.length });
    noteMissingProps(ctx, rowsName, rowsTarget, rowsMissing, rowsInput);
  }
  // Successful multi-column conversion is not a missing-column warning.
  const rowsStep = {
    name: rowsName,
    skip: false,
    type: 'PIECE',
    valid: rowsMissing.length === 0 && !hasTodoMarker(resolvedRows),
    settings: {
      input: resolvedRows,
      pieceName: GOOGLE_SHEETS_PIECE,
      actionName: 'get-many-rows',
      pieceVersion: pieceVersion(ctx, GOOGLE_SHEETS_PIECE),
      propertySettings: propertySettings(rowsInput),
      errorHandlingOptions: ERR(),
    },
    displayName: display,
    lastUpdatedDate: NOW,
    nextAction: codeStep(name, display, resolvedCode, code, !hasTodoMarker(resolvedCode)),
  };
  return rowsStep;
}

function buildConditionalRepeat(step: ParsedStep, ctx: Ctx, name: string, exit: ParsedStep): any {
  const codeName = nextName(ctx, 'var_turns');
  const code = codeStep(
    codeName,
    'Voltas do repeat',
    { bound: String(STATUS_POLL_ATTEMPTS), extra: '0' },
    [
      'export const code = async (inputs) => {',
      '  const raw = Number(inputs.bound);',
      "  const extra = inputs.extra === '1' ? 1 : 0;",
      '  const count = Number.isFinite(raw) ? Math.max(0, Math.floor(raw) + extra) : 0;',
      '  return Array.from({ length: count }, (_, i) => i);',
      '};',
    ].join('\n'),
    true,
  );
  const mark = ctx.pendingCode.length;
  const firstLoopAction = withStoreScope(ctx, false, () =>
    withOverlay(ctx, variableOverlay(exit, ctx), () => {
      const built = buildConditionGroups(asConditionsInput(exit.input), ctx);
      const groups = stringifyConditionGroups(resolveFormulas(built.groups, ctx, name) as any[][]);
      const body = buildChain(
        step.children.filter((child) => child.keyword !== 'while_condition'),
        ctx,
      );
      const router = {
        name: nextName(ctx, 'router'),
        skip: false,
        type: 'ROUTER',
        valid: !built.review && !hasTodoMarker(groups),
        settings: {
          branches: [
            {
              branchName: 'Condicao ainda vale',
              branchType: 'CONDITION' as const,
              conditions: groups,
            },
            { branchName: 'Parar', branchType: 'FALLBACK' as const },
          ],
          executionType: 'EXECUTE_FIRST_MATCH',
        },
        children: [body ?? null, null],
        displayName: exit.comment || 'Enquanto a condicao vale',
        lastUpdatedDate: NOW,
      };
      return prependPendingCode(router, ctx, mark);
    }),
  );
  code.nextAction = {
    name,
    skip: false,
    type: 'LOOP_ON_ITEMS',
    valid: true,
    settings: { items: `{{${codeName}}}` },
    displayName: step.comment || 'Repetir enquanto',
    firstLoopAction,
    lastUpdatedDate: NOW,
  };
  rebaseRepeatIndex(code.nextAction.firstLoopAction, name);
  noteRepeatAdapted(
    ctx,
    name,
    `O Repeat while nao tinha lista nem teto de voltas (${describeReadable(asConditionsInput(exit.input), ctx)}). O corpo repete enquanto essa condicao vale, no maximo ${STATUS_POLL_ATTEMPTS} voltas. O JSON nao traz esse teto.`,
  );
  return code;
}
