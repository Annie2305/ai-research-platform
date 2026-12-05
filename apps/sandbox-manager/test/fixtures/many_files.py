# One more regular file than SANDBOX_OUTPUT_MAX_FILES (50), some of them invalid names: all count.
for i in range(45):
    with open(f"/output/f{i}.txt", "w") as f:
        f.write(str(i))
for i in range(6):
    with open(f"/output/bad name {i}.txt", "w") as f:
        f.write("x")
