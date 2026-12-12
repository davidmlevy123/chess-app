"""Median of each metric across trials, per version, as a markdown table."""
import json
import statistics
import sys

rows = [json.loads(l) for l in open(sys.argv[1]) if l.strip()]
versions = ["base", "fork", "upstream"]


def flat(d, prefix=""):
    out = {}
    for k, v in d.items():
        if isinstance(v, dict):
            out.update(flat(v, f"{prefix}{k}."))
        elif isinstance(v, (int, float)) and k != "trial":
            out[prefix + k] = v
    return out


by = {v: [flat(r) for r in rows if r["version"] == v] for v in versions}
keys = [k for k in flat(rows[0]).keys()]
print("| metric | " + " | ".join(f"{v} (n={len(by[v])})" for v in versions) + " |")
print("|---|" + "---|" * len(versions))
for k in keys:
    cells = []
    for v in versions:
        xs = [r[k] for r in by[v] if k in r]
        if not xs:
            cells.append("-")
            continue
        med = statistics.median(xs)
        spread = f" ({min(xs):g}–{max(xs):g})" if len(xs) > 1 else ""
        cells.append(f"{med:g}{spread}")
    print(f"| {k} | " + " | ".join(cells) + " |")
