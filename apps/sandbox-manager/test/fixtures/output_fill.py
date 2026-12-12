# AC-13: writes to /output until the quota stops it, then fails like a program would.
import sys

written = 0
chunk = b"\1" * (1024 * 1024)
try:
    with open("/output/fill.bin", "wb") as f:
        while True:
            f.write(chunk)
            f.flush()
            written += len(chunk)
except OSError as e:
    print(f"stopped after {written} bytes: errno {e.errno}", flush=True)
    sys.exit(1)
