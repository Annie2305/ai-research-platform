# Fills /tmp (which shares /work's quota): the scratch quota answers ENOSPC, not the OOM killer.
import errno, json

written = 0
try:
    with open("/tmp/fill.bin", "wb") as f:
        while True:
            f.write(b"\1" * (1024 * 1024))
            f.flush()
            written += 1024 * 1024
except OSError as e:
    print(json.dumps({"written": written, "errno": errno.errorcode[e.errno]}))
