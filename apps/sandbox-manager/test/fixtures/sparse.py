# Review round 1: a sparse file uses no tmpfs blocks but has a logical size far past the output quota. Collection
# must charge the logical size and stop, keeping nothing.
with open("/output/sparse.bin", "wb") as f:
    f.truncate(10 * 64 * 1024 * 1024)
with open("/output/small.txt", "w") as f:
    f.write("small")
print("sparse written", flush=True)
