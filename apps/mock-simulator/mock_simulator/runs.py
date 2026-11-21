"""Run lifecycle. A run's state is computed from its submit time and its parameters, so it needs no background thread.

Timeline: queued for `mock_queue_s`, then running for `mock_duration_s`, then succeeded (or failed with
`mock_failure`). `timeout_s` shorter than the duration fails the run with category `timeout` at that point. An
accepted cancel ends the run as `cancelled` shortly after the request (asynchronously, as the contract says).
"""

from __future__ import annotations

import json
import threading
import time
import uuid
from dataclasses import dataclass, field, replace
from datetime import datetime, timezone
from typing import Any, Callable

from . import outputs
from .contract import SIMULATOR_VERSION

CANCEL_DELAY_S = 0.05
DEFAULT_RETENTION_S = 86400

FAILURES = {
    "solver_diverged": {
        "category": "simulator_failure",
        "code": "solver_diverged",
        "message": "Mock solver diverged (test-only failure).",
        "retryable": False,
    },
    "worker_lost": {
        "category": "infrastructure",
        "code": "worker_lost",
        "message": "Mock simulator worker was lost (test-only failure).",
        "retryable": True,
    },
}


def iso(t: float | None) -> str | None:
    if t is None:
        return None
    return datetime.fromtimestamp(t, tz=timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def canonical(manifest: dict[str, Any]) -> str:
    return json.dumps(manifest, sort_keys=True, separators=(",", ":"))


@dataclass(frozen=True)
class Run:
    run_id: str
    idempotency_key: str
    manifest_key: str
    created: float
    parameters: dict[str, Any]
    timeout_s: int | None
    retention_s: int
    artifacts: list[outputs.Artifact]
    platform_ref: dict[str, Any] | None
    cancel_at: float | None = None

    @property
    def start(self) -> float:
        return self.created + float(self.parameters.get("mock_queue_s", 0))

    @property
    def duration(self) -> float:
        return float(self.parameters.get("mock_duration_s", 1))

    def outcome(self) -> tuple[str, float, dict[str, Any] | None]:
        """The terminal status this run reaches, when, and its error."""
        if self.cancel_at is not None:
            return "cancelled", self.cancel_at, {
                "category": "cancelled",
                "code": "cancelled",
                "message": "The run was cancelled on request.",
                "retryable": False,
            }
        if self.timeout_s is not None and self.timeout_s < self.duration:
            return "failed", self.start + self.timeout_s, {
                "category": "timeout",
                "code": "timeout",
                "message": f"The run exceeded timeout_s ({self.timeout_s} s).",
                "retryable": False,
            }
        failure = self.parameters.get("mock_failure", "none")
        if failure != "none":
            return "failed", self.start + self.duration, dict(FAILURES[failure])
        return "succeeded", self.start + self.duration, None

    def status_at(self, now: float) -> str:
        status, ends, _ = self.outcome()
        if now >= ends:
            return status
        return "running" if now >= self.start else "queued"

    def ended_at(self, now: float) -> float | None:
        _, ends, _ = self.outcome()
        return ends if now >= ends else None

    def resource(self, now: float) -> dict[str, Any]:
        status = self.status_at(now)
        terminal = status in ("succeeded", "failed", "cancelled")
        _, ends, error = self.outcome()
        # A run cancelled while still queued never started.
        started = self.start if self.start <= now and (self.cancel_at is None or self.start < ends) else None
        if started is None:
            progress = 0.0
        elif status == "succeeded":
            progress = 1.0
        else:
            elapsed = min(now, ends) - self.start
            progress = 1.0 if self.duration == 0 else max(0.0, min(1.0, elapsed / self.duration))
        return {
            "run_id": self.run_id,
            "status": status,
            "progress": round(progress, 4),
            "simulator_version": SIMULATOR_VERSION,
            "created_at": iso(self.created),
            "started_at": iso(started),
            "ended_at": iso(ends) if terminal else None,
            "cancel_requested": self.cancel_at is not None,
            "error": error if terminal else None,
            **({"platform_ref": self.platform_ref} if self.platform_ref is not None else {}),
        }


class StoreFull(Exception):
    """The mock reached its in-memory run limit."""


def monotonic_wall_clock() -> Callable[[], float]:
    """Keep UTC timestamps while advancing run time independently of wall-clock adjustments."""
    epoch, tick = time.time(), time.monotonic()
    return lambda: epoch + (time.monotonic() - tick)


@dataclass
class RunStore:
    clock: Callable[[], float] = field(default_factory=monotonic_wall_clock)
    capacity: int = 256
    runs: dict[str, Run] = field(default_factory=dict)
    by_key: dict[str, str] = field(default_factory=dict)
    lock: threading.Lock = field(default_factory=threading.Lock)

    def purge(self) -> None:
        """Drop terminal runs past their retention (simulator-side storage is temporary)."""
        with self.lock:
            self._purge(self.clock())

    def _purge(self, now: float) -> None:
        for run_id in list(self.runs):
            self._find(run_id, now)

    def _find(self, run_id: str, now: float) -> Run | None:
        run = self.runs.get(run_id)
        if run is not None:
            ended = run.ended_at(now)
            if ended is not None and now - ended >= run.retention_s:
                self._remove(run_id)
                return None
        return run

    def _remove(self, run_id: str) -> None:
        run = self.runs.pop(run_id)
        del self.by_key[run.idempotency_key]

    def replay(self, idempotency_key: str, manifest: dict[str, Any]) -> tuple[str, Run, float] | None:
        with self.lock:
            return self._replay(idempotency_key, canonical(manifest))

    def _replay(self, idempotency_key: str, manifest_key: str) -> tuple[str, Run, float] | None:
        existing = self.by_key.get(idempotency_key)
        if existing is None:
            return None
        now = self.clock()
        run = self._find(existing, now)
        if run is None:
            return None
        return ("replayed" if run.manifest_key == manifest_key else "conflict"), run, now

    def submit(self, idempotency_key: str, manifest: dict[str, Any]) -> tuple[str, Run, float]:
        """Return the outcome, run and snapshot time, with outputs computed from hashes and parameters."""
        key = canonical(manifest)
        with self.lock:
            replay = self._replay(idempotency_key, key)
            if replay is not None:
                return replay
            if len(self.runs) >= self.capacity:
                self._purge(self.clock())
            if len(self.runs) >= self.capacity:
                raise StoreFull
            inputs = {i["name"]: i["sha256"] for i in manifest["inputs"]}
            parameters = manifest["parameters"]
            run = Run(
                run_id=f"msim_{uuid.uuid4().hex}",
                idempotency_key=idempotency_key,
                manifest_key=key,
                created=self.clock(),
                parameters=parameters,
                timeout_s=manifest.get("timeout_s"),
                retention_s=manifest.get("retention_s", DEFAULT_RETENTION_S),
                artifacts=outputs.compute(inputs, parameters),
                platform_ref=manifest.get("platform_ref"),
            )
            self.runs[run.run_id] = run
            self.by_key[idempotency_key] = run.run_id
            return "created", run, self.clock()

    def snapshot(self, run_id: str) -> tuple[Run | None, float]:
        """Capture the immutable run and status time under the same lock as cancellation."""
        with self.lock:
            now = self.clock()
            return self._find(run_id, now), now

    def cancel(self, run_id: str) -> tuple[str, Run | None, float]:
        """Return the cancellation outcome, run and snapshot time."""
        with self.lock:
            now = self.clock()
            run = self._find(run_id, now)
            if run is None:
                return "not_found", None, now
            status = run.status_at(now)
            if status in ("succeeded", "failed", "cancelled"):
                return "terminal", run, now
            if run.cancel_at is not None:
                return "accepted", run, now
            if status == "running" and run.parameters.get("mock_ignore_cancel", False):
                return "not_cancellable", run, now
            end = run.outcome()[1]
            cancel_at = min(now + CANCEL_DELAY_S, run.start if status == "queued" else end)
            run = replace(run, cancel_at=cancel_at)
            self.runs[run_id] = run
            return "accepted", run, now

    def delete(self, run_id: str) -> str:
        """'deleted' (or already absent) | 'not_terminal'."""
        with self.lock:
            now = self.clock()
            run = self._find(run_id, now)
            if run is None:
                return "deleted"
            if run.status_at(now) not in ("succeeded", "failed", "cancelled"):
                return "not_terminal"
            self._remove(run_id)
            return "deleted"
