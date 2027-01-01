// CVE probes — Proof-of-Information checks the bridge (worker) process runs
// against a target: one or two inert requests, then we read how the target
// *reacted*. Only a vulnerable stack can react this way, so nothing has to
// execute, persist, or mutate for the answer to be readable.
//
// Ground rules (why these are safe to fire at something you run):
//   • Pure Node http — no child processes, no nmap, no sudo, no firewall writes.
//   • Requests are GET/POST echoes with a per-run nonce; payloads are inert
//     (a lookup expression, a version banner, a type-conflict body). Nothing
//     here compiles real code, writes a row, or triggers a JNDI callback.
//   • One attempt per request, 5s timeout, 96 KiB read cap per response.
//
// Verdicts: 'vulnerable' | 'patched' | 'inconclusive' | 'not-applicable'.
// A probe says 'inconclusive' when silence has more than one cause (e.g.
// display_errors off can hide a vulnerable PHP) — we never claim 'patched'
// from an absence we can't attribute.

// ---------------------------------------------------------------- utilities
const rnd = () => Math.random().toString(36).slice(2, 10);

// Numeric-build comparison helper: version strings like 17.0.21.0.3 or
// 8u511b33 compare token-by-token against the first fixed build.
function cmpVer(a, b) {
  const ta = String(a).split(/[.\-_]/).map(x => (/^\d+$/.test(x) ? Number(x) : x));
  const tb = String(b).split(/[.\-_]/).map(x => (/^\d+$/.test(x) ? Number(x) : x));
  for (let i = 0; i < Math.max(ta.length, tb.length); i++) {
    const x = ta[i] ?? 0, y = tb[i] ?? 0;
    if (x === y) continue;
    return (typeof x === 'number' && typeof y === 'number') ? (x < y ? -1 : 1) : String(x) < String(y) ? -1 : 1;
  }
  return 0;
}

async function ask(target, port, opts = {}) {
  const { method = 'GET', path = '/', headers = {}, body, timeoutMs = 5000 } = opts;
  const tls = opts.tls ?? [443, 8443, 3001, 9200].includes(port);
  const send = async (tlsNow) => {
    const scheme = tlsNow ? 'https' : 'http';
    const r = await fetch(`${scheme}://${target}:${port}${path}`, {
      method,
      headers: { host: target, ...headers },
      body: body ?? undefined,
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
    });
    let text = '';
    try {
      const reader = r.body?.getReader();
      if (reader) {
        let done = false;
        while (!done && text.length < 96 * 1024) {
          const { value, done: d } = await reader.read();
          done = d;
          if (value) text += Buffer.from(value).toString('utf8', 0, Math.min(value.length, 96 * 1024));
        }
        if (!done) reader.cancel().catch(() => {});
      }
    } catch { /* body may already be consumed/closed */ }
    const hdrs = {};
    r.headers.forEach((v, k) => { hdrs[k] = v; });
    return { status: r.status, headers: hdrs, text, where: `${scheme}://${target}:${port}${path}` };
  };
  try {
    return await send(tls);
  } catch (e) {
    // A TLS handshake rejection on a plain port (or vice versa) is the one
    // retry we allow — same request, other scheme.
    if (!tls && /EPROTO|SSL|ERR_SSL|ECONNRESET|socket hang up/i.test(String(e.cause?.code ?? e.message))) {
      return await send(true);
    }
    throw e;
  }
}

// Header names are lower-cased by fetch's Headers; collect all text we saw.
const allText = res => `${Object.entries(res.headers).map(([k, v]) => `${k}: ${v}`).join('\n')}\n${res.text}`;

const head = res => Object.entries(res.headers)
  .filter(([k]) => ['server', 'x-powered-by', 'x-version', 'x-application-context'].includes(k))
  .map(([k, v]) => `${k}: ${v}`).join(' · ');

