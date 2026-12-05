# AC-13: a fork bomb. Every process keeps forking; the PID limit stops it, the deadline kills it.
import os, time

print("forking", flush=True)
while True:
    try:
        os.fork()
    except OSError:
        time.sleep(0.01)
