// DOM HUD: mirrors the Grafana dashboard panels — stats, most-wanted denied
// IPs, targeted ports, a live event ticker, and CVE probes + manual lookups
// run by the bridge's worker process (the browser only asks for a verdict and
// watches the streak leave).

import { tableFor } from './themes.js';

const $ = id => document.getElementById(id);
const fmt = n => n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(n);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Well-known targets scanners hammer — labels the port drill-down.
const SERVICES = {
  21: 'FTP', 22: 'SSH', 23: 'Telnet', 25: 'SMTP', 53: 'DNS', 80: 'HTTP', 110: 'POP3',
  123: 'NTP', 135: 'MS RPC', 139: 'NetBIOS', 143: 'IMAP', 161: 'SNMP', 389: 'LDAP',
  443: 'HTTPS', 445: 'SMB', 465: 'SMTPS', 500: 'IKE/VPN', 587: 'SMTP submission',
  1433: 'MSSQL', 1723: 'PPTP', 1900: 'SSDP', 2323: 'Telnet alt', 3306: 'MySQL',
  3389: 'RDP', 5060: 'SIP', 5432: 'Postgres', 5900: 'VNC', 6379: 'Redis',
  7547: 'TR-069 (router mgmt)', 8080: 'HTTP alt', 8443: 'HTTPS alt', 8728: 'MikroTik API',
  9200: 'Elasticsearch', 11211: 'memcached', 27017: 'MongoDB',
};

export class Hud {
  constructor() {
    this.kills = 0;
    this.ticker = [];
    this.soundOn = false;
    this.audio = null;
    this.actx = null;
    this.reconIp = null;                 // address/hostname the recon panel is showing
    this.probeLines = [];                // probe log for the open panel
    this.catalog = null;                 // probe definitions, fetched once from /api/probes
    this.portByTarget = new Map();       // target -> port typed into the panel
    $('sound').addEventListener('click', () => this.toggleSound());
    // Phone layout: the data panels are bottom sheets, one open at a time,
    // toggled from the tab bar (the bar is hidden on wider screens).
    $('tabs').addEventListener('click', e => {
      const btn = e.target.closest('[data-sheet]');
      if (!btn) return;
      const opening = !btn.classList.contains('active');
      for (const b of $('tabs').querySelectorAll('[data-sheet]')) {
        b.classList.toggle('active', opening && b === btn);
        $(b.dataset.sheet).classList.toggle('open', opening && b === btn);
      }
      document.body.classList.toggle('sheet-open', opening);
      $('recon').classList.remove('open');
      $('look').classList.remove('open');
    });
    // Click any IP/port to copy it (text is also selectable for drag-copy).
    // Clicking an IP additionally opens the recon drill-down panel.
    $('hud').addEventListener('click', e => {
      const el = e.target.closest('[data-copy]');
      if (!el || getSelection()?.toString()) return;   // don't fight a text selection
      navigator.clipboard?.writeText(el.dataset.copy).then(() => {
        const orig = el.textContent;
        el.textContent = '✓ copied';
        setTimeout(() => { el.textContent = orig; }, 700);
      }).catch(() => {});
      if (el.dataset.ip) this.openRecon(el.dataset.ip);
      else if (el.dataset.port) this.openPortRecon(el.dataset.port);
    });
    $('recon-close').addEventListener('click', () => $('recon').classList.remove('open'));
    addEventListener('keydown', e => { if (e.key === 'Escape') { $('recon').classList.remove('open'); $('look').classList.remove('open'); } });

    // Probe buttons + port field (delegated — the panel content is rebuilt per target).
    $('recon').addEventListener('click', e => {
      const b = e.target.closest('[data-probe]');
      if (b && !b.disabled) this.fireProbe(b.dataset.probe);
    });
    $('recon').addEventListener('change', e => {
      if (e.target.classList?.contains('probe-port') && this.reconIp) this.portByTarget.set(this.reconIp, e.target.value);
    });
    // Manual lookup: any IP or service hostname opens the same panel.
    const go = () => { const q = $('lookup-q').value.trim(); if (q) this.openRecon(q); };
    $('lookup-go').addEventListener('click', go);
    $('lookup-q').addEventListener('keydown', e => { if (e.key === 'Enter') go(); });
  }

  async ensureCatalog() {
    if (!this.catalog) {
      try {
        const c = await (await fetch('/api/probes')).json();
        this.catalog = Array.isArray(c) ? c : [];
      } catch { this.catalog = []; }
    }
    return this.catalog;
  }

