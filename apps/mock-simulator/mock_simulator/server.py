"""HTTP server for the Simulator Service contract (docs/api/simulator-service.openapi.yaml).

Standard library only (`http.server`); the job-worker is the only client. Every operation except `/v1/health` needs
the job-worker's bearer token; the mock stores only its SHA-256 verifier (security-boundaries §6).
"""

from __future__ import annotations

import hashlib
import hmac
import json
import math
import re
from email.parser import BytesHeaderParser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import unquote, urlsplit

from .contract import ACCEPTED_INPUTS, MAX_REQUEST_BYTES, SIMULATOR_VERSION, Contract, schema_errors
from .runs import Run, RunStore, StoreFull

JSON = "application/json"
REQUEST_TIMEOUT_S = 10
MAX_CHUNK_LINE_BYTES = 8192
MAX_CHUNK_FRAMING_BYTES = 1024 * 1024


def finite_number(text: str) -> float:
    value = float(text)
    if not math.isfinite(value):
        raise ValueError("Non-finite JSON number")
    return value


class ApiError(Exception):
    def __init__(self, status: int, category: str, code: str, message: str, *, retryable: bool = False,
                 details: dict[str, Any] | None = None) -> None:
        super().__init__(message)
        self.status = status
        self.body: dict[str, Any] = {"category": category, "code": code, "message": message, "retryable": retryable}
        if details:
            self.body["details"] = details


def invalid(code: str, message: str, status: int = 422, **details: Any) -> ApiError:
    return ApiError(status, "input_validation", code, message, details=details or None)


