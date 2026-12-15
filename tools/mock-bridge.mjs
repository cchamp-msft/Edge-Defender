#!/usr/bin/env node
// Mock bridge: serves the built scene (web/dist) and feeds it synthetic
// firewall events, aggregates and recon answers. For screenshots and for
// trying the scene without a gateway. No syslog, no Loki, no outside lookups.
//
//   npm run build && node tools/mock-bridge.mjs      → http://localhost:8124
//
// Every address is from a documentation range (RFC 5737 / RFC 3849 style:
// 192.0.2.0/24, 198.51.100.0/24, 203.0.113.0/24) and every name is under
// example.*, so nothing here points at a real host.

import { createServer } from 'node:http';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { dirname, extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

const PORT = Number(process.env.EDGE_MOCK_PORT ?? 8124);
const RATE = Number(process.env.EDGE_MOCK_RATE ?? 0.4);        // attacks per second. Each attacker is a full ship model, so a
                                                               // steady flood stalls the renderer; a real edge sees well under 1/s.
const DIST = join(dirname(fileURLToPath(import.meta.url)), '..', 'web', 'dist');
if (!existsSync(join(DIST, 'index.html'))) {
  console.error('web/dist is missing — run `npm run build` first.');
  process.exit(1);
}

// Deterministic PRNG so two runs give the same cast of characters.
let seed = 0x5eed1e55;
const rnd = () => ((seed = Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d) + 0x9e3779b9 | 0) >>> 0) / 2 ** 32;
const pick = arr => arr[Math.floor(rnd() * arr.length)];
const weighted = rows => {
  let x = rnd() * rows.reduce((s, r) => s + r.w, 0);
  for (const r of rows) if ((x -= r.w) <= 0) return r;
  return rows[0];
};

// The villain of the piece, then a long tail of lesser scanners.
const VILLAIN = '203.0.113.66';
const SCANNERS = [
  { ip: VILLAIN, w: 30 },
  { ip: '198.51.100.23', w: 14 }, { ip: '192.0.2.147', w: 11 }, { ip: '203.0.113.9', w: 9 },
  { ip: '198.51.100.201', w: 7 }, { ip: '192.0.2.58', w: 6 }, { ip: '203.0.113.180', w: 5 },
  { ip: '198.51.100.77', w: 4 },
  ...Array.from({ length: 60 }, (_, i) => ({ ip: `${pick(['192.0.2', '198.51.100', '203.0.113'])}.${1 + ((i * 37) % 253)}`, w: 0.6 })),
];
const PORTS = [
  { p: 22, proto: 'TCP', w: 22 }, { p: 23, proto: 'TCP', w: 16 }, { p: 445, proto: 'TCP', w: 12 },
  { p: 3389, proto: 'TCP', w: 11 }, { p: 8080, proto: 'TCP', w: 8 }, { p: 5060, proto: 'UDP', w: 7 },
  { p: 1900, proto: 'UDP', w: 5 }, { p: 6379, proto: 'TCP', w: 4 }, { p: 7547, proto: 'TCP', w: 4 },
  { p: 161, proto: 'UDP', w: 3 }, { p: undefined, proto: 'ICMP', w: 4 },
];
const VISITORS = ['192.0.2.200', '198.51.100.140', '203.0.113.31', VILLAIN];
const LAN = ['10.0.0.20', '10.0.0.31', '10.0.0.44', '10.0.0.57', '10.0.0.102'];
const CEF = ['Admin Login', 'Client Connected', 'Client Roamed', 'WAN Failover Check'];

// Running totals, pre-seeded so the HUD opens on a believable hour.
const denied = new Map(SCANNERS.map(s => [s.ip, Math.round(s.w * (40 + rnd() * 20))]));
const ports = new Map(PORTS.filter(p => p.p).map(p => [String(p.p), Math.round(p.w * (60 + rnd() * 30))]));
const accepted = new Map([['192.0.2.200', 412], ['198.51.100.140', 188], ['203.0.113.31', 97], [VILLAIN, 6]]);
const lan = new Map(LAN.map((ip, i) => [ip, 900 - i * 150]));
let dnat = 640, volume = 48_200;

const bump = (m, k) => m.set(k, (m.get(k) ?? 0) + 1);
const top = (m, n = 10) => [...m].sort((a, b) => b[1] - a[1]).slice(0, n).map(([key, n]) => ({ key, n }));
const stats = () => ({
  type: 'stats', range: '1h', at: Date.now(),
  wanDrops: [...denied.values()].reduce((a, b) => a + b, 0),
  uniqueIps: denied.size, dnatHits: dnat, syslogVolume: volume,
  topDenied: top(denied), topPorts: top(ports), topLan: top(lan),
  topAccepted: top(accepted).map(r => ({ ...r, denied: denied.get(r.key) ?? 0 })),
});

