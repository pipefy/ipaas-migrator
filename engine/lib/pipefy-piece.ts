// piece-pipefy das próximas traduções. A KB continua no snapshot 0.1.9.
// O flow grava 0.2.7, a versão que a importação desta rodada usa.
// card_info sai só com title e current_phase, salvo o que a receita lê.

export const PIPEFY_PIECE_VERSION = '0.2.7';

const CARD_READ_ACTIONS = new Set(['getCardById', 'getCardsByFieldValue']);

export const PIPEFY_CARD_FIELDS: Record<string, string[]> = {
  comments: ['id', 'text', 'created_at', 'author_name'],
  assignees: ['name', 'email', 'id', 'locale', 'timezone'],
  card_info: ['title', 'current_phase'],
  created_by: ['email', 'id', 'locale', 'name', 'timezone'],
  attachments: ['createdAt', 'createdBy', 'field', 'path', 'phase', 'url'],
  inbox_emails: [
    'bcc',
    'body',
    'cc',
    'from',
    'fromName',
    'id',
    'main_to',
    'message_id',
    'sent_via_automation',
    'state',
    'subject',
    'to',
    'updated_at',
    'user',
    'attachments',
  ],
  phases_history: ['duration', 'phase', 'firstTimeIn', 'lastTimeIn', 'lastTimeOut', 'created_at', 'became_late'],
  child_relations: ['name', 'pipe', 'repo', 'cards'],
  parent_relations: ['name', 'pipe', 'repo', 'cards'],
};

export interface UpdateListFieldAdd {
  nodeId: string;
  fieldId: string;
  fieldValue: string;
  operation: 'ADD';
}

/** ADDs extraídos da mutation. `residualQuery` guarda o que não é ADD. */
export interface UpdateListFieldSplit {
  adds: UpdateListFieldAdd[];
  residualQuery: string | null;
}

function graphqlQuery(input: Record<string, any>): string | null {
  const body = input?.body;
  if (typeof body === 'string') return body;
  if (!body || typeof body !== 'object') return null;
  if (typeof body.query === 'string') return body.query;
  if (typeof body.data === 'string') return body.data;
  if (body.data && typeof body.data === 'object' && typeof body.data.query === 'string') return body.data.query;
  return null;
}

function unescapeGraphql(query: string): string {
  let prev = '';
  let current = query;
  while (current !== prev) {
    prev = current;
    current = current.replace(/\\"/g, '"');
  }
  return current;
}

/** `#{pill.gsub(...).upcase}` deixa a `}` do Ruby depois que a pill vira `{{ }}`. */
function stripRubyInterpolationClose(query: string): string {
  return query.replace(
    /(\{\{[\s\S]*?\}\})((?:\s*\.[A-Za-z_][\w]*(?:\([^)]*\))?)+)\}/g,
    '$1$2',
  );
}

/** Pula `{{...}}` e conta chaves/colchetes do GraphQL ainda abertos. */
function braceDepth(source: string): number {
  const stack: string[] = [];
  for (let i = 0; i < source.length; i++) {
    if (source.startsWith('{{', i)) {
      const end = source.indexOf('}}', i + 2);
      if (end === -1) return 1;
      i = end + 1;
      continue;
    }
    const ch = source[i];
    if (ch === '{' || ch === '[') stack.push(ch);
    else if ((ch === '}' || ch === ']') && stack.length) stack.pop();
  }
  return stack.length;
}

function cleanEdge(raw: string): string {
  let text = raw.trim().replace(/[,\s]+$/, '').trim();
  while ((text.endsWith('}') || text.endsWith(']')) && braceDepth(text.slice(0, -1).trim()) === 0) {
    text = text.slice(0, -1).trim().replace(/[,\s]+$/, '').trim();
  }
  return text;
}

