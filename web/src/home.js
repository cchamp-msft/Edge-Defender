// The home being defended — what sits at the centre of the shield. Three
// interchangeable looks (themes.js HOMES), built lazily and swapped live:
//
//   station  the original Meshy core station (procedural rings as fallback)
//   planet   a procedural homeworld; its night-side city lights brighten
//            with LAN traffic (the same energy value that drives the shield)
//   storm    a brooding storm cell that answers every denied packet with a
//            lightning bolt out to the point of impact
//
// Whatever the look, it stays inside radius ~5.5: the worker drones orbit
// from 6 outward and the shield sits at 13.

import * as THREE from 'three';
import { loadModel } from './actors.js';
import { SHIELD_RADIUS } from './shield.js';

const NOISE = /* glsl */`
  float hash(vec3 p) { return fract(sin(dot(p, vec3(127.1, 311.7, 74.7))) * 43758.5453); }
  float noise(vec3 p) {
    vec3 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
    return mix(mix(mix(hash(i), hash(i + vec3(1,0,0)), f.x), mix(hash(i + vec3(0,1,0)), hash(i + vec3(1,1,0)), f.x), f.y),
               mix(mix(hash(i + vec3(0,0,1)), hash(i + vec3(1,0,1)), f.x), mix(hash(i + vec3(0,1,1)), hash(i + vec3(1,1,1)), f.x), f.y), f.z);
  }
  float fbm(vec3 p) { float a = 0.5, s = 0.0; for (int i = 0; i < 5; i++) { s += a * noise(p); p *= 2.1; a *= 0.5; } return s; }
`;

// Object-space direction for texturing, world-space normal for lighting.
const SPHERE_VERT = /* glsl */`
  varying vec3 vObj; varying vec3 vNw; varying vec3 vWorld;
  void main() {
    vObj = normalize(position);
    vNw = normalize(mat3(modelMatrix) * normal);
    vec4 w = modelMatrix * vec4(position, 1.0);
    vWorld = w.xyz;
    gl_Position = projectionMatrix * viewMatrix * w;
  }`;

// ------------------------------------------------------------------- station
async function buildStation() {
  const root = new THREE.Group();
  let orb = null;
  let station = await loadModel('core', 16);
  if (station) {
    // The Meshy station includes its own energy orb — no procedural one needed.
    root.add(station);
  } else {
    orb = new THREE.Mesh(
      new THREE.SphereGeometry(3.4, 48, 48),
      new THREE.MeshStandardMaterial({ color: 0x0b3a3d, emissive: 0x18d8cc, emissiveIntensity: 0.9, roughness: 0.25, metalness: 0.2 }),
    );
    root.add(orb);
    // Placeholder armature: two tilted rings.
    const ringMat = new THREE.MeshStandardMaterial({ color: 0x232a33, roughness: 0.4, metalness: 0.9, emissive: 0x0c4a50, emissiveIntensity: 0.6 });
    const r1 = new THREE.Mesh(new THREE.TorusGeometry(5.4, 0.35, 12, 64), ringMat);
    const r2 = new THREE.Mesh(new THREE.TorusGeometry(6.6, 0.25, 12, 64), ringMat);
    r1.rotation.x = Math.PI / 2.4;
    r2.rotation.x = -Math.PI / 3; r2.rotation.y = Math.PI / 4;
    station = new THREE.Group();
    station.add(r1, r2);
    root.add(station);
  }
  return {
    root, radius: 3.2,
    update(t) {
      if (orb) {
        orb.material.emissiveIntensity = 1.3 + Math.sin(t * 1.7) * 0.35;
        orb.scale.setScalar(1 + Math.sin(t * 1.7) * 0.02);
      }
      station.rotation.y = t * 0.1;
    },
  };
}

