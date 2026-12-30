"""Check the batch-only commitment inputs that FlashProve 0.20.0 skips in --once."""

import json
import re
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, "/opt/FlashProve")
from check import FV, stand_in
from proved.door import digest, listed


def hold(room: str) -> None:
    kit = Path("/opt/vk")
    pins = json.loads(Path("pins").read_bytes())
    for name in ("tokenizer.json", "chat.json", "bytes"):
        with (Path("/opt/text") / name).open("rb") as source:
            if not source.read(1):
                raise SystemExit(f"Empty text file: {name}")

    program = json.loads((kit / f"{room}.facts").read_bytes())["program"]
    if not re.fullmatch("[0-9a-f]{64}", program):
        raise SystemExit("Invalid room program")
    folder = stand_in(kit) / "proved" / program
    plan = digest((folder / "plan").read_bytes())
    if plan not in listed(program):
        raise SystemExit("Unlisted verifier plan")

    subprocess.run(
        [
            FV,
            "hold",
            folder,
            f"plan={plan}",
            f"id={pins['model']}",
            f"gid={pins['safeguards']}",
            "weights=batch/keep/weights.proof",
            "names=batch/keep/weights.names",
            "gweights=batch/keep/safeguard.proof",
            "gnames=batch/keep/safeguard.names",
            "heads=held",
        ],
        check=True,
    )


if __name__ == "__main__":
    hold(sys.argv[1])