  // The look picker: one row of chips per choice (space / home / invaders),
  // built from the tables in themes.js. onPick(kind, value) applies it.
  initLook(look, onPick) {
    const panel = $('look');
    const render = () => {
      for (const row of panel.querySelectorAll('[data-kind]')) {
        const kind = row.dataset.kind;
        row.querySelector('.chips').innerHTML = Object.entries(tableFor(kind)).map(([id, o]) =>
          `<button data-pick="${esc(id)}" title="${esc(o.blurb)}"${look[kind] === id ? ' class="on"' : ''}>${esc(o.label)}</button>`).join('');
      }
    };
    render();
    panel.addEventListener('click', e => {
      const btn = e.target.closest('[data-pick]');
      if (!btn) return;
      const kind = btn.closest('[data-kind]').dataset.kind;
      if (look[kind] === btn.dataset.pick) return;
      Promise.resolve(onPick(kind, btn.dataset.pick)).then(render);
    });
    $('look-btn').addEventListener('click', () => {
      const opening = !panel.classList.contains('open');
      panel.classList.toggle('open', opening);
      if (!opening) return;
      // Phones: it shares the bottom-sheet slot with the data panels.
      for (const b of $('tabs').querySelectorAll('[data-sheet]')) {
        b.classList.remove('active');
        $(b.dataset.sheet).classList.remove('open');
      }
      document.body.classList.remove('sheet-open');
    });
    $('look-close').addEventListener('click', () => panel.classList.remove('open'));
  }

  // Who is hammering this port? Top denied sources — each row pivots into
  // the full IP recon panel on click.
  async openPortRecon(port) {
    this.reconIp = null;
    const panel = $('recon');
    const body = $('recon-body');
    panel.classList.add('open');
    const svc = SERVICES[port] ? ` · ${SERVICES[port]}` : '';
    body.innerHTML = `<h2>:${esc(port)}${esc(svc)}</h2><div class="r-dim">pulling sources…</div>`;
    let d;
    try {
      const r = await fetch(`/api/port?port=${encodeURIComponent(port)}`);
      d = await r.json();
      if (d.error) throw new Error(d.error);
    } catch (e) {
      body.innerHTML = `<h2>:${esc(port)}</h2><div class="r-dim">lookup failed: ${esc(e.message)}</div>`;
      return;
    }
    const max = d.sources[0]?.n || 1;
    const row = r => `
      <div class="bar-row">
        <span class="key" data-copy="${esc(r.key)}" data-ip="${esc(r.key)}">${esc(r.key)}</span>
        <span class="bar"><i style="width:${Math.max(3, (r.n / max) * 100)}%"></i></span>
        <span class="n">${fmt(r.n)}</span>
      </div>`;
    body.innerHTML = `
      <h2>:${esc(port)}${esc(svc)}</h2>
      <div class="r-badges">${d.protos.map(p => `<span class="r-badge">${esc(p.key)} · ${fmt(p.n)}</span>`).join('')}</div>
      <div class="r-section"><div class="sub">Denied sources driving :${esc(port)} · ${esc(d.range)}</div>
        ${d.sources.length ? d.sources.map(row).join('') : `<div class="r-dim">No denied hits on this port in range.</div>`}
      </div>
      <div class="r-dim">click an IP to run recon on it</div>`;
  }

