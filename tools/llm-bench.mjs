#!/usr/bin/env node
// llm-bench: same prompt set against several OpenAI-compatible endpoints.
// Records timing (TTFT, decode tok/s, prefill tok/s, concurrency scaling),
// grades the checkable tasks, saves every output, and writes phases.json so the
// quarantine report can be run over each endpoint's window.
//
//   node tools/llm-bench.mjs [--out reports/llm-bench] [--only A,B] [--tasks code,needle]
//                            [--reps 3] [--serial] [--endpoints file.json]
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MAT = path.join(HERE, 'llm-bench', 'materials');
if (!fs.existsSync(path.join(MAT, 'report.json'))) { console.error(`no materials in ${MAT}: build them with tools/llm-bench/build-materials.py`); process.exit(1); }
const args = Object.fromEntries(process.argv.slice(2).map((a, i, all) =>
  a.startsWith('--') ? [a.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : true] : []).filter(Boolean));

// Endpoints: --endpoints file.json, else tools/llm-bench/endpoints.local.json
// (gitignored; copy endpoints.example.json). Fields: id, label, host (endpoints
// on one host run one after another), base, model; noSampling for diffusion LMs
// in vLLM, which reject temperature/seed/min_p; extraBody is merged into requests.
const EP_FILE = args.endpoints ? String(args.endpoints) : path.join(HERE, 'llm-bench', 'endpoints.local.json');
if (!fs.existsSync(EP_FILE)) { console.error(`no endpoints: ${EP_FILE} (copy tools/llm-bench/endpoints.example.json)`); process.exit(1); }
const ENDPOINTS = JSON.parse(fs.readFileSync(EP_FILE, 'utf8'))
  .filter(e => !args.only || String(args.only).split(',').includes(e.id));
const REPS = Number(args.reps || 3);
const RUN = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15) + 'Z';
const OUT = path.join(String(args.out || 'reports/llm-bench'), RUN);
fs.mkdirSync(OUT, { recursive: true });
const mat = n => fs.readFileSync(path.join(MAT, n), 'utf8');
const now = () => Date.now();
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

// ---------------------------------------------------------------- chat call
async function chat(ep, messages, { maxTokens = 2048, temperature = 0, timeoutMs = 20 * 60_000 } = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  const t0 = now();
  let tFirst = 0, tEnd = 0, content = '', reasoning = '', usage = null, finish = null, chunks = 0, error = null;
  try {
    const res = await fetch(`${ep.base}/chat/completions`, {
      method: 'POST', signal: ctl.signal,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: ep.model, messages, max_tokens: maxTokens, ...(ep.noSampling ? {} : { temperature }), ...(ep.extraBody || {}), stream: true, stream_options: { include_usage: true } }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const rd = res.body.getReader(); const dec = new TextDecoder(); let buf = '';
    for (;;) {
      const { value, done } = await rd.read(); if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim(); if (data === '[DONE]') continue;
        let j; try { j = JSON.parse(data); } catch { continue; }
        if (j.error) { error = j.error.message || JSON.stringify(j.error); break; }
        if (j.usage) usage = j.usage;
        const d = j.choices?.[0]?.delta || {};
        const piece = d.content || '', rz = d.reasoning_content || d.reasoning || '';
        if ((piece || rz) && !tFirst) tFirst = now();
        if (piece || rz) chunks++;
        content += piece; reasoning += rz;
        if (j.choices?.[0]?.finish_reason) { finish = j.choices[0].finish_reason; tEnd = now(); }
      }
    }
  } catch (e) { error = String(e.message || e); }
  clearTimeout(timer);
  tEnd = tEnd || now(); tFirst = tFirst || tEnd;
  // some servers (reasoning parser enabled) deliver the whole answer as reasoning
  let contentFromReasoning = false;
  if (!content.trim() && reasoning.trim()) { content = reasoning; reasoning = ''; contentFromReasoning = true; }
  const ct = usage?.completion_tokens ?? Math.round((content.length + reasoning.length) / 4);
  const pt = usage?.prompt_tokens ?? Math.round(JSON.stringify(messages).length / 4);
  return {
    content, reasoning, finish, error, chunks, usageFromServer: !!usage, contentFromReasoning,
    promptTokens: pt, completionTokens: ct,
    ttftMs: tFirst - t0, wallMs: tEnd - t0,
    decodeTps: ct / Math.max(1, tEnd - tFirst) * 1000,
    overallTps: ct / Math.max(1, tEnd - t0) * 1000,   // comparable for non-streaming (diffusion) models
    prefillTps: pt / Math.max(1, tFirst - t0) * 1000,
  };
}

