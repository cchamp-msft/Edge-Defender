// Edge Defender bridge: UDM syslog -> game events, from one of two sources.
//
//   loki mode   (EDGE_SOURCE=loki): spawns `kubectl port-forward` to a
//               ClusterIP Loki, live-tails {job="udm"} (query_range polling
//               fallback), and re-runs the Grafana dashboard's aggregate
//               LogQL every STATS_INTERVAL over STATS_RANGE.
//   syslog mode (EDGE_SOURCE=syslog): listens for the UDM's own remote-syslog
//               stream (Settings > System > Advanced > Remote Syslog Server
//               on the console) and computes the same stats from a sliding
//               in-memory window — no cluster, no retention, no dependencies.
//
// Default is auto: loki when EDGE_KUBECONFIG names a kubeconfig that exists,
// syslog otherwise, so a fresh clone works with nothing but a UDM pointed at it.
//
// Either way it serves browser clients on ws://:8123/ws plus static files
// from web/dist when built.

import { createServer } from 'node:http';
import { spawn, execFile } from 'node:child_process';
import { readFileSync, existsSync, statSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import dgram from 'node:dgram';
import net from 'node:net';
import { join, extname, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { reverse } from 'node:dns/promises';
import { WebSocket, WebSocketServer } from 'ws';
import { parseLine } from './parse.mjs';
import { createStore } from './memstore.mjs';
import { startSyslog } from './syslog.mjs';

const execFileP = promisify(execFile);

// Optional repo-root .env (gitignored) for local paths and keys; real env wins.
try { process.loadEnvFile(fileURLToPath(new URL('../../.env', import.meta.url))); } catch {}

const KUBECONFIG = process.env.EDGE_KUBECONFIG || null;
const LOKI_NS = process.env.EDGE_LOKI_NAMESPACE ?? 'observability';
const LOKI_SVC = process.env.EDGE_LOKI_SERVICE ?? 'loki';
const LOKI_PORT = Number(process.env.EDGE_LOKI_PORT ?? 3100);
const HTTP_PORT = Number(process.env.EDGE_PORT ?? 8123);
const SELECTOR = process.env.EDGE_LOKI_SELECTOR ?? '{job="udm"}';
const STATS_INTERVAL = Number(process.env.EDGE_STATS_INTERVAL_MS ?? 30_000);
const STATS_RANGE = process.env.EDGE_STATS_RANGE ?? '1h';
const SYSLOG_PORT = Number(process.env.EDGE_SYSLOG_PORT ?? 5514);
const SYSLOG_HOST = process.env.EDGE_SYSLOG_HOST ?? '0.0.0.0';
const SOURCE = process.env.EDGE_SOURCE ?? (KUBECONFIG && existsSync(KUBECONFIG) ? 'loki' : 'syslog');
const LOKI = `http://127.0.0.1:${LOKI_PORT}`;

const RANGE_MS = (() => {
  const m = /^(\d+)([smhd])$/.exec(STATS_RANGE);
  if (!m) return 3_600_000;
  return Number(m[1]) * { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2]];
})();

const log = (...a) => console.log(new Date().toISOString(), ...a);

// ---------------------------------------------------------------- port-forward
let pfProc = null;
function startPortForward() {
  pfProc = spawn('kubectl', [
    '--kubeconfig', KUBECONFIG,
    '-n', LOKI_NS,
    'port-forward', `svc/${LOKI_SVC}`, `${LOKI_PORT}:3100`,
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  pfProc.stdout.on('data', d => log('[port-forward]', String(d).trim()));
  pfProc.stderr.on('data', d => log('[port-forward!]', String(d).trim()));
  pfProc.on('exit', code => {
    log(`[port-forward] exited (${code}), restarting in 3s`);
    setTimeout(startPortForward, 3000);
  });
}

async function lokiReady() {
  try {
    const r = await fetch(`${LOKI}/loki/api/v1/labels`, { signal: AbortSignal.timeout(2000) });
    return r.ok;
  } catch { return false; }
}

// ------------------------------------------------------------------ event bus
// Public viewers are requests that came through the Cloudflare tunnel (the
// edge always sets CF-Connecting-IP; a LAN client forging it only demotes
// itself). They get a redacted stream: no DST (on WAN drops that is your
// public IP, the one thing a tunnel exists to hide), CEF reduced to the event
// name (raw CEF carries admin usernames, client names, their IPs), and no
// recon (spends SerpAPI quota, returns cluster ingress logs).
const isPublic = req => Boolean(req.headers['cf-connecting-ip']);
const PRIVATE_OR_GROUP = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|2(2[4-9]|3\d)\.|255\.)/;
function redact(ev) {
  if (ev.kind === 'cef') return { kind: 'cef', ts: ev.ts, msg: ev.msg.split('|')[5] || 'UniFi event' };
  const { dst, ...rest } = ev;
  // LAN chatter keeps multicast/broadcast/private DST: the client uses it to
  // tell housekeeping noise from real egress.
  return ev.kind === 'lan' && dst && PRIVATE_OR_GROUP.test(dst) ? { ...rest, dst } : rest;
}

const clients = new Set();
const backlog = [];
let lastStats = null;
function broadcast(obj) {
  if (obj.type === 'event') {
    backlog.push(obj);
    if (backlog.length > 300) backlog.shift();
  }
  if (obj.type === 'stats') lastStats = obj;
  const data = JSON.stringify(obj);
  const pubData = obj.type === 'event' ? JSON.stringify({ ...obj, ev: redact(obj.ev) }) : data;
  for (const ws of clients) if (ws.readyState === WebSocket.OPEN) ws.send(ws.isPublic ? pubData : data);
}

// Per-source TTL samples from denied traffic: TTL doubles as a coarse OS
// fingerprint (base 64 = Linux/Unix-ish, 128 = Windows-ish, 255 = Apple /
// network gear) and a hop-distance estimate, at zero extra traffic.
const ttlSamples = new Map();            // src -> [ttl, ...] capped
function sampleTtl(ev) {
  if (ev.kind !== 'attack' || !ev.src || !Number.isFinite(ev.ttl)) return;
  let arr = ttlSamples.get(ev.src);
  if (!arr) {
    if (ttlSamples.size >= 512) ttlSamples.delete(ttlSamples.keys().next().value);
    arr = [];
    ttlSamples.set(ev.src, arr);
  }
  if (arr.length < 16) arr.push(ev.ttl);
}

// ------------------------------------------------------------------ live tail
let lastEventNs = BigInt(Date.now()) * 1_000_000n;
let tailFailures = 0;
let polling = false;

function startTail() {
  const url = `${LOKI.replace('http', 'ws')}/loki/api/v1/tail?query=${encodeURIComponent(SELECTOR)}&limit=100&start=${lastEventNs}`;
  const ws = new WebSocket(url);
  let alive = false;
  ws.on('open', () => { alive = true; tailFailures = 0; log('[tail] connected'); });
  ws.on('message', raw => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    for (const stream of msg.streams ?? []) {
      for (const [tsNs, line] of stream.values ?? []) {
        if (BigInt(tsNs) > lastEventNs) lastEventNs = BigInt(tsNs);
        const ev = parseLine(Number(tsNs) / 1e6, line);
        if (ev && ev.kind !== 'other') { sampleTtl(ev); broadcast({ type: 'event', ev }); }
      }
    }
  });
  const retry = () => {
    tailFailures += 1;
    if (tailFailures >= 5 && !polling) startPolling();
    setTimeout(startTail, alive ? 1000 : Math.min(15000, 1000 * 2 ** tailFailures));
  };
  ws.on('close', () => { log('[tail] closed'); retry(); });
  ws.on('error', e => { log('[tail] error', e.message); ws.close(); });
}

function startPolling() {
  polling = true;
  log('[poll] tail unreliable — falling back to query_range polling');
  setInterval(async () => {
    try {
      const end = BigInt(Date.now()) * 1_000_000n;
      const u = `${LOKI}/loki/api/v1/query_range?query=${encodeURIComponent(SELECTOR)}&start=${lastEventNs + 1n}&end=${end}&limit=500&direction=forward`;
      const r = await (await fetch(u)).json();
      for (const stream of r.data?.result ?? []) {
        for (const [tsNs, line] of stream.values ?? []) {
          if (BigInt(tsNs) > lastEventNs) lastEventNs = BigInt(tsNs);
          const ev = parseLine(Number(tsNs) / 1e6, line);
          if (ev && ev.kind !== 'other') { sampleTtl(ev); broadcast({ type: 'event', ev }); }
        }
      }
    } catch (e) { log('[poll] error', e.message); }
  }, 2000);
}

// ---------------------------------------------------------------- stats loop
async function instant(q) {
  const u = `${LOKI}/loki/api/v1/query?query=${encodeURIComponent(q)}`;
  const r = await (await fetch(u)).json();
  return r.data?.result ?? [];
}
const scalar = rows => rows.length ? Number(rows[0].value[1]) : 0;
const table = (rows, label) => rows
  .map(r => ({ key: r.metric[label], n: Number(r.value[1]) }))
  .filter(r => r.key)
  .sort((a, b) => b.n - a.n);

const store = createStore(RANGE_MS);   // filled in syslog mode only

function refreshStats() {
  if (SOURCE === 'syslog') {
    broadcast({ type: 'stats', range: STATS_RANGE, at: Date.now(), ...store.stats() });
    return;
  }
  return refreshStatsLoki();
}

async function refreshStatsLoki() {
  const R = `[${STATS_RANGE}]`;
  try {
    const [drops, uniq, dnat, vol, topDenied, topPorts, topLan, topAcc, deniedAll] = await Promise.all([
      instant(`sum(count_over_time(${SELECTOR} |= "[WAN_LOCAL-D-" ${R}))`),
      instant(`count(sum by (src) (count_over_time(${SELECTOR} |= "[WAN_LOCAL-D-" | regexp "SRC=(?P<src>[^ ]+)" ${R})))`),
      instant(`sum(count_over_time(${SELECTOR} |= "-DNAT-" ${R}))`),
      instant(`sum(count_over_time(${SELECTOR} ${R}))`),
      instant(`topk(10, sum by (src) (count_over_time(${SELECTOR} |= "[WAN_LOCAL-D-" | regexp "SRC=(?P<src>[^ ]+)" ${R})))`),
      instant(`topk(10, sum by (dpt) (count_over_time(${SELECTOR} |= "[WAN_LOCAL-D-" | regexp "PROTO=(?P<proto>[A-Z0-9]+) SPT=[0-9]+ DPT=(?P<dpt>[0-9]+)" | dpt != "" ${R})))`),
      instant(`topk(10, sum by (src) (count_over_time(${SELECTOR} |= "[LAN_LOCAL-" | regexp "SRC=(?P<src>[^ ]+)" ${R})))`),
      instant(`topk(10, sum by (src) (count_over_time(${SELECTOR} |~ "\\\\[(WAN_IN-RET|PREROUTING-DNAT)-" | regexp "SRC=(?P<src>[^ ]+)" ${R})))`),
      instant(`sum by (src) (count_over_time(${SELECTOR} |= "[WAN_LOCAL-D-" | regexp "SRC=(?P<src>[^ ]+)" ${R}))`),
    ]);
    // Flag any accepted IP that the WAN block rule also denied in the range —
    // an admitted visitor that was probing earlier is worth a second look.
    const deniedMap = new Map(table(deniedAll, 'src').map(r => [r.key, r.n]));
    broadcast({
      type: 'stats',
      range: STATS_RANGE,
      at: Date.now(),
      wanDrops: scalar(drops),
      uniqueIps: scalar(uniq),
      dnatHits: scalar(dnat),
      syslogVolume: scalar(vol),
      topDenied: table(topDenied, 'src'),
      topPorts: table(topPorts, 'dpt'),
      topLan: table(topLan, 'src'),
      topAccepted: table(topAcc, 'src').map(r => ({ ...r, denied: deniedMap.get(r.key) ?? 0 })),
    });
  } catch (e) { log('[stats] error', e.message); }
}

// ------------------------------------------------------------------- recon
// GET /api/recon?ip=x — aggregate GeoIP + RDAP (modern whois) + reverse DNS +
// SerpAPI Google results + ingress-nginx L7 hits for one IP. Everything is
// best-effort (allSettled) and cached, since SerpAPI has a quota and RDAP
// registries rate-limit.

const reconCache = new Map();               // ip -> { at, data }
const RECON_TTL = 10 * 60 * 1000;
let ingressLog = { at: 0, lines: [] };      // shared 60s cache of controller logs
// SerpAPI key: EDGE_SERPAPI_KEY, or a file named by EDGE_SERPAPI_KEY_FILE.
const SERP_KEY_FILE = process.env.EDGE_SERPAPI_KEY_FILE || null;

const jfetch = async (url, opts = {}) => {
  const r = await fetch(url, { signal: AbortSignal.timeout(7000), ...opts });
  if (!r.ok) throw new Error(`${url} -> ${r.status}`);
  return r.json();
};

function rdapAbuseEmails(rdap) {
  const emails = new Set();
  const walk = ents => {
    for (const e of ents ?? []) {
      const isAbuse = (e.roles ?? []).includes('abuse');
      for (const item of e.vcardArray?.[1] ?? []) {
        if (item[0] === 'email' && (isAbuse || emails.size === 0)) emails.add(item[3]);
      }
      walk(e.entities);
    }
  };
  walk(rdap.entities);
  return [...emails].slice(0, 3);
}

// nginx "combined"-style controller access line:
// ip - user [time] "METHOD path proto" status bytes "referer" "ua" reqlen reqtime [upstream] ...
const ACCESS_RE = /^(\S+) - (\S+) \[([^\]]+)\] "(\S+) (\S+) ([^"]*)" (\d+) (\d+) "([^"]*)" "([^"]*)" \d+ [\d.]+ \[([^\]]*)\]/;

