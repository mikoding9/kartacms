#!/usr/bin/env python3
"""Prints the commands of docs/automation.md: its ```bash blocks, in order.

Run by scripts/prod-smoke.sh and by the server's tests, so the page can't go
stale. The settings are in a ```sh block, which is left out: whoever runs the
commands sets them.
"""

import re
import sys
from pathlib import Path

page = Path(__file__).resolve().parents[2] / "docs" / "automation.md"
blocks = re.findall(r"^```bash\n(.*?)^```$", page.read_text("utf-8"), re.MULTILINE | re.DOTALL)
if not blocks:
    sys.exit(f"no commands in {page}")
print("\n".join(blocks))