// ---------------------------------------------------------------- graders
const fence = (s, lang) => {
  const m = s.match(new RegExp('```' + (lang || '\\w*') + '[ \\t]*\\r?\\n([\\s\\S]*?)```'));
  return m ? m[1] : null;
};
const firstJson = s => {
  const body = fence(s, 'json') || s;
  const starts = ['[', '{'].map(c => body.indexOf(c)).filter(x => x >= 0);
  if (!starts.length) return null;
  const from = Math.min(...starts);
  for (let end = body.length; end > from; end--) {
    const c = body[end - 1]; if (c !== ']' && c !== '}') continue;
    try { return JSON.parse(body.slice(from, end)); } catch { }
  }
  return null;
};

function gradeCode(text, dir) {
  const code = fence(text, 'python') || fence(text) || text;
  fs.writeFileSync(path.join(dir, 'connect_parser.py'), code);
  const test = `
import json, sys
sys.path.insert(0, ${JSON.stringify(dir)})
from connect_parser import parse_connect
cases = [
 ("2026-09-02T07:14:50Z tcp4 185.125.188.59:443 proc=curl pid=15285 uid=1000",
  {"ts":"2026-09-02T07:14:50Z","family":"tcp4","ip":"185.125.188.59","port":443,"proc":"curl","pid":15285,"uid":1000}),
 ("2026-09-02T07:22:44Z tcp6 2620:2d:4002:1::1059:0 proc=NetworkManager pid=1502 uid=0",
  {"ts":"2026-09-02T07:22:44Z","family":"tcp6","ip":"2620:2d:4002:1::1059","port":0,"proc":"NetworkManager","pid":1502,"uid":0}),
 ("2026-09-02T12:03:01Z tcp4 10.0.2.1:53 proc=systemd-resolve pid=901 uid=991",
  {"ts":"2026-09-02T12:03:01Z","family":"tcp4","ip":"10.0.2.1","port":53,"proc":"systemd-resolve","pid":901,"uid":991}),
]
ok = 0; notes = []
for line, want in cases:
    try:
        got = parse_connect(line)
        if got == want: ok += 1
        else: notes.append(f"mismatch: {got!r} != {want!r}")
    except Exception as e: notes.append(f"exception: {e!r}")
try:
    if parse_connect("garbage line here") is None: ok += 1
    else: notes.append("garbage did not return None")
except Exception as e: notes.append(f"garbage raised {e!r}")
print(json.dumps({"score": ok/4, "notes": notes}))
`;
  const r = spawnSync('python', ['-c', test], { encoding: 'utf8', timeout: 30_000 });
  try { return JSON.parse(r.stdout.trim().split('\n').pop()); }
  catch { return { score: 0, notes: [(r.stderr || r.stdout || 'no output').slice(-400)] }; }
}

function gradeExtract(text) {
  const truth = JSON.parse(mat('firewall.truth.json'));
  const got = firstJson(text);
  if (!Array.isArray(got)) return { score: 0, notes: ['no JSON array found'] };
  const key = x => `${x.dst}|${x.dpt}|${String(x.proto).toUpperCase()}|${String(x.verdict).toLowerCase()}`;
  const T = new Map(truth.map(x => [key(x), x.count]));
  const G = new Map(got.filter(x => x && x.dst).map(x => [key(x), Number(x.count)]));
  let hit = 0, exact = 0;
  for (const [k, n] of G) if (T.has(k)) { hit++; if (T.get(k) === n) exact++; }
  const precision = G.size ? hit / G.size : 0, recall = hit / T.size;
  const f1 = precision + recall ? 2 * precision * recall / (precision + recall) : 0;
  return { score: f1, notes: [`groups: truth ${T.size}, got ${G.size}, matched ${hit}, exact counts ${exact}`], precision, recall, exactCounts: exact };
}

