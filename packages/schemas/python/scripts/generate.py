"""Generate one Pydantic module per job schema into karta_job_types/generated/.

Run with `pnpm codegen` from the repository root.
"""

import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SCHEMA_DIR = ROOT.parent / "jobs"
OUT_DIR = ROOT / "src" / "karta_job_types" / "generated"
BANNER = "# Generated from packages/schemas/jobs. Do not edit; run `pnpm codegen`.\n"


def main() -> None:
    shutil.rmtree(OUT_DIR, ignore_errors=True)
    OUT_DIR.mkdir(parents=True)
    modules = []
    for schema in sorted(SCHEMA_DIR.glob("*.schema.json")):
        name = schema.name.removesuffix(".schema.json")
        target = OUT_DIR / f"{name}.py"
        subprocess.run(  # noqa: S603 - fixed arguments, no shell
            [
                sys.executable,
                "-m",
                "datamodel_code_generator",
                "--input",
                str(schema),
                "--input-file-type",
                "jsonschema",
                "--output",
                str(target),
                "--output-model-type",
                "pydantic_v2.BaseModel",
                "--target-python-version",
                "3.12",
                "--use-standard-collections",
                "--use-union-operator",
                "--disable-timestamp",
                "--field-constraints",
                "--formatters",
                "ruff-format",
                "ruff-check",
                "--custom-file-header",
                BANNER.rstrip(),
            ],
            check=True,
        )
        modules.append(name)
    init = BANNER + "".join(f"from .{m} import *  # noqa: F403\n" for m in modules)
    (OUT_DIR / "__init__.py").write_text(init)
    print(f"Generated Python models for {len(modules)} schema(s).")


if __name__ == "__main__":
    main()