function scanBalanced(source: string, start: number): string | null {
  const open = source[start];
  const closeOf: Record<string, string> = { '{': '}', '[': ']', '(': ')' };
  const close = closeOf[open];
  if (!close) return null;
  const stack: string[] = [close];
  for (let i = start + 1; i < source.length; i++) {
    if (source.startsWith('{{', i)) {
      const end = source.indexOf('}}', i + 2);
      if (end === -1) return null;
      i = end + 1;
      continue;
    }
    const ch = source[i];
    if (ch === '{' || ch === '[' || ch === '(') stack.push(closeOf[ch]!);
    else if (ch === '}' || ch === ']' || ch === ')') {
      if (stack.at(-1) !== ch) return null;
      stack.pop();
      if (stack.length === 0) return source.slice(start, i + 1);
    }
  }
  return null;
}

function rawKey(source: string, key: string, stops: string[]): string | null {
  const match = source.match(new RegExp(`\\b${key}\\s*:`));
  if (!match || match.index == null) return null;
  const rest = source.slice(match.index + match[0].length);
  let end = rest.length;
  for (const stop of stops) {
    const next = rest.search(new RegExp(`\\b${stop}\\s*:`));
    if (next !== -1 && next < end) end = next;
  }
  return cleanEdge(rest.slice(0, end));
}

/** Literal GraphQL: aspas, pill, número ou array de um elemento. `""` vale string vazia. */
function unwrapGraphqlLiteral(raw: string): string | null {
  const text = cleanEdge(raw);
  if (text === 'null') return null;
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    if (text.length === 2) return '';
    return unwrapGraphqlLiteral(text.slice(1, -1));
  }
  if (!text) return null;
  if (text.startsWith('[') && text.endsWith(']')) {
    const inner = text.slice(1, -1).trim();
    if (!inner || topLevelComma(inner)) return null;
    return unwrapGraphqlLiteral(inner);
  }
  return text;
}

function topLevelComma(source: string): boolean {
  for (let i = 0; i < source.length; i++) {
    if (source.startsWith('{{', i)) {
      const end = source.indexOf('}}', i + 2);
      if (end === -1) return false;
      i = end + 1;
      continue;
    }
    if (source[i] === ',') return true;
  }
  return false;
}

interface GraphqlEntry {
  text: string;
  start: number;
  end: number;
}

function valuesClause(query: string): { start: number; end: number; body: string } | null {
  const match = query.match(/\bvalues\s*:/);
  if (!match || match.index == null) return null;
  let i = match.index + match[0].length;
  while (query[i] === ' ' || query[i] === '\n' || query[i] === '\t') i++;
  if (query[i] !== '{' && query[i] !== '[') return null;
  const body = scanBalanced(query, i);
  if (!body) return null;
  return { start: i, end: i + body.length, body };
}

function entrySpans(body: string): GraphqlEntry[] {
  if (body.startsWith('{')) return [{ text: body, start: 0, end: body.length }];
  const entries: GraphqlEntry[] = [];
  for (let i = 0; i < body.length; i++) {
    if (body.startsWith('{{', i)) {
      const end = body.indexOf('}}', i + 2);
      if (end === -1) break;
      i = end + 1;
      continue;
    }
    if (body[i] !== '{') continue;
    const text = scanBalanced(body, i);
    if (!text) break;
    entries.push({ text, start: i, end: i + text.length });
    i += text.length - 1;
  }
  return entries;
}

function removeSpans(source: string, spans: Array<[number, number]>): string {
  let out = source;
  const ordered = [...spans].sort((a, b) => b[0] - a[0]);
  for (const [start, end] of ordered) {
    const before = out.slice(0, start);
    const after = out.slice(end);
    const commaBefore = before.match(/,\s*$/);
    const commaAfter = after.match(/^\s*,/);
    let from = start;
    let to = end;
    if (commaAfter) to += commaAfter[0].length;
    else if (commaBefore) from -= commaBefore[0].length;
    out = out.slice(0, from) + out.slice(to);
  }
  return out;
}

interface FieldsCall {
  start: number;
  end: number;
  nodeId: string | null;
  entries: GraphqlEntry[];
  valuesStart: number;
}