const recon = ip => {
  const bad = ip === VILLAIN;
  return {
    ip, at: Date.now(),
    rdns: [bad ? 'scan-66.probe.example.net' : `host-${ip.replaceAll('.', '-')}.example.net`],
    geo: {
      country: 'Freedonia', regionName: 'North Province', city: 'Sylvania',
      isp: 'Example Hosting Ltd', as: 'AS64496 EXAMPLE-HOSTING', hosting: true, proxy: bad,
    },
    rdap: {
      name: 'EXAMPLE-NET-3', handle: 'NET-203-0-113-0-1', range: '203.0.113.0 – 203.0.113.255',
      country: 'ZZ', abuse: ['abuse@example.net'],
    },
    ingress: bad ? [
      { status: 404, method: 'GET', path: '/.env', upstream: 'default-backend', time: '18:41:07', ua: 'zgrab/0.x' },
      { status: 403, method: 'POST', path: '/wp-login.php', upstream: 'default-backend', time: '18:41:09', ua: 'python-requests/2.x' },
      { status: 404, method: 'GET', path: '/cgi-bin/luci/;stok=/locale', upstream: 'default-backend', time: '18:41:12', ua: 'curl/8.x' },
      { status: 200, method: 'GET', path: '/', upstream: 'edge-defender', time: '18:43:30', ua: 'Mozilla/5.0' },
    ] : [],
    serp: bad ? [
      { link: 'https://abuse.example.org/ip/203.0.113.66', title: '203.0.113.66 — reported 1,204 times · Abuse Index (example)', snippet: 'SSH brute force, port scan, web app attack. Confidence of abuse: 100%. Last reported 4 minutes ago.' },
      { link: 'https://blocklist.example.org/203.0.113.0-24', title: 'Blocklist entry 203.0.113.0/24 — mass scanner network (example)', snippet: 'Listed since 2026-03. Telnet and SSH credential stuffing against residential gateways.' },
    ] : [],
    serpPending: false,
    links: {
      abuseipdb: `https://www.abuseipdb.com/check/${ip}`,
      greynoise: `https://viz.greynoise.io/ip/${ip}`,
      shodan: `https://www.shodan.io/host/${ip}`,
      google: `https://www.google.com/search?q=${encodeURIComponent(`"${ip}"`)}`,
    },
  };
};

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.glb': 'model/gltf-binary', '.mp3': 'audio/mpeg', '.json': 'application/json' };
const json = (res, body) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(body)); };

const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/healthz') return res.end('ok');
  if (url.pathname === '/api/recon' || url.pathname === '/api/recon/serp') return json(res, recon(url.searchParams.get('ip') ?? VILLAIN));
  if (url.pathname === '/api/port') {
    return json(res, { range: '1h', protos: [{ key: 'TCP', n: 1840 }, { key: 'UDP', n: 12 }], sources: top(denied, 12) });
  }
  let file = normalize(join(DIST, decodeURIComponent(url.pathname)));
  if (!file.startsWith(DIST) || !existsSync(file) || statSync(file).isDirectory()) file = join(DIST, 'index.html');
  res.setHeader('Content-Type', MIME[extname(file)] ?? 'application/octet-stream');
  createReadStream(file).pipe(res);
});

const wss = new WebSocketServer({ server, path: '/ws' });
const broadcast = msg => { const s = JSON.stringify(msg); for (const c of wss.clients) if (c.readyState === 1) c.send(s); };
wss.on('connection', ws => {
  ws.send(JSON.stringify({ type: 'hello', viewer: 'local', backlog: [] }));
  ws.send(JSON.stringify(stats()));
});

const attack = () => {
  const src = weighted(SCANNERS).ip, port = weighted(PORTS);
  bump(denied, src); if (port.p) bump(ports, String(port.p)); volume++;
  broadcast({ type: 'event', ev: { kind: 'attack', ts: Date.now(), chain: 'WAN_LOCAL', verdict: 'D', src, dst: '192.0.2.1', proto: port.proto, dpt: port.p } });
};
// Attacks arrive in ragged bursts, the way scanners actually sweep.
let owed = 0;
setInterval(() => { for (owed += RATE / 5 * (0.2 + rnd() * 1.6); owed >= 1; owed--) attack(); }, 200);
setInterval(() => {
  const src = pick(VISITORS); bump(accepted, src); dnat++; volume++;
  broadcast({ type: 'event', ev: { kind: 'accept', ts: Date.now(), chain: 'PREROUTING', verdict: 'DNAT', src, dst: '192.0.2.1', proto: 'TCP', dpt: 443 } });
}, 1700);
setInterval(() => {
  const src = pick(LAN); bump(lan, src); volume++;
  broadcast({ type: 'event', ev: { kind: 'lan', ts: Date.now(), chain: 'LAN_LOCAL', verdict: 'A', src, dst: '224.0.0.251', proto: 'UDP', dpt: 5353 } });
}, 120);
setInterval(() => broadcast({ type: 'event', ev: { kind: 'cef', ts: Date.now(), msg: pick(CEF) } }), 9000);
setInterval(() => broadcast(stats()), 5000);

server.listen(PORT, () => console.log(`mock bridge on http://localhost:${PORT} (synthetic data, ~${RATE} drops/s)`));
