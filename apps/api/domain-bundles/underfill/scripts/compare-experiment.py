# PLACEHOLDER (ticket 36, from ticket 35's "compare a simulation with a static experiment"). Synthetic analysis; not
# confidential. The observation-point convention awaits engineering confirmation.
#
# Inputs: /input/simulation_result, a simulation's result.json (the Simulator Service output: "passes" with
# "observation_point", "fill_percent" and "front_distance_mm", and "matched_observation_point" when the simulator names
# one), and /input/experiment, a static inspection (synthetic format, pending confirmation):
#   {"kind": "static_inspection", "observation_points": [{"observation_point": "after_pass_2_dwell",
#     "fill_percent": 96.0, "front_distance_mm": {"center": ..., "edge": ...}}]}   (front distances optional)
# Arguments: /input/.platform/args.json ("experiment" holds the experiment's file version ID; optional
# "observation_point" and "pass"). When the observation point's label occurs in more than one pass, the pass must be
# given (the argument, or "pass" in the experiment's entry); otherwise the comparison is refused, never guessed.
# Outputs: /output/experiment-comparison.csv (one row per metric) and /output/experiment-comparison.md. A metric whose
# data is missing is reported as unavailable, never estimated: flow speed and fill time need time-resolved data, which
# a static inspection doesn't have.
import csv
import json
import os
import sys

INPUT = "/input"
OUTPUT = "/output"


def fail(message):
    print(message, file=sys.stderr)
    sys.exit(1)


def load(name, what):
    try:
        with open(os.path.join(INPUT, name), encoding="utf-8") as f:
            doc = json.load(f)
    except (OSError, ValueError) as e:
        fail(f"{name}: not a readable {what} ({e})")
    if not isinstance(doc, dict):
        fail(f"{name}: not a {what}")
    return doc


def number(value):
    return value if isinstance(value, (int, float)) and not isinstance(value, bool) else None


def fmt(value):
    return "" if value is None else f"{value:g}"


with open(os.path.join(INPUT, ".platform", "args.json"), encoding="utf-8") as f:
    args = json.load(f)
simulation = load("simulation_result", "simulation result.json")
experiment = load("experiment", "static inspection file")
if not isinstance(simulation.get("passes"), list):
    fail("simulation_result: not a simulation result.json (no 'passes' list)")
if not isinstance(experiment.get("observation_points"), list):
    fail("experiment: not a static inspection file (no 'observation_points' list)")

def labelled(entries):
    return [p for p in entries if isinstance(p, dict) and isinstance(p.get("observation_point"), str) and p["observation_point"]]


sim_entries, exp_entries = labelled(simulation["passes"]), labelled(experiment["observation_points"])
sim_labels = list(dict.fromkeys(p["observation_point"] for p in sim_entries))
exp_labels = list(dict.fromkeys(p["observation_point"] for p in exp_entries))
point = args.get("observation_point") or simulation.get("matched_observation_point")
if not point:
    shared = [label for label in sim_labels if label in exp_labels]
    point = shared[-1] if shared else None
if not point or point not in sim_labels or point not in exp_labels:
    fail(f"No matched observation point: the simulation has {sorted(sim_labels)}, the experiment {sorted(exp_labels)}"
         + (f", and {point} was asked for" if point else ""))

# A label alone may name more than one pass (for example "after_dwell" after every pass): then the pass decides, from
# the "pass" argument or the experiment's own "pass", and the comparison is refused rather than guessed.
sim_at = [p for p in sim_entries if p["observation_point"] == point]
exp_at = [p for p in exp_entries if p["observation_point"] == point]
exp_passes = {p.get("pass") for p in exp_at if p.get("pass") is not None}
wanted = args.get("pass")
if wanted is None and len(exp_passes) == 1 and len(exp_at) == 1:
    wanted = next(iter(exp_passes))
if wanted is not None:
    sim_at = [p for p in sim_at if p.get("pass") == wanted]
    exp_at = [p for p in exp_at if p.get("pass") in (wanted, None)]