/** Cada `updateFieldsValues(...)`, com o alias (`n1:`) e o selection set. */
function fieldsCalls(query: string): FieldsCall[] {
  const calls: FieldsCall[] = [];
  for (const match of query.matchAll(/updateFieldsValues/gi)) {
    if (match.index == null) continue;
    const before = query.slice(0, match.index);
    const alias = before.match(/([A-Za-z_][\w]*)\s*:\s*$/);
    const start = alias ? match.index - alias[0].length : match.index;
    const paren = query.indexOf('(', match.index);
    if (paren === -1) continue;
    const args = scanBalanced(query, paren);
    if (!args) continue;
    let end = paren + args.length;
    let cursor = end;
    while (query[cursor] === ' ' || query[cursor] === '\n' || query[cursor] === '\t') cursor++;
    if (query[cursor] === '{') {
      const selection = scanBalanced(query, cursor);
      if (selection) end = cursor + selection.length;
    }
    const inner = args.slice(1, -1);
    const nodeId = unwrapGraphqlLiteral(rawKey(inner, 'nodeId', ['values']) ?? '');
    const values = valuesClause(inner);
    const entries = values ? entrySpans(values.body) : [];
    calls.push({
      start,
      end,
      nodeId,
      entries,
      valuesStart: values ? paren + 1 + values.start : -1,
    });
  }
  return calls;
}

