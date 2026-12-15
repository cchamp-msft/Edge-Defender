#!/usr/bin/env node
// Quarantine report: one row per connection a quarantined host made, joined
// across every vantage point we have on it, rendered as a single static page.
//
//   process  <- /var/log/quarantine/connect.log on the host (bpftrace connect-trace)
//   hostname <- TLS ClientHello SNI from the host's handshake pcaps, else the
//               UDM dnsmasq "reply NAME is IP" line that preceded the connect
//   verdict  <- UDM netfilter LOG lines (same chain prefixes Edge Defender parses)
//   bytes    <- IPFIX flow records exported by the UDM (goflow2 -> Loki {job="flows"})
//
// Usage:
//   node tools/quarantine-report.mjs --host 10.0.2.34 --ssh user@10.0.2.34 \
//        --since 2026-09-02T07:20:00Z --until 2026-09-02T13:45:00Z --out report.html
//   --hours N            window ending now (default 12) when --since/--until omitted
//   --json out.json      also write the joined rows (for Edge Defender to consume later)
//   --title "..."        page name (default "Quarantine <host>")
//   --no-ssh             skip the on-host sources (process + SNI columns stay empty)
//   --host / --ssh default to EDGE_QUARANTINE_HOST / EDGE_QUARANTINE_SSH (env or .env)
//
// Loki access mirrors server/src/index.mjs: kubectl port-forward to the
// ClusterIP service using EDGE_KUBECONFIG (required) / EDGE_LOKI_* (defaults below).

import { spawn, execFile } from 'node:child_process';
import { writeFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { parseLine } from '../server/src/parse.mjs';

// Optional repo-root .env (gitignored) for local paths and keys; real env wins.
try { process.loadEnvFile(fileURLToPath(new URL('../.env', import.meta.url))); } catch {}

const execFileP = promisify(execFile);

// ------------------------------------------------------------------ arguments
const args = {};
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (!a.startsWith('--')) continue;
  const k = a.slice(2);
  const v = process.argv[i + 1];
  if (v === undefined || v.startsWith('--')) args[k] = true; else { args[k] = v; i++; }
}
const HOST = args.host ?? process.env.EDGE_QUARANTINE_HOST;
if (!HOST) { console.error('which host? pass --host <ip> or set EDGE_QUARANTINE_HOST'); process.exit(1); }
const SSH = args['no-ssh'] ? null : (args.ssh ?? process.env.EDGE_QUARANTINE_SSH ?? null);
if (!SSH && !args['no-ssh']) { console.error('pass --ssh user@host (or set EDGE_QUARANTINE_SSH), or --no-ssh to skip the on-host sources'); process.exit(1); }
// RFC 1918: a DNS query to one of these is the gateway answering, not egress.
const isPrivate = ip => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip ?? '');
const SSH_KEY = args.key ?? join(homedir(), '.ssh', 'id_rsa');
const UNTIL = args.until ? new Date(args.until) : new Date();
const SINCE = args.since ? new Date(args.since) : new Date(UNTIL.getTime() - Number(args.hours ?? 12) * 3_600_000);
const OUT = args.out ?? `quarantine-${HOST}.html`;
const TITLE = args.title ?? `Quarantine ${HOST}`;
const KUBECONFIG = process.env.EDGE_KUBECONFIG || null;
const LOKI_NS = process.env.EDGE_LOKI_NAMESPACE ?? 'observability';
const LOKI_SVC = process.env.EDGE_LOKI_SERVICE ?? 'loki';
const PF_PORT = Number(process.env.EDGE_REPORT_PF_PORT ?? 3101);
const LOKI = `http://127.0.0.1:${PF_PORT}`;

const log = (...a) => console.error(new Date().toISOString().slice(11, 19), ...a);
if (!KUBECONFIG || !existsSync(KUBECONFIG)) { console.error(`kubeconfig not found: ${KUBECONFIG ?? '(set EDGE_KUBECONFIG)'}`); process.exit(1); }

// ---------------------------------------------------------------- Loki access
let pf;
async function openLoki() {
  pf = spawn('kubectl', ['--kubeconfig', KUBECONFIG, '-n', LOKI_NS, 'port-forward', `svc/${LOKI_SVC}`, `${PF_PORT}:3100`], { stdio: ['ignore', 'pipe', 'pipe'] });
  pf.stderr.on('data', d => log('[port-forward!]', String(d).trim()));
  for (let i = 0; i < 40; i++) {
    try { const r = await fetch(`${LOKI}/loki/api/v1/labels`, { signal: AbortSignal.timeout(1500) }); if (r.ok) return; } catch {}
    await new Promise(r => setTimeout(r, 500));
  }
  throw new Error('Loki port-forward never became ready');
}
function closeLoki() { pf?.kill(); }

// query_range, hourly chunks, 5000 per chunk (Loki's default per-query cap).
async function lokiRange(query, since, until, step = 3_600_000) {
  const out = [];
  for (let t = since.getTime(); t < until.getTime(); t += step) {
    const s = BigInt(t) * 1_000_000n, e = BigInt(Math.min(t + step, until.getTime())) * 1_000_000n;
    const u = `${LOKI}/loki/api/v1/query_range?query=${encodeURIComponent(query)}&start=${s}&end=${e}&limit=5000&direction=forward`;
    const r = await fetch(u);
    if (!r.ok) throw new Error(`loki ${r.status}: ${(await r.text()).slice(0, 200)}`);
    const d = await r.json();
    let n = 0;
    for (const st of d.data.result) for (const [ns, line] of st.values) { out.push({ ts: Number(BigInt(ns) / 1_000_000n), line }); n++; }
    if (n >= 5000) log(`[loki] chunk at ${new Date(t).toISOString()} hit the 5000 cap; results truncated`);
  }
  out.sort((a, b) => a.ts - b.ts);
  return out;
}