  async openRecon(ip) {
    this.reconIp = null;
    const panel = $('recon');
    const body = $('recon-body');
    this.reconIp = ip;
    this.probeLines = [];
    panel.classList.add('open');
    if (this.publicView) {
      // Live recon (SerpAPI, cluster ingress logs) stays on the LAN; shared
      // viewers get the outside lookups.
      const q = encodeURIComponent(ip);
      body.innerHTML = `<h2>${esc(ip)}</h2>
        <div class="r-links">
          <a href="https://www.abuseipdb.com/check/${q}" target="_blank" rel="noopener">AbuseIPDB</a>
          <a href="https://viz.greynoise.io/ip/${q}" target="_blank" rel="noopener">GreyNoise</a>
          <a href="https://www.shodan.io/host/${q}" target="_blank" rel="noopener">Shodan</a>
          <a href="https://www.google.com/search?q=${encodeURIComponent(`"${ip}"`)}" target="_blank" rel="noopener">Google</a>
        </div>
        <div class="r-dim">full recon runs on the local network only</div>`;
      return;
    }
    body.innerHTML = `<h2>${esc(ip)}</h2><div class="r-dim">running recon…</div>`;
    const catalog = await this.ensureCatalog();
    let d;
    try {
      const r = await fetch(`/api/recon?ip=${encodeURIComponent(ip)}`);
      d = await r.json();
      if (d.error) throw new Error(d.error);
    } catch (e) {
      body.innerHTML = `<h2>${esc(ip)}</h2><div class="r-dim">recon failed: ${esc(e.message)}</div>`;
      return;
    }
    const badges = [];
    if (d.geo) {
      badges.push([d.geo.country, d.geo.regionName, d.geo.city].filter(Boolean).join(' · '));
      if (d.geo.isp) badges.push(d.geo.isp);
      if (d.geo.as) badges.push(d.geo.as);
    }
    const warns = [];
    if (d.geo?.hosting) warns.push('hosting/DC');
    if (d.geo?.proxy) warns.push('proxy/VPN');
    if (d.ttl?.hint) badges.push(`⏱ TTL ${d.ttl.median} → ${d.ttl.hint} · ~${d.ttl.hops} hops${d.ttl.distant ? ' ⚠ far' : ''}`);

    const hitRow = h => {
      const cls = h.status < 400 ? 'ok' : h.status < 500 ? 'warn' : 'err';
      return `<div class="r-hit"><span class="st ${cls}">${h.status}</span>${esc(h.method)} ${esc(h.path)}<span class="up">→ ${esc(h.upstream)} · ${esc(h.time)} · ${esc(h.ua)}</span></div>`;
    };
    const serpRow = r => `<div class="r-serp"><a href="${esc(r.link)}" target="_blank" rel="noopener noreferrer">${esc(r.title)}</a><div class="sn">${esc(r.snippet)}</div></div>`;
    const serpHtml = serp => serp === null
      ? `<div class="r-dim">SerpAPI unavailable — <a style="color:var(--teal)" href="${esc(d.links.google)}" target="_blank" rel="noopener noreferrer">search manually</a></div>`
      : serp.length ? serp.map(serpRow).join('') : `<div class="r-dim">No results — a quiet IP.</div>`;

    body.innerHTML = `
      <h2>${esc(d.host ?? d.ip)}</h2>
      ${d.host ? `<div class="r-dim">resolved → ${esc(d.ip)}</div>` : ''}
      ${d.rdns?.length ? `<div class="r-dim">${d.rdns.map(esc).join(' · ')}</div>` : ''}
      <div class="r-badges">${badges.map(b => `<span class="r-badge">${esc(b)}</span>`).join('')}${warns.map(w => `<span class="r-badge warn">${esc(w)}</span>`).join('')}</div>
      ${d.rdap ? `<div class="r-section"><div class="sub">Registration (RDAP)</div><div class="r-kv">
        <span class="k">Netname</span><span class="v">${esc(d.rdap.name ?? '')} ${d.rdap.handle ? `(${esc(d.rdap.handle)})` : ''}</span>
        ${d.rdap.range ? `<span class="k">Range</span><span class="v">${esc(d.rdap.range)}</span>` : ''}
        ${d.rdap.country ? `<span class="k">Country</span><span class="v">${esc(d.rdap.country)}</span>` : ''}
        ${d.rdap.abuse?.length ? `<span class="k">Abuse</span><span class="v">${d.rdap.abuse.map(a => `<a class="r-serp" href="mailto:${esc(a)}" style="color:var(--teal)">${esc(a)}</a>`).join(' · ')}</span>` : ''}
      </div></div>` : ''}
      <div class="r-section"><div class="sub">L7 hits at the ingress · 24h</div>
        ${d.ingress?.length ? d.ingress.map(hitRow).join('') : `<div class="r-dim">None — this IP never got past the edge (or hit a non-HTTP forward).</div>`}
      </div>
      <div class="r-section"><div class="sub">Google's take</div>
        <div id="r-serp">${d.serpPending ? `<div class="r-dim">searching… (a first search can take a minute or more)</div>` : serpHtml(d.serp)}</div>
      </div>
      <div class="r-section r-links">
        <a href="${esc(d.links.abuseipdb)}" target="_blank" rel="noopener noreferrer">ABUSEIPDB</a>
        <a href="${esc(d.links.greynoise)}" target="_blank" rel="noopener noreferrer">GREYNOISE</a>
        <a href="${esc(d.links.shodan)}" target="_blank" rel="noopener noreferrer">SHODAN</a>
        <a href="${esc(d.links.google)}" target="_blank" rel="noopener noreferrer">GOOGLE</a>
      </div>
      <div class="r-section">
        <div class="sub">CVE probes · run by the bridge worker · inert payloads</div>
        <div class="probe-btns">
          ${catalog.map(p => `<button class="probe-btn" data-probe="${esc(p.id)}" title="${esc(p.name)} ${esc(p.cve)} (${esc(p.cvss)}) — ${esc(p.blurb)} · ${esc(p.affects)} · default :${p.ports.join('/')}">${p.icon} ${esc(p.name)}</button>`).join('') || '<span class="r-dim">catalogue unavailable</span>'}
          <input class="probe-port" type="text" inputmode="numeric" size="5" placeholder=":port" value="${esc(this.portByTarget.get(ip) ?? '')}" title="override the target port (blank = the probe's own default)"/>
        </div>
        ${d.ttl?.distant ? `<div class="r-warn-note">⚠ TTL says ~${d.ttl.hops} hops away — likely spoofed or a DC relay</div>` : ''}
        <pre class="probe-log" hidden></pre>
      </div>`;
    if (!d.serpPending) return;
    // The search runs on after the rest of the panel is up; drop the answer
    // if the panel has moved on to another IP (or closed) meanwhile.
    this.reconIp = d.ip;
    let serp = null;
    try {
      const r = await fetch(`/api/recon/serp?ip=${encodeURIComponent(d.ip)}`);
      const j = await r.json();
      if (!j.error) serp = j.serp;
    } catch {}
    const slot = $('r-serp');
    if (slot && this.reconIp === d.ip) slot.innerHTML = serpHtml(serp);
  }

