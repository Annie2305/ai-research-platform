"""Deterministic outputs: artefact bytes are a pure function of the input hashes and the parameters.

Nothing here reads the clock, the run ID or any random source. A submit whose inputs match a fixture case in
`fixtures/cases.json` (by SHA-256 of each input) gets that case's synthetic per-pass results; any other inputs get
generic results derived from their hashes.
"""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .contract import TEST_PARAMETERS

FIXTURES_DIR = Path(__file__).resolve().parents[1] / "fixtures"
SAMPLE_INTERVAL_S = 0.5
# Share of a pass's fill reached by the end of its dispense; the rest settles during the dwell.
DISPENSE_SHARE = 0.85

NOTICE = (
    "Synthetic Mock Simulator output; not real process data. "
    "C/E ratio is as reported by the simulator; its calculation and the observation-point convention await "
    "engineering confirmation."
)


@dataclass(frozen=True)
class Artifact:
    name: str
    media_type: str
    data: bytes
    description: str

    @property
    def sha256(self) -> str:
        return hashlib.sha256(self.data).hexdigest()


def _sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def load_cases() -> dict[tuple[tuple[str, str], ...], dict[str, Any]]:
    """Fixture cases keyed by their sorted (input name, sha256) pairs."""
    with open(FIXTURES_DIR / "cases.json", encoding="utf-8") as handle:
        catalogue = json.load(handle)
    cases = {}
    for case_id, case in catalogue["cases"].items():
        key = tuple(sorted((name, _sha256_file(FIXTURES_DIR / rel)) for name, rel in case["inputs"].items()))
        cases[key] = {"id": case_id, **case}
    return cases


_CASES = load_cases()


def output_parameters(parameters: dict[str, Any]) -> dict[str, Any]:
    """The parameters that shape outputs: everything except the test-only controls, with defaults applied."""
    shaped = {k: v for k, v in parameters.items() if k not in TEST_PARAMETERS}
    shaped.setdefault("detail", "summary")
    return shaped


def _generic_passes(inputs: dict[str, str]) -> list[dict[str, Any]]:
    digest = hashlib.sha256(json.dumps(sorted(inputs.items())).encode()).digest()
    fill = (35 + digest[0] % 200 / 10, min(99.0, 85 + digest[1] % 140 / 10))
    edge = (6 + digest[2] % 40 / 10, 14 + digest[4] % 40 / 10)
    ce = (1 + digest[3] % 50 / 100, 1 + digest[5] % 30 / 100)
    passes = []
    for i in range(2):
        center = round(edge[i] * ce[i], 2)
        voids = []
        if i == 1 and digest[6] % 4 == 0:
            voids = [{"id": "V1", "region": "far edge", "indicator": "trapped_air_risk", "level": "low"}]
        passes.append(
            {
                "pass": i + 1,
                "dispense_s": 4.0,
                "dwell_s": 2.0,
                "fill_percent": round(fill[i], 1),
                "front_distance_mm": {"center": center, "edge": round(edge[i], 2)},
                "ce_ratio": round(center / edge[i], 2),
                "void_indicators": voids,
            }
        )
    return passes


def _timeseries_csv(passes: list[dict[str, Any]]) -> bytes:
    """Fill and front distances every SAMPLE_INTERVAL_S, reaching each pass's snapshot at the end of its dwell."""
    rows = ["t_s,pass,phase,fill_percent,front_center_mm,front_edge_mm,ce_ratio"]
    prev = (0.0, 0.0, 0.0)
    step = 0
    for p in passes:
        target = (p["fill_percent"], p["front_distance_mm"]["center"], p["front_distance_mm"]["edge"])
        dispense_steps = round(p["dispense_s"] / SAMPLE_INTERVAL_S)
        dwell_steps = round(p["dwell_s"] / SAMPLE_INTERVAL_S)
        total = dispense_steps + dwell_steps
        first = 0 if step == 0 else 1
        for k in range(first, total + 1):
            if k <= dispense_steps:
                phase, share = "dispense", DISPENSE_SHARE * k / dispense_steps
            else:
                phase, share = "dwell", DISPENSE_SHARE + (1 - DISPENSE_SHARE) * (k - dispense_steps) / dwell_steps
            values = [prev[i] + (target[i] - prev[i]) * share for i in range(3)]
            ce = f"{values[1] / values[2]:.2f}" if values[2] > 0 else ""
            t = (step + k) * SAMPLE_INTERVAL_S
            rows.append(f"{t:.1f},{p['pass']},{phase},{values[0]:.2f},{values[1]:.2f},{values[2]:.2f},{ce}")
        step += total
        prev = target
    return ("\n".join(rows) + "\n").encode()


def compute(inputs: dict[str, str], parameters: dict[str, Any]) -> list[Artifact]:
    """Artefacts for a run whose inputs have these SHA-256 hashes (by input name)."""
    shaped = output_parameters(parameters)
    case = _CASES.get(tuple(sorted(inputs.items())))
    passes = case["passes"] if case else _generic_passes(inputs)
    detailed = shaped["detail"] == "detailed"
    result = {
        "synthetic": True,
        "notice": NOTICE,
        "simulator": "mock",
        "case": case["id"] if case else "generic",
        "case_label": case["label"] if case else "Generic deterministic result (inputs match no fixture case)",
        "inputs": dict(sorted(inputs.items())),
        "parameters": shaped,
        "passes": [{**p, "observation_point": f"after_pass_{p['pass']}_dwell"} for p in passes],
        "time_series": (
            {"available": True, "artifact": "timeseries.csv", "sample_interval_s": SAMPLE_INTERVAL_S}
            if detailed
            else {"available": False, "reason": "detail=summary returns per-pass snapshots only"}
        ),
    }
    if case and "matched_observation_point" in case:
        result["matched_observation_point"] = case["matched_observation_point"]
    artifacts = [
        Artifact(
            "result.json",
            "application/json",
            (json.dumps(result, indent=2, sort_keys=True) + "\n").encode(),
            "Synthetic per-pass results: fill %, front distances, C/E ratio and void indicators at each observation point.",
        )
    ]
    if detailed:
        artifacts.append(
            Artifact(
                "timeseries.csv",
                "text/csv",
                _timeseries_csv(passes),
                "Synthetic time series of fill % and flow-front distances, sampled every 0.5 s.",
            )
        )
    return artifacts
