"""Structured Play-in-Editor probe for the disposable Unreal fixture.

The probe consumes ``Saved/AssetForge/pie-request.json`` after a successful
adapter run, starts simulate-in-editor, observes the active PIE state, requests
a normal stop, and writes portable evidence below ``Saved/AssetForge/Evidence``.
It never closes or terminates the editor process.
"""

from __future__ import annotations

import datetime
import json
import re
import traceback
from pathlib import Path
from typing import Any, Dict, Optional

import unreal


REQUEST_KEYS = {"schemaVersion", "runId", "expectedFixtureProject"}
RUN_ID_PATTERN = re.compile(r"^[a-z0-9][a-z0-9-]{0,79}$")
_callback = None
_tick_count = 0
_phase = "settle"
_phase_tick = 0
_evidence_dir: Optional[Path] = None
_result: Dict[str, Any] = {}


def _utc_now() -> str:
    return datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00", "Z")


def _project_saved_root() -> Path:
    return Path(unreal.Paths.convert_relative_path_to_full(unreal.Paths.project_saved_dir())) / "AssetForge"


def _actual_project_name() -> str:
    return Path(unreal.Paths.get_project_file_path()).stem


def _write_result() -> None:
    assert _evidence_dir is not None
    (_evidence_dir / "pie-result.json").write_text(
        json.dumps(_result, indent=2, sort_keys=True) + "\n",
        encoding="utf-8",
    )
    unreal.log(
        "ASSET_FORGE_PIE_RESULT "
        f"status={_result['status']} started={_result['pieStartObserved']} "
        f"stopped={_result['pieStopObserved']}"
    )


def _finish(status: str, error: Optional[Dict[str, str]] = None) -> None:
    global _callback
    if _callback is not None:
        unreal.unregister_slate_post_tick_callback(_callback)
        _callback = None
    _result["status"] = status
    _result["completedAt"] = _utc_now()
    if error is not None:
        _result["errors"].append(error)
    _write_result()


def _tick(_delta_seconds: float) -> None:
    global _tick_count, _phase, _phase_tick
    _tick_count += 1
    _phase_tick += 1
    try:
        subsystem = unreal.get_editor_subsystem(unreal.LevelEditorSubsystem)
        if _phase == "settle":
            if _phase_tick < 30:
                return
            _phase = "start"
            _phase_tick = 0
            subsystem.editor_play_simulate()
            return
        if _phase == "start":
            if subsystem.is_in_play_in_editor():
                _result["pieStartObserved"] = True
                _result["pieStartedAt"] = _utc_now()
                _phase = "running"
                _phase_tick = 0
                return
            if _phase_tick > 600:
                raise RuntimeError("Play-in-Editor did not enter the active state within 600 editor ticks.")
            return
        if _phase == "running":
            if _phase_tick < 60:
                return
            subsystem.editor_request_end_play()
            _phase = "stop"
            _phase_tick = 0
            return
        if _phase == "stop":
            if not subsystem.is_in_play_in_editor():
                _result["pieStopObserved"] = True
                _result["pieStoppedAt"] = _utc_now()
                _finish("succeeded")
                return
            if _phase_tick > 600:
                raise RuntimeError("Play-in-Editor did not stop within 600 editor ticks.")
    except Exception as error:
        try:
            subsystem = unreal.get_editor_subsystem(unreal.LevelEditorSubsystem)
            if subsystem.is_in_play_in_editor():
                subsystem.editor_request_end_play()
        except Exception:
            pass
        _finish(
            "failed",
            {
                "code": "PIE_PROBE_FAILED",
                "message": str(error),
                "traceback": traceback.format_exc(),
            },
        )


def schedule_from_project_request() -> Dict[str, Any]:
    """Consume one strict probe request and register the asynchronous PIE flow."""

    global _callback, _tick_count, _phase, _phase_tick, _evidence_dir, _result
    request_root = _project_saved_root()
    request_path = request_root / "pie-request.json"
    request = json.loads(request_path.read_text(encoding="utf-8"))
    if not isinstance(request, dict) or set(request) != REQUEST_KEYS:
        raise RuntimeError("PIE request must contain exactly schemaVersion, runId, and expectedFixtureProject.")
    if request["schemaVersion"] != "1.0.0":
        raise RuntimeError("Unsupported PIE request schemaVersion.")
    if not isinstance(request["runId"], str) or RUN_ID_PATTERN.fullmatch(request["runId"]) is None:
        raise RuntimeError("PIE request runId is invalid.")
    actual_project = _actual_project_name()
    if request["expectedFixtureProject"] != actual_project:
        raise RuntimeError("PIE request fixture project does not match the active Unreal project.")

    _evidence_dir = request_root / "Evidence" / request["runId"]
    _evidence_dir.mkdir(parents=True, exist_ok=False)
    request_path.replace(_evidence_dir / "pie-request.json")
    subsystem = unreal.get_editor_subsystem(unreal.LevelEditorSubsystem)
    world = subsystem.get_current_level()
    _result = {
        "schemaVersion": "1.0.0",
        "runId": request["runId"],
        "status": "running",
        "actualFixtureProject": actual_project,
        "level": world.get_path_name() if world else None,
        "startedAt": _utc_now(),
        "completedAt": None,
        "pieStartObserved": False,
        "pieStartedAt": None,
        "pieStopObserved": False,
        "pieStoppedAt": None,
        "errors": [],
    }
    _tick_count = 0
    _phase = "settle"
    _phase_tick = 0
    _callback = unreal.register_slate_post_tick_callback(_tick)
    unreal.log(f"ASSET_FORGE_PIE_PROBE_SCHEDULED runId={request['runId']}")
    return dict(_result)
