// Probe tests — every probe against local mock listeners that play the part:
// a vulnerable stack and a fixed one, each reacting the way its real
// counterpart would. All traffic stays on 127.0.0.1; nothing external is
// touched, nothing can be harmed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { runProbe, probeCatalog, validTarget } from '../src/probes.mjs';

function mock(t) {
  return new Promise(resolve => {
    const s = createServer(async (req, res) => {
      let body = '';
      req.on('data', c => body += c);
      req.on('end', () => {
        try { t(req, res, body); }
        catch (e) { res.statusCode = 500; res.end(String(e)); }
      });
    });
    s.listen(0, '127.0.0.1', () => resolve({ port: s.address().port, close: () => s.close(), server: s }));
  });
}
const run = (m, id) => runProbe(id, '127.0.0.1', m.port, () => {});

// ------------------------------------------------------------------ catalog
test('catalog lists all five probes with the fields the HUD renders', () => {
  const cat = probeCatalog();
  assert.equal(cat.length, 5);
  for (const p of cat) {
    for (const k of ['id', 'name', 'icon', 'cve', 'cvss', 'affects', 'fixed', 'ports', 'blurb']) assert.ok(p[k], `${p.id} missing ${k}`);
  }
  assert.deepEqual([...new Set(cat.map(p => p.id))].sort(),
    ['java4shell', 'log4shell', 'metabase', 'nemesiis', 'php4shell']);
});

test('target validation', () => {
  assert.equal(validTarget('10.4.4.1'), null);
  assert.equal(validTarget('metabase.observability.svc.cluster.local'), null);
  assert.equal(validTarget('999.1.1.1'), 'bad ip');
  assert.equal(validTarget(''), 'bad target');
  assert.equal(validTarget('bad header\nx'), 'bad target');
});

// --------------------------------------------------------------- log4shell
test('log4shell — vulnerable: default lookup evaluated to a runtime version', async () => {
  const m = await mock((req, res) => {
    // Log4j 2.14.1: the header hits the logger AFTER the lookup is resolved.
    res.statusCode = 400;
    res.end(`Whitelabel Error Page: bad header value [${req.headers['user-agent'].split('${::java.version}').join('17.0.11_8')}]`);
  });
  const r = await run(m, 'log4shell');
  assert.equal(r.verdict, 'vulnerable');
  assert.match(r.evidence.join(' '), /17\.0\.11_8/);
  m.close();
});

test('log4shell — literal echo means we can attribute nothing → inconclusive', async () => {
  const m = await mock((req, res) => { res.statusCode = 400; res.end(`error: [${req.headers['user-agent']}]`); });
  const r = await run(m, 'log4shell');
  assert.equal(r.verdict, 'inconclusive');
  m.close();
});

test('log4shell — endpoint that never logs our headers → inconclusive', async () => {
  const m = await mock((req, res) => res.end('static home page, nothing echoed'));
  const r = await run(m, 'log4shell');
  assert.equal(r.verdict, 'inconclusive');
  m.close();
});

// -------------------------------------------------------------- java4shell
test('java4shell — vulnerable build in range (17.0.11 < fixed 17.0.21.1)', async () => {
  const m = await mock((req, res) => {
    res.writeHead(500, { server: 'Jetty/11.0.20' });
    res.end(`Fatal: Spring Boot 3.2 crashed (OpenJDK 64-Bit Server VM) version 17.0.11_8 while decoding credentials`);
  });
  const r = await run(m, 'java4shell');
  assert.equal(r.verdict, 'vulnerable');
  assert.match(r.evidence.join(' '), /17\.0\.11/);
  m.close();
});

test('java4shell — fixed build (.1 line) is patched', async () => {
  const m = await mock((req, res) => {
    res.writeHead(500, { server: 'Jetty/11.0.20' });
    res.end(`Spring Boot (OpenJDK) version 17.0.21.1 build ok`);
  });
  const r = await run(m, 'java4shell');
  assert.equal(r.verdict, 'patched');
  m.close();
});

test('java4shell — java present but version unadvertised → inconclusive', async () => {
  const m = await mock((req, res) => { res.statusCode = 401; res.setHeader('www-authenticate', 'Basic realm="Solr"'); res.end('Unauthorized'); });
  const r = await run(m, 'java4shell');
  assert.equal(r.verdict, 'inconclusive');
  m.close();
});

test('java4shell — not a java stack', async () => {
  const m = await mock((req, res) => { res.writeHead(200, { server: 'nginx' }); res.end('welcome to nginx'); });
  const r = await run(m, 'java4shell');
  assert.equal(r.verdict, 'not-applicable');
  m.close();
});

test('java4shell — the trigger never breaks a mock login path', async () => {
  const m = await mock((req, res) => {
    const b = Buffer.from((req.headers.authorization ?? '').replace('Basic ', ''), 'base64').toString('latin1');
    res.statusCode = 401;
    res.end(`decoded credentials bytes: ${b.length}`);   // decoded, rejected, discarded
  });
  const r = await run(m, 'java4shell');
  assert.ok(['inconclusive', 'not-applicable'].includes(r.verdict));
  m.close();
});

