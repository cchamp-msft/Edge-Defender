#!/usr/bin/env node
// Web-ready models: assets/models/<name>.glb (as Meshy made them, git LFS)
//                -> web/public/models/<name>.glb (what the scene downloads)
//
//   npm run models                 build all of them
//   npm run models -- gate core    build only these
//   npm run models -- --check      build nothing; report how the built files compare
//   --src <dir> / --out <dir>      read and write somewhere else (to try settings)
//
// Meshy's image-to-3D output is far denser than this scene can show: 0.35 to
// 1.4 million triangles and four 2K JPEG maps per model, 19 to 50 MB each.
// Here each mesh is welded and simplified, its maps are resized and re-encoded
// as WebP, and the geometry is quantized and Meshopt-compressed. The loader in
// web/src/actors.js decodes the result (EXT_meshopt_compression,
// KHR_mesh_quantization, EXT_texture_webp).
//
// The scene sizes and centres every model from its bounding box (loadModel),
// and the yaw fixes there were set by eye against these meshes. So nothing
// here may move, turn or rescale a model: no flatten, no join, no re-centre.
// Simplifying can still shave the tip off an antenna, which would shift that
// box a little, so the source's box is written into the file (scene extras,
// "sourceBounds") and loadModel sizes the model from that. The script fails
// if the built mesh's own box strays from it by more than DRIFT_LIMIT.

import { existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Logger, NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { dedup, meshopt, prune, simplify, textureCompress, weld } from '@gltf-transform/functions';
import { MeshoptDecoder, MeshoptEncoder, MeshoptSimplifier } from 'meshoptimizer';
import sharp from 'sharp';

// tris: triangle budget. error: how far the surface may move while getting
// there, as a fraction of the model's radius (the simplifier stops at whichever
// comes first). texture: longest side of each map, in pixels.
// The budgets follow how each model is seen: the station can fill the view and
// the attackers come by the dozen. The courier is small, but its hull is thin
// with a glow light inside it, and a coarser mesh showed as bright specks.
const MODELS = {
  core: { tris: 120_000, error: 0.001, texture: 2048 },
  gate: { tris: 60_000, error: 0.002, texture: 1024 },
  attacker: { tris: 40_000, error: 0.003, texture: 1024 },
  'attacker-heavy': { tris: 50_000, error: 0.003, texture: 1024 },
  courier: { tris: 60_000, error: 0.001, texture: 1024 },
};
const DRIFT_LIMIT = 0.002;        // 0.2 % of the bounding-box diagonal

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const flag = name => { const i = args.indexOf(name); return i < 0 ? null : args.splice(i, 2)[1]; };
const SRC = resolve(flag('--src') ?? join(ROOT, 'assets', 'models'));
const OUT = resolve(flag('--out') ?? join(ROOT, 'web', 'public', 'models'));
const checkOnly = args.includes('--check');
const names = args.filter(a => !a.startsWith('--'));
for (const n of names) if (!MODELS[n]) { console.error(`unknown model "${n}" (have: ${Object.keys(MODELS).join(', ')})`); process.exit(2); }

await Promise.all([MeshoptDecoder.ready, MeshoptEncoder.ready, MeshoptSimplifier.ready]);
const io = new NodeIO()
  .registerExtensions(ALL_EXTENSIONS)
  .registerDependencies({ 'meshopt.decoder': MeshoptDecoder, 'meshopt.encoder': MeshoptEncoder });

// What loadModel sees: triangle count and the world-space bounding box.
function measure(doc) {
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  let tris = 0;
  const v = [0, 0, 0];
  for (const scene of doc.getRoot().listScenes()) scene.traverse(node => {
    const mesh = node.getMesh();
    if (!mesh) return;
    const m = node.getWorldMatrix();
    for (const prim of mesh.listPrimitives()) {
      const pos = prim.getAttribute('POSITION'), idx = prim.getIndices();
      tris += (idx ? idx.getCount() : pos.getCount()) / 3;
      for (let i = 0; i < pos.getCount(); i++) {
        pos.getElement(i, v);
        for (let k = 0; k < 3; k++) {
          const w = m[k] * v[0] + m[4 + k] * v[1] + m[8 + k] * v[2] + m[12 + k];
          if (w < min[k]) min[k] = w;
          if (w > max[k]) max[k] = w;
        }
      }
    }
  });
  const maps = doc.getRoot().listTextures().map(t => t.getSize()?.[0] ?? 0);
  const pinned = doc.getRoot().listScenes()[0]?.getExtras().sourceBounds ?? null;
  return { tris, min, max, pinned, diag: Math.hypot(...max.map((x, k) => x - min[k])), centre: max.map((x, k) => (x + min[k]) / 2), map: Math.max(0, ...maps) };
}

async function build(name) {
  const cfg = MODELS[name];
  const doc = await io.read(join(SRC, `${name}.glb`));
  doc.setLogger(new Logger(Logger.Verbosity.WARN));
  const before = measure(doc);
  const webp = (slots, quality) => textureCompress({ encoder: sharp, targetFormat: 'webp', resize: [cfg.texture, cfg.texture], slots, quality, effort: 90 });
  await doc.transform(
    dedup(),
    weld(),
    simplify({ simplifier: MeshoptSimplifier, ratio: Math.min(1, cfg.tris / before.tris), error: cfg.error }),
    prune(),
    webp(/^(baseColor|emissive)Texture$/, 82),
    // Normals and roughness are data, not colour: artefacts there show as wrong shading.
    webp(/^(normal|metallicRoughness|occlusion)Texture$/, 90),
    meshopt({ encoder: MeshoptEncoder, level: 'medium' }),
  );
  for (const scene of doc.getRoot().listScenes()) scene.setExtras({ ...scene.getExtras(), sourceBounds: { min: before.min, max: before.max } });
  mkdirSync(OUT, { recursive: true });
  await io.write(join(OUT, `${name}.glb`), doc);
}

const mb = bytes => bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${Math.round(bytes / 1e3)} kB`;
const rows = [];
let failed = false, srcTotal = 0, outTotal = 0;
for (const name of names.length ? names : Object.keys(MODELS)) {
  const src = join(SRC, `${name}.glb`), out = join(OUT, `${name}.glb`);
  if (!existsSync(src)) { console.error(`${name}: ${src} is missing (git lfs pull?)`); failed = true; continue; }
  if (!checkOnly) await build(name);
  if (!existsSync(out)) { console.error(`${name}: ${out} has not been built`); failed = true; continue; }
  const a = measure(await io.read(src)), b = measure(await io.read(out));
  const scale = Math.abs(b.diag / a.diag - 1);
  const shift = Math.hypot(...b.centre.map((x, k) => x - a.centre[k])) / a.diag;
  // A built file must carry the box of the source it sits next to, or it was built from another mesh.
  const pinned = b.pinned && [...b.pinned.min, ...b.pinned.max].every((x, k) => x === [...a.min, ...a.max][k]);
  const ok = pinned && scale <= DRIFT_LIMIT && shift <= DRIFT_LIMIT;
  if (!ok) failed = true;
  srcTotal += statSync(src).size; outTotal += statSync(out).size;
  rows.push({
    model: name,
    source: mb(statSync(src).size), built: mb(statSync(out).size),
    triangles: `${Math.round(a.tris / 1e3)}k -> ${Math.round(b.tris / 1e3)}k`,
    maps: `${a.map} -> ${b.map}`,
    'size drift': `${(scale * 100).toFixed(4)} %`, 'centre drift': `${(shift * 100).toFixed(4)} %`,
    bounds: ok ? 'ok' : pinned ? 'MOVED' : 'STALE',
  });
}
console.table(rows);
if (rows.length) console.log(`total ${mb(srcTotal)} -> ${mb(outTotal)}`);
if (failed) { console.error(`failed: a model is missing, was built from a different source (STALE), or its bounding box moved by more than ${DRIFT_LIMIT * 100} % (MOVED)`); process.exit(1); }
