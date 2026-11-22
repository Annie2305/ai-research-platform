"""AC-14. Validate observed HTTP responses against the repo's OpenAPI document."""

from __future__ import annotations

import csv
import hashlib
import json
import threading
import unittest
import uuid
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from copy import deepcopy
from http.client import HTTPConnection
from pathlib import Path
from unittest.mock import patch

import yaml
from jsonschema import Draft202012Validator, ValidationError

from mock_simulator.runs import RunStore, monotonic_wall_clock
from mock_simulator.server import Handler, SimulatorServer

ROOT = Path(__file__).resolve().parents[2]
FIXTURES = ROOT / "apps/mock-simulator/fixtures"
DOCUMENT = yaml.safe_load((ROOT / "docs/api/simulator-service.openapi.yaml").read_text())
CASES = json.loads((FIXTURES / "cases.json").read_text())["cases"]
OUTCOMES = json.loads((FIXTURES / "outcomes.json").read_text())["outcomes"]
VALID_TOKEN = "contract-test-" + uuid.uuid4().hex
RUN_PATH = "/v1/runs/{run_id}"
SUBMIT = "/v1/runs"
CAPABILITIES = "/v1/capabilities"
HEALTH = "/v1/health"
CANCEL = RUN_PATH + "/cancel"
RESULTS = RUN_PATH + "/results"
ARTIFACT = RUN_PATH + "/artifacts/{name}"


def resolve(part):
    while "$ref" in part:
        resolved = DOCUMENT
        for segment in part["$ref"].removeprefix("#/").split("/"):
            resolved = resolved[segment.replace("~1", "/").replace("~0", "~")]
        part = resolved
    return part


def validate(schema, value):
    Draft202012Validator(
        {"components": DOCUMENT["components"], **schema},
        format_checker=Draft202012Validator.FORMAT_CHECKER,
    ).validate(value)


def inputs_and_manifest(case="m1_test_1", parameters=None, **kwargs):
    files = {name: (FIXTURES / path).read_bytes() for name, path in CASES[case]["inputs"].items()}
    manifest = {
        "inputs": [
            {"name": name, "sha256": hashlib.sha256(data).hexdigest(), "size": len(data),
             "media_type": "application/json"}
            for name, data in files.items()
        ],
        "parameters": parameters if parameters is not None else {"mock_duration_s": 0},
        **kwargs,
    }
    return files, manifest


def multipart(manifest, files, boundary=None, padding=""):
    boundary = boundary or f"test-{uuid.uuid4().hex}"
    if isinstance(manifest, dict):
        manifest = json.dumps(manifest).encode()
    parts = [(b'Content-Disposition: form-data; name="manifest"\r\nContent-Type: application/json', manifest)]
    parts.extend(
        (f'Content-Disposition: form-data; name="files"; filename="{name}"'.encode(), data)
        for name, data in files.items()
    )
    body = b"".join(
        f"--{boundary}{padding}\r\n".encode() + headers + b"\r\n\r\n" + data + b"\r\n"
        for headers, data in parts
    ) + f"--{boundary}--{padding}\r\n".encode()
    return f'multipart/form-data; boundary="{boundary}"', body


