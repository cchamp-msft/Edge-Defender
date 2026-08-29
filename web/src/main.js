// EDGE DEFENDER — live gamified view of the UDM Pro Max firewall edge.
// Every hostile you see die on the shield is a real denied packet.

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';

import { Net } from './net.js';
import { buildWorld } from './world.js';
import { buildShield } from './shield.js';
import { buildSwarm } from './swarm.js';
import { Hostiles, Couriers, Workers, Bursts, Retorts, buildGate } from './actors.js';
import { buildHome } from './home.js';
import { Hud } from './hud.js';
import { loadLook, saveLook } from './themes.js';

const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setSize(innerWidth, innerHeight);
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.1;
document.body.prepend(renderer.domElement);

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(48, innerWidth / innerHeight, 0.1, 2000);
camera.position.set(38, 46, 52);

// Portrait screens see a narrow horizontal slice at the same vertical FOV, so
// the camera backs off until the shield and its approach lanes fit. Re-fit
// only on an orientation flip: mobile browsers fire resize whenever the
// address bar slides, and that must not undo the viewer's pinch-zoom.
const BASE_DIST = camera.position.length();
let fittedPortrait = null;
function fitCamera() {
  const portrait = camera.aspect < 1;
  if (portrait === fittedPortrait) return;
  fittedPortrait = portrait;
  camera.position.setLength(BASE_DIST * Math.min(1.8, Math.max(1, 1.1 / camera.aspect)));
}
fitCamera();

const controls = new OrbitControls(camera, renderer.domElement);
controls.target.set(0, 0, 0);
controls.enableDamping = true;
controls.dampingFactor = 0.06;
controls.minDistance = 20;
controls.maxDistance = 220;
controls.autoRotate = true;
const ORBIT_SPEED = 0.35;
const ORBIT_RESUME_MS = 8000;
controls.autoRotateSpeed = ORBIT_SPEED;
// Dragging pauses the auto-orbit; it eases back in after a few idle seconds.
let orbitTimer = 0;
controls.addEventListener('start', () => { controls.autoRotate = false; clearTimeout(orbitTimer); });
controls.addEventListener('end', () => {
  clearTimeout(orbitTimer);
  orbitTimer = setTimeout(() => { controls.autoRotateSpeed = 0; controls.autoRotate = true; }, ORBIT_RESUME_MS);
});

const composer = new EffectComposer(renderer);
composer.addPass(new RenderPass(scene, camera));
const bloom = new UnrealBloomPass(new THREE.Vector2(innerWidth, innerHeight), 0.45, 0.55, 0.55);
composer.addPass(bloom);
composer.addPass(new OutputPass());

addEventListener('resize', () => {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  fitCamera();
  renderer.setSize(innerWidth, innerHeight);
  composer.setSize(innerWidth, innerHeight);
});

// ----------------------------------------------------------------- build scene
const look = loadLook();          // space / home / invaders picks (themes.js)
const hud = new Hud();
const world = buildWorld(scene, look.space);
const shield = buildShield(scene);
const swarm = buildSwarm(scene);
const bursts = new Bursts(scene);
const workers = new Workers(scene);
const home = await buildHome(scene, look.home, world.sunDir);
const gate = await buildGate(scene);
const hostiles = new Hostiles(scene, shield, bursts, (ev, heavy, dir) => {
  hud.addKill(ev, heavy); hud.zap();
  home.impact(dir, heavy);        // only the storm cell answers back
});
hostiles.skin = look.invaders;
const couriers = new Couriers(scene, shield, bursts, gate.group);
couriers.arriveR = home.radius;
const retorts = new Retorts(scene, shield, bursts);

// The look panel: every pick applies live and is remembered for next time.
hud.initLook(look, async (kind, value) => {
  look[kind] = value;
  saveLook(look);
  if (kind === 'space') world.setSpace(value);
  else if (kind === 'invaders') hostiles.skin = value;
  else if (kind === 'home') { await home.setHome(value); couriers.arriveR = home.radius; }
});

// CEF shockwave ring (gold, expands outward on app events).
const cefRing = new THREE.Mesh(
  new THREE.RingGeometry(0.98, 1, 96),
  new THREE.MeshBasicMaterial({ color: 0xffab2e, transparent: true, opacity: 0, side: THREE.DoubleSide, blending: THREE.AdditiveBlending }),
);
cefRing.rotation.x = -Math.PI / 2;
scene.add(cefRing);
let cefT = -10;

// -------------------------------------------------------------------- data in
const net = new Net();
const clockStart = performance.now();
const now = () => (performance.now() - clockStart) / 1000;

net.addEventListener('status', e => hud.setStatus(e.detail));
net.addEventListener('viewer', e => { hud.publicView = e.detail === 'public'; });
net.addEventListener('stats', e => {
  hud.setStats(e.detail);
  workers.setTalkers(e.detail.topLan ?? []);
});
net.addEventListener('event', e => {
  const ev = e.detail;
  if (ev.backlog) return;                 // history: counted in stats, not animated
  if (ev.kind === 'attack') { hostiles.spawn(ev); hud.noteAttack(ev); }
  else if (ev.kind === 'accept') { couriers.spawn(ev); hud.addAccept(ev); hud.chime(); }
  else if (ev.kind === 'lan') swarm.spawn(ev);
  else if (ev.kind === 'cef') { hud.addCef(ev); cefT = now(); }
});

// Counter-strike frames from the bridge: stream the HUD log + launch a
// friendly streak out toward the offender's bearing on the way out.
net.addEventListener('strike', e => {
  const m = e.detail;
  hud.onStrike(m);
  if (m.status === 'start') retorts.spawn(m.ip, m.kind === 'icmp' ? 0xffab2e : m.kind === 'udp' ? 0x7ea6ff : m.kind === 'deny' ? 0xff5566 : 0x2de0d0);
});

// Debug handle for inspection from the console.
window.ED = { scene, swarm, hostiles, couriers, shield, camera, controls, world, home, look };
window.addEventListener('error', e => (window.ED.errors ??= []).push(String(e.message)));

// ------------------------------------------------------------------- run loop
let last = 0;
renderer.setAnimationLoop(() => {
  const t = now();
  const dt = Math.min(0.05, t - last);
  last = t;

  world.update(t, dt);
  shield.update(t);
  shield.setEnergy(swarm.energy());
  swarm.update(t, dt);
  bursts.update(dt);
  home.update(t, dt, swarm.energy());
  gate.update(t);
  hostiles.update(t, dt, t);
  couriers.update(t, dt, t);
  retorts.update(dt, t);
  workers.update(t);

  const cefAge = t - cefT;
  if (cefAge < 2.5) {
    const s = 5 + cefAge * 55;
    cefRing.scale.setScalar(s);
    cefRing.material.opacity = 0.5 * (1 - cefAge / 2.5);
  } else cefRing.material.opacity = 0;

  // Ease the resumed orbit back up to speed instead of jerking into motion.
  if (controls.autoRotate && controls.autoRotateSpeed < ORBIT_SPEED)
    controls.autoRotateSpeed = Math.min(ORBIT_SPEED, controls.autoRotateSpeed + dt * 0.15);

  controls.update();
  composer.render();
});
