// Static space scenery: nebula-tinted starfield, distant planets, asteroid
// belt, faint orbital guide rings — the backdrop everything plays against.

import * as THREE from 'three';

export function buildWorld(scene) {
  // Starfield: two layers of points on a huge sphere.
  for (const [count, size, spread] of [[3500, 0.9, 900], [900, 1.8, 700]]) {
    const pos = new Float32Array(count * 3);
    const col = new Float32Array(count * 3);
    const c = new THREE.Color();
    for (let i = 0; i < count; i++) {
      const v = new THREE.Vector3().randomDirection().multiplyScalar(spread * (0.7 + Math.random() * 0.3));
      pos.set([v.x, v.y, v.z], i * 3);
      c.setHSL(0.5 + Math.random() * 0.15, Math.random() * 0.5, 0.55 + Math.random() * 0.4);
      col.set([c.r, c.g, c.b], i * 3);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    scene.add(new THREE.Points(g, new THREE.PointsMaterial({ size, vertexColors: true, sizeAttenuation: true, transparent: true, opacity: 0.85, depthWrite: false })));
  }

  // Nebula: big inward-facing sphere with soft procedural fog shader.
  const nebulaMat = new THREE.ShaderMaterial({
    side: THREE.BackSide, depthWrite: false, transparent: true,
    uniforms: { uTime: { value: 0 } },
    vertexShader: /* glsl */`
      varying vec3 vDir;
      void main() { vDir = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
    fragmentShader: /* glsl */`
      varying vec3 vDir; uniform float uTime;
      float hash(vec3 p) { return fract(sin(dot(p, vec3(127.1, 311.7, 74.7))) * 43758.5453); }
      float noise(vec3 p) {
        vec3 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
        return mix(mix(mix(hash(i), hash(i + vec3(1,0,0)), f.x), mix(hash(i + vec3(0,1,0)), hash(i + vec3(1,1,0)), f.x), f.y),
                   mix(mix(hash(i + vec3(0,0,1)), hash(i + vec3(1,0,1)), f.x), mix(hash(i + vec3(0,1,1)), hash(i + vec3(1,1,1)), f.x), f.y), f.z);
      }
      float fbm(vec3 p) { float a = 0.5, s = 0.0; for (int i = 0; i < 5; i++) { s += a * noise(p); p *= 2.1; a *= 0.5; } return s; }
      void main() {
        vec3 d = vDir;
        float n = fbm(d * 3.0 + vec3(uTime * 0.004, 0.0, uTime * 0.002));
        float m = fbm(d * 6.0 - vec3(0.0, uTime * 0.003, 0.0));
        vec3 deep = vec3(0.006, 0.02, 0.05);
        vec3 teal = vec3(0.03, 0.22, 0.26) * smoothstep(0.45, 0.85, n);
        vec3 violet = vec3(0.13, 0.05, 0.22) * smoothstep(0.5, 0.9, m);
        vec3 col = deep + teal * 0.8 + violet * 0.6;
        gl_FragColor = vec4(col, 1.0);
      }`,
  });
  const nebula = new THREE.Mesh(new THREE.SphereGeometry(950, 32, 32), nebulaMat);
  scene.add(nebula);

  // Distant planets.
  const planet = (r, pos, colA, colB, emissive = 0) => {
    const m = new THREE.Mesh(
      new THREE.SphereGeometry(r, 48, 48),
      new THREE.MeshStandardMaterial({ color: colA, emissive: colB, emissiveIntensity: emissive, roughness: 0.9, metalness: 0.1 }),
    );
    m.position.copy(pos);
    scene.add(m);
    return m;
  };
  planet(38, new THREE.Vector3(-260, 60, -340), 0x3a4a58, 0x0a2a33, 0.25);
  planet(16, new THREE.Vector3(230, -40, -290), 0x27515c, 0x0e3d46, 0.35);
  const moon = planet(7, new THREE.Vector3(180, 90, -220), 0x6a6f78, 0x101318, 0.1);

  // Asteroid belt: instanced rocks in a wide ring, slowly drifting.
  const rockGeo = new THREE.IcosahedronGeometry(1, 0);
  const rockMat = new THREE.MeshStandardMaterial({ color: 0x4b4f58, roughness: 1, metalness: 0.2, emissive: 0x0a1418, emissiveIntensity: 0.4 });
  const N_ROCKS = 260;
  const rocks = new THREE.InstancedMesh(rockGeo, rockMat, N_ROCKS);
  const rockData = [];
  const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), s = new THREE.Vector3();
  for (let i = 0; i < N_ROCKS; i++) {
    const a = Math.random() * Math.PI * 2;
    const r = 130 + Math.random() * 60;
    rockData.push({ a, r, y: (Math.random() - 0.5) * 24, sp: 0.008 + Math.random() * 0.015, rot: new THREE.Euler(Math.random() * 3, Math.random() * 3, 0), scale: 0.5 + Math.random() * 2.2 });
  }
  rocks.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  rocks.frustumCulled = false;   // instances orbit far from the base geometry's bound
  scene.add(rocks);

  // Orbital guide rings (thin, like the inspiration HUD rings).
  const ringMat = new THREE.LineBasicMaterial({ color: 0x35e0d2, transparent: true, opacity: 0.10 });
  for (const r of [24, 42, 66, 95]) {
    const pts = [];
    for (let i = 0; i <= 128; i++) {
      const a = (i / 128) * Math.PI * 2;
      pts.push(new THREE.Vector3(Math.cos(a) * r, 0, Math.sin(a) * r));
    }
    scene.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), ringMat));
  }

  // Lighting.
  scene.add(new THREE.AmbientLight(0x223540, 1.4));
  const key = new THREE.DirectionalLight(0x9fd8e8, 1.6);
  key.position.set(60, 90, 40);
  scene.add(key);
  const rim = new THREE.DirectionalLight(0x3b2a66, 1.0);
  rim.position.set(-80, -30, -60);
  scene.add(rim);

  return {
    update(t, dt) {
      nebulaMat.uniforms.uTime.value = t;
      moon.position.x = 180 + Math.sin(t * 0.02) * 14;
      for (let i = 0; i < N_ROCKS; i++) {
        const d = rockData[i];
        d.a += d.sp * dt;
        d.rot.x += dt * 0.1; d.rot.y += dt * 0.07;
        q.setFromEuler(d.rot);
        s.setScalar(d.scale);
        m4.compose(new THREE.Vector3(Math.cos(d.a) * d.r, d.y, Math.sin(d.a) * d.r), q, s);
        rocks.setMatrixAt(i, m4);
      }
      rocks.instanceMatrix.needsUpdate = true;
    },
  };
}
