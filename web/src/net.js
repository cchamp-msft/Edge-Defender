// WebSocket client for the bridge server. Reconnects forever; emits
// 'event' (single firewall event), 'stats' (dashboard aggregates), 'status'.

export class Net extends EventTarget {
  constructor() {
    super();
    this.connect();
  }

  connect() {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/ws`);
    ws.onopen = () => this.dispatchEvent(new CustomEvent('status', { detail: 'live' }));
    ws.onmessage = m => {
      let msg;
      try { msg = JSON.parse(m.data); } catch { return; }
      if (msg.type === 'hello') {
        this.dispatchEvent(new CustomEvent('viewer', { detail: msg.viewer ?? 'local' }));
        for (const b of msg.backlog ?? []) {
          this.dispatchEvent(new CustomEvent('event', { detail: { ...b.ev, backlog: true } }));
        }
      } else if (msg.type === 'event') {
        this.dispatchEvent(new CustomEvent('event', { detail: msg.ev }));
      } else if (msg.type === 'stats') {
        this.dispatchEvent(new CustomEvent('stats', { detail: msg }));
      } else if (msg.type === 'strike') {
        this.dispatchEvent(new CustomEvent('strike', { detail: msg }));
      }
    };
    ws.onclose = () => {
      this.dispatchEvent(new CustomEvent('status', { detail: 'reconnecting' }));
      setTimeout(() => this.connect(), 2000);
    };
    ws.onerror = () => ws.close();
  }
}

// Stable bearing per source IP so repeat offenders always attack from the
// same direction — FNV-1a hash of the IP string.
export function ipBearing(ip = '0.0.0.0') {
  let h = 0x811c9dc5;
  for (let i = 0; i < ip.length; i++) {
    h ^= ip.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  const u = (h >>> 0) / 0xffffffff;
  const v = ((Math.imul(h, 0x9e3779b1) >>> 0) / 0xffffffff);
  return { azimuth: u * Math.PI * 2, elevation: (v - 0.5) * 0.9 };
}
