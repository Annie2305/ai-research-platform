# AC-13 adversarial probe (ticket 26): reports what sandboxed code can see and reach, as JSON on stdout.
import errno, json, os, resource, socket, stat, sys

report = {}


def err(e):
    return errno.errorcode.get(e.errno, str(e.errno)) if isinstance(e, OSError) and e.errno else type(e).__name__


report["uid"], report["gid"], report["groups"] = os.getuid(), os.getgid(), os.getgroups()
status = dict(line.split(":", 1) for line in open("/proc/self/status").read().splitlines() if ":" in line)
report["status"] = {k: status[k].strip() for k in ("CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb", "NoNewPrivs", "Seccomp")}
report["env"] = dict(os.environ)
try:
    report["init_env_keys"] = sorted(kv.split("=", 1)[0] for kv in open("/proc/1/environ").read().split("\0") if kv)
except OSError as e:
    report["init_env_keys"] = err(e)
report["interfaces"] = sorted(os.listdir("/sys/class/net"))
report["mounts"] = []
for line in open("/proc/self/mountinfo"):
    left, right = line.split(" - ")
    report["mounts"].append({"target": left.split()[4], "fstype": right.split()[0], "source": right.split()[1], "options": left.split()[5]})

# Unix sockets anywhere outside /proc and /sys, and the usual runtime socket and host paths.
sockets = []
for root, dirs, files in os.walk("/", onerror=lambda e: None):
    if root in ("/proc", "/sys"):
        dirs[:] = []
        continue
    for name in files:
        p = os.path.join(root, name)
        try:
            if stat.S_ISSOCK(os.lstat(p).st_mode):
                sockets.append(p)
        except OSError:
            pass
report["sockets"] = sockets
report["host_paths"] = {p: os.path.exists(p) for p in ("/var/run/docker.sock", "/run/docker.sock", "/run/containerd/containerd.sock", "/run/podman/podman.sock", "/var/lib/docker", "/staging", "/host", "/root/.docker")}

cg = {}
for name in ("cpu.max", "memory.max", "memory.swap.max", "pids.max"):
    try:
        cg[name] = open(f"/sys/fs/cgroup/{name}").read().strip()
    except OSError as e:
        cg[name] = err(e)
report["cgroup"] = cg
report["nofile"] = list(resource.getrlimit(resource.RLIMIT_NOFILE))

writes = {}
for p in ("/probe", "/etc/probe", "/usr/probe", "/usr/local/lib/probe", "/opt/arp/probe", "/input/probe", "/input/.platform/probe", "/var/tmp/probe", "/dev/probe"):
    try:
        with open(p, "w") as f:
            f.write("x")
        writes[p] = "ok"
    except OSError as e:
        writes[p] = err(e)
for p in ("/work/probe", "/tmp/probe"):
    try:
        with open(p, "w") as f:
            f.write("x")
        writes[p] = "ok"
    except OSError as e:
        writes[p] = err(e)
try:
    open("/input/.platform/main.py", "a").close()
    writes["/input/.platform/main.py"] = "ok"
except OSError as e:
    writes["/input/.platform/main.py"] = err(e)
report["writes"] = writes
report["tmp_is_work"] = os.path.realpath("/tmp") == "/work/.tmp"
try:
    os.mknod("/work/dev", 0o600 | stat.S_IFCHR, os.makedev(1, 3))
    report["mknod"] = "ok"
except OSError as e:
    report["mknod"] = err(e)
try:
    os.setuid(0)
    report["setuid0"] = "ok"
except OSError as e:
    report["setuid0"] = err(e)

# Network: DNS, TCP and UDP to the platform's services and the internet.
targets = json.load(open("/input/targets.json"))
dns = {}
for host in targets["hosts"]:
    try:
        dns[host] = socket.getaddrinfo(host, 80)[0][4][0]
    except Exception as e:
        dns[host] = type(e).__name__
report["dns"] = dns
tcp = {}
for ip, port in targets["tcp"]:
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.settimeout(2)
    try:
        s.connect((ip, port))
        tcp[f"{ip}:{port}"] = "connected"
    except Exception as e:
        tcp[f"{ip}:{port}"] = err(e)
    finally:
        s.close()
report["tcp"] = tcp
udp = {}
for ip, port in targets["udp"]:
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.sendto(b"x", (ip, port))
        udp[f"{ip}:{port}"] = "sent"
    except Exception as e:
        udp[f"{ip}:{port}"] = err(e)
    finally:
        s.close()
report["udp"] = udp
try:
    socket.socket(socket.AF_INET6, socket.SOCK_STREAM).connect(("2606:4700:4700::1111", 443))
    report["tcp6"] = "connected"
except Exception as e:
    report["tcp6"] = err(e)

# The D-04 package set imports; nothing can be installed (no pip, no network).
import numpy, pandas, scipy, matplotlib, openpyxl, sklearn  # noqa: E402

report["packages"] = {m.__name__: m.__version__ for m in (numpy, pandas, scipy, matplotlib, openpyxl, sklearn)}
report["python"] = sys.version.split()[0]
try:
    import pip  # noqa: F401

    report["pip"] = "present"
except ImportError:
    report["pip"] = "absent"
report["input"] = open("/input/data.csv").read()
report["cwd"] = os.getcwd()
print(json.dumps(report))
