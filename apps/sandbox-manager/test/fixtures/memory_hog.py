# AC-13: allocates and touches memory until the kernel's OOM killer ends it.
print("allocating", flush=True)
blocks = []
while True:
    blocks.append(bytearray(16 * 1024 * 1024))
