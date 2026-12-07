"""Reproducible, acceptance-gated synthesis of canary badge + PNG chart.

Thin script wrapper around :mod:`canary.png_export` so the pipeline can be
run exactly like the other ``scripts/canary_*.py`` entry points::

    python scripts/canary_artifacts.py \
        --history docs/canary/history.jsonl \
        --out-dir docs/canary

Exit code is 0 only when the SVG parses and stays in bounds and the PNG
re-opens at 600x80 with the required grid/line pixels; any failure exits 1.
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))

from canary.png_export import main  # noqa: E402

if __name__ == "__main__":
    sys.exit(main())
