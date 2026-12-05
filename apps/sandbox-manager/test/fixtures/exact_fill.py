# Fills /output to ENOSPC with files under the per-file cap, then exits 0: a program that uses the whole quota
# successfully is not a failure.
import os

written, n = 0, 0
chunk = b"\1" * (1024 * 1024)
try:
    while True:
        with open(f"/output/fill-{n}.bin", "wb") as f:
            for _ in range(8):
                f.write(chunk)
                f.flush()
                written += len(chunk)
        n += 1
except OSError:
    pass
print(written, flush=True)