function callStillUseful(query: string): boolean {
  const withoutWrapper = query.replace(/TODO_FORMULA\s*\(/g, '');
  return /[A-Za-z_][\w]*\s*\(/.test(withoutWrapper);
}

/**
 * `updateFieldsValues` com `operation: ADD` vira updateListField.
 * Vários ADD viram uma lista. Alias que não é ADD (REPLACE, outro campo,
 * updateCardField) permanece em `residualQuery`.
 */
export function updateListFieldFromGraphql(input: Record<string, any>): UpdateListFieldSplit | null {
  const source = graphqlQuery(input);
  if (!source || !/updateFieldsValues/i.test(source)) return null;
  const query = stripRubyInterpolationClose(unescapeGraphql(source));
  const calls = fieldsCalls(query);
  if (!calls.length) return null;

  const adds: UpdateListFieldAdd[] = [];
  const drop: Array<[number, number]> = [];
  for (const call of calls) {
    if (!call.entries.length || call.valuesStart < 0) continue;
    const kept: GraphqlEntry[] = [];
    const added: GraphqlEntry[] = [];
    for (const entry of call.entries) {
      const operation = unwrapGraphqlLiteral(rawKey(entry.text, 'operation', ['fieldId', 'value']) ?? '');
      const fieldId = unwrapGraphqlLiteral(rawKey(entry.text, 'fieldId', ['value', 'operation']) ?? '');
      const fieldValue = unwrapGraphqlLiteral(rawKey(entry.text, 'value', ['fieldId', 'operation']) ?? '');
      if (operation !== 'ADD') {
        kept.push(entry);
        continue;
      }
      if (!call.nodeId || !fieldId || fieldValue == null) return null;
      adds.push({ nodeId: call.nodeId, fieldId, fieldValue, operation: 'ADD' });
      added.push(entry);
    }
    if (!added.length) continue;
    if (!kept.length) {
      drop.push([call.start, call.end]);
      continue;
    }
    for (const entry of added) drop.push([call.valuesStart + entry.start, call.valuesStart + entry.end]);
  }
  if (!adds.length) return null;
  const edited = removeSpans(query, drop);
  const residualQuery = callStillUseful(edited) ? edited : null;
  return { adds, residualQuery };
}

export const PIPEFY_PIPE_ID_MARKER = '{{TODO_pipeId}}';

export interface PublicExportPipeReport {
  input: Record<string, any>;
  pipeReportId: string | null;
}

function graphqlVariables(input: Record<string, any>): Record<string, unknown> {
  const body = input?.body;
  let holder: unknown = body;
  if (body && typeof body === 'object' && body.data != null) holder = body.data;
  if (typeof holder === 'string') {
    try {
      holder = JSON.parse(holder);
    } catch {
      return {};
    }
  }
  const variables = holder && typeof holder === 'object' ? (holder as Record<string, unknown>).variables : undefined;
  return variables && typeof variables === 'object' && !Array.isArray(variables)
    ? (variables as Record<string, unknown>)
    : {};
}

function pipeReportIdOf(args: string, variables: Record<string, unknown>): string | null {
  const fromVariable = (name: string): unknown => variables[name.replace(/^\$/, '')];
  const inputArg = rawKey(args, 'input', []);
  if (inputArg?.startsWith('$')) {
    const value = fromVariable(inputArg);
    const id = value && typeof value === 'object' ? (value as Record<string, unknown>).pipeReportId : undefined;
    return id == null || id === '' ? null : String(id);
  }
  const raw = rawKey(args, 'pipeReportId', ['pipeUuid', 'pipeId', 'sortBy', 'filter', 'columns', 'search']);
  const literal = raw == null ? null : unwrapGraphqlLiteral(raw);
  if (!literal) return null;
  if (!literal.startsWith('$')) return literal;
  const value = fromVariable(literal);
  return value == null || value === '' ? null : String(value);
}

/**
 * `exportPipeReport` da API interna (`internal_api`) vira a mutation pública.
 * O pipeId não sai do recipe: fica o marcador e o step continua inválido.
 */
export function publicExportPipeReport(
  input: Record<string, any>,
  sourcePath: unknown,
): PublicExportPipeReport | null {
  if (typeof sourcePath !== 'string' || !/\binternal_api\b/.test(sourcePath)) return null;
  const source = graphqlQuery(input);
  if (!source) return null;
  const query = unescapeGraphql(source);
  const call = query.match(/\bexportPipeReport\s*\(\s*input\s*:/);
  if (!call || call.index == null) return null;
  const paren = query.indexOf('(', call.index);
  const args = scanBalanced(query, paren);
  if (!args) return null;
  let cursor = paren + args.length;
  while (/\s/.test(query[cursor] ?? '')) cursor++;
  const selection = query[cursor] === '{' ? scanBalanced(query, cursor) : null;
  const pipeReportId = pipeReportIdOf(args.slice(1, -1), graphqlVariables(input));
  const reportId = pipeReportId ?? '{{TODO_pipeReportId}}';
  const publicQuery = [
    'mutation {',
    `  exportPipeReport(input: {pipeId: "${PIPEFY_PIPE_ID_MARKER}", pipeReportId: "${reportId}"}) ${selection ?? '{ pipeReportExport { id } }'}`,
    '}',
  ].join('\n');
  const clone = structuredClone(input);
  const body = clone.body;
  if (body && typeof body === 'object' && body.data && typeof body.data === 'object') body.data = { query: publicQuery };
  else if (body && typeof body === 'object' && typeof body.query === 'string') clone.body = { query: publicQuery };
  else clone.body = { data: { query: publicQuery } };
  clone.body_type = 'json';
  return { input: clone, pipeReportId };
}

export function replaceGraphqlQuery(input: Record<string, any>, query: string): Record<string, any> {
  const clone = structuredClone(input);
  const body = clone?.body;
  if (typeof body === 'string') {
    clone.body = query;
    return clone;
  }
  if (!body || typeof body !== 'object') return clone;
  if (typeof body.query === 'string') body.query = query;
  else if (typeof body.data === 'string') body.data = query;
  else if (body.data && typeof body.data === 'object' && typeof body.data.query === 'string') body.data.query = query;
  return clone;
}

const DYNAMIC_FIELD_PROPS = ['phaseFields', 'startFormFields'] as const;

const SINGLE_SELECT_CONTROLS = new Set([
  'select',
  'radio',
  'radio_vertical',
  'radio_horizontal',
  'dropdown',
  'static_dropdown',
]);

const MULTI_SELECT_CONTROLS = new Set([
  'multiselect',
  'multi_select',
  'multi-select',
  'checklist',
  'checklist_vertical',
  'checklist_horizontal',
  'static_multi_select_dropdown',
  'assignee_select',
  'label_select',
]);

const DROPDOWN_SCHEMA_TYPES = new Set(['STATIC_DROPDOWN', 'STATIC_MULTI_SELECT_DROPDOWN']);

function fieldPropertyType(
  controlType: string | undefined,
  fieldType?: string,
  fieldValue?: unknown,
): string {
  const control = (controlType ?? '').trim().toLowerCase();
  const declaredType = (fieldType ?? '').trim().toLowerCase();
  if (MULTI_SELECT_CONTROLS.has(control)) return 'STATIC_MULTI_SELECT_DROPDOWN';
  if (SINGLE_SELECT_CONTROLS.has(control)) {
    return declaredType === 'array' || Array.isArray(fieldValue)
      ? 'STATIC_MULTI_SELECT_DROPDOWN'
      : 'STATIC_DROPDOWN';
  }
  if (!control && (declaredType === 'array' || Array.isArray(fieldValue))) {
    return 'STATIC_MULTI_SELECT_DROPDOWN';
  }
  if (control === 'text-area' || control === 'text_area' || control === 'textarea') return 'LONG_TEXT';
  if (control === 'number' || control === 'integer') return 'NUMBER';
  if (control === 'checkbox') return 'CHECKBOX';
  return 'SHORT_TEXT';
}

/**
 * O canvas só desenha phaseFields/startFormFields se o schema estiver em
 * propertySettings. A chave é o id do campo no Pipefy (o slug, ex. request_identifier).
 * Campos de seleção múltipla levam `propertySettings.<campo> = { type: 'DYNAMIC' }` no nível
 * raiz (ao lado de phaseFields/startFormFields), mantendo `phaseFields.type = 'MANUAL'`.
 */
export function pipefyPropertySettings(
  input: Record<string, any>,
  fields: { name: string; label?: string; controlType?: string; type?: string; optional?: boolean }[] | undefined,
): Record<string, any> {
  const settings: Record<string, any> = {};
  for (const key of Object.keys(input)) settings[key] = { type: 'MANUAL' };
  for (const prop of DYNAMIC_FIELD_PROPS) {
    const value = input[prop];
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const schema: Record<string, unknown> = {};
    for (const fieldKey of Object.keys(value)) {
      const def = fields?.find((field) => field.name === fieldKey);
      const propType = fieldPropertyType(def?.controlType, def?.type, value[fieldKey]);
      schema[fieldKey] = {
        displayName: def?.label?.trim() || fieldKey,
        required: def?.optional === false,
        type: propType,
        ...(DROPDOWN_SCHEMA_TYPES.has(propType) ? { options: { options: [], disabled: false } } : {}),
      };
      if (propType === 'STATIC_MULTI_SELECT_DROPDOWN' && !(fieldKey in settings)) {
        settings[fieldKey] = { type: 'DYNAMIC' };
      }
    }
    if (Object.keys(schema).length) {
      settings[prop] = { type: 'MANUAL', schema };
    }
  }
  return settings;
}

const CARD_INFO_EXTRA = [
  'uuid', 'suid', 'age', 'comments_count', 'createdAt', 'current_phase_age', 'done',
  'due_date', 'emailMessagingAddress', 'expired', 'late', 'started_current_phase_at',
  'updated_at', 'url', 'creatorEmail',
];

/** Listas de leitura só entram quando a receita cita a chave. card_info fica em title e current_phase, mais o que for lido. */
export function withPipefyCardFields(
  actionName: string,
  input: Record<string, any>,
  used: Set<string> = new Set(),
): Record<string, any> {
  if (!CARD_READ_ACTIONS.has(actionName)) return input;
  const fields: Record<string, string[]> = {};
  for (const [key, values] of Object.entries(PIPEFY_CARD_FIELDS)) {
    if (key === 'card_info') {
      fields[key] = ['title', 'current_phase', ...CARD_INFO_EXTRA.filter((item) => used.has(item))];
      continue;
    }
    fields[key] = used.has(key) ? [...values] : [];
  }
  return { ...input, ...fields };
}
