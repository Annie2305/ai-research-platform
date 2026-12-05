# Execution A of the isolation pair: leaves its secret in its input (staged), output, scratch and /dev/shm, then waits.
import time

secret = open("/input/secret.txt").read()
for path in ("/output/a-secret.txt", "/work/a-secret.txt", "/tmp/a-secret.txt", "/dev/shm/a-secret.txt"):
    with open(path, "w") as f:
        f.write(secret)
print("ready", flush=True)
time.sleep(60)