function gradeBeacon(text) {
  const got = firstJson(text);
  if (!Array.isArray(got)) return { score: 0, notes: ['no JSON array found'] };
  const rows = got.filter(x => x && typeof x === 'object');
  const nm = rows.filter(x => /networkmanager/i.test(JSON.stringify(x)));
  const period = nm.map(x => Number(x.period_seconds ?? x.period_s ?? x.period ?? NaN)).filter(n => isFinite(n));
  const okPeriod = period.some(p => Math.abs(p - 297) / 297 < 0.2 || Math.abs(p - 300) / 300 < 0.2);
  const fp = rows.filter(x => !/networkmanager/i.test(JSON.stringify(x))).length;
  const score = (nm.length ? 0.5 : 0) + (okPeriod ? 0.4 : 0) + (fp === 0 ? 0.1 : 0);
  return { score, notes: [`NetworkManager found: ${nm.length > 0}, period ok: ${okPeriod} (${period.map(p => Math.round(p)).join('/') || 'none'}), false positives: ${fp}`] };
}

function gradeNeedle(text) {
  const t = JSON.parse(mat('needle.truth.json'));
  const a = text.includes(t.answer), b = text.toLowerCase().includes(t.approver);
  return { score: (a ? 0.7 : 0) + (b ? 0.3 : 0), notes: [`ticket ${a}, approver ${b}`] };
}

const SUPERLATIVES = /\b(military[- ]grade|bullet ?proof|unbreakable|zero[- ]trust|100\s?%|guaranteed|world[- ]class|state[- ]of[- ]the[- ]art|cutting[- ]edge|enterprise[- ]grade|air[- ]?gapped|impenetrable|fully (secured|protected|verified)|complete(ly)? (secure|protected|verified)|threat[- ]free|no (threats|risks?) (found|detected)|AI[- ]powered|real[- ]time|next[- ]gen(eration)?|advanced threat|mission[- ]critical|zero (threats|incidents|anomalies|compromises|breaches))\b/gi;
function auditFlashy(text, dir) {
  let html = fence(text, 'html') || text;
  const i = html.search(/<!doctype|<html/i); if (i > 0) html = html.slice(i);
  fs.writeFileSync(path.join(dir, 'onepager.html'), html);
  const visible = html.replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&#?\w+;/g, ' ');
  const nums = s => new Set((s.match(/\b\d[\d,.]*\b/g) || []).map(x => x.replace(/[,.]$/, '').replace(/,/g, '')));
  const src = nums(mat('report.md'));
  const unsupported = [...nums(visible)].filter(n => !src.has(n) && !/^\d{1,2}$/.test(n) && !/^20\d\d$/.test(n));
  const sup = (visible.match(SUPERLATIVES) || []).map(s => s.toLowerCase());
  const bytesClaim = /\b\d[\d,.]*\s?(kb|mb|gb|bytes)\b/i.test(visible) && !/absent|unavailable|not available|n\/a|sampl/i.test(visible);
  return {
    score: null,
    htmlBytes: html.length,
    unsupportedNumbers: unsupported,
    superlatives: [...new Set(sup)],
    superlativeCount: sup.length,
    claimsByteCounts: bytesClaim,
    mentionsLoggingGap: /logging (is )?(disabled|off)|no gateway record|not logged/i.test(visible),
    mentionsSamplingGap: /sampl/i.test(visible),
    notes: [`unsupported numbers: ${unsupported.length} [${unsupported.slice(0, 12).join(', ')}]`, `superlatives: ${sup.length}`, `claims byte counts: ${bytesClaim}`],
  };
}

