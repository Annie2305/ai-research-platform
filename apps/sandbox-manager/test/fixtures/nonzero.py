# A failing program still has its valid outputs collected (D-05).
import sys

with open("/output/partial.txt", "w") as f:
    f.write("partial")
print("about to fail", flush=True)
print("an error", file=sys.stderr, flush=True)
sys.exit(3)
