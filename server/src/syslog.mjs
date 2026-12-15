// Minimal UDP syslog receiver.
//
// UniFi's remote-logging feature (Settings > System > Advanced > Remote
// Syslog Server on the console) sends plain RFC3164 datagrams over UDP —
// no auth, no framing negotiation. One datagram may carry several lines.

import { createSocket } from 'node:dgram';

export function startSyslog({ port, host, onLine, log }) {
  const sock = createSocket('udp4');
  sock.on('error', e => {
    log('[syslog!]', e.message, '— retrying bind in 3s');
    try { sock.close(); } catch {}
    setTimeout(() => startSyslog({ port, host, onLine, log }), 3000);
  });
  sock.on('message', buf => {
    const now = Date.now();
    for (const raw of buf.toString('utf8').split('\n')) {
      const line = raw.trim();
      if (line) onLine(now, line);
    }
  });
  sock.on('listening', () => {
    const a = sock.address();
    log(`[syslog] listening on udp://${a.address}:${a.port} — point the UDM's Remote Syslog Server here`);
  });
  sock.bind(port, host);
  return sock;
}
