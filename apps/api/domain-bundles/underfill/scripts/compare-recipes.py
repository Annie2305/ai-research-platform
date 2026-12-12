# PLACEHOLDER (ticket 36, from ticket 35's "compare two recipes per pass"). Synthetic analysis; not confidential.
# The C/E calculation and the observation-point convention await engineering confirmation: this script compares the
# C/E ratios exactly as the simulator reported them and never computes its own.
#
# Inputs: /input/first_result and /input/second_result, each a simulation's result.json (the Simulator Service output:
# "passes" with "pass", "observation_point", "fill_percent", "front_distance_mm" {"center", "edge"}, "ce_ratio" and
# "void_indicators"). Arguments: /input/.platform/args.json (optional "first_label", "second_label").
# Outputs: /output/recipe-comparison.csv (one row per pass compared at the same observation point) and
# /output/recipe-comparison.md (the pass with the largest C/E difference, passes without a match in the other result,
# then void indicators separately). Passes are compared only at the same (pass, observation point).
import csv
import json
import os
import sys

INPUT = "/input"
OUTPUT = "/output"


def fail(message):
    print(message, file=sys.stderr)
    sys.exit(1)


def load(name):
    try:
        with open(os.path.join(INPUT, name), encoding="utf-8") as f:
            doc = json.load(f)
    except (OSError, ValueError) as e:
        fail(f"{name}: not a readable simulation result.json ({e})")
    if not isinstance(doc, dict) or not isinstance(doc.get("passes"), list):
        fail(f"{name}: not a simulation result.json (no 'passes' list)")
    return doc


def number(value):
    return value if isinstance(value, (int, float)) and not isinstance(value, bool) else None


def fmt(value):
    return "" if value is None else f"{value:g}"


def diff(a, b):
    return None if a is None or b is None else round(b - a, 4)


with open(os.path.join(INPUT, ".platform", "args.json"), encoding="utf-8") as f:
    args = json.load(f)
labels = (args.get("first_label") or "first", args.get("second_label") or "second")
first, second = load("first_result"), load("second_result")


def by_pass_and_point(doc):
    """Passes keyed by (pass, observation point): two results are compared only at the same pass and point."""
    out = {}
    for p in doc["passes"]:
        if isinstance(p, dict) and isinstance(p.get("pass"), (int, float, str)) and isinstance(p.get("observation_point"), str) and p["observation_point"]:
            out[(p["pass"], p["observation_point"])] = p
    return out


def order(key):
    return (key[0] if isinstance(key[0], (int, float)) else float("inf"), str(key[0]), key[1])


a_points, b_points = by_pass_and_point(first), by_pass_and_point(second)
common = sorted((key for key in a_points if key in b_points), key=order)
unmatched = [(labels[0], key) for key in sorted(a_points, key=order) if key not in b_points] + \
            [(labels[1], key) for key in sorted(b_points, key=order) if key not in a_points]
if not common:
    fail("The two results share no (pass, observation point) pair, so no pass can be compared. "
         + "; ".join(f"{label}: pass {key[0]} at {key[1]}" for label, key in unmatched))

rows = []
for key in common:
    point = key[1]
    a, b = a_points[key], b_points[key]
    af, bf = a.get("front_distance_mm") or {}, b.get("front_distance_mm") or {}
    row = {
        "pass": key[0],
        "observation_point": point,
        "first_ce_ratio": number(a.get("ce_ratio")),
        "second_ce_ratio": number(b.get("ce_ratio")),
        "first_front_center_mm": number(af.get("center")),
        "second_front_center_mm": number(bf.get("center")),
        "first_front_edge_mm": number(af.get("edge")),
        "second_front_edge_mm": number(bf.get("edge")),
        "first_fill_percent": number(a.get("fill_percent")),
        "second_fill_percent": number(b.get("fill_percent")),
        "first_voids": len(a.get("void_indicators") or []),
        "second_voids": len(b.get("void_indicators") or []),
    }
    row["ce_ratio_difference"] = diff(row["first_ce_ratio"], row["second_ce_ratio"])
    row["front_center_difference_mm"] = diff(row["first_front_center_mm"], row["second_front_center_mm"])
    row["front_edge_difference_mm"] = diff(row["first_front_edge_mm"], row["second_front_edge_mm"])
    row["fill_percent_difference"] = diff(row["first_fill_percent"], row["second_fill_percent"])
    rows.append(row)

columns = ["pass", "observation_point", "first_ce_ratio", "second_ce_ratio", "ce_ratio_difference",
           "first_front_center_mm", "second_front_center_mm", "front_center_difference_mm",
           "first_front_edge_mm", "second_front_edge_mm", "front_edge_difference_mm",
           "first_fill_percent", "second_fill_percent", "fill_percent_difference", "first_voids", "second_voids"]
with open(os.path.join(OUTPUT, "recipe-comparison.csv"), "w", encoding="utf-8", newline="") as f:
    w = csv.writer(f)
    w.writerow(columns)
    for row in rows:
        w.writerow([fmt(row[c]) if isinstance(row[c], float) else ("" if row[c] is None else row[c]) for c in columns])

ranked = [r for r in rows if r["ce_ratio_difference"] is not None]
largest = max(ranked, key=lambda r: abs(r["ce_ratio_difference"])) if ranked else None

lines = [f"# Recipe comparison per pass: {labels[0]} vs {labels[1]}", "",
         "Synthetic analysis (placeholder). C/E ratios are as the simulator reported them; the C/E calculation and the "
         "observation-point convention await engineering confirmation.", "",
         "| Pass | Observation point | C/E " + labels[0] + " | C/E " + labels[1] + " | C/E difference | Centre front difference (mm) | Edge front difference (mm) |",
         "|---|---|---|---|---|---|---|"]
for r in rows:
    lines.append(f"| {r['pass']} | {r['observation_point']} | {fmt(r['first_ce_ratio'])} | {fmt(r['second_ce_ratio'])} | "
                 f"{fmt(r['ce_ratio_difference'])} | {fmt(r['front_center_difference_mm'])} | {fmt(r['front_edge_difference_mm'])} |")
lines.append("")
if largest:
    lines.append(f"**Largest C/E difference:** pass {largest['pass']} ({largest['observation_point']}): "
                 f"{fmt(largest['first_ce_ratio'])} vs {fmt(largest['second_ce_ratio'])}, a difference of "
                 f"{fmt(abs(largest['ce_ratio_difference']))}.")
else:
    lines.append("**Largest C/E difference:** unavailable (the results report no C/E ratio at a shared observation point).")
if unmatched:
    lines += ["", "## Not compared (no matching pass and observation point in the other result)", ""]
    lines += [f"- {label}: pass {key[0]} at {key[1]}" for label, key in unmatched]
lines += ["", "## Void indicators (reported separately)", ""]
any_voids = False
for label, doc in ((labels[0], first), (labels[1], second)):
    for p in doc["passes"]:
        for v in (p.get("void_indicators") or []) if isinstance(p, dict) else []:
            any_voids = True
            lines.append(f"- {label}, pass {p.get('pass')} ({p.get('observation_point')}): {v.get('indicator', 'indicator')} "
                         f"{v.get('id', '')} at {v.get('region', 'an unreported region')}, level {v.get('level', 'unreported')}")
if not any_voids:
    lines.append("- None reported.")
with open(os.path.join(OUTPUT, "recipe-comparison.md"), "w", encoding="utf-8") as f:
    f.write("\n".join(lines) + "\n")
print("compared", len(rows), "passes; largest C/E difference at pass", largest["pass"] if largest else "unavailable", "; not compared:", len(unmatched))
