"""Run the Mock Simulator: `python -m mock_simulator` from apps/mock-simulator.

Environment:
  SIMULATOR_TOKEN_SHA256   required: hex SHA-256 of the job-worker's service token (the mock never sees the token)
  MOCK_SIMULATOR_HOST      default 127.0.0.1 (Compose sets 0.0.0.0 on the internal `sim` network)
  MOCK_SIMULATOR_PORT      default 8080; 0 picks a free port (printed on startup)
  SIMULATOR_OPENAPI_PATH   default: the repository's docs/api/simulator-service.openapi.yaml
"""

import os
import re
import sys

from .server import SimulatorServer


def main() -> int:
    verifier = os.environ.get("SIMULATOR_TOKEN_SHA256", "").strip().lower()
    if not re.fullmatch(r"[0-9a-f]{64}", verifier):
        print("mock-simulator: SIMULATOR_TOKEN_SHA256 (hex SHA-256 of the service token) is required", file=sys.stderr)
        return 2
    host = os.environ.get("MOCK_SIMULATOR_HOST", "127.0.0.1")
    port = int(os.environ.get("MOCK_SIMULATOR_PORT", "8080"))
    server = SimulatorServer((host, port), verifier)
    print(f"mock-simulator listening on http://{host}:{server.server_address[1]}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
