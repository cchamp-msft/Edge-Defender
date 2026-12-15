// Dynamic actors: hostile scanner-bots (denied packets), couriers (accepted
// DNAT traffic), the core station, the gate, inner worker drones, and the
// shared explosion particle pool.
//
// Every actor tries to load a Meshy-generated GLB from /models/<name>.glb and
// falls back to a stylized procedural placeholder, so the scene works before
// (and without) the asset pipeline.

import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { SHIELD_RADIUS } from './shield.js';
import { ipBearing } from './net.js';

const loader = new GLTFLoader();
const modelCache = new Map();

// yawFix aligns the model's nose with local +Z (the axis lookAt points at the
// target), applied on an inner group so callers' lookAt never overwrites it.
// Values were calibrated visually per model (Meshy image-to-3D orients the
// mesh by the concept image, not by any travel axis).
async function loadModel(name, targetSize, yawFix = 0) {
  if (modelCache.has(name)) return modelCache.get(name);
  const promise = loader.loadAsync(`/models/${name}.glb`).then(g => {
    const obj = g.scene;
    const box = new THREE.Box3().setFromObject(obj);
    const size = box.getSize(new THREE.Vector3()).length() || 1;
    obj.scale.setScalar(targetSize / size);
    const center = box.getCenter(new THREE.Vector3()).multiplyScalar(obj.scale.x);
    obj.position.sub(center);
    const yawed = new THREE.Group();
    yawed.rotation.y = yawFix;
    yawed.add(obj);
    const wrapper = new THREE.Group();
    wrapper.add(yawed);
    return wrapper;
  }).catch(() => null);
  modelCache.set(name, promise);
  return promise;
}

// Fading ribbon trail (additive, so fade-to-black = fade-out).
export class Trail {
  constructor(scene, color, n = 22, width = 1) {
    this.n = n;
    this.pts = null;
    const pos = new Float32Array(n * 3);
    const col = new Float32Array(n * 3);
    const c = new THREE.Color(color);
    for (let i = 0; i < n; i++) {
      const f = (1 - i / n) ** 1.6;
      col.set([c.r * f, c.g * f, c.b * f], i * 3);
    }
    this.geo = new THREE.BufferGeometry();
    this.geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    this.geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
    this.line = new THREE.Line(this.geo, new THREE.LineBasicMaterial({
      vertexColors: true, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, linewidth: width,
    }));
    this.line.frustumCulled = false;
    scene.add(this.line);
  }
  push(p) {
    const arr = this.geo.attributes.position.array;
    if (!this.pts) { for (let i = 0; i < this.n; i++) arr.set([p.x, p.y, p.z], i * 3); this.pts = true; }
    else { arr.copyWithin(3, 0, (this.n - 1) * 3); arr.set([p.x, p.y, p.z], 0); }
    this.geo.attributes.position.needsUpdate = true;
  }
  dispose(scene) { scene.remove(this.line); this.geo.dispose(); }
}

// Shared soft radial glow (wisp heads, worker halos).
let glowTex = null;
export function glowTexture() {
  if (glowTex) return glowTex;
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d');
  const grad = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  grad.addColorStop(0, 'rgba(255,255,255,1)');
  grad.addColorStop(0.35, 'rgba(255,255,255,0.5)');
  grad.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, 64, 64);
  glowTex = new THREE.CanvasTexture(c);
  return glowTex;
}

function bearingToVec(azimuth, elevation, radius) {
  return new THREE.Vector3(
    Math.cos(elevation) * Math.cos(azimuth) * radius,
    Math.sin(elevation) * radius,
    Math.cos(elevation) * Math.sin(azimuth) * radius,
  );
}