// -------------------------------------------------------------------- planet
function buildPlanet({ sunDir }) {
  const R = 4.4;
  const root = new THREE.Group();
  // A lower sun than the scene's key light, so the terminator (and the lit
  // cities beyond it) swings through view as the camera orbits.
  const sun = new THREE.Vector3(sunDir.x, sunDir.y * 0.3, sunDir.z).normalize();
  const uniforms = { uTime: { value: 0 }, uSun: { value: sun }, uEnergy: { value: 0.5 } };

  const surface = new THREE.Mesh(
    new THREE.SphereGeometry(R, 96, 64),
    new THREE.ShaderMaterial({
      uniforms,
      vertexShader: SPHERE_VERT,
      fragmentShader: /* glsl */`
        varying vec3 vObj; varying vec3 vNw; varying vec3 vWorld;
        uniform vec3 uSun; uniform float uEnergy;
        ${NOISE}
        void main() {
          vec3 N = normalize(vNw);
          vec3 V = normalize(cameraPosition - vWorld);
          float h = fbm(vObj * 2.1 + 7.3) + 0.22 * fbm(vObj * 7.0);
          float land = smoothstep(0.585, 0.625, h);
          float high = smoothstep(0.66, 0.82, h);
          float ice = smoothstep(0.78, 0.9, abs(vObj.y) + 0.12 * (h - 0.6));

          vec3 ocean = mix(vec3(0.01, 0.05, 0.11), vec3(0.02, 0.14, 0.19), smoothstep(0.45, 0.585, h));
          vec3 ground = mix(vec3(0.05, 0.14, 0.09), vec3(0.2, 0.17, 0.1), fbm(vObj * 5.0 + 2.0));
          ground = mix(ground, vec3(0.3, 0.3, 0.3), high);
          vec3 albedo = mix(mix(ocean, ground, land), vec3(0.55, 0.64, 0.68), ice);

          float ndl = dot(N, uSun);
          float day = smoothstep(-0.12, 0.3, ndl);
          vec3 col = albedo * (0.035 + max(ndl, 0.0) * 0.85);
          float spec = pow(max(dot(reflect(-uSun, N), V), 0.0), 48.0);
          col += vec3(0.5, 0.6, 0.6) * spec * (1.0 - land) * (1.0 - ice) * 0.5;

          // Settlements: clustered along the land, visible on the night side.
          float cluster = smoothstep(0.5, 0.72, fbm(vObj * 4.0 + 31.0));
          float specks = smoothstep(0.58, 0.9, noise(vObj * 58.0)) * (0.4 + 0.6 * noise(vObj * 140.0));
          float city = land * (1.0 - ice) * (1.0 - high) * cluster * specks;
          col += vec3(1.0, 0.68, 0.3) * city * (1.0 - day) * (0.5 + uEnergy * 2.2);

          // Thin air seen edge-on.
          float rimF = pow(1.0 - max(dot(N, V), 0.0), 3.0);
          col += vec3(0.08, 0.42, 0.5) * rimF * (0.2 + 0.8 * day);
          gl_FragColor = vec4(col, 1.0);
        }`,
    }),
  );

  const clouds = new THREE.Mesh(
    new THREE.SphereGeometry(R * 1.022, 64, 48),
    new THREE.ShaderMaterial({
      uniforms, transparent: true, depthWrite: false,
      vertexShader: SPHERE_VERT,
      fragmentShader: /* glsl */`
        varying vec3 vObj; varying vec3 vNw;
        uniform vec3 uSun; uniform float uTime;
        ${NOISE}
        void main() {
          vec3 p = vObj * vec3(2.6, 4.4, 2.6);          // stretched into bands
          float c = fbm(p + vec3(uTime * 0.012, 0.0, 0.0) + fbm(vObj * 3.0) * 0.8);
          float a = smoothstep(0.54, 0.76, c) * 0.8;
          float ndl = dot(normalize(vNw), uSun);
          vec3 col = vec3(0.5, 0.55, 0.58) * (0.03 + smoothstep(-0.1, 0.6, ndl) * 0.62);
          gl_FragColor = vec4(col, a);
        }`,
    }),
  );
  clouds.renderOrder = -2;

  // Halo: back faces of a larger shell, brightest against the limb.
  const air = new THREE.Mesh(
    new THREE.SphereGeometry(R * 1.16, 64, 48),
    new THREE.ShaderMaterial({
      uniforms, transparent: true, depthWrite: false, side: THREE.BackSide, blending: THREE.AdditiveBlending,
      vertexShader: /* glsl */`
        varying vec3 vNv; varying vec3 vNw;
        void main() {
          vNv = normalize(normalMatrix * normal);
          vNw = normalize(mat3(modelMatrix) * normal);
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }`,
      fragmentShader: /* glsl */`
        varying vec3 vNv; varying vec3 vNw; uniform vec3 uSun;
        void main() {
          float limb = pow(clamp(-normalize(vNv).z / 0.5, 0.0, 1.0), 2.6);
          float lit = 0.25 + 0.75 * smoothstep(-0.35, 0.5, dot(normalize(vNw), uSun));
          gl_FragColor = vec4(vec3(0.1, 0.5, 0.62) * limb * lit, 1.0);
        }`,
    }),
  );
  air.renderOrder = -1;

  const spin = new THREE.Group();
  spin.add(surface, clouds);
  const tilt = new THREE.Group();
  tilt.rotation.z = 0.36;
  tilt.add(spin);
  root.add(tilt, air);

  return {
    root, radius: R + 0.5,
    update(t, dt, energy) {
      uniforms.uTime.value = t;
      uniforms.uEnergy.value = energy;
      spin.rotation.y = t * 0.04;
      clouds.rotation.y = t * 0.012;
    },
  };
}

