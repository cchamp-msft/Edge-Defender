// Optional looks. Every choice here is cosmetic: which firewall event becomes
// which actor never changes, only what the scenery and the cast look like.
//
// A look is three independent picks — the space around the edge, the home
// being defended, and the invaders' costume. The first entry of each table is
// the original scene and stays the default. Picks persist in localStorage and
// can be forced from the URL (?space=deep&home=planet&invaders=rocks), which
// is handy for sharing a link that opens on a particular look.

// Nebula colours are raw shader values (linear, no colour management), each
// already multiplied by its strength. `a`/`b` are the two noise layers the
// original scene had; `c` is an optional wash where both layers overlap.
export const SPACES = {
  original: {
    label: 'Original',
    blurb: 'teal and violet nebula',
    nebula: {
      deep: [0.006, 0.02, 0.05],
      a: [0.024, 0.176, 0.208], aRange: [0.45, 0.85],
      b: [0.078, 0.03, 0.132], bRange: [0.5, 0.9],
      c: [0, 0, 0], cRange: [0.5, 0.9],
    },
    stars: { density: 1, hue: [0.5, 0.15], sat: 0.5, light: [0.55, 0.4], opacity: 0.85 },
    planets: [[0x3a4a58, 0x0a2a33, 0.25], [0x27515c, 0x0e3d46, 0.35], [0x6a6f78, 0x101318, 0.1]],
    belt: { density: 1, color: 0x4b4f58, emissive: 0x0a1418 },
    lights: { ambient: [0x223540, 1.4], key: [0x9fd8e8, 1.6], rim: [0x3b2a66, 1.0] },
  },
  nebula: {
    label: 'Rose nebula',
    blurb: 'bright rose, amber and ice',
    nebula: {
      deep: [0.026, 0.014, 0.04],
      a: [0.2, 0.05, 0.135], aRange: [0.38, 0.82],
      b: [0.15, 0.075, 0.025], bRange: [0.45, 0.88],
      c: [0.045, 0.075, 0.13], cRange: [0.52, 0.74],
    },
    stars: { density: 1, hue: [0.98, 0.16], sat: 0.45, light: [0.6, 0.38], opacity: 0.9 },
    planets: [[0x5a3c4c, 0x3a1024, 0.3], [0x7a5234, 0x40200a, 0.35], [0x7d7074, 0x18100f, 0.1]],
    belt: { density: 1, color: 0x5a4a52, emissive: 0x1a0c14 },
    lights: { ambient: [0x3a2a3a, 1.4], key: [0xffdcc4, 1.6], rim: [0x6a2a66, 1.0] },
  },
  deep: {
    label: 'Deep space',
    blurb: 'dark, sparse, far from anything',
    nebula: {
      deep: [0.0015, 0.003, 0.007],
      a: [0.004, 0.014, 0.024], aRange: [0.55, 0.95],
      b: [0.008, 0.004, 0.018], bRange: [0.6, 0.95],
      c: [0, 0, 0], cRange: [0.5, 0.9],
    },
    stars: { density: 0.3, hue: [0.55, 0.1], sat: 0.22, light: [0.62, 0.38], opacity: 0.95 },
    planets: null,                       // nothing nearby
    belt: { density: 0.2, color: 0x3a3e46, emissive: 0x06090c },
    lights: { ambient: [0x1a222c, 1.15], key: [0xbfd4e6, 1.5], rim: [0x1c2440, 0.8] },
  },
};

export const HOMES = {
  station: { label: 'Core station', blurb: 'the original ringed station' },
  planet: { label: 'Homeworld', blurb: 'city lights brighten with LAN traffic' },
  storm: { label: 'Storm cell', blurb: 'lightning answers every hit' },
};

export const INVADERS = {
  bots: { label: 'Scanner bots', blurb: 'the original raiders' },
  rocks: { label: 'Meteor storm', blurb: 'burning rock, heavies are boulders' },
  moons: { label: 'Rogue moons', blurb: 'small worlds on a collision course' },
};

const TABLES = { space: SPACES, home: HOMES, invaders: INVADERS };
export const DEFAULTS = { space: 'original', home: 'station', invaders: 'bots' };
const KEY = 'edge-defender.look';

export function loadLook() {
  const look = { ...DEFAULTS };
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(KEY) ?? '{}') ?? {}; } catch {}
  const url = new URLSearchParams(location.search);
  for (const k of Object.keys(DEFAULTS)) {
    const v = url.get(k) ?? saved[k];
    if (typeof v === 'string' && Object.hasOwn(TABLES[k], v)) look[k] = v;
  }
  return look;
}

export function saveLook(look) {
  try { localStorage.setItem(KEY, JSON.stringify(look)); } catch {}
}

export function tableFor(kind) { return TABLES[kind]; }
