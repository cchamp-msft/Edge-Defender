"""Build the prompt materials for llm-bench.mjs from a quarantine report JSON,
the raw UDM firewall lines, and the host's evidence tarball extract.

usage: python build-materials.py <report.json> <fw.txt> <evidence-dir> <listing.txt>
"""
import json, re, sys, random, os, collections, datetime as dt
rep, fw, ev, listing = sys.argv[1:5]
out = os.path.join(os.path.dirname(__file__), "materials")
os.makedirs(out, exist_ok=True)
R = json.load(open(rep, encoding="utf-8"))
def iso(ms): return dt.datetime.fromtimestamp(ms/1000, dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

# ---- report.md (plain markdown hand-off) ---------------------------------
rows = R["rows"]
sent = sum(r.get("bytes", 0) or 0 for r in rows); recv = sum(r.get("rbytes", 0) or 0 for r in rows)
dropped = [r for r in rows if r.get("verdict") == "drop"]
dests = sorted({(r.get("name") or r["dst"]) for r in rows})
owners = collections.Counter(r.get("owner", "Unknown") for r in rows)
md = [f"# Quarantine report: {R['host']}", "",
      f"Window: {R['since']} to {R['until']} (UTC). Generated {R['generated']}.", "",
      "## Summary", "",
      f"- Connections observed: {len(rows)}",
      f"- Distinct destinations: {len(dests)}",
      f"- Dropped by gateway: {len(dropped)}",
      f"- Bytes sent / received (IPFIX): {sent} / {recv} (NetFlow sampling was 1:512 for this window, so flow byte counts are absent)",
      f"- Beacons (regular-interval repeats): {len(R['beacons'])}",
      f"- Failed IPv6 connects (no v6 route): " + ", ".join(f"{x['proc']} {x['n']}" for x in (R.get('noRoute') or [])),
      f"- DNS queries answered by the gateway: {R.get('dnsToGateway', 0)}; mDNS: {R.get('mdns', 0)}",
      "", "## Destinations by owner", ""]
for o, n in owners.most_common(): md.append(f"- {o}: {n} connections")
md += ["", "## Beacons", ""]
for b in R["beacons"]:
    md.append(f"- process `{b['proc']}` to `{b['name']}`: {b['n']} hits, period about {round(b['periodMs']/60000,1)} minutes")
md += ["", "## DNS names asked for", ""]
for n in R.get("dnsNames", [])[:60]:
    md.append(f"- {n if isinstance(n, str) else n.get('name', n)}")
md += ["", "## Connections", "", "| time (UTC) | process | pid | uid | destination | port | proto | owner | verdict | rule |", "|---|---|---|---|---|---|---|---|---|---|"]
for r in rows:
    md.append(f"| {iso(r['ts'])} | {r.get('proc') or '?'} | {r.get('pid','')} | {r.get('uid','')} | {r.get('name') or r['dst']} ({r['dst']}) | {r['dpt']} | {r['proto']} | {r.get('owner','')} | {r.get('verdict') or 'no gateway record'} | {r.get('rule','')} |")
md += ["", "## Notes", "",
       "- The gateway allow rule for Canonical HTTP (TCP 80) has logging disabled, which is why those rows have no gateway record.",
       "- Listening sockets on the host: sshd (22), avahi (5353), CUPS on loopback only.",
       "- No connection went to a destination outside Canonical, NVIDIA, Mozilla, or their CDNs."]
open(os.path.join(out, "report.md"), "w", encoding="utf-8").write("\n".join(md) + "\n")

# ---- report.json compact (prefill task) ----------------------------------
json.dump({k: R[k] for k in ("host", "since", "until", "rows", "beacons")}, open(os.path.join(out, "report.json"), "w"), separators=(",", ":"))

# ---- firewall.log excerpt + truth ----------------------------------------
since = dt.datetime.fromisoformat(R["since"].replace("Z", "+00:00")); until = dt.datetime.fromisoformat(R["until"].replace("Z", "+00:00"))
LINE = re.compile(r"^\S+ \S+ (\S+) \S+ \S+ (\[[A-Z_]+-(D|RET|A)-\d+\].*)$")
sel = []
for ln in open(fw, encoding="utf-8", errors="replace"):
    m = LINE.match(ln.strip())
    if not m or f"SRC={R['host']}" not in ln: continue
    t = dt.datetime.fromisoformat(m.group(1))
    body = re.sub(r" MAC=\S+", "", m.group(2))
    sel.append((t, body))
random.seed(7)
# keep every allow/RET line, subsample drops to keep the excerpt readable
sel = [x for x in sel if "SPT=5353" not in x[1]]  # mDNS replies to random ports are noise for the extraction task
drops = [x for x in sel if "-D-" in x[1]]
rets = [x for x in sel if "-RET-" in x[1]]
keep = random.sample(rets, min(40, len(rets))) + random.sample(drops, min(110, len(drops)))
keep.sort()
lines = [f"{t.astimezone(dt.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')} UDM-Pro-Max kernel: {b}" for t, b in keep]
open(os.path.join(out, "firewall.log"), "w", encoding="utf-8").write("\n".join(lines) + "\n")
truth = collections.Counter()
for _, b in keep:
    v = "drop" if re.search(r"\[[A-Z_]+-D-", b) else "accept"
    truth[(re.search(r"DST=(\S+)", b).group(1), int(re.search(r"DPT=(\d+)", b).group(1)), re.search(r"PROTO=(\S+)", b).group(1), v)] += 1
json.dump([{"dst": d, "dpt": p, "proto": pr, "verdict": v, "count": n} for (d, p, pr, v), n in sorted(truth.items())], open(os.path.join(out, "firewall.truth.json"), "w"), indent=1)

# ---- connect.log excerpt + truth -----------------------------------------
cl = [l.rstrip("\n") for l in open(os.path.join(ev, "quarantine-logs", "connect.log"), encoding="utf-8", errors="replace")]
win = [l for l in cl if R["since"][:16] <= l[:16] <= R["until"][:16]]
open(os.path.join(out, "connect.log"), "w", encoding="utf-8").write("\n".join(win) + "\n")
json.dump(R["beacons"], open(os.path.join(out, "beacons.truth.json"), "w"), indent=1)

# ---- journal excerpt with a planted needle -------------------------------
jl = [l.rstrip("\n") for l in open(os.path.join(ev, "journal-all.txt"), encoding="utf-8", errors="replace")]
mid = len(jl) // 2
chunk = jl[mid - 250: mid + 250]
NEEDLE = "systemd[1]: Started orbital-relay.service - Orbital Relay Sync (change ticket ORB-7731, approved by k.vasquez)."
stamp = chunk[len(chunk)//2].split(" ", 3)
chunk.insert(len(chunk)//2, " ".join(stamp[:3]) + " " + NEEDLE)
open(os.path.join(out, "journal.txt"), "w", encoding="utf-8").write("\n".join(chunk) + "\n")
json.dump({"answer": "ORB-7731", "approver": "k.vasquez"}, open(os.path.join(out, "needle.truth.json"), "w"))

# ---- evidence listing ----------------------------------------------------
open(os.path.join(out, "evidence-listing.txt"), "w", encoding="utf-8").write(open(listing, encoding="utf-8", errors="replace").read())
for f in sorted(os.listdir(out)): print(f"{os.path.getsize(os.path.join(out, f)):>8}  {f}")