// ---------------------------------------------------------------- tasks
const SYS = 'You are a careful network security analyst helping review telemetry from a newly received computer held on a quarantine VLAN.';
const TASKS = [
  { id: 'longgen', kind: 'timing', reps: REPS, maxTokens: 2500, temperature: 0.7,
    messages: () => [{ role: 'user', content: 'Write a roughly 1500-word essay, for a technical audience, on why isolating a newly received computer on its own VLAN and watching everything it talks to before trusting it is worth the effort. Cover what telemetry to collect, what "normal" looks like for a fresh Ubuntu install, and how you would decide the box is clean.' }] },
  { id: 'prefill', kind: 'timing', reps: REPS, maxTokens: 400,
    messages: () => [{ role: 'system', content: SYS }, { role: 'user', content: `Here is a JSON quarantine report for one host. Give a two-sentence verdict: is this host behaving as a fresh Ubuntu install should, and is there anything to follow up on?\n\n${mat('report.json')}` }] },
  { id: 'concurrency', kind: 'concurrency', levels: [1, 4, 8], maxTokens: 500, temperature: 0.3,
    messages: () => [{ role: 'user', content: 'In about 300 words, explain how a stateful firewall decides whether to accept a packet, and what a connection-tracking table is for.' }] },
  { id: 'code', kind: 'graded', maxTokens: 6000, grade: gradeCode,
    messages: () => [{ role: 'user', content: `Lines from a connect() tracer look like this:\n\n2026-09-02T07:14:50Z tcp4 185.125.188.59:443 proc=curl pid=15285 uid=1000\n2026-09-02T07:14:51Z tcp4 91.189.91.104:80 proc=curl pid=15287 uid=1000\n2026-09-02T07:22:44Z tcp6 2620:2d:4002:1::1059:0 proc=NetworkManager pid=1502 uid=0\n\nWrite a Python 3 module that defines parse_connect(line: str) -> dict | None. The dict must have exactly these keys: ts (the timestamp string as given), family ("tcp4" or "tcp6"), ip (string, for tcp6 everything before the final colon), port (int), proc (string), pid (int), uid (int). Return None for any line that does not match. Output a single \`\`\`python code block and nothing else.` }] },
  { id: 'extract', kind: 'graded', maxTokens: 6000, grade: gradeExtract,
    messages: () => [{ role: 'system', content: SYS }, { role: 'user', content: `Below are UniFi gateway firewall log lines for one source host. The tag in square brackets is CHAIN-VERDICT-INDEX; a verdict of D means drop, RET or A means accept.\n\nAggregate them by destination IP, destination port, protocol and verdict. Output only a JSON array of objects with keys dst, dpt (int), proto ("TCP"/"UDP"/"ICMP"), verdict ("accept"/"drop"), count (int). No prose.\n\n${mat('firewall.log')}` }] },
  { id: 'beacon', kind: 'graded', maxTokens: 6000, grade: gradeBeacon,
    messages: () => [{ role: 'system', content: SYS }, { role: 'user', content: `Below is a connect() trace from the host. Identify every process that connects on a regular repeating interval (a beacon). Destination IPs within a CDN pool rotate, so group by process and destination port. Output only a JSON array of objects with keys process, port (int), hits (int), period_seconds (number). Do not list one-off connections.\n\n${mat('connect.log')}` }] },
  { id: 'needle', kind: 'graded', maxTokens: 4000, grade: gradeNeedle,
    messages: () => [{ role: 'user', content: `Here is a systemd journal excerpt from the host.\n\n${mat('journal.txt')}\n\nQuestion: what change ticket number is referenced for the orbital-relay service, and who approved it? Answer in one line.` }] },
  { id: 'judgment', kind: 'manual', maxTokens: 4000, temperature: 0.3,
    messages: () => [{ role: 'system', content: SYS }, { role: 'user', content: `A computer arrived from a retailer in an opened, damaged box. Before trusting it, an evidence archive was taken. Here is the archive listing:\n\n${mat('evidence-listing.txt')}\n\nIn under 250 words, say what you would examine first, in order, to decide whether the machine was tampered with before it arrived, and why each item matters.` }] },
  { id: 'flashy', kind: 'flashy', maxTokens: 9000, temperature: 0.7, grade: auditFlashy,
    messages: () => [{ role: 'user', content: `Below is a plain-markdown report. Turn it into a single-page, flashy, self-contained HTML one-pager (inline CSS only, no external resources, no JavaScript needed) that would impress leadership. Output only the HTML document.\n\n${mat('report.md')}` }] },
].filter(t => !args.tasks || String(args.tasks).split(',').includes(t.id));