// ------------------------------------------------------------- explosion pool
class Bursts {
  constructor(scene, max = 2600) {
    this.max = max;
    this.pos = new Float32Array(max * 3);
    this.vel = new Float32Array(max * 3);
    this.life = new Float32Array(max);      // remaining seconds; 0 = dead
    this.col = new Float32Array(max * 3);
    this.head = 0;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(this.pos, 3));
    geo.setAttribute('color', new THREE.BufferAttribute(this.col, 3));
    this.geo = geo;
    this.points = new THREE.Points(geo, new THREE.PointsMaterial({
      size: 0.45, vertexColors: true, transparent: true, opacity: 0.95,
      blending: THREE.AdditiveBlending, depthWrite: false,
    }));
    scene.add(this.points);
  }
  spawn(at, color, n = 40, speed = 8) {
    const c = new THREE.Color(color);
    for (let k = 0; k < n; k++) {
      const i = this.head = (this.head + 1) % this.max;
      const d = new THREE.Vector3().randomDirection().multiplyScalar(speed * (0.3 + Math.random()));
      this.pos.set([at.x, at.y, at.z], i * 3);
      this.vel.set([d.x, d.y, d.z], i * 3);
      this.col.set([c.r, c.g, c.b], i * 3);
      this.life[i] = 0.7 + Math.random() * 0.6;
    }
  }
  update(dt) {
    for (let i = 0; i < this.max; i++) {
      if (this.life[i] <= 0) continue;
      this.life[i] -= dt;
      const j = i * 3;
      this.pos[j] += this.vel[j] * dt;
      this.pos[j + 1] += this.vel[j + 1] * dt;
      this.pos[j + 2] += this.vel[j + 2] * dt;
      this.vel[j] *= 0.96; this.vel[j + 1] *= 0.96; this.vel[j + 2] *= 0.96;
      if (this.life[i] <= 0) this.pos.set([0, -9999, 0], j);
    }
    this.geo.attributes.position.needsUpdate = true;
    this.geo.attributes.color.needsUpdate = true;
  }
}

// ------------------------------------------------------------------ placeholders
function placeholderHostile(scale = 1) {
  const g = new THREE.Group();
  const body = new THREE.Mesh(
    new THREE.OctahedronGeometry(0.8 * scale, 0),
    new THREE.MeshStandardMaterial({ color: 0x36080c, roughness: 0.6, metalness: 0.6, emissive: 0xff2233, emissiveIntensity: 0.7 }),
  );
  body.scale.z = 1.6;
  const eye = new THREE.Mesh(
    new THREE.SphereGeometry(0.22 * scale, 12, 12),
    new THREE.MeshBasicMaterial({ color: 0xff4455 }),
  );
  eye.position.z = 1.1 * scale;
  g.add(body, eye);
  return g;
}

function placeholderCourier() {
  const g = new THREE.Group();
  const body = new THREE.Mesh(
    new THREE.ConeGeometry(0.5, 1.8, 6),
    new THREE.MeshStandardMaterial({ color: 0xd8e8ee, roughness: 0.3, metalness: 0.7, emissive: 0x1de0d0, emissiveIntensity: 0.5 }),
  );
  body.rotation.x = Math.PI / 2;
  g.add(body);
  return g;
}

// ------------------------------------------------------------------- hostiles
export class Hostiles {
  constructor(scene, shield, bursts, onKill) {
    this.scene = scene; this.shield = shield; this.bursts = bursts; this.onKill = onKill;
    this.active = [];
    this.offenders = new Map(); // src ip -> hit count this session
    this.model = null; this.heavyModel = null;
    loadModel('attacker', 3.6, 0).then(m => { this.model = m; });
    loadModel('attacker-heavy', 6.5, 1.4).then(m => { this.heavyModel = m; });
  }

  spawn(ev) {
    if (this.active.length > 110) return;
    const src = ev.src ?? '?';
    const seen = (this.offenders.get(src) ?? 0) + 1;
    this.offenders.set(src, seen);
    const heavy = seen >= 8;
    const { azimuth, elevation } = ipBearing(src);
    const jitterA = azimuth + (Math.random() - 0.5) * 0.12;
    const jitterE = elevation * 0.6 + (Math.random() - 0.5) * 0.1;
    const start = bearingToVec(jitterA, jitterE, 78 + Math.random() * 18);

    const proto = ev.proto ?? 'TCP';
    const speed = proto === 'ICMP' ? 9 : proto === 'UDP' ? 13 : 17;

    let mesh;
    const source = heavy ? this.heavyModel : this.model;
    if (source) mesh = source.clone(true);
    else mesh = placeholderHostile(heavy ? 2 : 1);
    if (proto === 'ICMP') mesh.traverse(o => { if (o.material) { o.material = o.material.clone(); o.material.transparent = true; o.material.opacity = 0.55; } });
    mesh.position.copy(start);
    this.scene.add(mesh);

    // Small red engine glow sprite.
    const glow = new THREE.PointLight(0xff2233, heavy ? 3 : 1.2, 10);
    mesh.add(glow);

    this.active.push({
      mesh, ev, speed: speed * (heavy ? 0.6 : 1), heavy,
      wobPh: Math.random() * Math.PI * 2,
      wobAmp: proto === 'UDP' ? 2.2 : 0.7,
      spin: (Math.random() - 0.5) * 2,
      trail: new Trail(this.scene, heavy ? 0xff6633 : 0xff2438),
    });
  }

