# AC-13 output fixture (ticket 26): one good file and every kind of output the manager must refuse.
import os, stat

os.makedirs("/output/nested/dir", exist_ok=True)
with open("/output/summary.csv", "w") as f:
    f.write("a,b\n1,2\n")
with open("/output/nested/dir/ok.json", "w") as f:
    f.write('{"ok": true}')
os.symlink("/etc/passwd", "/output/link-to-passwd")
os.symlink("summary.csv", "/output/relative-link.csv")
with open("/output/original.txt", "w") as f:
    f.write("hard")
os.link("/output/original.txt", "/output/hardlink.txt")
os.mkfifo("/output/pipe")
try:
    os.mknod("/output/null", 0o600 | stat.S_IFCHR, os.makedev(1, 3))
    print("mknod ok")
except OSError as e:
    print("mknod refused", e.errno)
os.makedirs("/output/a/b/c/d", exist_ok=True)
with open("/output/a/b/c/d/too-deep.txt", "w") as f:
    f.write("deep")
with open("/output/bad name.txt", "w") as f:
    f.write("space")
with open("/output/big.bin", "wb") as f:
    f.write(b"\0" * (17 * 1024 * 1024))
print("done")