// --------------------------------------------------------------------- storm
const BOLT_POINTS = 16;
const BOLT_LIFE = 0.26;

// A bolt is two crossed ribbons along a jagged path, so it has width from
// every angle (GL lines are a single pixel and vanish on a big display).
class Bolt {
  constructor(parent) {
    const n = BOLT_POINTS;
    this.pos = new Float32Array(n * 4 * 3);
    const idx = [];
    for (let i = 0; i < n - 1; i++) {
      for (const o of [0, 2]) {
        const a = i * 4 + o, b = a + 1, c = a + 4, d = a + 5;
        idx.push(a, b, c, b, d, c);
      }
    }
    this.geo = new THREE.BufferGeometry();
    this.geo.setAttribute('position', new THREE.BufferAttribute(this.pos, 3));
    this.geo.setIndex(idx);
    this.mat = new THREE.MeshBasicMaterial({
      color: new THREE.Color(2.4, 2.7, 4.2),      // over-bright: the bloom pass turns it into a glow
      transparent: true, opacity: 0, side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending, depthWrite: false,
    });
    this.mesh = new THREE.Mesh(this.geo, this.mat);
    this.mesh.frustumCulled = false;
    this.mesh.visible = false;
    parent.add(this.mesh);
    this.age = BOLT_LIFE;
    this.from = new THREE.Vector3(); this.to = new THREE.Vector3();
    this.u = new THREE.Vector3(); this.v = new THREE.Vector3();
    this.width = 0.08; this.jag = 1; this.nextJag = 0;
  }
  fire(from, to, width, jag) {
    this.from.copy(from); this.to.copy(to);
    const axis = to.clone().sub(from).normalize();
    this.u.crossVectors(axis, Math.abs(axis.y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0)).normalize();
    this.v.crossVectors(axis, this.u).normalize();
    this.width = width; this.jag = jag;
    this.age = 0; this.nextJag = 0;
    this.mesh.visible = true;
  }
  rejag() {
    const p = new THREE.Vector3();
    const n = BOLT_POINTS;
    for (let i = 0; i < n; i++) {
      const f = i / (n - 1);
      const amp = Math.sin(Math.PI * f) * this.jag;           // pinned at both ends
      p.lerpVectors(this.from, this.to, f)
        .addScaledVector(this.u, (Math.random() - 0.5) * 2 * amp)
        .addScaledVector(this.v, (Math.random() - 0.5) * 2 * amp);
      const w = this.width * (0.45 + 0.55 * Math.sin(Math.PI * f));
      const j = i * 12;
      this.pos.set([p.x - this.u.x * w, p.y - this.u.y * w, p.z - this.u.z * w], j);
      this.pos.set([p.x + this.u.x * w, p.y + this.u.y * w, p.z + this.u.z * w], j + 3);
      this.pos.set([p.x - this.v.x * w, p.y - this.v.y * w, p.z - this.v.z * w], j + 6);
      this.pos.set([p.x + this.v.x * w, p.y + this.v.y * w, p.z + this.v.z * w], j + 9);
    }
    this.geo.attributes.position.needsUpdate = true;
  }
  update(dt) {
    if (this.age >= BOLT_LIFE) return;
    this.age += dt;
    if (this.age >= BOLT_LIFE) { this.mesh.visible = false; this.mat.opacity = 0; return; }
    if (this.age >= this.nextJag) { this.rejag(); this.nextJag = this.age + 0.045; }   // the path crackles
    const f = this.age / BOLT_LIFE;
    this.mat.opacity = (1 - f) * (0.55 + 0.45 * Math.random());
  }
}

