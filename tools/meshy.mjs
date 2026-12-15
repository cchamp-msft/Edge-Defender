#!/usr/bin/env node
// Meshy REST API helper — used because the meshy MCP server's outputSchema is
// rejected by the client (draft-07 vs 2020-12). Kept as a repo tool so asset
// regeneration is reproducible.
//
// Usage:
//   node tools/meshy.mjs balance
//   node tools/meshy.mjs t2i "<prompt>" [--model nano-banana-pro] [--aspect 1:1]
//   node tools/meshy.mjs i23d <file-or-url> [--prompt "<texture hint>"] [--polycount 30000]
//   node tools/meshy.mjs status <type> <id>          (single check)
//   node tools/meshy.mjs wait <type> <id>            (poll until done)
//   node tools/meshy.mjs download <type> <id> <dir>  (save images / glb)
//
// <type>: text-to-image | image-to-3d | text-to-3d
// Key: MESHY_API_KEY env var, else the file named by MESHY_API_KEY_FILE

import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, extname } from 'node:path';

// Optional repo-root .env (gitignored) for local paths and keys; real env wins.
try { process.loadEnvFile(fileURLToPath(new URL('../.env', import.meta.url))); } catch {}

const BASE = 'https://api.meshy.ai';
const PATHS = {
  'text-to-image': '/openapi/v1/text-to-image',
  'image-to-3d': '/openapi/v1/image-to-3d',
  'text-to-3d': '/openapi/v2/text-to-3d',
};

function apiKey() {
  if (process.env.MESHY_API_KEY) return process.env.MESHY_API_KEY.trim();
  if (process.env.MESHY_API_KEY_FILE) return readFileSync(process.env.MESHY_API_KEY_FILE, 'utf8').trim();
  throw new Error('set MESHY_API_KEY or MESHY_API_KEY_FILE');
}

async function api(method, path, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      Authorization: `Bearer ${apiKey()}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}: ${text.slice(0, 500)}`);
  return json;
}

function arg(flag, def) {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : def;
}

function toDataUri(file) {
  const mime = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' }[extname(file).toLowerCase()];
  if (!mime) throw new Error(`unsupported image extension on ${file}`);
  return `data:${mime};base64,${readFileSync(file).toString('base64')}`;
}

async function waitTask(type, id, timeoutMs = 15 * 60 * 1000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const t = await api('GET', `${PATHS[type]}/${id}`);
    const status = t.status ?? t.state;
    process.stderr.write(`\r${type} ${id}: ${status} ${t.progress ?? ''}%   `);
    if (status === 'SUCCEEDED' || status === 'FAILED' || status === 'CANCELED') {
      process.stderr.write('\n');
      return t;
    }
    if (Date.now() > deadline) throw new Error('timeout waiting for task');
    await new Promise(r => setTimeout(r, 8000));
  }
}

async function downloadUrl(url, dest) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`download ${url} -> ${res.status}`);
  writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
  console.log(dest);
}

const cmd = process.argv[2];
try {
  if (cmd === 'balance') {
    console.log(JSON.stringify(await api('GET', '/openapi/v1/balance')));
  } else if (cmd === 't2i') {
    const out = await api('POST', PATHS['text-to-image'], {
      ai_model: arg('--model', 'nano-banana-pro'),
      prompt: process.argv[3],
      aspect_ratio: arg('--aspect', '1:1'),
    });
    console.log(out.result ?? JSON.stringify(out));
  } else if (cmd === 'i23d') {
    const src = process.argv[3];
    const image_url = /^https?:/.test(src) ? src : toDataUri(src);
    const body = {
      image_url,
      ai_model: arg('--model', 'meshy-6'),
      should_texture: true,
      enable_pbr: true,
      topology: 'triangle',
      target_polycount: Number(arg('--polycount', '30000')),
    };
    const hint = arg('--prompt');
    if (hint) body.texture_prompt = hint;
    const out = await api('POST', PATHS['image-to-3d'], body);
    console.log(out.result ?? JSON.stringify(out));
  } else if (cmd === 'status') {
    console.log(JSON.stringify(await api('GET', `${PATHS[process.argv[3]]}/${process.argv[4]}`), null, 2));
  } else if (cmd === 'wait') {
    const t = await waitTask(process.argv[3], process.argv[4]);
    console.log(JSON.stringify(t, null, 2));
  } else if (cmd === 'download') {
    const [, , , type, id, dir] = process.argv;
    mkdirSync(dir, { recursive: true });
    const t = await api('GET', `${PATHS[type]}/${id}`);
    if (type === 'text-to-image') {
      const urls = t.image_urls ?? (t.image_url ? [t.image_url] : []);
      for (let i = 0; i < urls.length; i++) {
        const clean = new URL(urls[i]).pathname;
        await downloadUrl(urls[i], join(dir, `${id}_${i}${extname(clean) || '.png'}`));
      }
    } else {
      const urls = t.model_urls ?? {};
      if (urls.glb) await downloadUrl(urls.glb, join(dir, `${id}.glb`));
      const thumb = t.thumbnail_url;
      if (thumb) await downloadUrl(thumb, join(dir, `${id}_thumb.png`));
    }
  } else {
    console.error('unknown command'); process.exit(2);
  }
} catch (e) {
  console.error(String(e));
  process.exit(1);
}
