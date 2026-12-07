#!/usr/bin/env python3
"""Manifest-driven esptool flasher for OpenSerial Studio HIL boards."""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
from pathlib import Path


def flash_target(manifest_path: Path, target_id: str, port: str, chip: str, baud: int) -> None:
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    target = next((t for t in manifest.get("targets", []) if t.get("id") == target_id), None)
    if not target:
        raise RuntimeError(f"Target {target_id!r} not found in {manifest_path}")

    fw_root = manifest_path.parent
    flash_mode = target.get("flashMode", "dio")
    flash_size = target.get("flashSize", "4MB")
    if flash_size == "4M":
        flash_size = "4MB"

    cmd = [
        sys.executable,
        "-m",
        "esptool",
        "--chip",
        chip,
        "--port",
        port,
        "--baud",
        str(baud),
        "--before",
        "default-reset",
        "--after",
        "hard-reset",
        "write-flash",
        "-z",
        "--flash-mode",
        flash_mode,
        "--flash-size",
        flash_size,
    ]
    for part in target.get("parts", []):
        offset = hex(int(part["offset"]))
        rel_path = str(part.get("url") or part.get("path") or "").lstrip("/")
        if rel_path.startswith("firmware/"):
            rel_path = rel_path[len("firmware/"):]
        bin_path = fw_root / rel_path
        if not bin_path.is_file():
            raise FileNotFoundError(f"Missing firmware binary: {bin_path}")
        cmd.extend([offset, str(bin_path)])

    print(f"[FLASH] {target_id} ({target.get('version')}) -> {port} ({chip} @ {baud})", flush=True)
    res = subprocess.run(cmd, check=False)
    if res.returncode != 0:
        raise RuntimeError(f"esptool failed for {target_id} on {port} (exit {res.returncode})")
    print(f"[FLASH] OK {target_id} -> {port}", flush=True)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--manifest", default="public/firmware/manifest.json")
    parser.add_argument("--com7", default="COM7")
    parser.add_argument("--com8", default="COM8")
    parser.add_argument("--only", choices=["com7", "com8", "both"], default="both")
    args = parser.parse_args()

    manifest_path = Path(args.manifest).resolve()
    if args.only in ("com7", "both"):
        flash_target(manifest_path, "esp32s3-all-in-one-uart", args.com7, "esp32s3", 460800)
    if args.only in ("com8", "both"):
        flash_target(manifest_path, "esp8266-all-in-one-uart", args.com8, "esp8266", 460800)
    return 0


if __name__ == "__main__":
    sys.exit(main())