// ---------------------------------------------------------------- SSH sources
async function sshRun(cmd) {
  const { stdout } = await execFileP('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-i', SSH_KEY, SSH, cmd], { maxBuffer: 256 * 1024 * 1024 });
  return stdout;
}

const CONNECT_RE = /^(\S+) (tcp[46]) (.+):(\d+) proc=(\S+) pid=(\d+) uid=(\d+)$/;
async function fetchConnects() {
  const txt = await sshRun('cat /var/log/quarantine/connect.log');
  const rows = [];
  for (const l of txt.split('\n')) {
    const m = CONNECT_RE.exec(l.trim());
    if (!m) continue;
    rows.push({ ts: Date.parse(m[1]), fam: m[2], dst: m[3], dpt: Number(m[4]), proc: m[5], pid: Number(m[6]), uid: Number(m[7]) });
  }
  return rows;
}

// Only TLS ClientHello packets (record type 0x16, handshake type 0x01), one
// header line per packet followed by its -A dump; the SNI is the one dotted
// hostname in the dump.
const CLIENT_HELLO = '"tcp port 443 and tcp[((tcp[12]&0xf0)>>2)] = 0x16 and tcp[((tcp[12]&0xf0)>>2)+5] = 0x01"';
const PKT_RE = /^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d+) IP6? (\S+?)\.(\d+) > (\S+?)\.(\d+):/;
const NAME_RE = /[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+\.[a-z]{2,}/g;
async function fetchSni() {
  const cmd = `TZ=UTC; export TZ; for f in $(ls /var/log/quarantine/handshakes-*.pcap); do sudo -n tcpdump -tttt -nn -r "$f" ${CLIENT_HELLO} -A 2>/dev/null; done; exit 0`;
  const txt = await sshRun(cmd);
  const out = [];
  let cur = null;
  for (const l of txt.split('\n')) {
    const m = PKT_RE.exec(l);
    if (m) { cur = { ts: Date.parse(m[1].replace(' ', 'T') + 'Z'), src: m[2], dst: m[4], dpt: Number(m[5]), sni: null }; out.push(cur); continue; }
    if (!cur || cur.sni) continue;
    const names = l.toLowerCase().match(NAME_RE);
    if (names) cur.sni = names.sort((a, b) => b.length - a.length)[0];
  }
  return out.filter(p => p.sni);
}

// ------------------------------------------------------------ classification
const OWNERS = [
  ['Canonical', /(?:^|\.)(?:ubuntu\.com|canonical\.com|snapcraft\.io|snapcraftcontent\.com|launchpad\.net|launchpadcontent\.net)$/],
  ['NVIDIA', /(?:^|\.)(?:nvidia\.com|nvidia\.net)$/],
  ['Mozilla', /(?:^|\.)(?:mozilla\.org|mozilla\.com|mozilla\.net|firefox\.com)$/],
  ['CDN / infra', /(?:^|\.)(?:akamaiedge\.net|akamai\.net|fastly\.net|fastly-edge\.com|cloudfront\.net|edgesuite\.net|githubusercontent\.com|github\.com|fwupd\.org|gnome\.org|debian\.org)$/],
];
const IP_OWNERS = [
  ['Canonical', /^(?:185\.125\.18[89]\.|185\.125\.190\.|91\.189\.9[0-9]\.|2620:2d:400)/],
  ['CDN / infra', /^(?:151\.101\.|23\.212\.|23\.50\.|185\.199\.10[89]\.|185\.199\.11[01]\.)/],
];
function owner(name, ip) {
  if (name) for (const [o, re] of OWNERS) if (re.test(name)) return o;
  if (ip) for (const [o, re] of IP_OWNERS) if (re.test(ip)) return o;
  return name || ip ? 'Other' : 'Unknown';
}

// -------------------------------------------------------------------- join
const near = (a, b, ms) => Math.abs(a - b) <= ms;

async function main() {
  log(`window ${SINCE.toISOString()} .. ${UNTIL.toISOString()} host ${HOST}`);
  await openLoki();
  const [udm, flowsRaw, replies, connects, snis] = await Promise.all([
    lokiRange(`{job="udm"} |= "${HOST}"`, SINCE, UNTIL),
    lokiRange(`{job="flows"} |= "${HOST}"`, SINCE, UNTIL),
    lokiRange(`{job="udm"} |= "dnsmasq[" |= " reply "`, new Date(SINCE.getTime() - 3_600_000), UNTIL, 600_000),
    SSH ? fetchConnects().catch(e => { log('[ssh] connect.log unavailable:', e.message); return []; }) : [],
    SSH ? fetchSni().catch(e => { log('[ssh] pcap SNI unavailable:', e.message); return []; }) : [],
  ]);
  closeLoki();
  log(`udm=${udm.length} flows=${flowsRaw.length} replies=${replies.length} connects=${connects.length} sni=${snis.length}`);

  // firewall + DNS queries from the UDM stream
  const fw = [], dnsq = [];
  const Q_RE = /query\[(\w+)\] (\S+) from (\S+)/;
  for (const { ts, line } of udm) {
    if (line.includes('CEF:')) continue;
    const q = Q_RE.exec(line);
    if (q) { if (q[3] === HOST) dnsq.push({ ts, type: q[1], name: q[2] }); continue; }
    const ev = parseLine(ts, line);
    if (ev && ev.src === HOST) fw.push(ev);
  }
  // reply map: ip -> [{ts,name}] sorted
  const replyMap = new Map();
  const R_RE = /reply (\S+) is (\S+)/;
  for (const { ts, line } of replies) {
    const m = R_RE.exec(line);
    if (!m || m[2] === '<CNAME>' || m[2] === 'NXDOMAIN' || m[2] === 'NODATA') continue;
    if (!replyMap.has(m[2])) replyMap.set(m[2], []);
    replyMap.get(m[2]).push({ ts, name: m[1] });
  }
  const nameFor = (ip, ts) => {
    const l = replyMap.get(ip); if (!l) return null;
    let best = null;
    for (const r of l) { if (r.ts <= ts + 2000) best = r; else break; }
    return (best ?? l[0]).name;
  };
  // flows
  const flows = [];
  for (const { line } of flowsRaw) {
    try {
      const f = JSON.parse(line);
      if (f.type !== 'IPFIX' && f.type !== 'NETFLOW_V9') continue;
      flows.push({ start: Math.round(f.time_flow_start_ns / 1e6), end: Math.round(f.time_flow_end_ns / 1e6), src: f.src_addr, dst: f.dst_addr, spt: f.src_port, dpt: f.dst_port, proto: f.proto, bytes: f.bytes, packets: f.packets, used: false });
    } catch {}
  }

  const inWin = ts => ts >= SINCE.getTime() && ts <= UNTIL.getTime();
  const rows = [];
  const noRoute = new Map(); // failed v6 connects (no route on the quarantine VLAN) collapsed per process
  for (const c of connects) {
    if (!inWin(c.ts)) continue;
    if (c.dpt === 0) { noRoute.set(c.proc, (noRoute.get(c.proc) ?? 0) + 1); continue; }
    rows.push({ ts: c.ts, proc: c.proc, pid: c.pid, uid: c.uid, dst: c.dst, dpt: c.dpt, proto: 'TCP', src: 'connect' });
  }
  const usedFw = new Set();
  for (const r of rows) {
    const i = fw.findIndex((e, idx) => !usedFw.has(idx) && e.dst === r.dst && e.dpt === r.dpt && near(e.ts, r.ts, 3000));
    if (i >= 0) { usedFw.add(i); r.verdict = fw[i].verdict; r.chain = fw[i].chain; }
  }
  // firewall events nobody claimed become their own rows, except gateway DNS
  // and mDNS (those are the DNS source, not connections worth a row).
  const dnsToGw = fw.filter(e => isPrivate(e.dst) && e.dpt === 53).length;
  const mdns = fw.filter(e => e.dpt === 5353 || e.spt === 5353).length;
  fw.forEach((e, idx) => {
    if (usedFw.has(idx) || !inWin(e.ts)) return;
    if ((isPrivate(e.dst) && e.dpt === 53) || e.dpt === 5353 || e.spt === 5353) return;
    // collapse retransmitted SYNs of the same attempt (same dst/port within 60s) into one row
    const dup = rows.find(r => r.src === 'firewall' && r.dst === e.dst && r.dpt === e.dpt && near(r.ts, e.ts, 60_000));
    if (dup) { dup.retries = (dup.retries ?? 1) + 1; return; }
    rows.push({ ts: e.ts, proc: null, dst: e.dst, dpt: e.dpt, proto: e.proto, verdict: e.verdict, chain: e.chain, src: 'firewall' });
  });
  for (const r of rows) {
    const s = snis.find(p => p.dst === r.dst && near(p.ts, r.ts, 5000));
    if (s) { r.sni = s.sni; r.name = s.sni; }
    if (!r.name) r.name = nameFor(r.dst, r.ts);
    if (!r.name) { const q = dnsq.filter(d => d.ts <= r.ts && d.ts >= r.ts - 5000).pop(); if (q) r.name = q.name + ' ?'; }
    r.owner = owner(r.name?.replace(' ?', ''), r.dst);
    const out = flows.find(f => !f.used && f.src === HOST && f.dst === r.dst && f.dpt === r.dpt && f.start >= r.ts - 5000 && f.start <= r.ts + 120_000);
    if (out) { out.used = true; r.bytesOut = out.bytes; r.pktOut = out.packets; r.durMs = out.end - out.start;
      const back = flows.find(f => !f.used && f.src === r.dst && f.dst === HOST && f.spt === r.dpt && near(f.start, out.start, 5000));
      if (back) { back.used = true; r.bytesIn = back.bytes; r.pktIn = back.packets; } }
  }
  // flows nobody claimed (UDP, or before connect-trace existed) become rows too
  for (const f of flows) {
    if (f.used || f.src !== HOST || !inWin(f.start)) continue;
    if ((isPrivate(f.dst) && f.dpt === 53) || f.dpt === 5353) continue;
    f.used = true;
    const r = { ts: f.start, proc: null, dst: f.dst, dpt: f.dpt, proto: f.proto, bytesOut: f.bytes, pktOut: f.packets, durMs: f.end - f.start, src: 'flow' };
    r.name = nameFor(r.dst, r.ts); r.owner = owner(r.name, r.dst);
    const back = flows.find(g => !g.used && g.src === f.dst && g.dst === HOST && g.spt === f.dpt && near(g.start, f.start, 5000));
    if (back) { back.used = true; r.bytesIn = back.bytes; r.pktIn = back.packets; }
    rows.push(r);
  }
  rows.sort((a, b) => a.ts - b.ts);

  // periodicity: same (proc,name|dst) with >=4 hits and regular spacing = beacon
  const groups = new Map();
  for (const r of rows) { const k = `${r.proc ?? '?'}|${r.name ?? r.dst}`; (groups.get(k) ?? groups.set(k, []).get(k)).push(r); }
  const beacons = [];
  for (const [k, g] of groups) {
    if (g.length < 4) continue;
    const gaps = g.slice(1).map((r, i) => r.ts - g[i].ts).filter(x => x > 1000);
    if (gaps.length < 3) continue;
    const mean = gaps.reduce((a, b) => a + b, 0) / gaps.length;
    const sd = Math.sqrt(gaps.reduce((a, b) => a + (b - mean) ** 2, 0) / gaps.length);
    if (sd / mean < 0.35) { const [proc, name] = k.split('|'); beacons.push({ proc, name, n: g.length, periodMs: mean }); for (const r of g) r.periodMs = mean; }
  }

  const dnsNames = new Map();
  for (const d of dnsq) if (inWin(d.ts) && !d.name.startsWith('_')) dnsNames.set(d.name, (dnsNames.get(d.name) ?? 0) + 1);

  const report = {
    host: HOST, since: SINCE.toISOString(), until: UNTIL.toISOString(), generated: new Date().toISOString(),
    sources: { udmLines: udm.length, flowRecords: flows.length, connects: connects.length, sni: snis.length, replies: replies.length },
    rows, beacons,
    noRoute: [...noRoute].map(([proc, n]) => ({ proc, n })),
    dnsToGateway: dnsToGw, mdns,
    dnsNames: [...dnsNames].sort((a, b) => b[1] - a[1]).map(([name, n]) => ({ name, n, owner: owner(name, null) })),
  };
  if (args.json) writeFileSync(args.json, JSON.stringify(report, null, 1));
  writeFileSync(OUT, render(report));
  log(`rows=${rows.length} beacons=${beacons.length} -> ${OUT}`);
}

// -------------------------------------------------------------------- render
function render(rep) {
  const data = JSON.stringify(rep).replace(/<\/script/gi, '<\\/script');
  return `<meta charset="utf-8">
<title>${esc(TITLE)}</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Orbitron:wght@500;700&family=Rajdhani:wght@400;500;600&family=JetBrains+Mono:wght@400;500&display=swap" rel="stylesheet">
<style>
:root{color-scheme:dark;
 --bg:#071019;--panel:#0b1622;--panel-2:#0f1d2c;--line:rgba(53,224,210,.22);--line-soft:rgba(207,232,234,.08);
 --text:#cfe8ea;--dim:#7d9aa0;--faint:#4d6a70;--teal:#35e0d2;--teal-dim:#1d8f88;
 --drop:#ff5a6b;--accept:#35e0d2;--warn:#ffab2e;
 --c-canonical:#3987e5;--c-nvidia:#199e70;--c-mozilla:#d95926;--c-cdn:#9085e9;--c-other:#d55181;--c-unknown:#7d9aa0;
 --mono:'JetBrains Mono',ui-monospace,Menlo,Consolas,monospace;--disp:'Orbitron',system-ui,sans-serif;--body:'Rajdhani',system-ui,sans-serif;}
*{box-sizing:border-box;margin:0;padding:0}
body{background:var(--bg);color:var(--text);font-family:var(--body);font-size:15px;line-height:1.45;padding:28px clamp(16px,4vw,56px) 64px;
 background-image:radial-gradient(1200px 500px at 15% -10%,rgba(53,224,210,.07),transparent 60%),radial-gradient(800px 400px at 100% 0,rgba(144,133,233,.06),transparent 60%)}
a{color:var(--teal)}
header{display:flex;flex-wrap:wrap;align-items:flex-end;justify-content:space-between;gap:16px 32px;border-bottom:1px solid var(--line);padding-bottom:18px}
h1{font-family:var(--disp);font-weight:700;font-size:clamp(18px,2.4vw,26px);letter-spacing:4px;color:var(--teal);text-shadow:0 0 14px rgba(53,224,210,.45);text-wrap:balance}
.eyebrow{font-size:11px;letter-spacing:2.5px;text-transform:uppercase;color:var(--dim);margin-bottom:6px}
.window{font-family:var(--mono);font-size:12px;color:var(--dim);text-align:right;line-height:1.7}
.window b{color:var(--text);font-weight:500}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin:22px 0 8px}
.stat{background:var(--panel);border:1px solid var(--line-soft);border-radius:6px;padding:12px 14px 10px;position:relative;overflow:hidden}
.stat .l{font-size:10.5px;letter-spacing:1.8px;text-transform:uppercase;color:var(--dim)}
.stat .v{font-family:var(--disp);font-size:24px;font-weight:500;margin-top:4px;font-variant-numeric:tabular-nums}
.stat .s{font-size:12px;color:var(--dim);margin-top:2px}
.stat.verdict{grid-column:span 2;border-color:var(--line)}
.stat.verdict .v{font-size:18px;letter-spacing:1px;line-height:1.3;font-family:var(--body);font-weight:600}
.stat.ok .v{color:var(--teal)}.stat.bad .v{color:var(--drop)}
section{margin-top:34px}
h2{font-family:var(--disp);font-size:13px;font-weight:500;letter-spacing:3px;text-transform:uppercase;color:var(--teal);display:flex;align-items:center;gap:14px}
h2::after{content:"";flex:1;height:1px;background:var(--line-soft)}
h2 small{font-family:var(--body);font-size:12px;letter-spacing:1px;color:var(--dim);text-transform:none}
.lead{color:var(--dim);max-width:68ch;margin:8px 0 14px}
.panel{background:var(--panel);border:1px solid var(--line-soft);border-radius:6px;padding:14px;overflow-x:auto}
svg text{font-family:var(--body);fill:var(--text)}
svg .ax{font-family:var(--mono);font-size:10.5px;fill:var(--dim)}
svg .lane-l{font-family:var(--mono);font-size:12px;fill:var(--text)}
svg .lane-n{font-family:var(--mono);font-size:10.5px;fill:var(--dim)}
svg .grid{stroke:var(--line-soft)}
svg .beacon{stroke:var(--warn);stroke-dasharray:3 4;opacity:.6}
.dot{cursor:pointer}.dot.drop{stroke:var(--drop);stroke-width:2}.dot.unk{stroke:var(--dim);stroke-dasharray:2 2}
.legend{display:flex;flex-wrap:wrap;gap:8px 18px;font-size:12.5px;color:var(--dim);margin-top:10px;align-items:center}
.legend span{display:inline-flex;align-items:center;gap:6px}
.sw{width:11px;height:11px;border-radius:50%;display:inline-block}
.sw.ring{background:transparent;border:2px solid var(--drop)}
.sw.dash{background:transparent;border:1.5px dashed var(--dim)}
.two{display:grid;grid-template-columns:minmax(0,1.5fr) minmax(0,1fr);gap:16px}
@media (max-width:900px){.two{grid-template-columns:1fr}}
.sankey path{fill-opacity:.32;transition:fill-opacity .15s}.sankey path:hover{fill-opacity:.7}
.sankey .node{rx:2}
.sankey .nl{font-size:12.5px}.sankey .nn{font-family:var(--mono);font-size:10.5px;fill:var(--dim)}
table{border-collapse:collapse;width:100%;font-size:13.5px;font-variant-numeric:tabular-nums}
th,td{padding:6px 10px;text-align:left;border-bottom:1px solid var(--line-soft);white-space:nowrap}
th{font-size:10.5px;letter-spacing:1.6px;text-transform:uppercase;color:var(--dim);cursor:pointer;user-select:none;position:sticky;top:0;background:var(--panel)}
th.on{color:var(--teal)}
td.num,th.num{text-align:right}
td.mono{font-family:var(--mono);font-size:12px}
tr:hover td{background:var(--panel-2)}
.pill{display:inline-block;font-size:10.5px;letter-spacing:1.2px;padding:1px 7px;border-radius:3px;border:1px solid;font-family:var(--body);font-weight:600}
.pill.RET{color:var(--accept);border-color:var(--accept)}.pill.D{color:var(--drop);border-color:var(--drop)}.pill.na{color:var(--faint);border-color:var(--faint)}
.own{display:inline-flex;align-items:center;gap:6px}
.toolbar{display:flex;gap:12px;align-items:center;margin:10px 0;flex-wrap:wrap}
input[type=search]{background:var(--panel-2);border:1px solid var(--line-soft);color:var(--text);font:inherit;padding:6px 10px;border-radius:4px;min-width:260px}
input[type=search]:focus{outline:2px solid var(--teal);outline-offset:1px}
.chk{color:var(--dim);font-size:13px;display:inline-flex;gap:6px;align-items:center}
#tip{position:fixed;pointer-events:none;background:#0b1622f2;border:1px solid var(--line);border-radius:5px;padding:8px 11px;font-size:12.5px;line-height:1.5;max-width:340px;display:none;z-index:9;box-shadow:0 6px 24px rgba(0,0,0,.5)}
#tip b{color:var(--teal);font-weight:600}#tip .m{font-family:var(--mono);font-size:11.5px;color:var(--dim)}
.names{columns:3;column-gap:24px;font-size:13px}
@media (max-width:900px){.names{columns:2}}@media (max-width:560px){.names{columns:1}}
.names div{break-inside:avoid;display:flex;gap:8px;padding:2px 0;border-bottom:1px dotted var(--line-soft)}
.names .n{font-family:var(--mono);font-size:11.5px;color:var(--dim);min-width:34px;text-align:right}
.names .h{font-family:var(--mono);font-size:12px;overflow:hidden;text-overflow:ellipsis}
.foot{margin-top:40px;color:var(--faint);font-size:12px;line-height:1.7;max-width:80ch}
.foot code{font-family:var(--mono);font-size:11.5px;color:var(--dim)}
@media (prefers-reduced-motion:reduce){*{transition:none!important}}
</style>
<header>
  <div><div class="eyebrow">Edge Defender · quarantine VLAN · joined evidence</div><h1 id="h1"></h1></div>
  <div class="window" id="win"></div>
</header>
<div class="stats" id="stats"></div>
<section><h2>Timeline by process <small>each dot is one outbound connection · size = bytes sent · ring = dropped at the gateway</small></h2>
 <div class="panel" id="lanes"></div><div class="legend" id="legend"></div></section>
<section><div class="two">
 <div><h2>Who talked to whom <small>process → owner → verdict</small></h2><div class="panel sankey" id="sankey"></div></div>
 <div><h2>Names asked for <small>DNS queries from the host</small></h2><div class="panel names" id="names"></div></div>
</div></section>
<section><h2>Every connection <small id="rowcount"></small></h2>
 <div class="toolbar"><input type="search" id="q" placeholder="filter: process, host, ip, owner…" aria-label="Filter connections"><label class="chk"><input type="checkbox" id="onlyOther"> only non-vendor</label><label class="chk"><input type="checkbox" id="onlyDrop"> only dropped</label></div>
 <div class="panel" style="max-height:60vh;overflow:auto;padding:0"><table id="tbl"><thead></thead><tbody></tbody></table></div></section>
<div class="foot" id="foot"></div>
<div id="tip"></div>
<script id="data" type="application/json">${data}</script>
<script>
const R=JSON.parse(document.getElementById('data').textContent);
const OWN={'Canonical':'--c-canonical','NVIDIA':'--c-nvidia','Mozilla':'--c-mozilla','CDN / infra':'--c-cdn','Other':'--c-other','Unknown':'--c-unknown'};
const col=o=>'var('+(OWN[o]||'--c-unknown')+')';
const fmtT=ms=>new Date(ms).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit',second:'2-digit'});
const fmtHM=ms=>new Date(ms).toLocaleTimeString([], {hour:'numeric',minute:'2-digit'});
const fmtD=ms=>new Date(ms).toLocaleString([], {month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'});
const fmtB=b=>b==null?'—':b<1024?b+' B':b<1048576?(b/1024).toFixed(1)+' KB':(b/1048576).toFixed(2)+' MB';
const fmtP=ms=>{const m=ms/60000;return m<1.5?Math.round(ms/1000)+' s':m<90?Math.round(m)+' min':(m/60).toFixed(1)+' h'};
const esc=s=>String(s??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const rows=R.rows;const since=Date.parse(R.since),until=Date.parse(R.until);
document.getElementById('h1').textContent=document.title;
document.getElementById('win').innerHTML='<b>'+fmtD(since)+'</b> → <b>'+fmtD(until)+'</b><br>host <b>'+R.host+'</b> · generated '+fmtD(Date.parse(R.generated));
// ---- stats
const nonVendor=rows.filter(r=>r.owner==='Other'||r.owner==='Unknown');
const dropped=rows.filter(r=>r.verdict==='D');
const bytesOut=rows.reduce((a,r)=>a+(r.bytesOut||0),0),bytesIn=rows.reduce((a,r)=>a+(r.bytesIn||0),0);
const procs=[...new Set(rows.map(r=>r.proc).filter(Boolean))];
const dests=new Set(rows.map(r=>r.name?r.name.replace(' ?',''):r.dst));
const verdictOk=nonVendor.length===0;
document.getElementById('stats').innerHTML=
 '<div class="stat verdict '+(verdictOk?'ok':'bad')+'"><div class="l">Verdict</div><div class="v">'+(verdictOk?'Only vendor traffic. Nothing reached a destination outside Canonical, NVIDIA, Mozilla, or their CDNs.':nonVendor.length+' connection'+(nonVendor.length>1?'s':'')+' to a non-vendor destination — see the table.')+'</div></div>'+
 st('Connections',rows.length,procs.length+' process'+(procs.length===1?'':'es'))+
 st('Destinations',dests.size,'distinct names or IPs')+
 st('Dropped',dropped.length,dropped.length?'blocked at the gateway':'nothing blocked')+
 st('Sent / received',fmtB(bytesOut),fmtB(bytesIn)+' back · from IPFIX')+
 st('Beacons',R.beacons.length,R.beacons.length?R.beacons.map(b=>b.name+' every '+fmtP(b.periodMs)).join(' · '):'no periodic callers');
function st(l,v,s){return '<div class="stat"><div class="l">'+esc(l)+'</div><div class="v">'+esc(v)+'</div><div class="s">'+esc(s)+'</div></div>'}
// ---- swimlanes
(function(){
 const lanesOrder=[...procs.sort((a,b)=>rows.filter(r=>r.proc===b).length-rows.filter(r=>r.proc===a).length)];
 if(rows.some(r=>!r.proc))lanesOrder.push(null);
 const W=Math.max(900,document.getElementById('lanes').clientWidth-28),L=150,Rm=20,T=26,LH=40,H=T+lanesOrder.length*LH+30;
 const x=t=>L+(t-since)/(until-since)*(W-L-Rm);
 const maxB=Math.max(1,...rows.map(r=>r.bytesOut||0));
 const rad=r=>r.bytesOut?3+7*Math.log10(1+r.bytesOut)/Math.log10(1+maxB):3;
 let s='<svg width="'+W+'" height="'+H+'" role="img" aria-label="Connections over time by process">';
 const span=until-since;const steps=[300e3,600e3,900e3,1800e3,3600e3,7200e3,3*3600e3,6*3600e3,12*3600e3,86400e3];
 const step=steps.find(st=>span/st*96<=(W-L-Rm))||steps[steps.length-1];
 for(let t=Math.ceil(since/step)*step;t<=until;t+=step){s+='<line class="grid" x1="'+x(t)+'" x2="'+x(t)+'" y1="'+T+'" y2="'+(H-30)+'"/><text class="ax" x="'+x(t)+'" y="'+(H-12)+'" text-anchor="middle">'+fmtHM(t)+'</text>'}
 lanesOrder.forEach((p,i)=>{const y=T+i*LH+LH/2;const lr=rows.filter(r=>r.proc===p);
  s+='<line class="grid" x1="'+L+'" x2="'+(W-Rm)+'" y1="'+y+'" y2="'+y+'"/>';
  s+='<text class="lane-l" x="'+(L-12)+'" y="'+(y+4)+'" text-anchor="end">'+esc(p||'unattributed')+'</text><text class="lane-n" x="'+(L-12)+'" y="'+(y+17)+'" text-anchor="end">'+lr.length+'</text>';
  lr.forEach(r=>{const i=rows.indexOf(r);s+='<circle class="dot'+(r.verdict==='D'?' drop':r.verdict?'':' unk')+'" data-i="'+i+'" cx="'+x(r.ts).toFixed(1)+'" cy="'+y+'" r="'+rad(r).toFixed(1)+'" fill="'+col(r.owner)+'" fill-opacity="'+(r.verdict==='D'?'.25':'.85')+'"/>'});
 });
 s+='</svg>';document.getElementById('lanes').innerHTML=s;
 const owners=[...new Set(rows.map(r=>r.owner))];
 document.getElementById('legend').innerHTML=owners.map(o=>'<span><i class="sw" style="background:'+col(o)+'"></i>'+esc(o)+'</span>').join('')+'<span><i class="sw ring"></i>dropped</span><span><i class="sw dash"></i>no gateway record</span>';
})();
// ---- sankey (3 columns, hand-laid)
(function(){
 const el=document.getElementById('sankey');const W=Math.max(520,el.clientWidth-28),H=Math.max(260,40+rows.length*0+Math.max(procs.length,4)*44);
 const vname=v=>v==='D'?'dropped':v==='RET'?'allowed':'no record';
 const cols=[rows.map(r=>r.proc||'unattributed'),rows.map(r=>r.owner),rows.map(r=>vname(r.verdict))];
 const nodes=cols.map(c=>{const m=new Map();c.forEach(k=>m.set(k,(m.get(k)||0)+1));return [...m].sort((a,b)=>b[1]-a[1])});
 const pad=10,NW=8,X=[8,W/2-NW/2,W-NW-8];const usable=H-20;
 const pos=nodes.map(n=>{const tot=n.reduce((a,b)=>a+b[1],0),free=usable-pad*(n.length-1);let y=10;const m=new Map();n.forEach(([k,v])=>{const h=Math.max(6,v/tot*free);m.set(k,{y,h,v,off:0,off2:0});y+=h+pad});return m});
 const links=new Map();rows.forEach(r=>{const a=r.proc||'unattributed',b=r.owner,c=vname(r.verdict);const k1=a+'\\u0000'+b,k2=b+'\\u0000'+c;links.set('0'+k1,(links.get('0'+k1)||0)+1);links.set('1'+k2,(links.get('1'+k2)||0)+1)});
 let s='<svg width="'+W+'" height="'+H+'" role="img" aria-label="Process to owner to verdict">';
 const ownerOf={};rows.forEach(r=>{ownerOf[r.owner]=r.owner});
 [...links].sort((a,b)=>b[1]-a[1]).forEach(([k,v])=>{const c=+k[0];const [a,b]=k.slice(1).split('\\u0000');const A=pos[c].get(a),B=pos[c+1].get(b);const tA=nodes[c].find(n=>n[0]===a)[1],tB=nodes[c+1].find(n=>n[0]===b)[1];
  const hA=A.h*v/tA,hB=B.h*v/tB;const y0=A.y+A.off2,y1=B.y+B.off;A.off2+=hA;B.off+=hB;const x0=X[c]+NW,x1=X[c+1],cx=(x0+x1)/2;
  const color=c===0?col(b):col(a);
  s+='<path d="M'+x0+','+y0+' C'+cx+','+y0+' '+cx+','+y1+' '+x1+','+y1+' L'+x1+','+(y1+hB)+' C'+cx+','+(y1+hB)+' '+cx+','+(y0+hA)+' '+x0+','+(y0+hA)+' Z" fill="'+color+'"><title>'+esc(a)+' → '+esc(b)+': '+v+'</title></path>'});
 nodes.forEach((n,c)=>n.forEach(([k,v])=>{const p=pos[c].get(k);const fill=c===1?col(k):c===2?(k==='dropped'?'var(--drop)':k==='allowed'?'var(--accept)':'var(--dim)'):'var(--teal-dim)';
  s+='<rect class="node" x="'+X[c]+'" y="'+p.y+'" width="'+NW+'" height="'+p.h+'" fill="'+fill+'"/>';
  const tx=c===0?X[c]+NW+8:c===2?X[c]-8:X[c]+NW+8,anc=c===2?'end':'start';
  s+='<text class="nl" x="'+tx+'" y="'+(p.y+p.h/2+4)+'" text-anchor="'+anc+'">'+esc(k)+' <tspan class="nn">'+v+'</tspan></text>'}));
 s+='</svg>';el.innerHTML=s;
})();
// ---- names
document.getElementById('names').innerHTML=R.dnsNames.map(d=>'<div><span class="n">'+d.n+'</span><span class="h" title="'+esc(d.name)+'" style="color:'+col(d.owner)+'">'+esc(d.name)+'</span></div>').join('')||'<div class="lead">No DNS queries from the host in this window.</div>';
// ---- table
(function(){
 const cols=[['ts','Time',r=>fmtT(r.ts),'mono'],['proc','Process',r=>r.proc||'—',''],['name','Destination',r=>r.name||'',''],['owner','Owner',r=>r.owner,''],['dst','IP : port',r=>r.dst+' : '+r.dpt+(r.proto&&r.proto!=='TCP'?' '+r.proto:''),'mono'],['verdict','Gateway',r=>r.verdict,''],['bytesOut','Sent',r=>fmtB(r.bytesOut),'num mono'],['bytesIn','Recv',r=>fmtB(r.bytesIn),'num mono'],['periodMs','Period',r=>r.periodMs?fmtP(r.periodMs):'','num']];
 let sortK='ts',asc=true;const th=document.querySelector('#tbl thead'),tb=document.querySelector('#tbl tbody');
 th.innerHTML='<tr>'+cols.map(c=>'<th class="'+c[3].replace('mono','')+'" data-k="'+c[0]+'">'+c[1]+'</th>').join('')+'</tr>';
 th.querySelectorAll('th').forEach(h=>h.onclick=()=>{const k=h.dataset.k;if(sortK===k)asc=!asc;else{sortK=k;asc=true}draw()});
 const q=document.getElementById('q'),oo=document.getElementById('onlyOther'),od=document.getElementById('onlyDrop');[q,oo,od].forEach(e=>e.oninput=draw);
 function draw(){const f=q.value.toLowerCase();let list=rows.filter(r=>(!oo.checked||r.owner==='Other'||r.owner==='Unknown')&&(!od.checked||r.verdict==='D')&&(!f||[r.proc,r.name,r.dst,r.owner,r.verdict].join(' ').toLowerCase().includes(f)));
  list=list.slice().sort((a,b)=>{const x=a[sortK]??'',y=b[sortK]??'';return (x<y?-1:x>y?1:0)*(asc?1:-1)});
  th.querySelectorAll('th').forEach(h=>h.classList.toggle('on',h.dataset.k===sortK));
  tb.innerHTML=list.map(r=>'<tr>'+cols.map(c=>{let v=c[2](r);if(c[0]==='verdict')v='<span class="pill '+(r.verdict||'na')+'">'+(r.verdict==='D'?'DROP':r.verdict==='RET'?'ALLOW':'none')+'</span>'+(r.retries?' <span style="color:var(--dim);font-size:11px">×'+r.retries+'</span>':'');
   else if(c[0]==='owner')v='<span class="own"><i class="sw" style="background:'+col(r.owner)+'"></i>'+esc(r.owner)+'</span>';else if(c[0]==='name')v=r.sni?'<span title="from TLS SNI">'+esc(v)+'</span>':r.name?'<span title="from DNS reply seen at the gateway" style="color:var(--dim)">'+esc(v)+'</span>':'<span style="color:var(--faint)">no name seen</span>';else v=esc(v);
   return '<td class="'+c[3]+'">'+v+'</td>'}).join('')+'</tr>').join('');
  document.getElementById('rowcount').textContent=list.length+' of '+rows.length}
 draw();
})();
// ---- tooltip
(function(){const tip=document.getElementById('tip');
 document.getElementById('lanes').addEventListener('mousemove',e=>{const d=e.target.closest('.dot');if(!d){tip.style.display='none';return}const r=rows[+d.dataset.i];
  tip.innerHTML='<b>'+esc(r.name||r.dst)+'</b><br><span class="m">'+esc(r.dst)+':'+r.dpt+' · '+fmtT(r.ts)+'</span><br>'+esc(r.proc||'unattributed')+(r.pid?' <span class="m">pid '+r.pid+' uid '+r.uid+'</span>':'')+'<br>'+esc(r.owner)+' · '+(r.verdict==='D'?'<span style="color:var(--drop)">dropped</span>':r.verdict==='RET'?'<span style="color:var(--accept)">allowed</span>':'no gateway record')+(r.bytesOut!=null?'<br>'+fmtB(r.bytesOut)+' sent · '+fmtB(r.bytesIn)+' received':'')+(r.periodMs?'<br><span style="color:var(--warn)">repeats every '+fmtP(r.periodMs)+'</span>':'');
  tip.style.display='block';tip.style.left=Math.min(e.clientX+14,innerWidth-360)+'px';tip.style.top=(e.clientY+14)+'px'});
 document.getElementById('lanes').addEventListener('mouseleave',()=>tip.style.display='none');})();
// ---- footer
document.getElementById('foot').innerHTML='Sources joined for this window: <code>'+R.sources.udmLines+'</code> gateway log lines, <code>'+R.sources.flowRecords+'</code> IPFIX flow records, <code>'+R.sources.connects+'</code> kernel connect events from the host, <code>'+R.sources.sni+'</code> TLS handshakes with a server name. '+
 (R.noRoute.length?'Not shown: '+R.noRoute.map(n=>n.n+' IPv6 connect attempts by '+n.proc).join(', ')+' that failed instantly because the quarantine VLAN has no IPv6 route; they never left the host. ':'')+
 'Also not shown: '+R.dnsToGateway+' DNS lookups to the gateway and '+R.mdns+' mDNS packets, which are the evidence rather than connections. A destination name comes from the TLS server name when the host sent one, otherwise from the DNS answer the gateway handed out just before the connect; a trailing ? means only a nearby DNS query was seen.';
</script>
`;
}
function esc(s) { return String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

main().catch(e => { console.error(e); closeLoki(); process.exit(1); }).then(() => process.exit(0));