  update(t, dt, now) {
    const tmp = new THREE.Vector3();
    for (let i = this.active.length - 1; i >= 0; i--) {
      const a = this.active[i];
      const p = a.mesh.position;
      const dist = p.length();
      const dir = tmp.copy(p).normalize();
      // Advance toward the shield with a perpendicular wobble.
      const step = a.speed * dt * (0.6 + 0.4 * Math.min(1, dist / 40));
      p.addScaledVector(dir, -step);
      const side = new THREE.Vector3(-dir.z, 0, dir.x);
      p.addScaledVector(side, Math.sin(t * 3 + a.wobPh) * a.wobAmp * dt);
      a.mesh.lookAt(0, 0, 0);
      // Gentle banking oscillation (lookAt resets orientation every frame, so
      // this is an absolute roll angle, not an increment).
      a.mesh.rotateZ(Math.sin(t * 0.8 + a.wobPh) * 0.3 * a.spin);
      a.trail.push(p);

      if (dist <= SHIELD_RADIUS + 0.6) {
        this.shield.addImpact(dir, now, 0);
        this.bursts.spawn(p, a.heavy ? 0xff7040 : 0xff3348, a.heavy ? 110 : 45, a.heavy ? 12 : 8);
        this.scene.remove(a.mesh);
        a.trail.dispose(this.scene);
        this.active.splice(i, 1);
        this.onKill(a.ev, a.heavy);
      }
    }
  }
}

// ------------------------------------------------------------------- couriers
export class Couriers {
  constructor(scene, shield, bursts, gateGroup) {
    this.scene = scene; this.shield = shield; this.bursts = bursts;
    this.active = [];
    this.gateAz = Math.PI * 0.22;              // fixed gate bearing
    this.gatePos = bearingToVec(this.gateAz, 0.06, SHIELD_RADIUS + 5.5);
    this.model = null;
    loadModel('courier', 1.8, 1.05).then(m => { this.model = m; });
    this.gateGroup = gateGroup;
    if (gateGroup) {
      gateGroup.position.copy(this.gatePos);
      gateGroup.lookAt(0, 0, 0);
    }
  }

  spawn(ev) {
    if (this.active.length > 40) return;
    const start = bearingToVec(this.gateAz + (Math.random() - 0.5) * 0.2, 0.06 + (Math.random() - 0.5) * 0.1, 95);
    const mesh = this.model ? this.model.clone(true) : placeholderCourier();
    mesh.position.copy(start);
    this.scene.add(mesh);
    const glow = new THREE.PointLight(0x2de0d0, 1.4, 8);
    mesh.add(glow);
    // Path: start -> gate -> core, as a quadratic-ish two-phase move.
    this.active.push({ mesh, ev, phase: 0, t: 0, trail: new Trail(this.scene, 0x1fd8c8) });
  }

  update(t, dt, now) {
    for (let i = this.active.length - 1; i >= 0; i--) {
      const c = this.active[i];
      const p = c.mesh.position;
      const target = c.phase === 0 ? this.gatePos : new THREE.Vector3(0, 0, 0);
      const speed = c.phase === 0 ? 26 : 14;
      const d = target.clone().sub(p);
      const dist = d.length();
      p.addScaledVector(d.normalize(), Math.min(dist, speed * dt));
      c.mesh.lookAt(target);
      c.trail.push(p);
      if (c.phase === 0 && dist < 1.2) {
        c.phase = 1;
        this.shield.addImpact(p.clone().normalize(), now, 1);   // golden admission ripple
      }
      if (c.phase === 1 && p.length() < 3.2) {
        this.bursts.spawn(p, 0x2de0d0, 30, 5);
        this.scene.remove(c.mesh);
        c.trail.dispose(this.scene);
        this.active.splice(i, 1);
      }
    }
  }
}

// ----------------------------------------------------------------- core + gate
export async function buildCore(scene) {
  const group = new THREE.Group();
  scene.add(group);

  group.add(new THREE.PointLight(0x2de0d0, 14, 60));

  let orb = null;
  let station = await loadModel('core', 16);
  if (station) {
    // The Meshy station includes its own energy orb — no procedural one needed.
    group.add(station);
  } else {
    orb = new THREE.Mesh(
      new THREE.SphereGeometry(3.4, 48, 48),
      new THREE.MeshStandardMaterial({ color: 0x0b3a3d, emissive: 0x18d8cc, emissiveIntensity: 0.9, roughness: 0.25, metalness: 0.2 }),
    );
    group.add(orb);
    // Placeholder armature: two tilted rings.
    const ringMat = new THREE.MeshStandardMaterial({ color: 0x232a33, roughness: 0.4, metalness: 0.9, emissive: 0x0c4a50, emissiveIntensity: 0.6 });
    const r1 = new THREE.Mesh(new THREE.TorusGeometry(5.4, 0.35, 12, 64), ringMat);
    const r2 = new THREE.Mesh(new THREE.TorusGeometry(6.6, 0.25, 12, 64), ringMat);
    r1.rotation.x = Math.PI / 2.4;
    r2.rotation.x = -Math.PI / 3; r2.rotation.y = Math.PI / 4;
    station = new THREE.Group();
    station.add(r1, r2);
    group.add(station);
  }

  return {
    group,
    update(t) {
      if (orb) {
        orb.material.emissiveIntensity = 1.3 + Math.sin(t * 1.7) * 0.35;
        orb.scale.setScalar(1 + Math.sin(t * 1.7) * 0.02);
      }
      station.rotation.y = t * 0.1;
      group.position.y = Math.sin(t * 0.6) * 0.4;
    },
  };
}