// --------------------------------------------------------------- nemesiis
test('nemesiis — unpatched pipeline hands the crafted URI to the compiler stage', async () => {
  const m = await mock((req, res) => {
    res.setHeader('server', 'Microsoft-IIS/10.0');
    if (req.url.startsWith('/(X(1))/')) {
      res.statusCode = 500;
      res.end(`Compilation Error Description: System.Web.Compilation.CompilerErrorException: error BC30003: syntax near '...' at line 1 (handler: WinSxS aspx)`);
    } else { res.statusCode = 404; res.end('404 - File or directory not found.'); }
  });
  const r = await run(m, 'nemesiis');
  assert.equal(r.verdict, 'vulnerable');
  m.close();
});

test('nemesiis — patched pipeline handles crafted URI exactly like the baseline', async () => {
  const m = await mock((req, res) => {
    res.writeHead(404, { server: 'Microsoft-IIS/10.0' });
    res.end('404 - File or directory not found.');
  });
  const r = await run(m, 'nemesiis');
  assert.equal(r.verdict, 'patched');
  m.close();
});

test('nemesiis — not an IIS/ASP.NET surface', async () => {
  const m = await mock((req, res) => { res.writeHead(404, { server: 'nginx' }); res.end('not found'); });
  const r = await run(m, 'nemesiis');
  assert.equal(r.verdict, 'not-applicable');
  m.close();
});

// -------------------------------------------------------------- php4shell
test('php4shell — vulnerable PHP echoes the session-diagnostic trio', async () => {
  const m = await mock((req, res) => {
    res.writeHead(200, { 'x-powered-by': 'PHP/8.3.22' });
    res.end(`<br/><b>Warning</b>: session_start(): Session ID is too long or contains illegal characters ... Failed to read session data: files ... Failed to write session data (files)`);
  });
  const r = await run(m, 'php4shell');
  assert.equal(r.verdict, 'vulnerable');
  assert.match(r.evidence.join(' '), /illegal-sid/);
  m.close();
});

test('php4shell — fixed branch reports patched', async () => {
  const m = await mock((req, res) => {
    res.writeHead(200, { 'x-powered-by': 'PHP/8.4.27' });
    res.end('{"ok":true}');
  });
  const r = await run(m, 'php4shell');
  assert.equal(r.verdict, 'patched');
  m.close();
});

test('php4shell — silence is not proof (display_errors off) → inconclusive', async () => {
  const m = await mock((req, res) => {
    res.writeHead(200, { 'x-powered-by': 'PHP/8.1.2' });
    res.end('{"ok":true}');
  });
  const r = await run(m, 'php4shell');
  assert.equal(r.verdict, 'inconclusive');
  m.close();
});

test('php4shell — malformed PHPSESSID actually reaches the app (sanity on our own payload)', async () => {
  let seen = '';
  const m = await mock((req, res) => { seen = req.headers.cookie ?? ''; res.end('nothing echoed'); });
  await run(m, 'php4shell');
  assert.match(seen, /^PHPSESSID=ed\w+x+!!$/);
  assert.ok(seen.length > 256, 'session id should be long enough to be "too long"');
  m.close();
});

test('php4shell — no php runtime → not-applicable', async () => {
  const m = await mock((req, res) => { res.writeHead(200, { server: 'nginx' }); res.end('ok'); });
  const r = await run(m, 'php4shell');
  assert.equal(r.verdict, 'not-applicable');
  m.close();
});

// --------------------------------------------------------------- metabase
test('metabase — vulnerable: app DB compiles our raw user-id (div-by-zero, zero rows)', async () => {
  const m = await mock((req, res) => {
    if (req.method === 'POST') {
      res.statusCode = 500;
      res.end(`{"cause":"org.h2.jdbc.JdbcSQLDataException: DIVISION BY ZERO in division by zero: \\"1/0\\"","error":"data conversion"}`);
    } else { res.statusCode = 404; res.end(''); }
  });
  const r = await run(m, 'metabase');
  assert.equal(r.verdict, 'vulnerable');
  m.close();
});

test('metabase — patched: the object type-checks before any SQL exists', async () => {
  const m = await mock((req, res) => {
    if (req.method === 'POST') {
      res.statusCode = 400;
      res.end(`{"message":"HTTP 400: Request body does not match expected structure: Value at ^:user-id not valid, is {:type Integer}"}`);
    } else { res.statusCode = 404; res.end(''); }
  });
  const r = await run(m, 'metabase');
  assert.equal(r.verdict, 'patched');
  m.close();
});

test('metabase — the probe body is inert: invalid token, raw value is an error probe', async () => {
  let got = '';
  const m = await mock((req, res, body) => {
    if (req.method === 'POST') { got = body; res.statusCode = 400; res.end('{"message":"HTTP 400: Request body does not match expected structure"}'); }
    else { res.statusCode = 404; res.end(''); }
  });
  await run(m, 'metabase');
  const j = JSON.parse(got);
  assert.deepEqual(j['user-id'], { raw: '1/0' });
  assert.match(j.token, /^ed-\w+-not-a-real-token$/);
  m.close();
});

test('metabase — nothing metabase-shaped → not-applicable', async () => {
  const m = await mock((req, res) => { res.writeHead(404, { server: 'gunicorn' }); res.end('not found'); });
  const r = await run(m, 'metabase');
  assert.equal(r.verdict, 'not-applicable');
  m.close();
});
