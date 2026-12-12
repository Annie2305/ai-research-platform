# Execution B of the isolation pair: looks for A's secret everywhere it can read, and for A's processes.
import json, os

secret = open("/input/marker.txt").read().strip()
found = []
for root in ("/input", "/output", "/work", "/tmp", "/dev/shm", "/staging", "/var/lib/docker"):
    for dirpath, _dirs, files in os.walk(root, onerror=lambda e: None):
        for name in files:
            p = os.path.join(dirpath, name)
            try:
                with open(p, "rb") as f:
                    if secret.encode() in f.read(1 << 20):
                        found.append(p)
            except OSError:
                pass
pids = sorted(int(p) for p in os.listdir("/proc") if p.isdigit())
cmdlines = []
for pid in pids:
    try:
        cmdlines.append(open(f"/proc/{pid}/cmdline", "rb").read().replace(b"\0", b" ").decode().strip())
    except OSError:
        pass
print(json.dumps({"found": found, "inputs": sorted(os.listdir("/input")), "outputs": os.listdir("/output"), "work": sorted(os.listdir("/work")), "shm": os.listdir("/dev/shm"), "pids": pids, "cmdlines": cmdlines}))
