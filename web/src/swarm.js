// Outbound wisps — strings of light escaping the shield. The UDM only logs
// LAN traffic aimed at the gateway itself (LAN_LOCAL): DNS/TCP unicast there
// is the honest precursor of a real outbound connection, so those events
// escape to the outer dark; multicast/broadcast housekeeping (mDNS, DHCP,
// discovery, IGMP) curls and dies at the surface — in reality it never
// leaves the LAN either. Wander mirrors the incoming hostiles: UDP wisps
// drift and coil, TCP wisps run straighter.

import * as THREE from 'three';
import { SHIELD_RADIUS } from './shield.js';
import { ipBearing } from './net.js';
import { Trail, glowTexture } from './actors.js';

const MAX_ESCAPES = 60;
const MAX_CHATTER = 70;
const ESCAPE_RADIUS = 78;          // wisps dissolve out here

// Multicast / broadcast / LAN-housekeeping ports: chatter, not egress intent.
const NOISE_PORTS = new Set([5353, 67, 68, 10001, 2021, 1900, 137, 138]);
function isLocalNoise(ev) {
  const d = ev.dst ?? '';
  if (d.startsWith('255.') || d.endsWith('.255')) return true;         // broadcast
  if (/^2(2[4-9]|3[0-9])\./.test(d)) return true;                      // multicast 224-239
  if (!ev.proto || !/^(TCP|UDP)$/.test(ev.proto)) return true;         // IGMP & friends
  return NOISE_PORTS.has(ev.dpt);
}

function bearingToVec(azimuth, elevation, radius) {
  return new THREE.Vector3(
    Math.cos(elevation) * Math.cos(azimuth) * radius,
    Math.sin(elevation) * radius,
    Math.cos(elevation) * Math.sin(azimuth) * radius,
  );
}

export function buildSwarm(scene) {
  const active = [];
  let energy = 0.5;               // 0..1 decays; still drives shield brightness
  let nEscapes = 0;

  const q = new THREE.Quaternion();

  function spawnEscape(ev) {
    if (nEscapes >= MAX_ESCAPES) return;
    nEscapes += 1;
    const { azimuth, elevation } = ipBearing(ev.src ?? '0.0.0.0');
    const az = azimuth + (Math.random() - 0.5) * 0.25;
    const el = elevation * 0.55 + (Math.random() - 0.5) * 0.2;
    const pos = bearingToVec(az, el, SHIELD_RADIUS + 0.6);
    const dir = pos.clone().normalize();
    const tcp = ev.proto === 'TCP';
    const dns = ev.dpt === 53;
    // DNS pale ice-blue, TCP sky, other UDP the HUD's LAN violet-blue.
    const color = dns ? 0xbfe8ff : tcp ? 0x53b8ff : 0x7ea6ff;
    const vel = dir.clone().multiplyScalar(tcp ? 13 : 9)
      .addScaledVector(new THREE.Vector3(-dir.z, (Math.random() - 0.5) * 0.8, dir.x), (Math.random() - 0.5) * 5);
    const head = new THREE.Sprite(new THREE.SpriteMaterial({
      map: glowTexture(), color, transparent: true, opacity: 0.9,
      blending: THREE.AdditiveBlending, depthWrite: false,
    }));
    head.scale.setScalar(dns ? 1.0 : 0.75);
    head.position.copy(pos);
    scene.add(head);
    active.push({
      kind: 'escape', pos, vel, head,
      curlAxis: new THREE.Vector3().randomDirection(),
      curlRate: (tcp ? 0.45 : 1.5) * (0.6 + Math.random() * 0.8),   // UDP coils, TCP runs
      trail: new Trail(scene, color, 30),
    });
  }

  function spawnChatter(ev) {
    if (active.length - nEscapes >= MAX_CHATTER) return;
    const { azimuth, elevation } = ipBearing(ev.src ?? '0.0.0.0');
    const az = azimuth + (Math.random() - 0.5) * 0.4;
    const el = elevation * 0.55 + (Math.random() - 0.5) * 0.3;
    const pos = bearingToVec(az, el, SHIELD_RADIUS + 0.5);
    const dir = pos.clone().normalize();
    const tangent = new THREE.Vector3().crossVectors(dir, new THREE.Vector3().randomDirection()).normalize();
    const vel = tangent.multiplyScalar(2.5 + Math.random() * 2.5).addScaledVector(dir, 0.8);
    active.push({
      kind: 'chatter', pos, vel,
      life: 1.1 + Math.random() * 0.7,
      curlAxis: dir,                        // spiral hugging the surface
      curlRate: 2.5 + Math.random() * 2.5,
      trail: new Trail(scene, 0x3a6fae, 14),
    });
  }

  function kill(i) {
    const w = active[i];
    w.trail.dispose(scene);
    if (w.head) { scene.remove(w.head); w.head.material.dispose(); }
    if (w.kind === 'escape') nEscapes -= 1;
    active.splice(i, 1);
  }

  return {
    // One wisp per LAN_LOCAL event, routed by what the packet really was.
    spawn(ev) {
      if (isLocalNoise(ev)) { spawnChatter(ev); energy = Math.min(1, energy + 0.006); }
      else { spawnEscape(ev); energy = Math.min(1, energy + 0.03); }
    },
    bump(amount = 0.02) { energy = Math.min(1, energy + amount); },
    energy: () => energy,
    update(t, dt) {
      energy = Math.max(0.35, energy - dt * 0.008);
      for (let i = active.length - 1; i >= 0; i--) {
        const w = active[i];
        // Wispy motion: the velocity vector slowly rotates around a curl axis.
        q.setFromAxisAngle(w.curlAxis, w.curlRate * dt);
        w.vel.applyQuaternion(q);
        if (w.kind === 'escape') {
          // Gentle outward pull keeps coiling wisps ultimately escaping.
          w.vel.addScaledVector(w.pos.clone().normalize(), 2.2 * dt);
          w.pos.addScaledVector(w.vel, dt);
          w.head.position.copy(w.pos);
          const r = w.pos.length();
          w.head.material.opacity = 0.9 * Math.max(0, 1 - (r - SHIELD_RADIUS) / (ESCAPE_RADIUS - SHIELD_RADIUS));
          w.trail.push(w.pos);
          if (r > ESCAPE_RADIUS) kill(i);
        } else {
          w.pos.addScaledVector(w.vel, dt);
          w.trail.push(w.pos);
          w.life -= dt;
          w.trail.line.material.opacity = Math.max(0, Math.min(1, w.life * 1.4));
          if (w.life <= 0) kill(i);
        }
      }
    },
  };
}
