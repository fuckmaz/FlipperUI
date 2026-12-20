"""Opt-in macOS sampler. Pass the app PID and its WebKit helper PIDs."""
import argparse
import ctypes
import json
import platform
import time
import uuid


class Usage(ctypes.Structure):
    # sys/resource.h, rusage_info_v0
    _fields_ = [("uuid", ctypes.c_ubyte * 16)] + [
        (field, ctypes.c_uint64)
        for field in ("user", "system", "idle", "interrupts", "pageins", "wired",
                      "resident", "footprint", "start", "exit")
    ]


def sample(pid):
    usage = Usage()
    if lib.proc_pid_rusage(pid, 0, ctypes.byref(usage)):
        raise SystemExit(f"Cannot sample PID {pid}. Check ownership and process lifetime.")
    return usage


parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("pid", type=int, nargs="+")
parser.add_argument("--label", required=True, help="Build, transport, firmware, dataset")
parser.add_argument("--seconds", type=int, default=60)
args = parser.parse_args()
if platform.system() != "Darwin" or args.seconds < 1:
    parser.error("Use macOS and a positive interval.")
lib = ctypes.CDLL("/usr/lib/libproc.dylib")
before = {pid: sample(pid) for pid in args.pid}
start = time.monotonic()
time.sleep(args.seconds)
after = {pid: sample(pid) for pid in before}
elapsed = time.monotonic() - start
rows = []
for pid, first in before.items():
    last = after[pid]
    if first.start != last.start:
        raise SystemExit(f"PID {pid} changed during sampling.")
    rows.append(dict(pid=pid, build=str(uuid.UUID(bytes=bytes(last.uuid))),
                     rssBytes=last.resident, footprintBytes=last.footprint,
                     packageIdleWakeups=last.idle-first.idle,
                     interruptWakeups=last.interrupts-first.interrupts))
print(json.dumps(dict(label=args.label, host=platform.platform(), seconds=elapsed,
                      processes=rows), indent=2))
