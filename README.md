# EDGE DEFENDER

A live, gamified rendering of the **UDM Pro Max — Network** Grafana dashboard.
Every hostile you watch die on the shield is a real packet your firewall just
denied. Nothing in the scene is fake: all motion is driven by the UDM's syslog
in real time — either streamed straight from the gateway to the bridge's
built-in syslog receiver, or out of a Loki store if you have one.

Aesthetic: painterly deep space — a teal hex-cell energy shield and drone-swarm
ring around the core station, red zombie-machine scanner-bots breaking against
it. Concept art for every model is in [assets/concepts/](assets/concepts/).

![Scanner-bots breaking on the shield, with the recon card open on the top denied IP](assets/screenshot.jpg)

*The recon card open on the session's worst repeat offender. This frame is
staged: `tools/mock-bridge.mjs` serves the built scene with synthetic events
and a canned recon answer, so every address is from a documentation range and
nothing shown is a real host. Run it yourself with
`npm run build && node tools/mock-bridge.mjs` (http://localhost:8124) to see
the scene without a gateway.*

## What you're looking at

| In the scene | In reality (Loki `{job="udm"}`) |
| --- | --- |
| Red scanner-bots streaking in and disintegrating on the shield | `[WAN_LOCAL-D-*]` — packets dropped by the WAN "Block All Other Traffic" rule |
| The bearing each bot attacks from | FNV-1a hash of its source IP — repeat offenders always come from the same direction |
| Big corroded dreadnought variants | A source IP seen ≥ 8 times this session (repeat offender) |
| Bot speed / flight style | Protocol: TCP fast and direct, UDP wobbly, ICMP slow translucent ghosts |
| Teal couriers admitted through the hex gate (golden ripple) | `[PREROUTING-DNAT-*]` / `[WAN_IN-*]` — inbound connections actually accepted (your real exposure) |
| Blue drone-swarm ring around the shield | LAN_LOCAL chatter (mDNS/multicast) — its energy rises with local activity |
| Small pale drones orbiting inside the dome | Top LAN talkers (from the dashboard's aggregate panel) |
| Gold shockwave + ⚑ ticker line | `CEF:` UniFi app events (admin logins, client connects) |
| HUD stats, Most Wanted, Targeted Ports | The dashboard's stat/bargauge panels, re-queried every 30 s over the same LogQL |
| Admitted panel (teal, left) | Top accepted inbound IPs (DNAT + WAN_IN); a red ⚠ row means that IP was **also denied** by the WAN block rule in the same range (probed first, got in anyway — always shown even if it ranks below the display cut) |

HUD interaction: click any IP or port to copy it to the clipboard (the text is
also selectable for drag-copy). Clicking an IP (or LOOKUPing one) opens the
recon panel with the probe catalog; see *CVE probes* below.

On phones (≤ 720 px wide, or ≤ 520 px tall in landscape) the header and stats
collapse into one strip, the feed shows the latest three lines, and Most
Wanted / Ports / Admitted move behind a bottom tab bar as sheets (tap a tab to
open, again to close). The camera backs off in portrait so the shield fits.

## Looks (optional)

The **◐ look** button opens a picker with three independent choices. They are
cosmetic only: which log line becomes which actor never changes. The first
option in each row is the original scene and stays the default.

| Pick | Options |
| --- | --- |
| Space | **Original** (teal and violet nebula) · **Rose nebula** (brighter, rose/amber/ice) · **Deep space** (near-black, a third of the stars, no planets, thin belt) |
| Home | **Core station** (the Meshy station) · **Homeworld** (procedural planet; its night-side city lights brighten with LAN activity) · **Storm cell** (a dark cloud that answers every denied packet with a lightning bolt out to the point of impact) |
| Invaders | **Scanner bots** (the ship models) · **Meteor storm** (burning rock, repeat offenders are boulders) · **Rogue moons** (small worlds, one colour per source IP, repeat offenders are ringed giants) |

A pick applies live and is remembered in the browser (`localStorage`). A link
can force one, which wins over the saved choice:
`?space=deep&home=storm&invaders=moons` (ids are in `web/src/themes.js`). To
add a space theme, add an entry to `SPACES` there; it is all numbers.

The Homeworld and Meteor storm follow
[netsec-defender](https://github.com/Frette69/netsec-defender), a Home
Assistant card built on this project that swaps the station for an Earth and
the bots for meteors.

## CVE probes + manual lookup

Clicking any IP — or typing an **IP/hostname into the LOOKUP box** top-left —
opens the recon drill-down. For hostnames, the *bridge* resolves the name and
runs everything from its own worker process: which is exactly the point. The
targets are internal services (in-cluster names your browser could never even
resolve), and the probes run where those services are reachable.

Each **CVE probe** is a Proof-of-Information check: one or two *inert*
requests with a random nonce, then we read how the target reacted. Only a
vulnerable stack can react this way — nothing executes, persists, or mutates:

| Button | CVE | What the probe actually does |
| --- | --- | --- |
| 🔥 LOG4SHELL | CVE-2021-44228 | Sends `${{::java.version}}` as a header. A still-vulnerable Log4j *evaluates* it and leaks the runtime version into whatever it echoes back. No JNDI, no callback, no code exec. |
| ☕ JAVA4SHELL | CVE-2026-114938 | Fingerprint the advertised JVM build (banner/actuator) against the known-affected ranges (17.0.6→27 before the `.1` fixes), and offer the canonical 65-byte Base64 trigger to a login-path decoder as a harmless exercise. |
| 🏛 NEMESIIS | CVE-2026-142748 | Differential GET: plain URI vs the crafted shape (`/(X(1))/` token + `/.../` padding + `..?`, >259 chars). Patched pipeline answers both identically; unpatched hands the request to ASP.NET's dynamic-compile stage and says so in the error. |
| 🐘 PHP4SHELL | CVE-2026-109618/19 | Multipart POST carrying `PHP_SESSION_UPLOAD_PROGRESS` + a malformed `PHPSESSID`. Vulnerable PHP emits its three session diagnostics; fixed builds stay silent. |
| 📊 METABASE SQL | CVE-2026-72898 | `POST /api/session/reset_password` with `"user-id":{"raw":"1/0"}`. Patched builds type-check the object (clean 400); vulnerable ones compile it into SQL and the app DB itself answers with the error — on zero rows (invalid token), so nothing is read or changed. |

Verdicts stream live over the WS into the panel: **VULNERABLE / patched /
inconclusive / not this stack** — probes never claim *patched* from silence
they can't attribute (display_errors-off hides a vulnerable PHP just like a
fixed one would, and we say so). A teal streak flies out toward the target's
bearing while it runs.

Guards: pure `fetch` from the worker — no nmap, no child processes, no sudo,
**no firewall writes** — one attempt per request, ≤5 s timeouts, one probe in
flight per target, 10 s per-target cooldown, ≤3 running, 96 KiB read cap.
The catalog lives in `server/src/probes.mjs`; `GET /api/probes` publishes it
to the HUD, and a probe is just a small object in that file.

## Architecture

The bridge ingests the UDM's syslog from one of two sources:

```
syslog mode (any UDM, zero infrastructure)
UDM ──remote syslog (UDP)──▶ server/  Node bridge (ws://localhost:8123/ws)
                               • built-in syslog receiver (udp :5514)
                               • sliding in-memory 1h window, no retention
                               • same stats computed from the window
                                          │
                             web/  Vite + Three.js scene + HUD

loki mode (this repo's home lab)
UDM ──syslog──▶ Alloy ──▶ Loki (Kubernetes, ClusterIP-only)
                            ▲
             kubectl port-forward (spawned by the bridge)
                            │
              server/  Node bridge
                • live tail /loki/api/v1/tail (WebSocket)
                • query_range polling fallback
                • dashboard aggregate LogQL every 30 s
```

Default is auto: loki when the kubeconfig exists, syslog otherwise — so a
fresh clone needs nothing but a UDM pointed at it.

## Run it with your own UDM (no Loki, no cluster)

Requirements: Node ≥ 20 and any UniFi gateway (UDM / UDR / UXG / Cloud
Gateway).

1. `npm install && npm run dev`, open http://localhost:5177.
2. On your UniFi console: **Settings → System → Advanced → Remote Syslog
   Server** (in newer versions it's under **Settings → Control Plane / System
   Logging**) → enable, host = this machine's LAN IP, port = **5514**.
3. Make sure your WAN firewall rules have **logging enabled** (the default
   "Block All Other Traffic" rule's log toggle) — those `[WAN_LOCAL-D-*]`
   lines are the hostiles.

Events appear within seconds; HUD aggregates fill as the 1-hour in-memory
window fills. Nothing is written to disk. The prefixes UniFi logs with
(`[WAN_LOCAL-D-4001] … SRC= DST= PROTO= DPT=`) are generated by the firmware,
not user config, so they look the same on every UniFi gateway — the parser
also accepts custom-LOG-rule (`[UNIFI-WAN_LOCAL-D-…]`) and EdgeOS
(`[wan-local-default-D]`) prefixes.

IP recon works out of the box (GeoIP, RDAP, reverse DNS); the SerpAPI section
lights up when a SerpAPI key is configured, and the L7 ingress correlation
only when a kubeconfig is.

## Run it against Loki (home-lab mode)

Requirements: Node ≥ 20, `kubectl` on PATH, and a kubeconfig for the cluster,
named by `EDGE_KUBECONFIG`.

```bash
npm install
cp .env.example .env    # then set EDGE_KUBECONFIG
npm run dev
```

Open http://localhost:5177. The Vite dev server proxies `/ws` and `/api` to
the bridge on :8123. For a static build: `npm run build`, then `npm start` and
open http://localhost:8123 (the bridge serves `web/dist`).

Sound is off by default — click **♪ sound** (bottom right) for the generated
ambient track plus synth zaps/chimes per kill/admission.

### Configuration (env vars, all optional)

Set these in the environment or in a `.env` file at the repo root (gitignored;
start from `.env.example`). The bridge, the tools and `compose.yaml` all read it.

| Var | Default | Meaning |
| --- | --- | --- |
| `EDGE_SOURCE` | auto | `loki` or `syslog`; auto picks loki iff `EDGE_KUBECONFIG` is set and the file exists |
| `EDGE_SYSLOG_PORT` / `EDGE_SYSLOG_HOST` | `5514` / `0.0.0.0` | syslog-mode UDP listener (use 514 only if you can bind privileged ports) |
| `EDGE_KUBECONFIG` | unset | path to the kubeconfig used for the port-forward; setting it enables loki mode |
| `EDGE_SERPAPI_KEY` / `EDGE_SERPAPI_KEY_FILE` | unset | SerpAPI key, or a file holding it, for Google results in IP recon |
| `EDGE_LOKI_NAMESPACE` / `EDGE_LOKI_SERVICE` | `observability` / `loki` | where Loki lives |
| `EDGE_LOKI_SELECTOR` | `{job="udm"}` | stream selector |
| `EDGE_STATS_RANGE` | `1h` | range for the HUD aggregate stats (and the syslog-mode memory window) |
| `EDGE_PORT` | `8123` | bridge HTTP/WS port |
| `EDGE_BRIDGE` | `localhost:8123` | where the Vite dev server proxies `/ws` + `/api` |
| `EDGE_PUBLIC_URL` | `https://edge-defender.example.com` | build-time origin for the link-preview tags |

### Cluster pieces (`k8s/`)

Two parts of the home-lab feed run on the cluster and live in this repo:

| Object | What it does |
| --- | --- |
| `edge-defender/goflow2` | Collects the UDM's IPFIX export on `<node>:2055/udp` (hostPort) and prints each flow as a JSON line. Its log-collection opt-in pod labels make the cluster's Alloy ship those lines to Loki as `{job="flows"}`. |
| `edge-defender/edge-defender-dashboard-udm-network` | The **UDM Pro Max — Network** Grafana dashboard (uid `udm-network`, folder *Network*), imported by the Grafana sidecar because of its `grafana_dashboard: "1"` label. |

```bash
scripts/k8s-deploy.sh          # kubectl apply -k (refuses any cluster other than EDGE_TARGET_SERVER)
scripts/k8s-deploy.sh --diff
```

The label keys and the node name in `k8s/goflow2.yaml` are placeholders. Put
the ones your cluster uses in a kustomize overlay at
`.local/k8s/kustomization.yaml` (gitignored, `resources: [../../k8s]` plus
patches); the deploy script applies that instead when it exists.

The shared stack (Prometheus, Loki, Alloy, Grafana) is deployed separately. It
discovers these objects by label, so it doesn't need to change when they do.
The UDM syslog (`{job="udm"}`) is configured there too, because it's a file on
a host rather than a pod.

## Sharing it (Cloudflare Tunnel)

The demo stack puts an instance on a public hostname of your own: two
containers in `compose.yaml`, the bridge (image built
from the `Dockerfile`, serving the built scene on :8123, kubectl baked in for
the Loki port-forward) and cloudflared, an outbound-only Cloudflare Tunnel (no
port forward, origin IP never published) that reaches the bridge by service
name.

```bash
# once: tunnel + ingress + DNS (idempotent), token to .local/ (gitignored)
CF_API_TOKEN=<cloudflare-api-token> CF_ACCOUNT_ID=<cloudflare-account-id> \
  scripts/cloudflare-tunnel.sh edge-defender.example.com

npm run demo:up      # build + start both; http://localhost:8123 and the public URL
npm run demo:logs
npm run demo:down    # stop and remove; nothing restarts on boot
```

Visitors that arrive through the tunnel (the bridge spots Cloudflare's
`CF-Connecting-IP` header) get a redacted view:

| Withheld from public viewers | Why |
| --- | --- |
| `DST` on events (LAN chatter keeps multicast/broadcast/private DSTs) | on WAN drops it is your public IP, the thing the tunnel hides |
| CEF text beyond the event name | raw CEF carries admin usernames, client names and their IPs |
| `/api/recon` (also 403 at the edge) | spends the SerpAPI quota, returns the cluster's ingress logs; clicking an IP shows AbuseIPDB / GreyNoise / Shodan links instead |

Aggregates are served from the last stats pass and `/api/port` answers are
cached for one stats interval, so a crowd of viewers never fans out into Loki.
On the LAN (http://localhost:8123 or the Vite dev server) nothing changes.

Link previews: `web/index.html` carries Open Graph / Twitter card tags pointing
at `web/public/og.jpg` (a live frame with the data panels hidden, kept under
WhatsApp's ~300 KB limit), plus `favicon.svg` and a 180 px
`apple-touch-icon.png`. The absolute `og:url` / `og:image` URLs are filled in
at build time from `EDGE_PUBLIC_URL`.

## Quarantine report (`tools/quarantine-report.mjs`)

A retrospective sibling to the live scene, for watching one host on an
isolated VLAN. It joins every vantage point we have on that host into one row
per connection and renders a single static page (timeline by process, a
process → owner → verdict sankey, the DNS names asked for, and a sortable
table):

| Column | Source |
| --- | --- |
| process, pid, uid | `/var/log/quarantine/connect.log` on the host (bpftrace `connect-trace.service`) |
| destination name | TLS ClientHello SNI from the host's `handshakes-*.pcap`, else the UDM dnsmasq `reply NAME is IP` line seen just before the connect |
| gateway verdict | the same UDM netfilter `[CHAIN-VERDICT-INDEX]` LOG lines Edge Defender parses (`server/src/parse.mjs`) |
| bytes / packets | IPFIX exported by the UDM → goflow2 → Loki `{job="flows"}` (set NetFlow sampling to *none* or a single host yields almost nothing) |

```bash
node tools/quarantine-report.mjs --host 10.0.2.34 --ssh user@10.0.2.34 \
  --since 2026-09-02T07:20:00Z --until 2026-09-02T14:30:00Z \
  --out reports/overnight.html --json reports/overnight.json
```

`--hours N` for a window ending now, `--no-ssh` to skip the on-host sources;
`--host` / `--ssh` default to `EDGE_QUARANTINE_HOST` / `EDGE_QUARANTINE_SSH`.
Loki access is the same `kubectl port-forward` the bridge uses (`EDGE_KUBECONFIG`,
`EDGE_LOKI_*`), on port 3101 so it can run beside a live bridge. The page also
flags beacons: any process + destination pair that repeats on a regular
interval. The `--json` output is the hand-off for a future quarantine view in
the live scene.

## LLM bench (`tools/llm-bench.mjs`)

Same prompt set against several OpenAI-compatible endpoints (vLLM here), so the
GX10 can be compared with the other boxes while the quarantine telemetry
watches what inference actually talks to. The prompt materials are built from
your own quarantine evidence by `tools/llm-bench/build-materials.py` into
`tools/llm-bench/materials/`, which is gitignored (it is a real host's journal
and traffic), so build them before the first run:

| Task | Measures | Graded by |
| --- | --- | --- |
| longgen | decode tok/s, TTFT, thermal drift over 3 runs | timing only |
| prefill | prompt tok/s on the ~10k-token report JSON | timing only |
| concurrency | aggregate tok/s at 1 / 4 / 8 parallel streams | timing only |
| code | `parse_connect()` for the connect-trace format | hidden pytest-style cases run locally |
| extract | aggregate 150 firewall lines into JSON | F1 vs. the regex truth |
| beacon | find the periodic process in connect.log | NetworkManager ~297 s |
| needle | planted ticket in a 500-line journal excerpt | exact match |
| judgment | what to check first in the evidence archive | manual |
| flashy | "make this markdown report a flashy one-pager" | numbers not in the source, superlatives, byte-count claims |

```bash
cp tools/llm-bench/endpoints.example.json tools/llm-bench/endpoints.local.json   # then edit
node tools/llm-bench.mjs                       # all endpoints, 3 reps
node tools/llm-bench.mjs --only C --tasks code,flashy --reps 1
```

Output goes to `reports/llm-bench/<run>/`: `summary.md`, `results.json`, every
raw completion, each model's `onepager.html`, and `phases.json` with the
start/end of every task per endpoint so `quarantine-report.mjs --since/--until`
can be pointed at exactly the window one model was serving. Endpoints are
grouped by host and hosts run in parallel; use `--serial` for one at a time.
Diffusion LMs served by vLLM reject sampling parameters and answer in one
chunk, hence `noSampling` on those endpoints and the wall-clock tok/s column.

## Asset pipeline (Meshy)

The five hero models were generated with Meshy via `tools/meshy.mjs`
(direct REST — the meshy MCP server currently declares a draft-07
`outputSchema` that MCP clients reject; the script reads the API key from
`MESHY_API_KEY` or the file named by `MESHY_API_KEY_FILE`):

1. `node tools/meshy.mjs t2i "<prompt>"` — nano-banana-pro concept art
   (prompts and task ids: `assets/concepts/tasks-t2i.json`, images kept in
   `assets/concepts/`)
2. `node tools/meshy.mjs i23d assets/concepts/<name>.png` — meshy-6
   image-to-3D, PBR (task ids: `assets/concepts/tasks-i23d.json`)
3. `node tools/meshy.mjs download image-to-3d <task-id> assets/models`
4. `npm run models` — builds the copies the scene downloads, in
   `web/public/models/` (`tools/compress-models.mjs`, glTF-Transform)

Meshy's output is far heavier than the scene can show (0.35 to 1.4 million
triangles and four 2K JPEG maps per model), so step 4 welds and simplifies
each mesh, re-encodes the maps as WebP, and quantizes and Meshopt-compresses
the geometry:

| Model | Source | Served | Triangles | Maps |
| --- | --- | --- | --- | --- |
| `core` | 24.3 MB | 2.9 MB | 491k → 120k | 2048 px |
| `gate` | 18.9 MB | 1.0 MB | 347k → 60k | 1024 px |
| `attacker` | 49.6 MB | 1.0 MB | 1370k → 40k | 1024 px |
| `attacker-heavy` | 25.3 MB | 0.9 MB | 585k → 50k | 1024 px |
| `courier` | 20.6 MB | 1.1 MB | 380k → 60k | 1024 px |
| all five | 138.7 MB | 7.0 MB | | |

The budgets are per model, at the top of the script. Nothing in it moves,
turns or rescales a mesh, and each built file records its source's bounding
box, which the loader uses to size and centre the model, so a rebuilt model
sits exactly where the original did. `npm run models -- --check` compares
the built files with their sources without writing anything, and fails if a
file is stale or its outline moved.

The source GLBs and the concept art are stored with **git LFS**; the served
models are ordinary files, so a clone without LFS still gets the real models.
The scene falls back to procedural placeholders for any model that is missing.

The ambient loop (`web/public/audio/ambient.mp3`) was generated with the local
image-api `text-to-song` action (ACE-Step 1.5; tags: dark ambient, space,
synthwave; instrumental).

## Repo layout

```
server/          bridge (no build step, plain Node)
  src/parse.mjs    syslog line -> typed game event (all prefix dialects)
  src/syslog.mjs   UDP syslog receiver (syslog mode)
  src/memstore.mjs sliding-window stats (syslog mode)
web/             Vite + Three.js client
  src/shield.js    hex-cell energy shield shader + impact ripples
  src/swarm.js     defensive drone-swarm ring (LAN energy)
  src/actors.js    hostiles (+ invader skins) / couriers / gate / worker drones / bursts
  src/home.js      what the shield protects: station / homeworld / storm cell
  src/world.js     nebula, starfield, planets, asteroid belt
  src/themes.js    the optional looks and how a pick is saved
  public/models/   the models as served (built by `npm run models`)
tools/meshy.mjs  Meshy REST helper (generate / wait / download)
tools/compress-models.mjs  assets/models -> web/public/models
k8s/             goflow2 IPFIX collector + UDM Grafana dashboard (scripts/k8s-deploy.sh)
assets/models/   the Meshy GLBs as generated (LFS)
assets/concepts/ concept art + Meshy task ids (LFS for images)
```

## License

MIT, see [LICENSE](LICENSE). The license covers this repository's code, docs and the generated assets (Meshy models, concept art, ambient track).

The meteor rock geometry and ember trail in `web/src/actors.js` are adapted
from [netsec-defender](https://github.com/Frette69/netsec-defender) by
[Frette69](https://github.com/Frette69) (MIT, Copyright (c) 2026 the
netsec-defender contributors; its permission notice is the one in
[LICENSE](LICENSE), word for word). Two ideas come from it as well, written
afresh here: serving Meshopt-compressed models, and a fixed pool of glow
lights in place of one light per actor.

The served models are this repository's own Meshy models, rebuilt with
[glTF-Transform](https://gltf-transform.dev/),
[meshoptimizer](https://github.com/zeux/meshoptimizer) and
[sharp](https://sharp.pixelplumbing.com/); those are build-time tools and are
not redistributed. The web bundle includes three.js and the meshoptimizer
decoder that ships with it (both MIT).