def parse_multipart(content_type: str, body: bytes) -> list[tuple[str | None, str | None, str | None, bytes]]:
    """(field name, filename, content type, bytes) for each part. Binary-safe: splits on CRLF + delimiter only."""
    header = BytesHeaderParser().parsebytes(f"Content-Type: {content_type}\r\n\r\n".encode("latin-1"))
    if header.get_content_type() != "multipart/form-data" or not header.get_param("boundary"):
        raise invalid("invalid_request", "The body must be multipart/form-data with a boundary.", 400)
    delimiter = b"\r\n--" + str(header.get_param("boundary")).encode("latin-1")
    pattern = re.compile(re.escape(delimiter) + rb"(?:(--)[ \t]*(?:\r\n|\Z)|[ \t]*\r\n)")
    body = b"\r\n" + body
    parts = []
    start = None
    for match in pattern.finditer(body):
        if start is not None:
            head, separator, content = body[start:match.start()].partition(b"\r\n\r\n")
            if not separator:
                break
            headers = BytesHeaderParser().parsebytes(head + b"\r\n\r\n")
            name = headers.get_param("name", header="content-disposition")
            filename = headers.get_filename()
            media = headers.get_content_type() if headers.get("content-type") else None
            parts.append((str(name) if name else None, filename, media, content))
        if match.group(1):
            return parts
        start = match.end()
    raise invalid("invalid_request", "Malformed multipart body.", 400)


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "mock-simulator"
    timeout = REQUEST_TIMEOUT_S
    server: "SimulatorServer"

    def version_string(self) -> str:
        return self.server_version

    # --- plumbing -------------------------------------------------------------------------------------------------

    def _send(self, status: int, body: bytes | None, content_type: str = JSON, headers: dict[str, str] | None = None) -> None:
        self.send_response(status)
        self.send_header("X-Simulator-Version", SIMULATOR_VERSION)
        for name, value in (headers or {}).items():
            self.send_header(name, value)
        if body is not None:
            self.send_header("Content-Type", content_type)
        if status != 204:
            self.send_header("Content-Length", str(len(body or b"")))
        if self.close_connection:
            self.send_header("Connection", "close")
        self.end_headers()
        if body:
            self.wfile.write(body)

    def _json(self, status: int, value: Any, headers: dict[str, str] | None = None) -> None:
        self._send(status, json.dumps(value).encode(), JSON, headers)

    def _close_with_unread_body(self) -> None:
        if self.headers.get("Content-Length") not in (None, "0") or self.headers.get("Transfer-Encoding"):
            self.close_connection = True

    def _authenticate(self) -> None:
        header = self.headers.get("Authorization")
        if not header:
            raise ApiError(401, "authentication", "missing_token", "A bearer service token is required.")
        scheme, _, token = header.partition(" ")
        token = token.strip()
        presented = hashlib.sha256(token.encode()).hexdigest()
        if scheme.lower() != "bearer" or not token or not hmac.compare_digest(presented, self.server.token_sha256):
            raise ApiError(401, "authentication", "invalid_token", "The service token is not valid.")

    def _handle(self, method: str) -> None:
        try:
            try:
                path = urlsplit(self.path).path
            except ValueError:
                self.close_connection = True
                raise invalid("invalid_request", "Malformed request target.", 400) from None
            if method == "GET" and path == "/v1/health":
                self._close_with_unread_body()
                return self._json(200, {"status": "ok"})
            try:
                self._authenticate()
            except ApiError:
                self._close_with_unread_body()
                raise
            if method == "POST" and path == "/v1/runs":
                return self._submit()
            self._close_with_unread_body()
            self._route(method, path)
        except ApiError as e:
            headers = {"WWW-Authenticate": 'Bearer realm="simulator"'} if e.status == 401 else None
            self._json(e.status, e.body, headers)

    def do_GET(self) -> None:  # noqa: N802 (http.server naming)
        self._handle("GET")

    def do_POST(self) -> None:  # noqa: N802
        self._handle("POST")

    def do_DELETE(self) -> None:  # noqa: N802
        self._handle("DELETE")

    def do_PUT(self) -> None:  # noqa: N802
        self._handle("PUT")

    def do_PATCH(self) -> None:  # noqa: N802
        self._handle("PATCH")

    # --- routes ---------------------------------------------------------------------------------------------------

    _RUN = re.compile(r"^/v1/runs/([^/]+)(/cancel|/results|/artifacts/([^/]+))?$")

    def _route(self, method: str, path: str) -> None:
        if method == "GET" and path == "/v1/capabilities":
            return self._json(200, self.server.contract.capabilities())
        match = self._RUN.match(path)
        if not match:
            raise ApiError(404, "not_found", "route_not_found", "No such operation.")
        run_id, suffix, artifact = unquote(match.group(1)), match.group(2), match.group(3)
        if method == "GET" and suffix is None:
            run, now = self._run(run_id)
            return self._json(200, run.resource(now))
        if method == "DELETE" and suffix is None:
            if self.server.store.delete(run_id) == "not_terminal":
                raise ApiError(409, "conflict", "run_not_terminal", "Only a terminal run's data can be deleted.")
            return self._send(204, None)
        if method == "POST" and suffix == "/cancel":
            return self._cancel(run_id)
        if method == "GET" and suffix == "/results":
            return self._results(run_id)
        if method == "GET" and artifact is not None:
            return self._artifact(run_id, unquote(artifact))
        raise ApiError(404, "not_found", "route_not_found", "No such operation.")

    def _run(self, run_id: str) -> tuple[Run, float]:
        run, now = self.server.store.snapshot(run_id)
        if run is None:
            raise ApiError(404, "not_found", "run_not_found", "No such run.")
        return run, now

    def _cancel(self, run_id: str) -> None:
        outcome, run, now = self.server.store.cancel(run_id)
        if outcome == "not_found":
            raise ApiError(404, "not_found", "run_not_found", "No such run.")
        if outcome == "terminal":
            raise ApiError(409, "conflict", "run_terminal", "The run has already ended.")
        if outcome == "not_cancellable":
            raise ApiError(409, "conflict", "not_cancellable", "This run can't be cancelled while it is running.")
        assert run is not None
        self._json(202, run.resource(now))

    def _results(self, run_id: str) -> None:
        run, now = self._run(run_id)
        if run.status_at(now) != "succeeded":
            raise ApiError(409, "conflict", "run_not_succeeded", "Results exist only for a succeeded run.")
        self._json(200, {
            "run_id": run.run_id,
            "simulator_version": SIMULATOR_VERSION,
            "artifacts": [
                {"name": a.name, "media_type": a.media_type, "size": len(a.data), "sha256": a.sha256,
                 "description": a.description}
                for a in run.artifacts
            ],
        })

    def _artifact(self, run_id: str, name: str) -> None:
        run, now = self._run(run_id)
        found = next((a for a in run.artifacts if a.name == name), None)
        if found is None or run.status_at(now) != "succeeded":
            raise ApiError(404, "not_found", "artifact_not_found", "No such artefact for this run.")
        self._send(200, found.data, "application/octet-stream", {"Digest-SHA256": found.sha256})

    # --- submit ---------------------------------------------------------------------------------------------------

    def _read_body(self) -> bytes:
        lengths = self.headers.get_all("Content-Length", [])
        encodings = self.headers.get_all("Transfer-Encoding", [])
        try:
            if not lengths and len(encodings) == 1 and encodings[0].strip().lower() == "chunked":
                return self._read_chunked()
            if encodings or len(lengths) != 1 or not re.fullmatch(r"[0-9]{1,18}", lengths[0]):
                raise invalid("invalid_framing", "Send one Content-Length or use chunked transfer encoding.", 400)
            length = int(lengths[0])
            self._check_request_size(length)
            body = self.rfile.read(length)
            if len(body) != length:
                raise invalid("invalid_request", "The request body ended early.", 400)
            return body
        except ApiError:
            self.close_connection = True
            raise

    @staticmethod
    def _check_request_size(size: int) -> None:
        if size > MAX_REQUEST_BYTES:
            raise invalid("request_too_large", f"The request exceeds max_request_bytes ({MAX_REQUEST_BYTES}).", 413)

    def _read_chunked(self) -> bytes:
        body = bytearray()
        framing_left = MAX_CHUNK_FRAMING_BYTES
        while True:
            line = self.rfile.readline(MAX_CHUNK_LINE_BYTES + 1)
            size_text = line[:-2].partition(b";")[0]
            if len(line) > MAX_CHUNK_LINE_BYTES or not line.endswith(b"\r\n") or not re.fullmatch(rb"[0-9a-fA-F]{1,16}", size_text):
                raise invalid("invalid_framing", "Invalid chunk size.", 400)
            size = int(size_text, 16)
            framing_left -= len(line) + (2 if size else 0)
            if framing_left < 0:
                raise invalid("invalid_framing", "Chunk framing exceeds its byte limit.", 400)
            if size == 0:
                self._read_trailers(min(framing_left, MAX_CHUNK_LINE_BYTES))
                return bytes(body)
            self._check_request_size(len(body) + size)
            chunk = self.rfile.read(size)
            if len(chunk) != size or self.rfile.read(2) != b"\r\n":
                raise invalid("invalid_framing", "Incomplete chunk.", 400)
            body.extend(chunk)

    def _read_trailers(self, remaining: int) -> None:
        while remaining >= 2:
            line = self.rfile.readline(remaining + 1)
            if line == b"\r\n":
                return
            if len(line) > remaining or not line.endswith(b"\r\n") or b":" not in line:
                break
            remaining -= len(line)
        raise invalid("invalid_framing", "Invalid chunk trailers.", 400)

    def _submit(self) -> None:
        contract = self.server.contract
        body = self._read_body()

        key = self.headers.get("Idempotency-Key")
        if key is None or schema_errors(contract.idempotency_key, key):
            raise invalid("invalid_idempotency_key", "Idempotency-Key is required (8 to 128 characters).", 400)
        request_id = self.headers.get("X-Request-Id")
        if request_id is not None and schema_errors(contract.request_id, request_id):
            raise invalid("invalid_request_id", "X-Request-Id is at most 128 characters.", 400)

        parts = parse_multipart(self.headers.get("Content-Type", ""), body)
        manifests = [p for p in parts if p[0] == "manifest"]
        files = [p for p in parts if p[0] == "files"]
        if len(manifests) != 1 or len(manifests) + len(files) != len(parts):
            raise invalid("invalid_request", "Send exactly one 'manifest' part and only 'files' parts besides it.", 400)
        if manifests[0][2] != JSON:
            raise invalid("invalid_manifest", "The manifest part must have Content-Type application/json.", 400)
        try:
            manifest = json.loads(manifests[0][3], parse_float=finite_number, parse_constant=finite_number)
            # The idempotency fingerprint also serializes the opaque platform_ref.
            json.dumps(manifest, allow_nan=False)
        except (ValueError, RecursionError):
            raise invalid("invalid_manifest", "The manifest is not valid JSON.", 400) from None
        errors = schema_errors(contract.manifest, manifest)
        if errors:
            raise invalid("invalid_manifest", "The manifest does not match RunManifest.", 400, errors=errors)

        # Idempotency first: a replay with the same key and manifest returns the existing run.
        replay = self.server.store.replay(key, manifest)
        if replay is None:
            self._check_inputs(manifest, files)
            try:
                replay = self.server.store.submit(key, manifest)
            except StoreFull:
                raise ApiError(503, "infrastructure", "capacity_exceeded",
                               "The mock simulator's run store is full.", retryable=True) from None
        outcome, run, now = replay
        if outcome == "conflict":
            raise ApiError(409, "conflict", "idempotency_key_reused",
                           "This Idempotency-Key was used with a different manifest.")
        self._json(201 if outcome == "created" else 200, run.resource(now))

    def _check_inputs(self, manifest: dict[str, Any], files: list[tuple[str | None, str | None, str | None, bytes]]) -> None:
        errors = schema_errors(self.server.contract.parameters, manifest["parameters"])
        if errors:
            raise invalid("invalid_parameters", "parameters do not match Capabilities.parameters_schema.", errors=errors)
        accepted = {i["name"]: i for i in ACCEPTED_INPUTS}
        declared = [i["name"] for i in manifest["inputs"]]
        if len(set(declared)) != len(declared):
            raise invalid("duplicate_input", "Each input name may appear once.")
        for item in manifest["inputs"]:
            spec = accepted.get(item["name"])
            if spec is None:
                raise invalid("unexpected_input", f"Input '{item['name']}' is not accepted.", input=item["name"])
            if item["media_type"] not in spec["media_types"]:
                raise invalid("unsupported_media_type", f"Input '{item['name']}' must be one of {spec['media_types']}.",
                              input=item["name"])
            if item["size"] > spec["max_bytes"]:
                raise invalid("input_too_large", f"Input '{item['name']}' exceeds {spec['max_bytes']} bytes.",
                              input=item["name"])
        for name, spec in accepted.items():
            if spec["required"] and name not in declared:
                raise invalid("missing_input", f"Required input '{name}' is missing.", input=name)
        by_name: dict[str, bytes] = {}
        for _, filename, _, data in files:
            if not filename or filename not in declared:
                raise invalid("unexpected_input", "Every file part's filename must equal an inputs[].name.",
                              input=filename)
            if filename in by_name:
                raise invalid("duplicate_input", f"Input '{filename}' was sent twice.", input=filename)
            by_name[filename] = data
        for item in manifest["inputs"]:
            data = by_name.get(item["name"])
            if data is None:
                raise invalid("missing_input", f"No file part for input '{item['name']}'.", input=item["name"])
            if len(data) != item["size"]:
                raise invalid("size_mismatch", f"Input '{item['name']}' is {len(data)} bytes, not {item['size']}.",
                              input=item["name"])
            if hashlib.sha256(data).hexdigest() != item["sha256"]:
                raise invalid("checksum_mismatch", f"Input '{item['name']}' does not match its sha256.",
                              input=item["name"])


class SimulatorServer(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, address: tuple[str, int], token_sha256: str, contract: Contract | None = None,
                 store: RunStore | None = None) -> None:
        super().__init__(address, Handler)
        self.token_sha256 = token_sha256
        self.contract = contract or Contract()
        self.store = store or RunStore()

    def service_actions(self) -> None:
        self.store.purge()
