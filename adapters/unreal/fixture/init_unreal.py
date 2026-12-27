"""Disposable-fixture bootstrap for an interactive Unreal Editor.

Copy this file, ``asset_forge_importer.py``, ``asset_forge_contracts.py``,
``asset_forge_inspection.py``, ``native_scenario.py``, ``family_sequence.py``,
and ``pie_probe.py`` into
``Content/Python`` of the external fixture. Unreal's Python plugin loads
``init_unreal.py`` at startup;
the delayed callback waits for the interactive editor to settle, saves a
named empty fixture level when necessary, then executes one request. It never
closes the editor.
"""

from __future__ import annotations

import importlib
import traceback
from pathlib import Path

import unreal


_tick_count = 0
_callback = None


def _run_once(_delta_seconds: float) -> None:
    global _tick_count, _callback
    _tick_count += 1
    if _tick_count < 120:
        return
    if _callback is not None:
        unreal.unregister_slate_post_tick_callback(_callback)
        _callback = None
    try:
        level_subsystem = unreal.get_editor_subsystem(unreal.LevelEditorSubsystem)
        world = level_subsystem.get_current_level()
        world_path = world.get_path_name() if world else ""
        if world_path.startswith("/Temp/"):
            fixture_level = "/Game/AssetForgeAcceptance"
            if unreal.EditorAssetLibrary.does_asset_exist(fixture_level):
                if not level_subsystem.load_level(fixture_level):
                    raise RuntimeError("Could not reopen the disposable acceptance level.")
            elif not level_subsystem.new_level(fixture_level):
                raise RuntimeError("Could not create the disposable acceptance level.")
        request_root = Path(unreal.Paths.convert_relative_path_to_full(unreal.Paths.project_saved_dir())) / "AssetForge"
        suite_path = request_root / "native-suite.json"
        scenario_path = request_root / "native-scenario.json"
        sequence_path = request_root / "family-sequence.json"
        if suite_path.is_file():
            scenario = importlib.import_module("native_scenario")
            scenario.run_acceptance_suite()
            return
        if scenario_path.is_file():
            scenario = importlib.import_module("native_scenario")
            scenario.apply_from_project_request()
        if sequence_path.is_file():
            family_sequence = importlib.import_module("family_sequence")
            sequence_result = family_sequence.run_sequence()
            pie_request_path = request_root / "pie-request.json"
            if sequence_result["passed"] and pie_request_path.is_file():
                pie_probe = importlib.import_module("pie_probe")
                pie_probe.schedule_from_project_request()
            return
        importer = importlib.import_module("asset_forge_importer")
        payload = importer.run_from_project_request()
        pie_request_path = request_root / "pie-request.json"
        if payload["status"] == "succeeded" and pie_request_path.is_file():
            pie_probe = importlib.import_module("pie_probe")
            pie_probe.schedule_from_project_request()
    except Exception:
        unreal.log_error("ASSET_FORGE_BOOTSTRAP_FAILED\n" + traceback.format_exc())


_callback = unreal.register_slate_post_tick_callback(_run_once)
