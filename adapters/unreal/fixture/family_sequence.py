"""Run a bounded sequence of strict adapter requests in one interactive fixture.

The driver consumes ``Saved/AssetForge/family-sequence.json``, executes each
named request through the production adapter, and preserves every exact result
under a unique external evidence directory. It does not close the editor.
"""

from __future__ import annotations

import hashlib
import json
import re
import shutil
from pathlib import Path
from typing import Any, Dict, List

import unreal

import asset_forge_importer as importer


SCHEMA_VERSION = "1.0.0"
RUN_ID_PATTERN = re.compile(r"^[a-z0-9][a-z0-9-]{0,79}$")
NAME_PATTERN = re.compile(r"^[a-z0-9][a-z0-9-]{0,39}$")
SEQUENCE_KEYS = {"schemaVersion", "runId", "steps"}
STEP_KEYS = {"name", "requestPath", "expectedDisposition"}
EXPECTED_DISPOSITIONS = {"created-or-replaced", "verified-reuse"}


def _project_root() -> Path:
    return Path(unreal.Paths.convert_relative_path_to_full(unreal.Paths.project_dir()))


def _load_json(path: Path) -> Dict[str, Any]:
    value = json.loads(path.read_text(encoding="utf-8-sig"))
    if not isinstance(value, dict):
        raise RuntimeError(f"Expected a JSON object: {path.name}")
    return value


def _write_json(path: Path, value: Dict[str, Any]) -> None:
    path.write_text(json.dumps(value, indent=2, sort_keys=True) + "\n", encoding="utf-8")


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def _request_path(request_root: Path, relative: object) -> Path:
    if (
        not isinstance(relative, str)
        or not relative
        or "\\" in relative
        or relative.startswith("/")
        or re.match(r"^[A-Za-z]:", relative)
        or any(part in {"", ".", ".."} for part in relative.split("/"))
    ):
        raise RuntimeError("Family sequence requestPath must be a safe relative forward-slash path.")
    resolved = (request_root / relative).resolve()
    if request_root.resolve() not in resolved.parents:
        raise RuntimeError("Family sequence requestPath escapes Saved/AssetForge.")
    return resolved


def _zero_write(result: Dict[str, Any]) -> bool:
    return (
        result.get("writeOperationCount") == 0
        and result.get("saveOperationCount") == 0
        and not result.get("writeOperations")
        and not result.get("saveOperations")
        and not result.get("createdAssets")
        and not result.get("replacedAssets")
        and not result.get("mutatedAssets")
        and not result.get("newActors")
        and not result.get("dirtyPackagesBefore")
        and not result.get("dirtyPackagesAfter")
    )


def _step_passed(result: Dict[str, Any], expected: str) -> bool:
    if expected == "verified-reuse":
        return result.get("status") == "succeeded" and result.get("disposition") == "verified-reuse" and _zero_write(result)
    return (
        result.get("status") == "succeeded"
        and result.get("disposition") in {"created", "deterministic-replacement"}
        and int(result.get("writeOperationCount", 0)) > 0
        and int(result.get("saveOperationCount", 0)) > 0
        and not result.get("dirtyPackagesAfter")
    )


def run_sequence() -> Dict[str, Any]:
    request_root = _project_root() / "Saved" / "AssetForge"
    sequence_path = request_root / "family-sequence.json"
    sequence = _load_json(sequence_path)
    if set(sequence) != SEQUENCE_KEYS or sequence.get("schemaVersion") != SCHEMA_VERSION:
        raise RuntimeError("Family sequence has unknown fields or an unsupported schemaVersion.")
    run_id = sequence.get("runId")
    steps = sequence.get("steps")
    if not isinstance(run_id, str) or RUN_ID_PATTERN.fullmatch(run_id) is None:
        raise RuntimeError("Family sequence runId is invalid.")
    if not isinstance(steps, list) or not steps:
        raise RuntimeError("Family sequence must contain at least one step.")
    names: List[str] = []
    for step in steps:
        if not isinstance(step, dict) or set(step) != STEP_KEYS:
            raise RuntimeError("Every family sequence step must contain exactly name, requestPath, and expectedDisposition.")
        name = step.get("name")
        if not isinstance(name, str) or NAME_PATTERN.fullmatch(name) is None or name in names:
            raise RuntimeError("Family sequence step names must be unique portable identifiers.")
        if step.get("expectedDisposition") not in EXPECTED_DISPOSITIONS:
            raise RuntimeError("Family sequence expectedDisposition is unsupported.")
        _request_path(request_root, step.get("requestPath"))
        names.append(name)

    evidence_dir = request_root / "Evidence" / run_id
    evidence_dir.mkdir(parents=True, exist_ok=False)
    sequence_path.replace(evidence_dir / "family-sequence-request.json")
    report: Dict[str, Any] = {
        "schemaVersion": SCHEMA_VERSION,
        "runId": run_id,
        "passed": False,
        "stepCount": len(steps),
        "steps": [],
    }
    report_path = evidence_dir / "family-sequence-result.json"
    active_request_path = request_root / "import-request.json"
    try:
        for index, step in enumerate(steps, start=1):
            request = _load_json(_request_path(request_root, step["requestPath"]))
            _write_json(active_request_path, request)
            result = importer.run_from_project_request()
            result_path = request_root / "import-result.json"
            evidence_name = f"{index:02d}-{step['name']}.json"
            evidence_path = evidence_dir / evidence_name
            shutil.copyfile(result_path, evidence_path)
            passed = _step_passed(result, step["expectedDisposition"])
            report["steps"].append({
                "name": step["name"],
                "requestPath": step["requestPath"],
                "expectedDisposition": step["expectedDisposition"],
                "status": result.get("status"),
                "disposition": result.get("disposition"),
                "writeOperationCount": result.get("writeOperationCount"),
                "saveOperationCount": result.get("saveOperationCount"),
                "dirtyPackagesBefore": result.get("dirtyPackagesBefore"),
                "dirtyPackagesAfter": result.get("dirtyPackagesAfter"),
                "rootAssemblyCount": len(result.get("rootAssemblies", [])),
                "evidenceFile": evidence_name,
                "evidenceSha256": _sha256(evidence_path),
                "passed": passed,
            })
            _write_json(report_path, report)
            if not passed:
                raise RuntimeError(f"Family acceptance step failed: {step['name']}")
        report["passed"] = True
        _write_json(report_path, report)
        unreal.log_warning(f"ASSET_FORGE_FAMILY_SEQUENCE_COMPLETE passed=True steps={len(steps)} runId={run_id}")
        return report
    except Exception as error:
        report["error"] = {"code": "FAMILY_SEQUENCE_FAILED", "message": str(error)}
        _write_json(report_path, report)
        unreal.log_error(f"ASSET_FORGE_FAMILY_SEQUENCE_COMPLETE passed=False runId={run_id} error={error}")
        return report
