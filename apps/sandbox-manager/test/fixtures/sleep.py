# AC-13: sleeps past its deadline after printing a line, so the log is still collected.
import time

print("before sleep", flush=True)
time.sleep(3600)