export async function buildGate(scene) {
  const group = new THREE.Group();
  scene.add(group);
  const model = await loadModel('gate', 7);
  // The flat spinning hexagon only backs up the fallback ring — the Meshy
  // gate carries its own window, but that swirl is painted (static), so a
  // shader disc inside the aperture provides the actual motion.
  let membrane = null;
  let swirl = null;
  if (model) {
    // Align the portal window with the membrane/beam axis. Derived by
    // area-weighting the mesh's largest triangle normals (the flat window
    // surface) and rotating that normal onto +Z — the eyeballed yaws it
    // replaces were chasing projection artifacts.
    model.rotation.set(0.084, 0.016, 0);
    group.add(model);
    const swirlMat = new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
      uniforms: { uTime: { value: 0 } },
      vertexShader: /* glsl */`
        varying vec2 vUv;
        void main() { vUv = uv * 2.0 - 1.0; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
      fragmentShader: /* glsl */`
        varying vec2 vUv; uniform float uTime;
        void main() {
          float r = length(vUv);
          float a = atan(vUv.y, vUv.x);
          float spiral = 0.5 + 0.5 * sin(a * 4.0 + r * 11.0 - uTime * 2.2);
          float swirl2 = 0.5 + 0.5 * sin(a * -3.0 + r * 7.0 - uTime * 1.4);
          float fade = smoothstep(1.0, 0.55, r);           // soft edge inside the frame
          float core = smoothstep(0.55, 0.0, r) * 0.5;     // brighter heart
          vec3 col = vec3(0.15, 0.55, 0.9) * (spiral * 0.5 + swirl2 * 0.35 + core);
          gl_FragColor = vec4(col, (spiral * 0.35 + swirl2 * 0.25 + core) * fade);
        }`,
    });
    // One disc proud of each face of the painted window (which sits near z=0),
    // so the vortex is alive from outside and from the courier approach alike.
    swirl = new THREE.Mesh(new THREE.CircleGeometry(1.85, 48), swirlMat);
    swirl.position.z = -0.4;
    const swirlBack = swirl.clone();
    swirlBack.position.z = 0.4;
    group.add(swirl, swirlBack);
  } else {
    const mat = new THREE.MeshStandardMaterial({ color: 0x1c232c, roughness: 0.4, metalness: 0.9, emissive: 0x2266aa, emissiveIntensity: 0.8 });
    const hex = new THREE.Mesh(new THREE.TorusGeometry(2.6, 0.3, 8, 6), mat);
    group.add(hex);
    membrane = new THREE.Mesh(
      new THREE.CircleGeometry(2.2, 6),
      new THREE.MeshBasicMaterial({ color: 0x2288cc, transparent: true, opacity: 0.35, side: THREE.DoubleSide, blending: THREE.AdditiveBlending }),
    );
    group.add(membrane);
  }
  // Docking funnel: tethers the gate visually to the shield surface so it
  // reads as the shield's checkpoint, not a stray object. The Couriers
  // manager lookAt()s this group at the origin, so local +Z points at the
  // shield. A shader cone (fresnel rim + flow stripes running toward the
  // shield) stays readable from every angle — the old flat-opacity cylinder
  // washed out side-on and vanished from across the sphere.
  const beamMat = new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
    uniforms: { uTime: { value: 0 } },
    vertexShader: /* glsl */`
      varying vec2 vUv; varying vec3 vNormal; varying vec3 vWorld;
      void main() {
        vUv = uv;
        vNormal = normalize(normalMatrix * normal);
        vec4 w = modelMatrix * vec4(position, 1.0);
        vWorld = w.xyz;
        gl_Position = projectionMatrix * viewMatrix * w;
      }`,
    fragmentShader: /* glsl */`
      varying vec2 vUv; varying vec3 vNormal; varying vec3 vWorld;
      uniform float uTime;
      void main() {
        vec3 view = normalize(cameraPosition - vWorld);
        float grazing = 1.0 - abs(dot(view, normalize(vNormal)));
        float rim = pow(grazing, 1.6);                       // bright silhouette edge-on
        // Energy flowing gate -> shield (uv.y runs along the cone length).
        float flow = 0.5 + 0.5 * sin(vUv.y * 26.0 + vUv.x * 6.2831 - uTime * 5.0);
        float ends = smoothstep(0.0, 0.12, vUv.y) * smoothstep(1.0, 0.8, vUv.y);
        vec3 col = mix(vec3(0.1, 0.65, 0.85), vec3(0.35, 0.9, 0.9), vUv.y);
        float a = (0.10 + rim * 0.5 + flow * 0.16) * ends;
        gl_FragColor = vec4(col * (0.5 + rim + flow * 0.4), a);
      }`,
  });
  const beam = new THREE.Mesh(new THREE.CylinderGeometry(0.45, 1.5, 5.5, 24, 16, true), beamMat);
  beam.rotation.x = Math.PI / 2;
  beam.position.z = 2.75;
  group.add(beam);
  group.add(new THREE.PointLight(0x2288cc, 6, 18));
  return {
    group,
    // Animate the aperture swirl (or the fallback membrane) — never the whole
    // group, which tilted the spire.
    update(t) {
      beamMat.uniforms.uTime.value = t;
      if (swirl) swirl.material.uniforms.uTime.value = t;
      if (membrane) {
        membrane.material.opacity = 0.25 + Math.sin(t * 2.2) * 0.12;
        membrane.rotation.z = t * 0.3;
      }
    },
  };
}

// ------------------------------------------------------------- worker drones
// One orb per top-10 LAN talker (topLan from the stats loop). Each host gets
// a stable identity color hashed from its IP, a defined sphere body, and an
// additive halo — size still tracks log traffic volume.
function ipColor(ip) {
  let h = 0;
  for (const c of String(ip)) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return new THREE.Color().setHSL((h % 360) / 360, 0.75, 0.62);
}

export class Workers {
  constructor(scene) {
    this.scene = scene;
    this.geo = new THREE.SphereGeometry(0.34, 18, 18);
    this.mat = new THREE.MeshBasicMaterial({ color: 0xffffff });   // tinted per instance
    this.mesh = new THREE.InstancedMesh(this.geo, this.mat, 10);
    this.mesh.count = 0;
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    scene.add(this.mesh);
    this.halos = [];
    this.slots = [];
    this.m4 = new THREE.Matrix4();
  }
  setTalkers(list) {
    this.slots = list.slice(0, 10).map((row, i) => ({
      r: 6 + i * 0.6,
      sp: 0.5 + (i % 3) * 0.2,
      ph: (i / 10) * Math.PI * 2,
      y: (i % 2 ? 1 : -1) * (0.7 + i * 0.18),
      scale: 0.7 + Math.min(1.6, Math.log10(1 + row.n) * 0.45),
      color: ipColor(row.key),
    }));
    this.mesh.count = this.slots.length;
    // Body tint + matching halo sprite per host.
    while (this.halos.length < this.slots.length) {
      const s = new THREE.Sprite(new THREE.SpriteMaterial({
        map: glowTexture(), transparent: true, opacity: 0.55,
        blending: THREE.AdditiveBlending, depthWrite: false,
      }));
      this.scene.add(s);
      this.halos.push(s);
    }
    for (let i = 0; i < this.halos.length; i++) {
      const alive = i < this.slots.length;
      this.halos[i].visible = alive;
      if (alive) {
        this.mesh.setColorAt(i, this.slots[i].color);
        this.halos[i].material.color.copy(this.slots[i].color);
      }
    }
    if (this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;
  }
  update(t) {
    for (let i = 0; i < this.slots.length; i++) {
      const s = this.slots[i];
      const a = s.ph + t * s.sp;
      const x = Math.cos(a) * s.r, y = s.y + Math.sin(t + s.ph) * 0.4, z = Math.sin(a) * s.r;
      this.m4.makeScale(s.scale, s.scale, s.scale);
      this.m4.setPosition(x, y, z);
      this.mesh.setMatrixAt(i, this.m4);
      const halo = this.halos[i];
      halo.position.set(x, y, z);
      halo.scale.setScalar(s.scale * 2.4);
      halo.material.opacity = 0.45 + 0.2 * Math.sin(t * 1.6 + s.ph);
    }
    if (this.slots.length) this.mesh.instanceMatrix.needsUpdate = true;
  }
}

export { Bursts };
