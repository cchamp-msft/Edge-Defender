// Sliding-window in-memory event store for syslog mode.
//
// Replaces the Loki aggregate queries when the bridge ingests syslog directly:
// keeps parsed events (and a per-line timestamp list for the volume counter)
// for STATS_RANGE, computes the same stats payload the LogQL path produces,
// and answers the /api/port drill-down. No retention beyond the window.

const topN = (map, n) => [...map.entries()]
  .map(([key, count]) => ({ key, n: count }))
  .sort((a, b) => b.n - a.n)
  .slice(0, n);

export function createStore(rangeMs) {
  const events = [];   // parsed events, ts ascending (arrival order)
  const lineTs = [];   // one entry per received line, parsed or not

  function prune() {
    const cutoff = Date.now() - rangeMs;
    let i = 0;
    while (i < events.length && events[i].ts < cutoff) i++;
    if (i) events.splice(0, i);
    i = 0;
    while (i < lineTs.length && lineTs[i] < cutoff) i++;
    if (i) lineTs.splice(0, i);
  }

  return {
    recordLine(ts) { lineTs.push(ts); },
    add(ev) {
      events.push(ev);
      if (events.length % 500 === 0) prune();
    },
    stats() {
      prune();
      let drops = 0, dnat = 0;
      const denied = new Map(), ports = new Map(), lan = new Map(), accepted = new Map();
      for (const ev of events) {
        if (ev.kind === 'attack') {
          drops++;
          denied.set(ev.src, (denied.get(ev.src) ?? 0) + 1);
          if (ev.dpt !== undefined) ports.set(ev.dpt, (ports.get(ev.dpt) ?? 0) + 1);
        } else if (ev.kind === 'accept') {
          if (ev.verdict === 'DNAT') dnat++;
          accepted.set(ev.src, (accepted.get(ev.src) ?? 0) + 1);
        } else if (ev.kind === 'lan') {
          lan.set(ev.src, (lan.get(ev.src) ?? 0) + 1);
        }
      }
      return {
        wanDrops: drops,
        uniqueIps: denied.size,
        dnatHits: dnat,
        syslogVolume: lineTs.length,
        topDenied: topN(denied, 10),
        topPorts: topN(ports, 10).map(r => ({ ...r, key: String(r.key) })),
        topLan: topN(lan, 10),
        topAccepted: topN(accepted, 10).map(r => ({ ...r, denied: denied.get(r.key) ?? 0 })),
      };
    },
    portDetail(port) {
      prune();
      const sources = new Map(), protos = new Map();
      for (const ev of events) {
        if (ev.kind !== 'attack' || ev.dpt !== port) continue;
        sources.set(ev.src, (sources.get(ev.src) ?? 0) + 1);
        const p = ev.proto ?? '?';
        protos.set(p, (protos.get(p) ?? 0) + 1);
      }
      return { sources: topN(sources, 15), protos: topN(protos, 10) };
    },
  };
}