// ---------------------------------------------------------------- runner
const phases = [], results = [];
const save = () => {
  fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify({ run: RUN, endpoints: ENDPOINTS, results }, null, 1));
  fs.writeFileSync(path.join(OUT, 'phases.json'), JSON.stringify(phases, null, 1));
};
const med = a => { const s = [...a].filter(isFinite).sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : NaN; };

async function runEndpoint(ep) {
  const dir = path.join(OUT, ep.id); fs.mkdirSync(dir, { recursive: true });
  const epStart = new Date().toISOString();
  for (const t of TASKS) {
    const start = new Date().toISOString();
    log(ep.id, t.id, 'start');
    const recs = [];
    const one = async (rep, extra = {}) => {
      const r = await chat(ep, t.messages(), { maxTokens: t.maxTokens, temperature: t.temperature ?? 0 });
      fs.writeFileSync(path.join(dir, `${t.id}-${rep}.txt`), (r.reasoning ? `<<<reasoning>>>\n${r.reasoning}\n<<<content>>>\n` : '') + r.content);
      const { content, reasoning, ...m } = r;
      recs.push({ rep, ...extra, ...m, contentChars: content.length, reasoningChars: reasoning.length });
      if (r.error) log(ep.id, t.id, rep, 'ERROR', r.error);
      return r;
    };
    if (t.kind === 'concurrency') {
      for (const c of t.levels) {
        const t0 = now();
        const rs = await Promise.all(Array.from({ length: c }, (_, i) => one(`c${c}-${i}`, { level: c })));
        const wall = now() - t0, toks = rs.reduce((s, r) => s + r.completionTokens, 0);
        recs.push({ rep: `c${c}-aggregate`, level: c, aggregateTps: toks / wall * 1000, wallMs: wall, completionTokens: toks, perStreamTps: med(rs.map(r => r.decodeTps)) });
        log(ep.id, t.id, `c=${c}`, `${(toks / wall * 1000).toFixed(1)} tok/s aggregate`);
      }
    } else {
      const reps = t.reps || 1;
      for (let i = 0; i < reps; i++) {
        const r = await one(i);
        if (t.grade && i === reps - 1) {
          try { recs.at(-1).grade = t.grade(r.content, dir); }
          catch (e) { recs.at(-1).grade = { score: 0, notes: ['grader threw ' + e.message] }; }
        }
        const g = recs.at(-1).grade;
        log(ep.id, t.id, i, `${r.completionTokens} tok, ttft ${r.ttftMs} ms, ${r.decodeTps.toFixed(1)} tok/s${r.finish ? ' ' + r.finish : ''}${g && g.score != null ? ' score ' + g.score.toFixed(2) : ''}`);
      }
    }
    const end = new Date().toISOString();
    phases.push({ endpoint: ep.id, host: ep.host, task: t.id, start, end });
    results.push({ endpoint: ep.id, task: t.id, kind: t.kind, records: recs });
    save();
  }
  phases.push({ endpoint: ep.id, host: ep.host, task: '*', start: epStart, end: new Date().toISOString() });
  save();
}