async function ingressHits(ip) {
  if (!KUBECONFIG || !existsSync(KUBECONFIG)) return [];   // L7 correlation is cluster-specific
  if (Date.now() - ingressLog.at > 60_000) {
    const { stdout } = await execFileP('kubectl', [
      '--kubeconfig', KUBECONFIG, 'logs', '-n', 'kube-system',
      '-l', 'app.kubernetes.io/name=rke2-ingress-nginx',
      '--tail=4000', '--since=24h',
    ], { maxBuffer: 32 * 1024 * 1024 });
    ingressLog = { at: Date.now(), lines: stdout.split('\n') };
  }
  const hits = [];
  for (const line of ingressLog.lines) {
    if (!line.startsWith(ip + ' ')) continue;
    const m = ACCESS_RE.exec(line);
    if (m) hits.push({ time: m[3], method: m[4], path: m[5], status: Number(m[7]), bytes: Number(m[8]), ua: m[10].slice(0, 90), upstream: m[11] });
  }
  return hits.slice(-12).reverse();
}

// SerpAPI runs apart from the rest: a first-time search takes 25-90 s
// (repeats come from SerpAPI's own cache in ~0.1 s), far longer than the other
// lookups. recon() answers without it and kicks the search off; the panel
// then waits on /api/recon/serp. Only successes are cached, so a failure is
// retried on the next click instead of pinning "unavailable" for RECON_TTL.
const serpCache = new Map();                // ip -> { at, results }
const serpInflight = new Map();             // ip -> Promise<results>
const serpKey = () => process.env.EDGE_SERPAPI_KEY?.trim()
  || (SERP_KEY_FILE && existsSync(SERP_KEY_FILE) ? readFileSync(SERP_KEY_FILE, 'utf8').trim() : null);

