import sys
from pathlib import Path

# karta_tool.py is a file to copy, not a package.
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