  // ------------------------------------------------------------- CVE probes
  async fireProbe(id) {
    const target = this.reconIp;
    if (!target) return;
    const port = document.querySelector('#recon-body .probe-port')?.value || this.portByTarget.get(target) || '';
    if (port) this.portByTarget.set(target, port);
    this.setProbeBusy(true);
    const p = (this.catalog ?? []).find(x => x.id === id);
    this.logProbe(`▶ ${p ? `${p.icon} ${p.name} · ${p.cve}` : id} → ${target}${port ? `:${port}` : ''} …`);
    try {
      const r = await fetch('/api/probe', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target, probe: id, port: port || undefined }),
      });
      const d = await r.json();
      if (!r.ok) { this.logProbe(`⚠ ${d.error ?? r.status}`); this.setProbeBusy(false); }
    } catch (e) {
      this.logProbe(`⚠ ${e.message}`); this.setProbeBusy(false);
    }
  }

  onProbe(m) {
    if (m.target !== this.reconIp) return;
    if (m.status === 'start') { this.setProbeBusy(true); this.retort(); }
    else if (m.status === 'progress') this.logProbe(`  ${m.data.line}`, { replace: true });
    else if (m.status === 'error') { this.setProbeBusy(false); this.logProbe(`⚠ ${m.data?.error ?? 'probe failed'}`); }
    else if (m.status === 'done') {
      this.setProbeBusy(false);
      const v = m.data?.verdict;
      const sym = { vulnerable: '✖ VULNERABLE', patched: '✔ patched', inconclusive: '◦ inconclusive', 'not-applicable': '· not this stack' }[v] ?? '✔ done';
      const ev = (m.data?.evidence ?? []).map(e => `  ${e}`).join('\n');
      this.logProbe([sym + (m.data?.note ? ` — ${m.data.note}` : ''), ev].filter(Boolean).join('\n'));
      this.tick('probe', this.probeTick(m));
    }
  }

  probeTick(m) { return `⚕ ${m.target}: ${m.id} → ${m.data?.verdict ?? 'error'}`; }

  setProbeBusy(busy) {
    document.querySelectorAll('#recon-body .probe-btn').forEach(b => { b.disabled = busy; });
  }

  logProbe(line, { replace = false } = {}) {
    const el = document.querySelector('#recon-body .probe-log');
    if (!el) return;
    // Step lines overwrite the previous step line; launches/verdicts stack.
    const isStep = line.startsWith('  ');
    const last = this.probeLines[this.probeLines.length - 1];
    if (replace && isStep && last?.startsWith('  ')) this.probeLines[this.probeLines.length - 1] = line;
    else this.probeLines.push(line);
    if (this.probeLines.length > 80) this.probeLines.shift();
    el.hidden = false;
    el.textContent = this.probeLines.join('\n');
    el.scrollTop = el.scrollHeight;
  }

  // Ascending blip — our probe leaves (contrast with the falling zap).
  retort() { this.blip(180, 960, 0.35, 'square', 0.05); }

  toggleSound() {
    this.soundOn = !this.soundOn;
    $('sound-state').textContent = this.soundOn ? 'on' : 'off';
    $('sound').classList.toggle('on', this.soundOn);
    if (this.soundOn) {
      if (!this.audio) {
        this.audio = new Audio('/audio/ambient.mp3');
        this.audio.loop = true;
        this.audio.volume = 0.45;
      }
      this.actx ??= new AudioContext();
      this.audio.play().catch(() => {});
    } else {
      this.audio?.pause();
    }
  }

  // Short synthesized zap (hostile dies) / chime (courier admitted).
  blip(freqFrom, freqTo, dur, type = 'sawtooth', vol = 0.12) {
    if (!this.soundOn || !this.actx) return;
    const t = this.actx.currentTime;
    const osc = this.actx.createOscillator();
    const gain = this.actx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freqFrom, t);
    osc.frequency.exponentialRampToValueAtTime(freqTo, t + dur);
    gain.gain.setValueAtTime(vol, t);
    gain.gain.exponentialRampToValueAtTime(0.001, t + dur);
    osc.connect(gain).connect(this.actx.destination);
    osc.start(t);
    osc.stop(t + dur);
  }
  zap() { this.blip(420 + Math.random() * 200, 40, 0.22, 'sawtooth', 0.09); }
  chime() { this.blip(660, 1320, 0.3, 'sine', 0.06); }

  setStatus(s) {
    $('status').textContent = s;
    $('status-dot').classList.toggle('live', s === 'live');
  }

  setStats(s) {
    $('range').textContent = s.range;
    $('s-drops').textContent = fmt(s.wanDrops);
    $('s-ips').textContent = fmt(s.uniqueIps);
    $('s-dnat').textContent = fmt(s.dnatHits);
    $('s-vol').textContent = fmt(s.syslogVolume);
    this.renderBars('wanted-rows', s.topDenied.slice(0, 8), 'ip');
    this.renderBars('port-rows', s.topPorts.slice(0, 8), 'port');
    // Flagged rows (admitted + previously denied) always make the cut, even
    // when they rank below the display cap by traffic volume.
    const acc = s.topAccepted ?? [];
    const shown = [...acc.slice(0, 8), ...acc.slice(8).filter(r => r.denied > 0)];
    this.renderBars('accepted-rows', shown, 'ip');
    $('accepted-note').hidden = !acc.some(r => r.denied > 0);
  }

  renderBars(elId, rows, kind) {
    const el = $(elId);
    const max = rows[0]?.n || 1;
    el.innerHTML = rows.map(r => {
      const flagged = r.denied > 0;
      const title = flagged ? ` title="also denied ${r.denied}× by the WAN block rule in this range"` : '';
      return `
      <div class="bar-row">
        <span class="key${flagged ? ' flagged' : ''}" data-copy="${r.key}"${kind === 'ip' ? ` data-ip="${r.key}"` : kind === 'port' ? ` data-port="${r.key}"` : ''}${title}>${flagged ? '⚠ ' : ''}${kind === 'port' ? ':' + r.key : r.key}</span>
        <span class="bar"><i style="width:${Math.max(3, (r.n / max) * 100)}%"></i></span>
        <span class="n">${fmt(r.n)}</span>
      </div>`;
    }).join('');
  }

  addKill(ev, heavy) {
    this.kills += 1;
    $('s-kills').textContent = fmt(this.kills);
    const port = ev.dpt ? `:${ev.dpt}` : '';
    this.tick('attack', `⦿ neutralized ${ev.src ?? '?'} → ${ev.proto ?? ''}${port}${heavy ? ' · REPEAT OFFENDER' : ''}`);
    const panel = $('kills');
    panel.classList.remove('flash'); void panel.offsetWidth; panel.classList.add('flash');
  }

  addAccept(ev) {
    this.tick('accept', `▸ admitted ${ev.src ?? '?'} → :${ev.dpt ?? '?'}`);
  }

  addCef(ev) {
    this.tick('cef', `⚑ ${String(ev.msg ?? '').slice(0, 90)}`);
  }

  tick(cls, text) {
    const t = new Date().toLocaleTimeString([], { hour12: false });
    this.ticker.push({ cls, text, t });
    if (this.ticker.length > 7) this.ticker.shift();
    $('ticker').innerHTML = this.ticker
      .map(r => `<div class="row"><span class="t">${r.t}</span><span class="${r.cls}">${r.text}</span></div>`)
      .join('');
  }
}
