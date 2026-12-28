// Audita flow.json (anexo e/ou draft vivo) vs receita Workato.
// Nao chama Pipefy. Nao edita mapa/KB. Nao publica.
//
//   node scripts/verificar-transporte.mjs --recipe r.json --flow-json f.json \
//     [--live-flow live.json] [--flow-id <ap_flow_id>] [--pipe-id <id>] [--out dir]
//
// Exit 0 = ok (sem bloqueia). Exit 3 = tem bloqueia. Exit 2 = arquivo/uso.

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { autoHealFlow } from './lib/flow-auto-heal.mjs';
import { syncNamedFlowCopy } from './lib/flow-graph-guard.mjs';
import { formatChat, formatComment, verifyTransport } from './lib/verify-transport.mjs';

function arg(name, fallback = null) {
  const i = process.argv.indexOf(name);
  if (i === -1 || !process.argv[i + 1]) return fallback;
  return process.argv[i + 1];
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const recipePath = resolve(arg('--recipe') ?? '');
const flowPath = resolve(arg('--flow-json') ?? '');
const livePath = arg('--live-flow') ? resolve(arg('--live-flow')) : null;
const flowId = arg('--flow-id');
const mapPath = resolve(arg('--map') ?? resolve(root, 'mappings/base-map.json'));
const outDir = arg('--out') ? resolve(arg('--out')) : null;
const pipeId = arg('--pipe-id') ?? '';
const noHeal = process.argv.includes('--no-heal');

function namedCopyDiverges(file) {
  if (basename(file) !== 'flow.json') return false;
  const raw = readFileSync(file);
  for (const name of readdirSync(dirname(file))) {
    if (!name.endsWith('.flow.json') || name === 'flow.json') continue;
    if (!readFileSync(join(dirname(file), name)).equals(raw)) return true;
  }
  return false;
}

if (!recipePath || !flowPath) {
  console.error(
    'uso: node scripts/verificar-transporte.mjs --recipe <recipe.json> --flow-json <flow.json> [--live-flow|--flow-id]',
  );
  process.exit(2);
}
if (!existsSync(recipePath) || !existsSync(flowPath)) {
  console.log(JSON.stringify({ ok: false, reason: 'file_not_found', recipe: recipePath, flow: flowPath }));
  process.exit(2);
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function loadEnvFile(p) {
  if (!existsSync(p)) return;
  for (const raw of readFileSync(p, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || !line.includes('=')) continue;
    const i = line.indexOf('=');
    const k = line.slice(0, i).trim();
    let v = line.slice(i + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    if (!(k in process.env)) process.env[k] = v;
  }
}

function wrapLive(body) {
  const version = body?.version ?? body;
  const trigger = version?.trigger ?? body?.trigger;
  if (!trigger) return null;
  const notes = Array.isArray(version?.notes)
    ? version.notes
    : Array.isArray(body?.notes)
      ? body.notes
      : undefined;
  return {
    type: 'SHARED',
    name: version?.displayName ?? body?.displayName,
    status: body?.status ?? null,
    flows: [
      {
        displayName: version?.displayName ?? body?.displayName,
        trigger,
        valid: version?.valid,
        schemaVersion: version?.schemaVersion ?? '20',
        ...(notes ? { notes } : {}),
      },
    ],
  };
}

async function fetchLive(id) {
  loadEnvFile(resolve(root, '.env'));
  const email = process.env.IPAAS_USER || process.env.IPPAS_USER || '';
  const password =
    process.env.IPPAS_USER_PASSWORD ||
    process.env.IPAAS_USER_PASSWORD ||
    process.env.IPAAS_PASSWORD ||
    '';
  if (!email || !password) return { ok: false, reason: 'missing_credentials' };
  const host = process.env.IPAAS_URL || '';
  if (!host) return { ok: false, reason: 'missing_host' };
  const signIn = await fetch(`${host}/api/v1/authentication/sign-in`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  const signBody = await signIn.json().catch(() => ({}));
  if (signIn.status !== 200 || !signBody?.token) {
    return { ok: false, reason: 'sign_in_failed', http: signIn.status };
  }
  const got = await fetch(`${host}/api/v1/flows/${encodeURIComponent(id)}`, {
    headers: { authorization: `Bearer ${signBody.token}` },
  });
  const body = await got.json().catch(() => ({}));
  if (got.status !== 200 || !body?.id) {
    return { ok: false, reason: 'flow_get_failed', http: got.status };
  }
  const wrapped = wrapLive(body);
  if (!wrapped) return { ok: false, reason: 'flow_has_no_trigger', http: got.status };
  return { ok: true, flow: wrapped, draftStatus: body.status ?? null, raw: body };
}

let recipe;
let anexo;
try {
  recipe = readJson(recipePath);
  anexo = readJson(flowPath);
} catch {
  console.log(JSON.stringify({ ok: false, reason: 'invalid_json' }));
  process.exit(2);
}

let live = null;
let liveMeta = { ok: false };
if (livePath && existsSync(livePath)) {
  const parsed = readJson(livePath);
  live = parsed.type === 'SHARED' ? parsed : wrapLive(parsed);
  liveMeta = { ok: Boolean(live), reason: live ? 'file' : 'invalid_live_json' };
} else if (flowId) {
  liveMeta = await fetchLive(flowId);
  live = liveMeta.flow ?? null;
}

const operations = existsSync(mapPath) ? (readJson(mapPath).operations ?? {}) : {};
const source = live ? 'live' : 'anexo';
const flow = live ?? anexo;
const draftStatus = liveMeta.draftStatus ?? flow?.status ?? null;
let routing = null;
const routingCandidates = [
  outDir ? resolve(outDir, 'routing.json') : null,
  resolve(dirname(recipePath), 'routing.json'),
  resolve(dirname(flowPath), 'routing.json'),
].filter(Boolean);
for (const routingPath of routingCandidates) {
  if (!existsSync(routingPath)) continue;
  try {
    routing = readJson(routingPath);
    break;
  } catch {
    /* ignora */
  }
}
let report = verifyTransport({ recipe, flow, operations, source, draftStatus, routing });
const canHeal = !noHeal && !live && (report.bloqueia.length > 0 || report.revisar.length > 0);
if (canHeal) {
  const before = { bloqueia: report.bloqueia.length, revisar: report.revisar.length };
  const healed = autoHealFlow({ flow: anexo, recipe, report });
  const autoHeal = {
    attempted: true,
    changed: healed.changed,
    applied: healed.applied,
    skipped: healed.skipped,
    before,
  };
  if (healed.changed) {
    writeFileSync(flowPath, `${JSON.stringify(healed.flow)}\n`);
    if (basename(flowPath) === 'flow.json') syncNamedFlowCopy(flowPath);
    report = verifyTransport({ recipe, flow: healed.flow, operations, source, draftStatus, routing });
  }
  report.autoHeal = autoHeal;
} else if (!noHeal && !live && namedCopyDiverges(flowPath)) {
  syncNamedFlowCopy(flowPath);
  report.autoHeal = { attempted: false, changed: false, applied: [], skipped: [], synced: true };
}
report.live = { ok: liveMeta.ok === true, reason: liveMeta.reason ?? null, http: liveMeta.http ?? null };
report.comment = formatComment(report, pipeId || report.recipeId || 'hospedeiro');
report.chat = formatChat(report, pipeId || report.recipeId || 'hospedeiro');

if (outDir) {
  mkdirSync(outDir, { recursive: true });
  writeFileSync(resolve(outDir, 'transporte.json'), `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(resolve(outDir, 'comment.txt'), `${report.comment}\n`);
  writeFileSync(resolve(outDir, 'chat.txt'), `${report.chat}\n`);
  if (live) writeFileSync(resolve(outDir, 'live.flow.json'), `${JSON.stringify(live, null, 2)}\n`);
}

console.log(JSON.stringify(report, null, 2));
process.exit(report.ok ? 0 : 3);
