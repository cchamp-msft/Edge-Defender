// The Edge itself: a spherical energy shield with a hex-cell surface,
// fresnel rim, and expanding impact ripples where denied packets die.

import * as THREE from 'three';

export const SHIELD_RADIUS = 13;
const MAX_IMPACTS = 24;

export function buildShield(scene) {
  const impacts = [];           // { dir: Vector3, t0: seconds, hue: 0 red | 1 gold }
  const uImpacts = new Float32Array(MAX_IMPACTS * 4);
  const uHues = new Float32Array(MAX_IMPACTS);

  const mat = new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, side: THREE.DoubleSide,
    blending: THREE.AdditiveBlending,
    uniforms: {
      uTime: { value: 0 },
      uImpacts: { value: uImpacts },
      uHues: { value: uHues },
      uEnergy: { value: 0.5 },
    },
    vertexShader: /* glsl */`
      varying vec3 vNormal; varying vec3 vPos; varying vec3 vWorld;
      void main() {
        vNormal = normalize(normalMatrix * normal);
        vPos = normalize(position);
        vec4 w = modelMatrix * vec4(position, 1.0);
        vWorld = w.xyz;
        gl_Position = projectionMatrix * viewMatrix * w;
      }`,
    fragmentShader: /* glsl */`
      #define MAX_IMPACTS ${MAX_IMPACTS}
      varying vec3 vNormal; varying vec3 vPos; varying vec3 vWorld;
      uniform float uTime; uniform float uEnergy;
      uniform vec4 uImpacts[MAX_IMPACTS]; uniform float uHues[MAX_IMPACTS];

      // hex grid over lat/long space
      vec4 hexCell(vec2 uv) {
        vec2 s = vec2(1.0, 1.7320508);
        vec4 h = vec4(uv, uv - vec2(0.5, 1.0));
        vec4 i = floor(vec4(h.xy / s, h.zw / s) + 0.5);
        vec4 f = vec4(h.xy - i.xy * s, h.zw - i.zw * s - vec2(0.5, 1.0) * 0.0);
        return dot(f.xy, f.xy) < dot(f.zw, f.zw) ? vec4(f.xy, i.xy) : vec4(f.zw, i.zw + 0.5);
      }
      float hexEdge(vec2 uv) {
        vec4 c = hexCell(uv);
        vec2 p = abs(c.xy);
        float d = max(dot(p, normalize(vec2(1.0, 1.7320508))), p.x);
        return smoothstep(0.42, 0.5, d);
      }
      void main() {
        vec3 view = normalize(cameraPosition - vWorld);
        float fres = pow(1.0 - abs(dot(view, normalize(vNormal))), 2.5);
        float lat = asin(clamp(vPos.y, -1.0, 1.0));
        float lon = atan(vPos.z, vPos.x);
        vec2 uv = vec2(lon * 6.0, lat * 6.0);
        float grid = hexEdge(uv) * 0.5;
        float shimmer = 0.5 + 0.5 * sin(uTime * 0.8 + lat * 8.0);

        vec3 teal = vec3(0.12, 0.85, 0.8);
        vec3 col = teal * (fres * (0.55 + 0.25 * shimmer) + grid * fres * 0.6);
        float alpha = fres * (0.16 + uEnergy * 0.14) + grid * fres * 0.22;

        for (int i = 0; i < MAX_IMPACTS; i++) {
          float t = uImpacts[i].w;
          if (t <= 0.0) continue;
          float age = uTime - t;
          if (age > 1.4 || age < 0.0) continue;
          float ang = acos(clamp(dot(vPos, normalize(uImpacts[i].xyz)), -1.0, 1.0));
          float radius = age * 1.7;
          float ring = exp(-pow((ang - radius) * 9.0, 2.0));
          float flash = exp(-ang * 6.0) * exp(-age * 5.0);
          float fade = 1.0 - age / 1.4;
          vec3 impactCol = mix(vec3(1.0, 0.25, 0.3), vec3(1.0, 0.75, 0.2), uHues[i]);
          col += impactCol * (ring * 1.6 + flash * 2.5) * fade;
          alpha += (ring * 0.8 + flash * 0.9) * fade;
        }
        gl_FragColor = vec4(col, clamp(alpha, 0.0, 1.0));
      }`,
  });

  const mesh = new THREE.Mesh(new THREE.SphereGeometry(SHIELD_RADIUS, 96, 96), mat);
  scene.add(mesh);

  return {
    mesh,
    // dir: world-space unit vector of the impact point; hue 0 = hostile red, 1 = gold
    addImpact(dir, now, hue = 0) {
      impacts.push({ dir: dir.clone().normalize(), t0: now, hue });
      if (impacts.length > MAX_IMPACTS) impacts.shift();
    },
    setEnergy(e) { mat.uniforms.uEnergy.value = e; },
    update(t) {
      mat.uniforms.uTime.value = t;
      uImpacts.fill(0);
      uHues.fill(0);
      for (let i = 0; i < impacts.length; i++) {
        const im = impacts[i];
        uImpacts.set([im.dir.x, im.dir.y, im.dir.z, im.t0], i * 4);
        uHues[i] = im.hue;
      }
    },
  };
}