if len(sim_at) != 1 or len(exp_at) != 1:
    sim_passes = sorted(str(p.get("pass")) for p in sim_entries if p["observation_point"] == point)
    if wanted is None:
        fail(f"The observation point {point} occurs more than once (simulation passes {', '.join(sim_passes)}; "
             f"{len([p for p in exp_entries if p['observation_point'] == point])} experiment entries): give the pass, "
             "as the pass argument or as \"pass\" in the experiment's observation point, so the right pass is compared")
    fail(f"No single entry for pass {wanted} at {point}: the simulation has passes {', '.join(sim_passes) or 'none'} there")
sim, exp = sim_at[0], exp_at[0]
compared_pass = sim.get("pass")

rows = []


def compare(metric, unit, simulated, measured, difference_unit):
    if simulated is None or measured is None:
        missing = "simulation" if simulated is None else "experiment"
        rows.append({"metric": metric, "unit": unit, "simulated": simulated, "measured": measured, "difference": None,
                     "difference_unit": difference_unit, "status": "unavailable", "note": f"no {metric} in the {missing} at {point}"})
    else:
        rows.append({"metric": metric, "unit": unit, "simulated": simulated, "measured": measured,
                     "difference": round(simulated - measured, 4), "difference_unit": difference_unit, "status": "compared", "note": ""})


compare("fill_percent", "%", number(sim.get("fill_percent")), number(exp.get("fill_percent")), "percentage points")
sf, ef = sim.get("front_distance_mm") or {}, exp.get("front_distance_mm") or {}
compare("front_distance_center", "mm", number(sf.get("center")), number(ef.get("center")), "mm")
compare("front_distance_edge", "mm", number(sf.get("edge")), number(ef.get("edge")), "mm")
for metric, unit in (("flow_speed", "mm/s"), ("fill_time", "s")):
    rows.append({"metric": metric, "unit": unit, "simulated": None, "measured": None, "difference": None, "difference_unit": unit,
                 "status": "unavailable", "note": "needs time-resolved data; a static inspection has none"})

columns = ["metric", "unit", "simulated", "measured", "difference", "difference_unit", "status", "note"]
with open(os.path.join(OUTPUT, "experiment-comparison.csv"), "w", encoding="utf-8", newline="") as f:
    w = csv.writer(f)
    w.writerow(["observation_point"] + columns)
    for r in rows:
        w.writerow([point] + [fmt(r[c]) if isinstance(r[c], (int, float)) else ("" if r[c] is None else r[c]) for c in columns])

fill = rows[0]
if fill["status"] == "compared":
    d = fill["difference"]
    direction = "lower than" if d < 0 else "higher than" if d > 0 else "equal to"
    headline = (f"Simulated fill is {fmt(fill['simulated'])}% vs {fmt(fill['measured'])}% measured: "
                f"{fmt(abs(d))} percentage points {direction} the experiment." if d else
                f"Simulated fill equals the measured {fmt(fill['measured'])}%.")
else:
    headline = f"Fill percentage is unavailable: {fill['note']}."
experiment_version = args.get("experiment", "unknown")
lines = ["# Simulation vs static experiment", "",
         "Synthetic analysis (placeholder). The observation-point convention awaits engineering confirmation.", "",
         f"- Observation point: {point}" + (f" (pass {compared_pass})" if compared_pass is not None else ""),
         f"- Experiment file version: {experiment_version}",
         f"- Simulation file version: {args.get('simulation_result', 'unknown')}", "",
         f"**{headline}**", "",
         "| Metric | Simulated | Measured | Difference | Status |", "|---|---|---|---|---|"]
for r in rows:
    diff = "" if r["difference"] is None else f"{fmt(r['difference'])} {r['difference_unit']}"
    lines.append(f"| {r['metric']} ({r['unit']}) | {fmt(r['simulated']) or '—'} | {fmt(r['measured']) or '—'} | {diff or '—'} | "
                 f"{r['status']}{(': ' + r['note']) if r['note'] else ''} |")
with open(os.path.join(OUTPUT, "experiment-comparison.md"), "w", encoding="utf-8") as f:
    f.write("\n".join(lines) + "\n")
print(headline)