class SimulatorContractTest(unittest.TestCase):
    observed = set()

    @classmethod
    def tearDownClass(cls):
        expected = {
            (method.upper(), path, int(status))
            for path, operations in DOCUMENT["paths"].items()
            for method, operation in operations.items()
            if "responses" in operation
            for status in operation["responses"]
        }
        if expected != cls.observed:
            raise AssertionError(f"Missing responses: {sorted(expected - cls.observed)}")

    def setUp(self):
        self.now = 1_800_000_000.0
        self.server = SimulatorServer(
            ("127.0.0.1", 0), hashlib.sha256(VALID_TOKEN.encode()).hexdigest(),
            store=RunStore(clock=lambda: self.now, capacity=4),
        )
        thread = threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.01})
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
    def call(self, method, template, status, *, token=VALID_TOKEN, body=None, headers=None, **parts):
        path = template.format(**parts)
        headers = dict(headers or {})
        if token is not None:
            headers["Authorization"] = f"Bearer {token}"
        with closing(HTTPConnection("127.0.0.1", self.server.server_port, timeout=4)) as client:
            client.request(method, path, body=body, headers=headers)
            response = client.getresponse()
            raw = response.read()
            expected = (status,) if isinstance(status, int) else status
            self.assertIn(response.status, expected, (method, path, raw[:2000]))
            operation = DOCUMENT["paths"][template][method.lower()]
            contract_response = resolve(operation["responses"][str(response.status)])
            for key, raw_header in contract_response.get("headers", {}).items():
                header = resolve(raw_header)
                value = response.headers.get(key)
                if header.get("required"):
                    self.assertIsNotNone(value, key)
                if value is not None:
                    validate(header["schema"], value)
            self.assertTrue(response.headers["X-Simulator-Version"].startswith("mock-"))
            content = contract_response.get("content")
            value = None
            if content:
                media_type = response.headers.get_content_type()
                self.assertIn(media_type, content)
                value = json.loads(raw) if media_type == "application/json" else raw
                validate(content[media_type]["schema"], value if media_type == "application/json" else raw.decode("latin-1"))
                if isinstance(value, dict) and "simulator_version" in value:
                    self.assertEqual(value["simulator_version"], response.headers["X-Simulator-Version"])
            else:
                self.assertEqual(raw, b"")
                self.assertNotIn("Content-Length", response.headers)
            self.observed.add((method, template, response.status))
            return value, response.headers, response.status

    def submit(self, *, files=None, manifest=None, key=None, status=201, boundary=None, padding="", **kwargs):
        if manifest is None:
            files, manifest = inputs_and_manifest(**kwargs)
        content_type, body = multipart(manifest, files or {}, boundary, padding)
        headers = {"Content-Type": content_type, "Idempotency-Key": key or uuid.uuid4().hex}
        return self.call("POST", SUBMIT, status, body=body, headers=headers)[0]

    def status(self, run_id):
        return self.call("GET", RUN_PATH, 200, run_id=run_id)[0]

    def assert_error(self, response, category, code, retryable=False):
        self.assertEqual((response["category"], response["code"], response["retryable"]), (category, code, retryable))

    def artifacts(self, run_id):
        result, _, _ = self.call("GET", RESULTS, 200, run_id=run_id)
        self.assertEqual(result["run_id"], run_id)
        downloads = {}
        for artifact in result["artifacts"]:
            name = artifact["name"]
            self.assertNotIn(name, downloads)
            data, headers, _ = self.call("GET", ARTIFACT, 200, run_id=run_id, name=name)
            self.assertEqual(len(data), artifact["size"])
            self.assertEqual(hashlib.sha256(data).hexdigest(), artifact["sha256"])
            self.assertEqual(headers["Digest-SHA256"], artifact["sha256"])
            downloads[name] = data
        return downloads

    def test_health_capabilities_and_authentication(self):
        for token in (None, "wrong"):
            self.assertEqual(self.call("GET", HEALTH, 200, token=token)[0], {"status": "ok"})
            for method, path in (
                ("GET", CAPABILITIES), ("POST", SUBMIT), ("GET", RUN_PATH), ("DELETE", RUN_PATH),
                ("POST", CANCEL), ("GET", RESULTS), ("GET", ARTIFACT),
            ):
                with self.subTest(method=method, path=path, missing=token is None):
                    error, headers, _ = self.call(method, path, 401, token=token, run_id="unknown", name="result.json")
                    self.assert_error(error, "authentication", "missing_token" if token is None else "invalid_token")
                    self.assertTrue(headers["WWW-Authenticate"].startswith("Bearer"))
        capabilities, _, _ = self.call("GET", CAPABILITIES, 200)
        self.assertEqual(capabilities["contract_version"], DOCUMENT["info"]["version"])
        self.assertTrue(capabilities["supports_cancel"])
        self.assertEqual({x["name"] for x in capabilities["accepted_inputs"]}, {"layout", "recipe", "material"})
        Draft202012Validator.check_schema(capabilities["parameters_schema"])

    def test_submit_replay_conflict_and_duration(self):
        files, manifest = inputs_and_manifest(
            parameters={"mock_queue_s": 2, "mock_duration_s": 3}, platform_ref={"job_id": "synthetic-job"},
        )
        key = uuid.uuid4().hex
        created = self.submit(files=files, manifest=manifest, key=key)
        run_id = created["run_id"]
        self.assertEqual(created["status"], "queued")
        self.assertEqual(created["platform_ref"], manifest["platform_ref"])
        self.assert_error(self.call("GET", RESULTS, 409, run_id=run_id)[0], "conflict", "run_not_succeeded")
        self.assert_error(self.call("DELETE", RUN_PATH, 409, run_id=run_id)[0], "conflict", "run_not_terminal")
        self.now += 3
        replay = self.submit(files=files, manifest=dict(reversed(list(manifest.items()))), key=key, status=200)
        self.assertEqual((replay["run_id"], replay["status"]), (run_id, "running"))
        changed = {**manifest, "parameters": {"detail": "detailed"}}
        self.assert_error(self.submit(files=files, manifest=changed, key=key, status=409),
                          "conflict", "idempotency_key_reused")
        self.now += 2
        self.assertEqual(self.status(run_id)["status"], "succeeded")
        self.assert_error(self.call("POST", CANCEL, 409, run_id=run_id)[0], "conflict", "run_terminal")
        self.call("DELETE", RUN_PATH, 204, run_id=run_id)
        self.call("DELETE", RUN_PATH, 204, run_id=run_id)
        for method, path, code in (("GET", RUN_PATH, "run_not_found"), ("GET", RESULTS, "run_not_found"),
                                   ("POST", CANCEL, "run_not_found"), ("GET", ARTIFACT, "run_not_found")):
            self.assert_error(self.call(method, path, 404, run_id=run_id, name="result.json")[0], "not_found", code)

    def test_cancellation_failure_timeout_and_retention(self):
        for outcome in ("cancelled", "timed_out", "failed", "infrastructure_failure", "not_cancellable", "succeeded"):
            with self.subTest(outcome=outcome):
                fixture = OUTCOMES[outcome]
                submit = {key: fixture[key] for key in ("parameters", "timeout_s") if key in fixture}
                run_id = self.submit(retention_s=60, **submit)["run_id"]
                expected = fixture["expect"]
                if outcome == "cancelled":
                    accepted, _, _ = self.call("POST", CANCEL, 202, run_id=run_id)
                    self.assertTrue(accepted["cancel_requested"])
                    self.assertEqual(accepted["status"], "running")
                if outcome == "not_cancellable":
                    error, _, _ = self.call("POST", CANCEL, expected["cancel_http_status"], run_id=run_id)
                    self.assert_error(error, "conflict", "not_cancellable")
                else:
                    self.now += 1
                resource = self.status(run_id)
                self.assertEqual(resource["status"], expected["status"])
                if expected.get("error"):
                    self.assert_error(resource["error"], **expected["error"])
                else:
                    self.assertIsNone(resource["error"])
                self.now += 700
                self.call("GET", RUN_PATH, 404, run_id=run_id)

    def test_queued_cancel_does_not_start_a_run(self):
        run_id = self.submit(parameters={"mock_queue_s": 2, "mock_duration_s": 0})["run_id"]
        self.now += 1.99
        self.call("POST", CANCEL, 202, run_id=run_id)
        self.now += 0.03
        resource = self.status(run_id)
        self.assertEqual(resource["status"], "cancelled")
        self.assertIsNone(resource["started_at"])
        self.assertEqual(resource["progress"], 0)

    def test_idempotency_key_expires_while_retry_body_is_being_read(self):
        key = uuid.uuid4().hex
        expired = self.submit(key=key, retention_s=60)
        self.now += 59
        read_body = Handler._read_body

        def advance_after_read(handler):
            body = read_body(handler)
            self.now += 1
            return body

        with patch.object(Handler, "_read_body", advance_after_read):
            recreated = self.submit(key=key, retention_s=60)
        self.assertNotEqual(recreated["run_id"], expired["run_id"])
        self.call("GET", RUN_PATH, 404, run_id=expired["run_id"])

    def test_artefacts_are_deterministic_and_match_fixtures(self):
        by_case = {}
        for case in CASES:
            run_id = self.submit(case=case, parameters={"detail": "detailed", "mock_duration_s": 0})["run_id"]
            downloads = self.artifacts(run_id)
            result = json.loads(downloads["result.json"])
            self.assertTrue(result["synthetic"])
            self.assertEqual(result["case"], case)
            self.assertEqual([p["ce_ratio"] for p in result["passes"]], [p["ce_ratio"] for p in CASES[case]["passes"]])
            values = list(csv.DictReader(downloads["timeseries.csv"].decode().splitlines()))
            self.assertEqual(float(values[-1]["fill_percent"]), result["passes"][-1]["fill_percent"])
            self.assertEqual(result["passes"][-1]["observation_point"], "after_pass_2_dwell")
            by_case[case] = downloads
        first = self.submit(case="m1_test_1", parameters={"mock_duration_s": 1, "detail": "detailed"})
        self.now += 2
        self.assertEqual(self.artifacts(first["run_id"]), by_case["m1_test_1"])
        self.assertNotEqual(by_case["m1_test_1"], by_case["m1_test_2"])
        self.assert_error(self.call("GET", ARTIFACT, 404, run_id=first["run_id"], name="absent.json")[0],
                          "not_found", "artifact_not_found")

    def test_multipart_and_parameter_validation(self):
        files, manifest = inputs_and_manifest()
        self.assert_error(self.submit(files=files, manifest=manifest, key="short", status=400),
                          "input_validation", "invalid_idempotency_key")
        self.assert_error(self.submit(files=files, manifest=b'{"parameters":{"mock_duration_s":NaN}}', status=400),
                          "input_validation", "invalid_manifest")
        invalid = {**manifest, "parameters": {"detail": "impossible"}}
        self.assert_error(self.submit(files=files, manifest=invalid, status=422),
                          "input_validation", "invalid_parameters")
        corrupt = {**files, "recipe": b"x" * len(files["recipe"])}
        self.assert_error(self.submit(files=corrupt, manifest=manifest, status=422),
                          "input_validation", "checksum_mismatch")
        changed = deepcopy(manifest)
        data = b'{"synthetic":true}\r\n--test-delimiter-with-suffix'
        changed["inputs"][0].update(size=len(data), sha256=hashlib.sha256(data).hexdigest())
        run_id = self.submit(
            files={**files, "layout": data}, manifest=changed, boundary="test-delimiter", padding=" \t",
        )["run_id"]
        summary = self.artifacts(run_id)
        self.assertEqual(set(summary), {"result.json"})
        self.assertEqual(json.loads(summary["result.json"])["case"], "generic")
        error, _, _ = self.call("POST", SUBMIT, 413, body=b"", headers={"Content-Length": str(32 * 1024**2 + 1)})
        self.assert_error(error, "input_validation", "request_too_large")

    def test_chunked_multipart_obeys_the_same_contract_and_size_limit(self):
        files, manifest = inputs_and_manifest()
        content_type, body = multipart(manifest, files)
        headers = {"Content-Type": content_type, "Idempotency-Key": uuid.uuid4().hex}
        chunks = (body[offset:offset + 71] for offset in range(0, len(body), 71))
        created, _, _ = self.call("POST", SUBMIT, 201, body=chunks, headers=headers)
        self.assertEqual(created["status"], "succeeded")
        oversized = {"Transfer-Encoding": "chunked"}
        response, _, _ = self.call("POST", SUBMIT, 413, body=b"2000001\r\n", headers=oversized)
        self.assert_error(response, "input_validation", "request_too_large")
        framing = (b'1;x="' + b"x" * 8182 + b'"\r\na\r\n') * 129
        response, _, _ = self.call("POST", SUBMIT, 400, body=framing, headers=oversized)
        self.assert_error(response, "input_validation", "invalid_framing")

    def test_run_timestamps_use_rfc3339_format(self):
        with self.assertRaises(ValidationError):
            validate({"type": "string", "format": "date-time"}, "yesterday")

    def test_elapsed_clock_survives_wall_clock_changes(self):
        with patch("mock_simulator.runs.time.time", side_effect=[10_000.0, 9_000.0]), \
             patch("mock_simulator.runs.time.monotonic", side_effect=[100.0, 102.0]):
            clock = monotonic_wall_clock()
            self.assertEqual(clock(), 10_002.0)

    def test_concurrent_same_key_and_capacity(self):
        files, manifest = inputs_and_manifest()
        key = uuid.uuid4().hex

        def submit():
            content_type, body = multipart(manifest, files)
            headers = {"Content-Type": content_type, "Idempotency-Key": key}
            resource, _, status = self.call("POST", SUBMIT, (200, 201), body=body, headers=headers)
            return resource["run_id"], status

        with ThreadPoolExecutor(max_workers=4) as workers:
            responses = list(workers.map(lambda _: submit(), range(4)))
        run_id, = {run_id for run_id, _ in responses}
        self.assertEqual(sorted(status for _, status in responses), [200, 200, 200, 201])
        for _ in range(3):
            self.submit()
        self.assert_error(self.submit(status=503), "infrastructure", "capacity_exceeded", True)
        self.assertEqual(self.submit(files=files, manifest=manifest, key=key, status=200)["run_id"], run_id)
