// Syslog line -> typed game event.
//
// Works on raw netfilter LOG lines regardless of how they arrive (Loki tail,
// UDP syslog datagram with an RFC3164/5424 header, journald export) — every
// pattern searches anywhere in the line, so syslog framing never matters.
//
// Chain-prefix shapes seen in the wild:
//   [WAN_LOCAL-D-4001]            UniFi gateways (UDM/UDR/UXG/Cloud Gateway),
//                                 including current zone-based-firewall firmware
//                                 (ZBF reorganized the UI, not the kernel chains)
//   [UNIFI-WAN_LOCAL-D-INVALID]   custom iptables LOG-rule setups
//   [wan-local-default-D]         EdgeOS / EdgeRouter rule sets
const CHAIN_RE = /\[(?:UNIFI-)?([A-Z][A-Z_]*[A-Z])-([A-Z]+)-(\w+)\]/;
const EDGE_CHAIN_RE = /\[([a-z][a-z0-9]*)-([a-z][a-z0-9]*)-(.+?)-([ADR])\]/;
const FIELD_RE = /\b(SRC|DST|PROTO|SPT|DPT|LEN|TTL|TYPE|DESCR)=("[^"]*"|\S+)/g;

// tsMs: event timestamp in epoch milliseconds.
export function parseLine(tsMs, line) {
  if (line.includes('CEF:')) {
    return { kind: 'cef', ts: tsMs, msg: line.slice(line.indexOf('CEF:')).slice(0, 400) };
  }
  let chain, verdict;
  const m = CHAIN_RE.exec(line);
  if (m) {
    chain = m[1];
    verdict = m[2];
  } else {
    const e = EDGE_CHAIN_RE.exec(line);
    if (!e) return null;
    chain = `${e[1]}_${e[2]}`.toUpperCase();
    verdict = e[4];
  }
  const f = {};
  for (const fm of line.matchAll(FIELD_RE)) f[fm[1]] = fm[2].replaceAll('"', '');
  if (!f.SRC) return null;
  const ev = {
    ts: tsMs,
    chain,
    verdict,
    src: f.SRC, dst: f.DST,
    proto: f.PROTO ?? (f.TYPE !== undefined ? 'ICMP' : undefined),
    spt: f.SPT ? Number(f.SPT) : undefined,
    dpt: f.DPT ? Number(f.DPT) : undefined,
    len: f.LEN ? Number(f.LEN) : undefined,
    ttl: f.TTL ? Number(f.TTL) : undefined,
  };
  if (ev.chain === 'WAN_LOCAL' && ev.verdict === 'D') ev.kind = 'attack';
  else if (ev.verdict === 'DNAT' || ev.chain === 'WAN_IN') ev.kind = 'accept';
  else if (ev.chain === 'LAN_LOCAL') ev.kind = 'lan';
  else ev.kind = 'other';
  return ev;
}
