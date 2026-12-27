"""Verify one or more executable Unreal forgepacks without importing Unreal."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path


REPOSITORY_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPOSITORY_ROOT / "adapters" / "unreal"))

from asset_forge_contracts import ContractViolation, verify_unreal_forgepack  # noqa: E402


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("packages", nargs="+", type=Path)
    arguments = parser.parse_args()
    results = []
    try:
        for package in arguments.packages:
            results.append(verify_unreal_forgepack(package, REPOSITORY_ROOT))
    except ContractViolation as failure:
        print(json.dumps({"accepted": False, "error": failure.as_dict()}, sort_keys=True, indent=2))
        return 1
    print(json.dumps({"accepted": True, "packages": results}, sort_keys=True, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
