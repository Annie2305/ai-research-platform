# AC-13: spins on more processes than the CPU limit allows, forever.
import multiprocessing as mp


def spin():
    while True:
        pass


if __name__ == "__main__":
    print("spinning", flush=True)
    for _ in range(4):
        mp.Process(target=spin).start()
    spin()