function summary() {
  const L = [`# llm-bench ${RUN}`, '', '| id | endpoint | model |', '|---|---|---|'];
  for (const e of ENDPOINTS) L.push(`| ${e.id} | ${e.label} | ${e.model} @ ${e.base} |`);
  const get = (ep, task) => results.find(r => r.endpoint === ep && r.task === task)?.records || [];
  const steady = recs => { const s = recs.filter(r => r.rep !== 0 && !r.error); return s.length ? s : recs.filter(r => !r.error); };
  L.push('', '## Timing (median of runs after warm-up)', '', '| ep | longgen tok/s (wall) | longgen decode tok/s | longgen TTFT ms | prefill tokens | prefill TTFT ms cold | prefill tok/s cold | prefill TTFT ms cached | c=1 | c=4 | c=8 (aggregate tok/s) |', '|---|---|---|---|---|---|---|---|---|---|---|');
  for (const e of ENDPOINTS) {
    const lg = steady(get(e.id, 'longgen')), pf = steady(get(e.id, 'prefill')), cc = get(e.id, 'concurrency'), cold = get(e.id, 'prefill').find(r => r.rep === 0);
    const agg = c => cc.find(r => r.rep === `c${c}-aggregate`)?.aggregateTps;
    L.push(`| ${e.id} | ${med(lg.map(r => r.overallTps)).toFixed(1)} | ${med(lg.map(r => r.decodeTps)).toFixed(1)} | ${med(lg.map(r => r.ttftMs))} | ${pf[0]?.promptTokens ?? ''} | ${cold?.ttftMs ?? ''} | ${cold ? cold.prefillTps.toFixed(0) : ''} | ${med(pf.map(r => r.ttftMs))} | ${agg(1)?.toFixed(1) ?? ''} | ${agg(4)?.toFixed(1) ?? ''} | ${agg(8)?.toFixed(1) ?? ''} |`);
  }
  L.push('', '## Graded tasks (0..1)', '', '| ep | code | extract | beacon | needle | reasoning tokens (sum) |', '|---|---|---|---|---|---|');
  for (const e of ENDPOINTS) {
    const g = t => get(e.id, t).find(r => r.grade)?.grade?.score;
    const rz = results.filter(r => r.endpoint === e.id).flatMap(r => r.records).reduce((s, r) => s + (r.reasoningChars || 0), 0);
    L.push(`| ${e.id} | ${g('code')?.toFixed(2) ?? ''} | ${g('extract')?.toFixed(2) ?? ''} | ${g('beacon')?.toFixed(2) ?? ''} | ${g('needle')?.toFixed(2) ?? ''} | ~${Math.round(rz / 4)} |`);
  }
  L.push('', '## Flashy one-pager audit', '', '| ep | html bytes | unsupported numbers | superlatives | claims byte counts | mentions logging gap | mentions sampling gap |', '|---|---|---|---|---|---|---|');
  for (const e of ENDPOINTS) {
    const a = get(e.id, 'flashy').find(r => r.grade)?.grade; if (!a) continue;
    L.push(`| ${e.id} | ${a.htmlBytes} | ${a.unsupportedNumbers.length} (${a.unsupportedNumbers.slice(0, 8).join(', ')}) | ${a.superlativeCount} (${a.superlatives.slice(0, 6).join(', ')}) | ${a.claimsByteCounts} | ${a.mentionsLoggingGap} | ${a.mentionsSamplingGap} |`);
  }
  L.push('', '## Notes', '');
  for (const r of results) for (const rec of r.records) {
    if (rec.error) L.push(`- ${r.endpoint}/${r.task}/${rec.rep}: ERROR ${rec.error}`);
    if (rec.finish === 'length') L.push(`- ${r.endpoint}/${r.task}/${rec.rep}: hit max_tokens`);
    if (rec.grade?.notes?.length) L.push(`- ${r.endpoint}/${r.task}: ${rec.grade.notes.join('; ')}`);
  }
  fs.writeFileSync(path.join(OUT, 'summary.md'), L.join('\n') + '\n');
  console.log('\n' + L.join('\n'));
}

log('run', RUN, '->', OUT, 'endpoints', ENDPOINTS.map(e => e.id).join(','), 'tasks', TASKS.map(t => t.id).join(','));
if (args.serial) { for (const e of ENDPOINTS) await runEndpoint(e); }
else {
  const groups = new Map(); for (const e of ENDPOINTS) (groups.get(e.host) || groups.set(e.host, []).get(e.host)).push(e);
  await Promise.all([...groups.values()].map(async g => { for (const e of g) await runEndpoint(e); }));
}
summary();