// Async mode: SerpAPI keeps working on the search whatever happens to our
// connection, and we poll its archive (free, no search credit) until done.
// Holding one request open instead fails outright: searches have been seen
// taking 84 s server-side, and an aborted request leaves nothing cached.
const SERP_DEADLINE = 3 * 60_000;
async function serpSearch(key, ip) {
  const q = encodeURIComponent(`"${ip}"`);
  let j = await jfetch(`https://serpapi.com/search.json?engine=google&q=${q}&num=10&async=true&api_key=${key}`);
  const id = j.search_metadata?.id;
  const until = Date.now() + SERP_DEADLINE;
  while (/^(queued|processing)$/i.test(j.search_metadata?.status ?? '')) {
    if (!id || Date.now() > until) throw new Error('serpapi search still running');
    await new Promise(r => setTimeout(r, 3000));
    j = await jfetch(`https://serpapi.com/searches/${id}.json?api_key=${key}`);
  }
  return j;
}

function serpFor(ip) {
  const hit = serpCache.get(ip);
  if (hit && Date.now() - hit.at < RECON_TTL) return Promise.resolve(hit.results);
  if (serpInflight.has(ip)) return serpInflight.get(ip);
  const key = serpKey();
  if (!key) return Promise.reject(new Error('no serpapi token'));
  const p = serpSearch(key, ip)
    .then(j => {
      if (j.error && !/hasn't returned any results/i.test(j.error)) throw new Error(j.error);
      const results = (j.organic_results ?? []).slice(0, 6).map(r => ({ title: r.title, link: r.link, snippet: (r.snippet ?? '').slice(0, 220) }));
      serpCache.set(ip, { at: Date.now(), results });
      return results;
    })
    .finally(() => serpInflight.delete(ip));
  serpInflight.set(ip, p);
  return p;
}

// serp: results when cached, null when SerpAPI isn't configured; serpPending
// tells the panel to wait on /api/recon/serp for a search in progress.
function withSerp(data) {
  const hit = serpCache.get(data.ip);
  if (hit && Date.now() - hit.at < RECON_TTL) return { ...data, serp: hit.results, serpPending: false };
  if (!serpKey()) return { ...data, serp: null, serpPending: false };
  serpFor(data.ip).catch(e => log('[recon] serp', data.ip, e.message));
  return { ...data, serp: null, serpPending: true };
}

async function recon(ip) {
  const hit = reconCache.get(ip);
  if (hit && Date.now() - hit.at < RECON_TTL) return withSerp(hit.data);

  const [rdns, geo, rdap, ingress] = await Promise.allSettled([
    reverse(ip),
    jfetch(`http://ip-api.com/json/${ip}?fields=status,message,country,regionName,city,isp,org,as,proxy,hosting`),
    // ARIN redirects to the owning RIR and is far more reliable than the
    // rdap.org aggregator (observed timing out).
    jfetch(`https://rdap.arin.net/registry/ip/${ip}`, { headers: { Accept: 'application/rdap+json' } })
      .catch(() => jfetch(`https://rdap.org/ip/${ip}`, { headers: { Accept: 'application/rdap+json' } })),
    ingressHits(ip),
  ]);

  const data = {
    ip,
    at: Date.now(),
    rdns: rdns.status === 'fulfilled' ? rdns.value : [],
    geo: geo.status === 'fulfilled' && geo.value.status === 'success' ? geo.value : null,
    rdap: rdap.status === 'fulfilled' ? {
      name: rdap.value.name,
      handle: rdap.value.handle,
      range: [rdap.value.startAddress, rdap.value.endAddress].filter(Boolean).join(' – '),
      country: rdap.value.country,
      abuse: rdapAbuseEmails(rdap.value),
    } : null,
    ingress: ingress.status === 'fulfilled' ? ingress.value : [],
    ttl: ttlHint(ip),
    links: {
      abuseipdb: `https://www.abuseipdb.com/check/${ip}`,
      greynoise: `https://viz.greynoise.io/ip/${ip}`,
      shodan: `https://www.shodan.io/host/${ip}`,
      google: `https://www.google.com/search?q=${encodeURIComponent(`"${ip}"`)}`,
    },
  };
  reconCache.set(ip, { at: Date.now(), data });
  return withSerp(data);
}

function ttlHint(ip) {
  const s = ttlSamples.get(ip);
  if (!s?.length) return null;
  const med = [...s].sort((a, b) => a - b)[Math.floor(s.length / 2)];
  const base = med <= 64 ? 64 : med <= 128 ? 128 : 255;
  const hops = base - med;
  return {
    seen: s.length, median: med, base, hops,
    // >20 hops of remaining TTL from a scanner at our edge is implausible —
    // almost always a spoofed source or a DC relay bouncing the traffic.
    // Soft guard: the HUD dims the strike buttons, the server still allows it.
    distant: hops > 20,
    hint: base === 64 ? 'Linux/Unix-ish' : base === 128 ? 'Windows-ish' : 'Apple/network gear',
  };
}

// ------------------------------------------------------------------ strikes
// POST /api/strike {ip, kind, port?, duration?} — hit a scanner back.
//   nmap — ports + service versions, with -O OS detection when passwordless
//          sudo is available; console lines stream as 'progress' frames and
//          the -oG (grepable) file plus OS lines are parsed for the
//          structured 'done' summary (nmap 7.92 predates -oJ).
//   icmp — `ping -f` for `duration` seconds (works unprivileged here; SIGINT
//          gets the clean stats summary).
//   udp  — pure-Node dgram flood at the port they were probing, rate-capped;
//          ICMP port-unreachables come back as empty dgram messages, so we
//          can report whether the port is closed vs. silent.
//   knock — TCP-connects to the port they were probing (open / refused /
//          filtered), a few attempts; also the canary for spoofed sources.
//   trace — traceroute (fallback tracepath) walk to them, hops streamed live.
//   report — GreyNoise community (tokenless) + AbuseIPDB check (token in
//            ~/.secrets/abuseipdb-token, optional).
//   deny  — self-expiring nftables drop on this host (see NFT_SETUP note).
// Every strike broadcasts {type:'strike', ip, kind, status} frames over the
// existing WS bus; the HUD streams them into the recon panel.

const strikes = new Map();              // ip -> { kind, active, cooldownUntil }
let sudoOk = null;
async function sudoUsable() {
  if (sudoOk === null) {
    try { await execFileP('sudo', ['-n', 'true']); sudoOk = true; }
    catch { sudoOk = false; log('[strike] no passwordless sudo — nmap runs without -O'); }
  }
  return sudoOk;
}

function validPublicIp(ip) {
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return 'bad ip';
  const o = ip.split('.').map(Number);
  if (o.some(n => n > 255)) return 'bad ip';
  const [a, b] = o;
  if (a === 0 || a === 10 || a === 127 || a === 255) return 'private/loopback ip';
  if (a === 172 && b >= 16 && b <= 31) return 'private/loopback ip';
  if (a === 192 && b === 168) return 'private/loopback ip';
  if (a === 169 && b === 254) return 'link-local ip';
  if (a >= 224) return 'multicast/reserved ip';
  return null;
}

function strikeFrame(ip, kind, status, data = {}) {
  broadcast({ type: 'strike', ip, kind, status, data });
}

function strikeFinish(ip) {
  const s = strikes.get(ip);
  if (s) { s.active = false; s.kind = undefined; s.cooldownUntil = Date.now() + 15_000; }
}

// grepable (nmap 7.92 has no -oJ): Ports: 53/open/tcp//domain//Unbound/, ...
function parseGrepablePorts(g) {
  const m = /Ports:\s*(.+?)\t/.exec(g);
  if (!m || m[1] === 'None') return [];
  return m[1].split(', ').map(spec => {
    const p = spec.split('/');
    return { p: p[0], state: p[1], proto: p[2], svc: p[4] ?? '', ver: p[6] ?? '' };
  });
}

// nmap strike variants — deeper scans get a longer wall cap, since 1000
// ports + version probing (and the slow vuln scripts) outgrow 90s.
const NMAP_VARIANTS = {
  quick: { ports: 100, cap: 90 },
  deep: { ports: 1000, cap: 180 },
  vuln: { ports: 100, cap: 240, script: 'vuln' },
};

function strikeNmap(ip, variant = 'quick') {
  const v = NMAP_VARIANTS[variant] ?? NMAP_VARIANTS.quick;
  const out = join(tmpdir(), `ed-nmap-${process.pid}-${Date.now()}.g`);
  let finished = false;
  let escalated = false;
  const end = (frame) => {
    if (finished) return;
    finished = true;
    // Plain unlink covers the bridge-owned file; a sudo scan left a root-owned
    // one (root *creates* it — see below — because this host refuses root
    // writes into bridge-owned files), and only sudo can unlink root-owned
    // files from a sticky /tmp.
    try { rmSync(out, { force: true }); }
    catch { if (escalated) execFile('sudo', ['-n', 'rm', '-f', out], () => {}); }
    strikeFinish(ip);
    strikeFrame(ip, 'nmap', frame.status, { variant, ...frame.data });
  };
  (async () => {
    const os = await sudoUsable();
    escalated = os;
    const args = ['-Pn', '-sV', ...(os ? ['-O'] : []), '--top-ports', String(v.ports), ...(v.script ? [`--script=${v.script}`] : []), '-oG', out, ip];
    // Only pre-create when we stay unprivileged. Under sudo, nmap runs as root
    // and this host blocks root from writing a bridge-owned file, so let root
    // create the -oG file itself (it can own and read it); end() then sudo-rms
    // it. Pre-creating a bridge-owned file for a root writer is exactly what
    // produced the EACCES, so it must be skipped on the escalated path.
    if (!os) { try { writeFileSync(out, ''); } catch {} }
    // GNU timeout owns the cap and signals the whole process group, so a
    // sudo-escalated nmap can't outlive its sudo parent as an orphan.
    // --preserve-status makes the wrapper die *with* the child's signal on a
    // timeout, so Node sees signal=SIGKILL (code stays null) — that, not
    // code 137, is the timedOut tell.
    const proc = spawn('timeout', ['-s', 'KILL', '--preserve-status', String(v.cap), ...(os ? ['sudo', '-n'] : []), 'nmap', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    const t0 = Date.now();
    let consoleOut = '';
    const pump = stream => stream.on('data', d => {
      consoleOut += d;
      for (const line of String(d).split('\n')) {
        const l = line.trim();
        if (l) strikeFrame(ip, 'nmap', 'progress', { line: l.slice(0, 160) });
      }
    });
    pump(proc.stdout); pump(proc.stderr);
    proc.on('error', e => end({ status: 'error', data: { error: e.message } }));
    proc.on('exit', (code, sig) => {
      let g = '';
      try { g = readFileSync(out, 'utf8'); } catch {}
      const ports = parseGrepablePorts(g);
      const openPorts = ports.filter(p => p.state === 'open');
      // OS: exact match wins ("OS details: …" / -oG "OS:" line); otherwise the
      // top aggressive guess from the console ("Aggressive OS guesses: X (91%)").
      const exact = /OS details: (.+)$/.exec(consoleOut);
      const omFile = /^OS:\t(.+)/m.exec(g);
      const guess = /Aggressive OS guesses: (.+?) \((\d+)%\)/.exec(consoleOut);
      end({
        status: 'done',
        data: {
          code, ms: Date.now() - t0, escalated: os, timedOut: code === 137 || sig === 'SIGKILL',
          os: exact || omFile
            ? { name: (exact ?? omFile)[1].trim(), accuracy: null }
            : guess ? { name: guess[1].trim(), accuracy: Number(guess[2]), guessed: true } : null,
          openPorts,
        },
      });
    });
  })().catch(e => end({ status: 'error', data: { error: e.message } }));
}

function strikeIcmp(ip, duration) {
  const proc = spawn('ping', ['-f', '-i', '0.002', '-q', ip], { stdio: ['ignore', 'pipe', 'pipe'] });
  const t0 = Date.now();
  let out = '';
  proc.stdout.on('data', d => { out += String(d); });
  const prog = setInterval(() => strikeFrame(ip, 'icmp', 'progress', { elapsed: Math.round((Date.now() - t0) / 1000) }), 2000);
  proc.on('error', e => {
    clearInterval(prog);               // spawn failure fires 'error', not 'exit' — don't leak the interval
    strikeFrame(ip, 'icmp', 'error', { error: e.message });
    strikeFinish(ip);
  });
  proc.on('exit', () => {
    clearInterval(prog);
    const m = /(\d+) packets transmitted, (\d+) received, ([\d.]+)% packet loss/.exec(out);
    const secs = (Date.now() - t0) / 1000 || 1;
    strikeFrame(ip, 'icmp', 'done', m
      ? { sent: Number(m[1]), recv: Number(m[2]), lossPct: Number(m[3]), pps: Math.round(m[1] / secs) }
      : { sent: null, recv: null, lossPct: null, pps: null, note: 'no stats from ping' });
    strikeFinish(ip);
  });
  // SIGINT (not SIGTERM) is the signal iputils handles with a clean summary.
  setTimeout(() => proc.kill('SIGINT'), duration * 1000);
}

function strikeUdp(ip, port, duration) {
  const sock = dgram.createSocket('udp4');
  const payload = Buffer.alloc(320);
  payload.write('EDGE-DEFENDER-COUNTERSTRIKE', 0, 'latin1');
  const rate = 500;                              // pps cap — a slap, not a meltdown
  let sent = 0, unreach = 0;
  const t0 = Date.now();
  // ICMP port-unreachable => empty dgram; a real UDP reply means the port answers.
  sock.on('message', msg => { if (msg.length === 0) unreach++; });
  sock.bind(0);
  const tick = setInterval(() => {
    try { sock.send(payload, port, ip); sent++; } catch {}
  }, Math.max(1, Math.round(1000 / rate)));
  const prog = setInterval(() => strikeFrame(ip, 'udp', 'progress', {
    sent, unreach, pps: Math.round(sent / ((Date.now() - t0) / 1000 || 1)),
  }), 2000);
  setTimeout(() => {
    clearInterval(tick); clearInterval(prog);
    try { sock.close(); } catch {}
    const secs = (Date.now() - t0) / 1000 || 1;
    strikeFrame(ip, 'udp', 'done', {
      sent, unreach, port, pps: Math.round(sent / secs),
      note: unreach > 0 ? `their :${port} is closed (ICMP port-unreachables)` : `their :${port} is silent (open, filtered, or swallowing)`,
    });
    strikeFinish(ip);
  }, duration * 1000);
}

// KNOCK — knock on the door they knocked on: TCP-connect to the port they
// were probing. open → a real host runs the same service they were hunting;
// refused → host up but that service is down; all-timeout → filtered, or the
// address is spoofed (pairs with the TTL 'distant' soft guard).
function strikeKnock(ip, port, attempts = 5) {
  const gap = 1200, results = [];
  let i = 0;
  const next = () => {
    i++;
    const sock = net.connect({ host: ip, port, timeout: 1500 });
    let settled = false;
    const finish = (r) => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch {}
      results.push({ n: i, r });
      if (i < attempts) { strikeFrame(ip, 'knock', 'progress', { attempt: i, of: attempts, result: r }); setTimeout(next, gap); }
      else {
        const open = results.filter(x => x.r === 'open').length;
        strikeFrame(ip, 'knock', 'done', {
          port, attempts, open,
          note: open
            ? `their :${port} answers — real host, same service they were hunting`
            : results.every(x => x.r === 'refused')
              ? `host is up but :${port} is closed (RST on every knock)`
              : `silent — filtered, or the address is spoofed`,
        });
        strikeFinish(ip);
      }
    };
    sock.on('connect', () => finish('open'));
    sock.on('timeout', () => finish('timeout'));
    sock.on('error', e => finish(e.code === 'ECONNREFUSED' ? 'refused' : 'timeout'));
  };
  next();
}

// TRACE — walk the route to them with traceroute (fallback: tracepath, which
// hangs on at least this host). Hops stream as they confirm; duplicate-hop
// re-probes are deduped, first RTT per hop wins.
function strikeTrace(ip) {
  const t0 = Date.now();
  const hops = new Map();
  let finished = false;
  const finish = (status, data) => {
    if (finished) return;
    finished = true;
    strikeFrame(ip, 'trace', status, data);
    strikeFinish(ip);
  };
  const run = tool => {
    const args = tool === 'traceroute' ? ['traceroute', '-n', '-w', '1', ip] : ['tracepath', '-n', ip];
    const proc = spawn('timeout', ['-s', 'KILL', '--preserve-status', '45', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    for (const s of [proc.stdout, proc.stderr]) s.on('data', d => {
      for (const line of String(d).split('\n')) {
        // traceroute: " 6  addr1  7.4 ms  addr2  6.5 ms  6.5 ms" (the target
        // can ride along on the last hop's line) · tracepath: " 2:  addr  1.234 ms (…)".
        // " 1?: [LOCALHOST]" lines carry a '?' and never match.
        const h = /^\s*(\d+):?\s+(.*)$/.exec(line);
        if (!h) continue;
        const hopN = Number(h[1]);
        for (const p of h[2].matchAll(/([^\s(]+)\s+([0-9.]+) ms/g)) {
          const isTarget = p[1] === ip;
          if (hops.has(hopN) && !isTarget) continue;   // first responder wins, target overrides
          const hop = { hop: hopN, addr: p[1], rtt: p[2] };
          hops.set(hopN, hop);
          strikeFrame(ip, 'trace', 'progress', { ...hop, target: isTarget });
        }
      }
    });
    proc.on('error', e => {
      if (tool === 'traceroute' && e.code === 'ENOENT') { run('tracepath'); return; }
      finish('error', { error: e.message });
    });
    // timedOut = the 45s cap killed it: the wrapper re-raises SIGKILL on
    // itself (see strikeNmap), so Node reports a signal, not code 137.
    proc.on('exit', (code, sig) => finish('done', {
      tool, ms: Date.now() - t0, timedOut: code === 137 || sig === 'SIGKILL',
      hops: [...hops.values()].sort((a, b) => a.hop - b.hop),
      reached: [...hops.values()].some(h => h.addr === ip),
    }));
  };
  run('traceroute');
}

// REPORT — ask the threat-intel registries what they think of the address.
// GreyNoise community needs no token; the AbuseIPDB check joins in when a
// token is stashed in ~/.secrets (same pattern as the SerpAPI one).
const ABUSE_KEY_FILE = join(homedir(), '.secrets', 'abuseipdb-token');
async function strikeReport(ip) {
  const [gn, ab] = await Promise.allSettled([
    // 404 from the community API is a real answer ("no record"), not a fault.
    (async () => {
      const r = await fetch(`https://api.greynoise.io/v3/community/${ip}`, { signal: AbortSignal.timeout(7000) });
      if (r.status === 404) return null;
      if (!r.ok) throw new Error(`greynoise -> ${r.status}`);
      return r.json();
    })(),
    existsSync(ABUSE_KEY_FILE)
      ? jfetch(`https://api.abuseipdb.com/api/v2/check?ip=${ip}`, { headers: { Key: readFileSync(ABUSE_KEY_FILE, 'utf8').trim(), Accept: 'application/json' } })
      : Promise.reject(new Error('no abuseipdb token')),
  ]);
  const d = {};
  if (gn.status === 'fulfilled') {
    if (gn.value) { d.noise = gn.value.noise; d.category = gn.value.category ?? null; d.lastSeen = gn.value.last_seen ?? null; }
    else d.noise = null;
  }
  if (ab.status === 'fulfilled' && ab.value?.data?.score != null) d.abuseScore = ab.value.data.score;
  if (!('noise' in d) && !('abuseScore' in d)) throw new Error('neither registry answered');
  strikeFrame(ip, 'report', 'done', {
    ...d,
    note: d.noise === false && (d.abuseScore == null || d.abuseScore < 20)
      ? 'clean per registries — innocent scanner or shared NAT exit'
      : d.noise === null
        ? 'no GreyNoise record for this address'
        : d.noise
          ? `known noisy source${d.category ? ` (${d.category})` : ''}${d.lastSeen ? ` · last seen ${d.lastSeen}` : ''}`
          : `abuseipdb score ${d.abuseScore ?? '?'}%`,
  });
  strikeFinish(ip);
}

// DENY — temporary nftables drop on the BRIDGE HOST's firewall (this box runs
// firewalld; the UDM edge itself is a separate device we can't reach from
// here). Our own table, so UDM/firewalld chains are never touched; the set
// element carries a timeout, so the punishment can't outlive the duration.
const NFT_TABLE = 'inet ed_counter';
// The set needs `flags timeout` before per-element timeouts are accepted at
// all; the 60s default (matching the duration clamp) caps anything added
// without one. Per-element `timeout`, not `expires` — `expires` is only
// accepted when replicating a ruleset via nft -f, not on `add element`.
const NFT_SETUP = `table ${NFT_TABLE} {
  set strikes { type ipv4_addr; flags timeout; timeout 60s; }
  chain deny {
    type filter hook input priority 0; policy accept;
    ip saddr @strikes drop;
  }
}`;
let nftOk = null;
async function nftUsable() {
  if (nftOk === null) {
    try { await execFileP('sudo', ['-n', 'nft', 'list', 'tables']); nftOk = true; }
    catch { nftOk = false; log('[strike] no passwordless-sudo nftables — deny strike unavailable'); }
  }
  return nftOk;
}
async function nftEnsure() {
  try { await execFileP('sudo', ['-n', 'nft', 'list', 'table', 'inet', 'ed_counter']); return; } catch {}
  // execFile's `input` option never closes the child's stdin, so `nft -f -`
  // would wait for more script forever — hand it a temp file instead.
  const f = join(tmpdir(), `ed-nft-${process.pid}-${Date.now()}.nft`);
  try {
    writeFileSync(f, NFT_SETUP + '\n');
    await execFileP('sudo', ['-n', 'nft', '-f', f]);
  } finally {
    try { rmSync(f, { force: true }); } catch {}
  }
}
async function strikeDeny(ip, duration) {
  if (!(await nftUsable())) {
    strikeFrame(ip, 'deny', 'error', { error: 'nftables not usable on this host (need passwordless sudo nft)' });
    strikeFinish(ip);
    return;
  }
  try {
    await nftEnsure();
    await execFileP('sudo', ['-n', 'nft', 'add', 'element', NFT_TABLE, 'strikes', `{ ${ip} timeout ${duration}s }`]);
    strikeFrame(ip, 'deny', 'done', { ip, seconds: duration, note: `locked out of this host for ${duration}s — rule self-expires` });
  } catch (e) {
    strikeFrame(ip, 'deny', 'error', { error: String(e.stderr ?? e.message).trim().split('\n').pop() });
  }
  strikeFinish(ip);
}

// -------------------------------------------------------------- http + ws
const webDist = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', 'web', 'dist');
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.glb': 'model/gltf-binary', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.json': 'application/json' };
const portCache = new Map();                // port -> { at, body }; public clicks can't hammer Loki

const server = createServer(async (req, res) => {
  if (req.url === '/healthz') { res.end('ok'); return; }
  if (req.url.startsWith('/api/recon')) {
    if (isPublic(req)) { res.statusCode = 403; res.end('{"error":"recon is local-only"}'); return; }
    const ip = new URL(req.url, 'http://x').searchParams.get('ip') ?? '';
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) { res.statusCode = 400; res.end('{"error":"bad ip"}'); return; }
    res.setHeader('Content-Type', 'application/json');
    if (req.url.startsWith('/api/recon/serp')) {
      try {
        res.end(JSON.stringify({ ip, serp: await serpFor(ip) }));
      } catch (e) {
        res.statusCode = 502;
        res.end(JSON.stringify({ error: String(e.message) }));
      }
      return;
    }
    try {
      const data = await recon(ip);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(data));
    } catch (e) {
      log('[recon] error', e.message);
      res.statusCode = 500;
      res.end(JSON.stringify({ error: String(e.message) }));
    }
    return;
  }
  if (req.url.startsWith('/api/port')) {
    // Who is driving this port's deny counter? Top denied sources + proto mix
    // for one DPT over the stats range.
    const port = new URL(req.url, 'http://x').searchParams.get('port') ?? '';
    if (!/^\d{1,5}$/.test(port)) { res.statusCode = 400; res.end('{"error":"bad port"}'); return; }
    try {
      const cached = portCache.get(port);
      if (cached && Date.now() - cached.at < STATS_INTERVAL) {
        res.setHeader('Content-Type', 'application/json');
        res.end(cached.body);
        return;
      }
      let sources, protos;
      if (SOURCE === 'syslog') {
        ({ sources, protos } = store.portDetail(Number(port)));
      } else {
        const R = `[${STATS_RANGE}]`;
        const base = `${SELECTOR} |= "[WAN_LOCAL-D-" | regexp "DPT=(?P<dpt>[0-9]+)" | dpt = "${port}"`;
        const [bySrc, byProto] = await Promise.all([
          instant(`topk(15, sum by (src) (count_over_time(${base} | regexp "SRC=(?P<src>[^ ]+)" ${R})))`),
          instant(`sum by (proto) (count_over_time(${base} | regexp "PROTO=(?P<proto>[A-Z0-9]+)" ${R}))`),
        ]);
        sources = table(bySrc, 'src');
        protos = table(byProto, 'proto');
      }
      const body = JSON.stringify({ port: Number(port), range: STATS_RANGE, sources, protos });
      if (portCache.size > 500) portCache.clear();
      portCache.set(port, { at: Date.now(), body });
      res.setHeader('Content-Type', 'application/json');
      res.end(body);
    } catch (e) {
      log('[port] error', e.message);
      res.statusCode = 500;
      res.end(JSON.stringify({ error: String(e.message) }));
    }
    return;
  }
  if (req.url.startsWith('/api/strike') && req.method === 'POST') {
    const json = (code, obj) => { res.statusCode = code; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(obj)); };
    let body;
    try {
      body = await new Promise((resolve, reject) => {
        let raw = '';
        req.on('data', c => { raw += c; if (raw.length > 4096) { reject(new Error('too large')); req.destroy(); } });
        req.on('end', () => { try { resolve(JSON.parse(raw)); } catch (e) { reject(e); } });
        req.on('error', reject);
      });
    } catch { json(400, { error: 'bad json body' }); return; }
    const ip = String(body.ip ?? '');
    const kind = body.kind;
    const bad = validPublicIp(ip);
    if (bad) { json(400, { error: bad }); return; }
    if (!['nmap', 'icmp', 'udp', 'knock', 'trace', 'report', 'deny'].includes(kind)) {
      json(400, { error: 'kind must be nmap | icmp | udp | knock | trace | report | deny' });
      return;
    }
    const variant = ['quick', 'deep', 'vuln'].includes(body.variant) ? body.variant : 'quick';
    const duration = Math.min(60, Math.max(5, Number(body.duration) || 15));
    const port = Math.min(65535, Math.max(1, Number(body.port) || 53));
    const cur = strikes.get(ip) ?? {};
    if (cur.active) { json(409, { error: `strike already in flight on this ip: ${cur.kind}` }); return; }
    if (cur.cooldownUntil > Date.now()) { json(429, { error: `cooldown — try again in ${Math.ceil((cur.cooldownUntil - Date.now()) / 1000)}s` }); return; }
    if ([...strikes.values()].filter(s => s.active).length >= 3) { json(429, { error: 'three strikes already in flight' }); return; }
    strikes.set(ip, { kind, active: true, cooldownUntil: 0 });
    const withPort = kind === 'udp' || kind === 'knock';
    json(202, { ok: true, kind, duration, variant: kind === 'nmap' ? variant : undefined, port: withPort ? port : undefined });
    strikeFrame(ip, kind, 'start', { duration, variant: kind === 'nmap' ? variant : undefined, port: withPort ? port : undefined });
    try {
      const started =
        kind === 'nmap' ? strikeNmap(ip, variant)
        : kind === 'icmp' ? strikeIcmp(ip, duration)
        : kind === 'udp' ? strikeUdp(ip, port, duration)
        : kind === 'knock' ? strikeKnock(ip, port, Math.max(1, Math.min(10, Math.round(duration / 3))))
        : kind === 'trace' ? strikeTrace(ip)
        : kind === 'report' ? strikeReport(ip)
        : strikeDeny(ip, duration);
      // report/deny are async and can reject — an unguarded rejection would
      // kill the whole bridge (unhandled rejection).
      if (started?.catch) started.catch(e => {
        log('[strike] error', e.message);
        strikeFrame(ip, kind, 'error', { error: e.message });
        strikeFinish(ip);
      });
    } catch (e) {
      log('[strike] error', e.message);
      strikeFrame(ip, kind, 'error', { error: e.message });
      strikeFinish(ip);
    }
    return;
  }
  let p = normalize(join(webDist, req.url === '/' ? 'index.html' : req.url.split('?')[0]));
  if (!p.startsWith(webDist) || !existsSync(p) || statSync(p).isDirectory()) {
    res.statusCode = 404; res.end('not found (run `npm run build` for the static bundle, or use the Vite dev server)');
    return;
  }
  res.setHeader('Content-Type', MIME[extname(p)] ?? 'application/octet-stream');
  res.end(readFileSync(p));
});

const wss = new WebSocketServer({ server, path: '/ws' });
wss.on('connection', (ws, req) => {
  ws.isPublic = isPublic(req);
  clients.add(ws);
  log(`[ws] ${ws.isPublic ? 'public' : 'local'} client connected (${clients.size})`);
  const recent = backlog.slice(-100);
  ws.send(JSON.stringify({
    type: 'hello',
    viewer: ws.isPublic ? 'public' : 'local',
    backlog: ws.isPublic ? recent.map(b => ({ ...b, ev: redact(b.ev) })) : recent,
  }));
  // New viewers get the cached aggregates; a fresh query only when they are
  // stale, so a burst of public connects can't fan out into Loki.
  if (lastStats && Date.now() - lastStats.at < STATS_INTERVAL) ws.send(JSON.stringify(lastStats));
  else refreshStats();
  ws.on('close', () => clients.delete(ws));
});

// ----------------------------------------------------------------------- main
if (SOURCE === 'syslog') {
  log(`[source] syslog mode — in-memory ${STATS_RANGE} window, no Loki`);
  startSyslog({
    port: SYSLOG_PORT,
    host: SYSLOG_HOST,
    log,
    onLine(ts, line) {
      store.recordLine(ts);
      const ev = parseLine(ts, line);
      if (!ev) return;
      if (ev.kind !== 'cef') store.add(ev);
      if (ev.kind !== 'other') broadcast({ type: 'event', ev });
    },
  });
  refreshStats();
  setInterval(refreshStats, STATS_INTERVAL);
} else {
  log('[source] loki mode');
  startPortForward();
  const boot = setInterval(async () => {
    if (await lokiReady()) {
      clearInterval(boot);
      log('[loki] reachable — starting tail + stats');
      startTail();
      refreshStats();
      setInterval(refreshStats, STATS_INTERVAL);
    } else {
      log('[loki] waiting for port-forward...');
    }
  }, 1500);
}

server.listen(HTTP_PORT, () => log(`Edge Defender bridge on http://localhost:${HTTP_PORT} (ws at /ws)`));
