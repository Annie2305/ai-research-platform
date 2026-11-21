"""The Simulator Service contract, read from docs/api/simulator-service.openapi.yaml (ADR-018).

The mock validates submit requests against the document's schemas, and declares its parameters as a JSON Schema
(2020-12) in /v1/capabilities. The OpenAPI document stays the single source of truth: nothing here restates it.
"""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any

import yaml
from jsonschema import Draft202012Validator
from referencing import Registry, Resource
from referencing.jsonschema import DRAFT202012

SIMULATOR = "mock"
SIMULATOR_VERSION = "mock-1.0.0"

_DOC_URI = "urn:arp:simulator-service.openapi"


def openapi_path() -> Path:
    """`SIMULATOR_OPENAPI_PATH` (the image copies the document next to the app), else the repository copy."""
    configured = os.environ.get("SIMULATOR_OPENAPI_PATH")
    if configured:
        return Path(configured)
    return Path(__file__).resolve().parents[3] / "docs" / "api" / "simulator-service.openapi.yaml"


# Inputs the mock accepts. All three are required: a run uses a layout, a dispensing recipe and material properties.
MAX_INPUT_BYTES = 8 * 1024 * 1024
MAX_REQUEST_BYTES = 32 * 1024 * 1024
ACCEPTED_INPUTS = [
    {"name": "layout", "media_types": ["application/json"], "required": True, "max_bytes": MAX_INPUT_BYTES},
    {"name": "recipe", "media_types": ["application/json"], "required": True, "max_bytes": MAX_INPUT_BYTES},
    {"name": "material", "media_types": ["application/json"], "required": True, "max_bytes": MAX_INPUT_BYTES},
]

# `RunManifest.parameters` for the mock. `detail` is the only physical-output parameter. The `mock_*` parameters are
# test-only controls (spec, Simulator Service contract [P]): duration, failure and ignoring cancel; a timeout comes
# from `RunManifest.timeout_s` shorter than `mock_duration_s`.
PARAMETERS_SCHEMA: dict[str, Any] = {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "additionalProperties": False,
    "properties": {
        "detail": {
            "enum": ["summary", "detailed"],
            "default": "summary",
            "description": "summary: per-pass snapshots in result.json (Quick preview). detailed: adds timeseries.csv (Detailed run).",
        },
        "mock_duration_s": {
            "type": "number",
            "minimum": 0,
            "maximum": 3600,
            "default": 1,
            "description": "Test only. Seconds the run spends running before it finishes.",
        },
        "mock_queue_s": {
            "type": "number",
            "minimum": 0,
            "maximum": 3600,
            "default": 0,
            "description": "Test only. Seconds the run stays queued before it starts.",
        },
        "mock_failure": {
            "enum": ["none", "solver_diverged", "worker_lost"],
            "default": "none",
            "description": "Test only. solver_diverged: fails with simulator_failure. worker_lost: fails with infrastructure (retryable).",
        },
        "mock_ignore_cancel": {
            "type": "boolean",
            "default": False,
            "description": "Test only. A running run refuses cancellation with 409 not_cancellable.",
        },
    },
}

TEST_PARAMETERS = ("mock_duration_s", "mock_queue_s", "mock_failure", "mock_ignore_cancel")


class Contract:
    def __init__(self, path: Path | None = None) -> None:
        self.path = path or openapi_path()
        with open(self.path, encoding="utf-8") as handle:
            self.document = yaml.safe_load(handle)
        self.version: str = self.document["info"]["version"]
        resource = Resource(contents=self.document, specification=DRAFT202012)
        self._registry = Registry().with_resource(_DOC_URI, resource)
        self.manifest = self._validator("/components/schemas/RunManifest")
        self.idempotency_key = self._validator("/components/parameters/IdempotencyKey/schema")
        self.request_id = self._validator("/components/parameters/RequestId/schema")
        self.parameters = Draft202012Validator(PARAMETERS_SCHEMA, format_checker=Draft202012Validator.FORMAT_CHECKER)

    def _validator(self, pointer: str) -> Draft202012Validator:
        return Draft202012Validator(
            {"$ref": f"{_DOC_URI}#{pointer}"},
            registry=self._registry,
            format_checker=Draft202012Validator.FORMAT_CHECKER,
        )

    def capabilities(self) -> dict[str, Any]:
        return {
            "simulator": SIMULATOR,
            "simulator_version": SIMULATOR_VERSION,
            "contract_version": self.version,
            "parameters_schema": PARAMETERS_SCHEMA,
            "accepted_inputs": ACCEPTED_INPUTS,
            "supports_cancel": True,
            "max_request_bytes": MAX_REQUEST_BYTES,
        }


def schema_errors(validator: Draft202012Validator, value: Any) -> list[str]:
    """Readable messages for every schema violation (empty when valid), with the path of each."""
    errors = sorted(validator.iter_errors(value), key=lambda e: list(e.absolute_path))
    return [f"{'/'.join(str(p) for p in e.absolute_path) or '(root)'}: {e.message}" for e in errors][:20]