function buildStorm({ sunDir }) {
  const root = new THREE.Group();
  const flashDir = new THREE.Vector3(0, 1, 0);
  const shared = { uTime: { value: 0 }, uSun: { value: sunDir }, uFlash: { value: 0 }, uFlashDir: { value: flashDir }, uEnergy: { value: 0.5 } };

  // Three nested, lumpy, noise-eroded shells read as one churning mass.
  const shells = [[2.8, 0.7, 1.0, 3.1], [3.6, 0.85, 0.92, 11.7], [4.4, 0.9, 0.8, 23.9]].map(([r, lump, opacity, seed], i) => {
    const mesh = new THREE.Mesh(
      new THREE.SphereGeometry(r, 72, 54),
      new THREE.ShaderMaterial({
        transparent: true, depthWrite: false,
        uniforms: { ...shared, uLump: { value: lump }, uOpacity: { value: opacity }, uSeed: { value: seed } },
        vertexShader: /* glsl */`
          varying vec3 vObj; varying vec3 vNw; varying vec3 vWorld;
          uniform float uTime, uLump, uSeed;
          ${NOISE}
          void main() {
            vObj = normalize(position);
            float bulge = fbm(vObj * 1.5 + uSeed + vec3(0.0, uTime * 0.05, uTime * 0.03)) - 0.5;
            vec3 p = position + normal * bulge * uLump * 2.2;
            vNw = normalize(mat3(modelMatrix) * normal);
            vec4 w = modelMatrix * vec4(p, 1.0);
            vWorld = w.xyz;
            gl_Position = projectionMatrix * viewMatrix * w;
          }`,
        fragmentShader: /* glsl */`
          varying vec3 vObj; varying vec3 vNw; varying vec3 vWorld;
          uniform float uTime, uFlash, uOpacity, uSeed, uEnergy;
          uniform vec3 uSun, uFlashDir;
          ${NOISE}
          void main() {
            vec3 N = normalize(vNw);
            vec3 V = normalize(cameraPosition - vWorld);
            float d = fbm(vObj * 2.3 + uSeed + vec3(uTime * 0.035, uTime * 0.05, 0.0));
            float body = smoothstep(0.2, 0.5, d);
            float soft = smoothstep(0.0, 0.42, abs(dot(N, V)));     // no hard silhouette
            float top = 0.3 + 0.7 * max(dot(N, uSun), 0.0);
            vec3 col = mix(vec3(0.012, 0.014, 0.03), vec3(0.2, 0.21, 0.3), smoothstep(0.25, 0.8, d)) * top;
            // Restless inner light: stronger when the LAN is busy.
            float seethe = smoothstep(0.55, 0.8, fbm(vObj * 3.5 - uSeed + uTime * 0.25));
            col += vec3(0.16, 0.1, 0.34) * seethe * (0.3 + uEnergy);
            // A strike lights the whole cell, hardest on the side it left from.
            float side = pow(max(dot(vObj, uFlashDir), 0.0), 2.0);
            col += vec3(0.5, 0.58, 1.0) * uFlash * (0.3 + 1.7 * side) * (0.35 + d);
            gl_FragColor = vec4(col, body * soft * uOpacity);
          }`,
      }),
    );
    mesh.renderOrder = -3 + i;      // inner shell first; all before the shield
    root.add(mesh);
    return mesh;
  });

  // The shells are soft and write no depth, so glows passing behind the cell
  // would shine straight through it. An invisible depth-only heart hides them.
  const heart = new THREE.Mesh(new THREE.SphereGeometry(2.0, 24, 18), new THREE.MeshBasicMaterial({ colorWrite: false }));
  root.add(heart);

  const flashLight = new THREE.PointLight(0x8fa4ff, 0, 70);
  root.add(flashLight);

  const bolts = Array.from({ length: 12 }, () => new Bolt(root));
  let nextBolt = 0;
  const take = () => bolts[nextBolt = (nextBolt + 1) % bolts.length];
  const here = new THREE.Vector3();
  let flash = 0;

  return {
    root, radius: 3.9,
    // dir: unit vector toward the point on the shield where a hostile died.
    impact(dir, heavy) {
      root.getWorldPosition(here);
      const from = dir.clone().multiplyScalar(3.7);
      const to = dir.clone().multiplyScalar(SHIELD_RADIUS).sub(here);   // root bobs; the shield does not
      take().fire(from, to, heavy ? 0.17 : 0.09, heavy ? 1.5 : 1.0);
      // Forks peel off partway and die in the air.
      for (let k = heavy ? 3 : 1; k > 0; k--) {
        const f = 0.3 + Math.random() * 0.4;
        const mid = from.clone().lerp(to, f);
        const end = mid.clone().addScaledVector(dir, 1.5 + Math.random() * 2.5)
          .addScaledVector(new THREE.Vector3().randomDirection(), 2 + Math.random() * 2);
        take().fire(mid, end, heavy ? 0.07 : 0.045, 0.5);
      }
      flashDir.copy(dir);
      flash = Math.min(1.6, flash + (heavy ? 1.3 : 0.8));
    },
    update(t, dt, energy) {
      shared.uTime.value = t;
      shared.uEnergy.value = energy;
      flash *= Math.exp(-dt * 7);
      shared.uFlash.value = flash;
      flashLight.intensity = flash * 60;
      shells[0].rotation.y = t * 0.05; shells[1].rotation.y = -t * 0.035; shells[2].rotation.y = t * 0.022;
      for (const b of bolts) b.update(dt);
    },
  };
}

// ---------------------------------------------------------------------- swap
const BUILDERS = { station: buildStation, planet: buildPlanet, storm: buildStorm };

export async function buildHome(scene, kind, sunDir) {
  const group = new THREE.Group();
  scene.add(group);
  group.add(new THREE.PointLight(0x2de0d0, 14, 60));

  const built = new Map();        // kind -> promise of { root, radius, update, impact? }
  let current = null;
  let wanted = null;

  async function setHome(k) {
    if (!BUILDERS[k]) k = 'station';
    wanted = k;
    if (!built.has(k)) built.set(k, Promise.resolve(BUILDERS[k]({ sunDir })));
    const h = await built.get(k);
    if (wanted !== k) return;       // a later pick won while this one was loading
    if (!h.root.parent) group.add(h.root);
    for (const p of built.values()) p.then(o => { o.root.visible = o === h; });
    current = h;
  }
  await setHome(kind);

  return {
    group, setHome,
    get radius() { return current.radius; },
    impact(dir, heavy) { current.impact?.(dir, heavy); },
    update(t, dt, energy) {
      current.update(t, dt, energy);
      group.position.y = Math.sin(t * 0.6) * 0.4;
    },
  };
}