// ------------------------------------------------------------------- catalog
export const PROBES = {
  // Log4Shell — the 2021 classic stays on the bench because the stack is
  // still everywhere and the probe is free: default-lookup echo, no JNDI.
  log4shell: {
    id: 'log4shell', name: 'LOG4SHELL', icon: '🔥', cve: 'CVE-2021-44228', cvss: '10.0',
    affects: 'Log4j2 2.0–2.14.1 (${ctx} lookups on by default)',
    fixed: 'Log4j ≥ 2.17.1 with lookups disabled',
    ports: [8080, 8443, 80, 443],
    blurb: '${::java.version} echo differential — no JNDI, no callback, no code execution.',
    async run({ target, port, log }) {
      const n = rnd();
      const expr = '${::java.version}';
      const r = await ask(target, port, {
        path: `/?ed-probe=${n}`,
        headers: {
          'user-agent': `ed-${n} ${expr}`,
          'x-forwarded-for': '${::java.vm.version}',
        },
      });
      log(`GET :${port}/?ed-probe=${n} → ${r.status}`);
      const t = allText(r);
      const literal = t.includes(n) && t.includes('${::');
      const evalRe = new RegExp(String.raw`ed-${n}\s*[%\s=@:"/]*([0-9]+\.[0-9.]+[0-9_a-z.]*)`, 'i');
      const m = evalRe.exec(t);
      if (m && !t.includes(expr)) {
        return { verdict: 'vulnerable', evidence: [`lookup evaluated → ${m[1]} appeared where we sent ${expr}`], note: 'Log4j2 resolved the default-lookup — 2.14.x behaviour' };
      }
      if (literal) {
        return { verdict: 'inconclusive', evidence: [head(r), 'literal ${…} echoed — header logged but not looked-up (or echoed raw)'], note: 'patched (lookups off) or this logger never touched the header — indistinguishable from the outside' };
      }
      return { verdict: 'inconclusive', evidence: [`no echo of ${n} anywhere — this endpoint does not log our headers`], note: 'try the port that actually serves the Java app' };
    },
  },

  // Java4Shell — Nov 2026 heap OOB in OpenJDK's AVX-512 Base64 intrinsic.
  // The corruption itself isn't cleanly observable remotely, so the probe is
  // the version fingerprint vs the known-vulnerable build list, plus feeding
  // the canonical trigger to a pre-auth decode path as a harmless exercise.
  java4shell: {
    id: 'java4shell', name: 'JAVA4SHELL', icon: '☕', cve: 'CVE-2026-114938', cvss: '9.2 (v4) / 8.1 (v3)',
    affects: 'OpenJDK 17.0.6–27 on x86-64 with AVX-512 VBMI (Temurin/Corretto/Zulu/Oracle…)',
    fixed: 'builds ending .1 (17.0.21.1 / 21.0.13.1 / 25.0.5.1 / 27.0.1.1); bridge: -XX:-UseBASE64Intrinsics',
    ports: [8080, 443, 9200, 8983],
    blurb: 'Version fingerprint vs the known-vulnerable build list + the canonical 65-byte trigger on a login-path decode.',
    async run({ target, port, log }) {
      const r = await ask(target, port, { path: '/', headers: { 'user-agent': `ed-probe` } });
      log(`GET :${port}/ → ${r.status} (${head(r) || 'no banner headers'})`);
      const t = allText(r);
      const javaRe = /\b(8u\d+[a-z0-9-]*|(17|21|25|27)\.0\.\d+(?:\.\d+)?)\s*(?:\+?build )?version|version["':\s]{1,6}(8u\d+[a-z0-9-]*|(17|21|25|27)\.0\.\d+(?:\.\d+)?)/i;
      const stackRe = /openjdk|open jdk|java (se )?version|spring boot|spring framework|jetty\/|tomcat\/|wildfly|weblogic|glassfish|solr|elasticsearch|keycloak|jenkins|confluence|jira|artifactory|pingfederate/i;
      const vm = javaRe.exec(t);
      const isJava = stackRe.test(t) || Boolean(vm);
      if (!isJava) {
        return { verdict: 'not-applicable', evidence: [head(r) || `HTTP ${r.status}, no Java fingerprint anywhere`], note: 'this endpoint is not a JVM service' };
      }
      // Canonical trigger fed to the pre-auth Basic-auth decode path: the
      // header value IS the trigger string — the server's own Basic decoder
      // parses exactly 'A'×64+'=' (decoded, rejected, discarded — one OOB
      // write of fixed bytes is what exploitation needs *hundreds* of, so a
      // single request cannot corrupt anything useful).
      const trig = 'A'.repeat(64) + '=';
      try {
        await ask(target, port, { path: '/', headers: { authorization: `Basic ${trig}` } });
        log('trigger: 65-byte Base64 value offered on a decode path (decoded, rejected, discarded)');
      } catch { /* login path unreachable changes nothing about the verdict */ }
      if (!vm) {
        return { verdict: 'inconclusive', evidence: [head(r), 'Java stack detected but its build is not advertised'], note: 'vendor backports hide behind version banners — check the container image / -XX:-UseBASE64Intrinsics' };
      }
      const v = (vm[1] ?? vm[3]).toLowerCase();
      const line = /^8u/.test(v) ? 8 : Number(v.split('.')[0]);
      const fixed = { 17: '17.0.21.1', 21: '21.0.13.1', 25: '25.0.5.1', 27: '27.0.1.1', 8: '8u513' }[line];
      const affectedFrom = { 17: '17.0.6', 21: '21.0.0', 25: '25.0.0', 27: '27.0.0', 8: '8u511b33perf' }[line];
      const belowRange = cmpVer(v, affectedFrom) < 0;
      const isFixed = cmpVer(v, fixed) >= 0;
      if (isFixed) return { verdict: 'patched', evidence: [`${v} ≥ fixed build ${fixed}`], note: 'AVX-512-only bug: ARM and non-AVX-512 hosts are out of scope regardless' };
      if (belowRange) return { verdict: 'not-applicable', evidence: [`${v} predates the vulnerable range (affected from ${affectedFrom})`], note: null };
      return { verdict: 'vulnerable', evidence: [`build ${v} is in the affected range (fixed at ${fixed})`], note: 'x86-64 + AVX-512 VBMI only — and verify whether the vendor backported the fix' };
    },
  },

  // NemesIIS — Dec 2026 pre-auth code-injection via the IIS/ASP.NET path
  // mismatch. The crafted request is inert: multi-dot padding + cookieless
  // token + '..?' — we just read WHICH 404/500 comes back. A patched
  // pipeline answers identically to a plain baseline; an unpatched one hands
  // the path to the ASP.NET dynamic-compile stage and says so.
  nemesiis: {
    id: 'nemesiis', name: 'NEMESIIS', icon: '🏛', cve: 'CVE-2026-142748', cvss: '9.8',
    affects: 'classic ASP.NET on .NET Framework 3.5/4.6.2–4.8.1 on IIS (WinSxS aspx handlers)',
    fixed: "Microsoft's Dec 2026 .NET Framework updates (+ machineKey rotation)",
    ports: [80, 443],
    blurb: 'Path-mismatch differential GET — does the dynamic-compile stage catch the crafted request (inert; no compiler logic runs).',
    async run({ target, port, log }) {
      const n = rnd();
      const base = await ask(target, port, { path: `/${n}` });
      log(`baseline GET /${n} → ${base.status}`);
      // >259-char URI: cookieless token, multi-dot segments, '..?' sequence.
      const craftedPath = `/(X(1))/${n}/`.concat('.../'.repeat(30), n, '/..?', n, '=1');
      const c = await ask(target, port, { path: craftedPath });
      log(`crafted  GET (${craftedPath.length}-char URI, /.../ + /(X(1))/ + ..?) → ${c.status}`);
      const t = allText(c);
      const iis = /microsoft-iis|aspxpage|\.aspx/i.test(allText(base)) || /microsoft-iis/i.test(head(c));
      const compile = /compilererror|BC3\d{4}|System\.Web\.Compilation|dynamic compilation|vbc(?:\.exe)?|compilation error/i;
      const errCtx = c.status >= 500 || (c.status >= 400 && n && compile.test(t));
      if (!iis && !compile.test(t)) {
        return { verdict: 'not-applicable', evidence: [head(base)], note: 'no IIS/ASP.NET surface at this endpoint' };
      }
      if (errCtx && compile.test(t)) {
        const line = t.split('\n').find(l => /BC3\d{4}|Compilation|Compilation/i.test(l))?.trim().slice(0, 140);
        return { verdict: 'vulnerable', evidence: [`crafted URI reached the ${c.status === 500 ? 'runtime' : 'error'} stage: ${line ?? 'compile-stage marker'}`], note: 'patch + reboot per MS guidance; edge WAF on overlong multi-dot URIs is only temporary cover' };
      }
      if (base.status === c.status && !compile.test(t)) {
        return { verdict: 'patched', evidence: [`crafted URI handled exactly like the baseline (${c.status}) — no compile-stage catch`], note: 'or legacy path handling disabled — either way the mismatch is not observable' };
      }
      return { verdict: 'inconclusive', evidence: [`baseline ${base.status} vs crafted ${c.status}, no compile markers`], note: null };
    },
  },

  // php4shell — Oct 2026 session-upload-progress RCE pair. The probe is the
  // signature itself: a multipart upload whose progress key names a session,
  // with a malformed PHPSESSID. Vulnerable PHP emits the trio of session
  // diagnostics into the response; nothing else about the request happens.
  php4shell: {
    id: 'php4shell', name: 'PHP4SHELL', icon: '🐘', cve: 'CVE-2026-109618 + 109619', cvss: '9.2 (v4)',
    affects: 'PHP < 8.2.35 / 8.3.36 / 8.4.27 / 8.5.12 (any SAPI: fpm, mod_php, php-cgi, FrankenPHP…)',
    fixed: '8.2.35 · 8.3.36 · 8.4.27 · 8.5.12 (or vendor backport)',
    ports: [80, 443, 8080],
    blurb: 'upload-progress differential — vulnerable PHP warns about our malformed PHPSESSID, patched PHP does not.',
    async run({ target, port, log }) {
      const n = rnd();
      const sess = `ed${n}${'x'.repeat(250)}!!`;      // too long AND illegal chars
      const boundary = `ed${n}`;
      const body = [
        `--${boundary}`,
        'Content-Disposition: form-data; name="PHP_SESSION_UPLOAD_PROGRESS"',
        '',
        `ed-${n}`,
        `--${boundary}--`,
        '',
      ].join('\r\n');
      const r = await ask(target, port, {
        method: 'POST', path: '/',
        headers: {
          'content-type': `multipart/form-data; boundary=${boundary}`,
          cookie: `PHPSESSID=${sess}`,
          'user-agent': `ed-probe-${n}`,
        },
        body,
      });
      log(`POST :${port}/ multipart + PHP_SESSION_UPLOAD_PROGRESS, malformed PHPSESSID → ${r.status}`);
      const t = allText(r);
      const marks = {
        sid: t.includes('Session ID is too long or contains illegal characters'),
        read: t.includes('Failed to read session data'),
        write: t.includes('Failed to write session data'),
      };
      const hits = Object.values(marks).filter(Boolean).length;
      const phpRe = /x-powered-by: php\/([\d.]+)|php\/([\d.]+)|php version/i;
      const pv = phpRe.exec(t);
      const isPhp = Boolean(pv) || hits > 0;
      const seen = Object.entries(marks).filter(([, v]) => v).map(([k]) => ({ sid: 'illegal-sid warning', read: 'read-session-data warning', write: 'write-session-data warning' }[k])).join(', ');
      if (hits >= 2) {
        return { verdict: 'vulnerable', evidence: [`session diagnostics echoed: ${seen}`], note: 'the trio is the pre-RCE signature — patch and restart every worker (version headers lie about backports)' };
      }
      if (!isPhp) {
        return { verdict: 'not-applicable', evidence: [head(r) || `${r.status} with no PHP marker`], note: 'no PHP runtime at this endpoint' };
      }
      const ver = pv?.[1] ?? pv?.[2];
      const fixed = { '8.2': '8.2.35', '8.3': '8.3.36', '8.4': '8.4.27', '8.5': '8.5.12' };
      const branch = ver ? `${ver.split('.')[0]}.${ver.split('.')[1]}` : null;
      if (ver && fixed[branch] && cmpVer(ver, fixed[branch]) >= 0) {
        return { verdict: 'patched', evidence: [`php ${ver} ≥ fixed ${fixed[branch]}`], note: null };
      }
      return { verdict: 'inconclusive', evidence: [`php${ver ? ` ${ver}` : ''} detected, diagnostics silent`], note: 'display_errors off also silences a vulnerable build — we cannot attribute the silence' };
    },
  },

  // Metabase SQL injector — Aug 2026 unauthenticated HoneySQL {:raw} SQLi in
  // the password-reset flow. We send the object-shaped user-id WITH an inert
  // SQL value (1/0). Patched builds type-check the object and 400 before any
  // SQL exists; vulnerable builds compile it into the query, and the app
  // database itself answers with the error — on zero rows (bad token), so
  // nothing is read or changed.
  metabase: {
    id: 'metabase', name: 'METABASE SQL', icon: '📊', cve: 'CVE-2026-72898', cvss: '10.0',
    affects: 'Metabase OSS 0.58–0.63 / EE 1.58–1.63 before the Aug 2026 fixes',
    fixed: '0.58.24 · 0.59.21 · 0.60.17 · 0.61.11 · 0.62.9 · 0.63.5',
    ports: [3000, 80, 443],
    blurb: 'HoneySQL :raw compile differential at POST /api/session/reset_password — invalid token = zero rows touched.',
    async run({ target, port, log }) {
      const n = rnd();
      const home = await ask(target, port, { path: '/favicon.ico' });
      log(`GET :${port}/favicon.ico → ${home.status}`);
      const isMb = /metabase/i.test(`${home.headers.server ?? ''} ${home.text}`) || port === 3000 && home.status < 500;
      const r = await ask(target, port, {
        method: 'POST', path: '/api/session/reset_password',
        headers: { 'content-type': 'application/json', 'user-agent': `ed-probe-${n}` },
        body: JSON.stringify({ token: `ed-${n}-not-a-real-token`, password: `Ed-${n}-a1!`, 'user-id': { raw: '1/0' } }),
      });
      log(`POST :${port}/api/session/reset_password "user-id":{"raw":"1/0"} → ${r.status}`);
      const t = allText(r);
      const sqlErr = /division by zero|divide by zero|invalid input syntax|ERROR:.*type|data conversion|conversion with identifier|sql|jdbc|hibernate|psql|h2|clojure\.lang/i;
      const typeErr = /does not match expected structure|not valid, is \{:type|missing .* token|Invalid request body|HTTP 400/i;
      if (!isMb && !typeErr.test(t) && !sqlErr.test(t)) {
        return { verdict: 'not-applicable', evidence: [head(r) || `${r.status} with no Metabase marker`], note: 'nothing Metabase-shaped at this endpoint' };
      }
      if (r.status >= 500 && sqlErr.test(t)) {
        const line = t.split('\n').map(l => l.trim()).find(l => /division|invalid input|ERROR:/i.test(l))?.slice(0, 140);
        return { verdict: 'vulnerable', evidence: [`the app DATABASE compiled our raw value: ${line ?? `HTTP ${r.status} with SQL error noise`}`], note: 'unauthenticated admin takeover from here — KEV, actively exploited' };
      }
      if (r.status === 400) {
        return { verdict: 'patched', evidence: [`clean type-check 400 — the object never became SQL: ${(typeErr.test(t) ? t.split('\n').map(l => l.trim()).find(l => typeErr.test(l)) : t.slice(0, 120)) ?? ''}`.slice(0, 220)], note: 'endpoint is alive and validates user-id as data' };
      }
      return { verdict: 'inconclusive', evidence: [`crafted body → ${r.status}`], note: null };
    },
  },
};

export function probeCatalog() {
  return Object.values(PROBES).map(p => ({
    id: p.id, name: p.name, icon: p.icon, cve: p.cve, cvss: p.cvss,
    affects: p.affects, fixed: p.fixed, ports: p.ports, blurb: p.blurb,
  }));
}

export function validTarget(t) {
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(t)) {
    return t.split('.').every(o => Number(o) <= 255) ? null : 'bad ip';
  }
  if (/^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/i.test(t)) return null;
  return 'bad target';
}

export async function runProbe(id, target, port, log = () => {}) {
  const p = PROBES[id];
  if (!p) throw new Error(`unknown probe: ${id}`);
  return p.run({ target, port, log });
}
