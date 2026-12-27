"""Collection v1.1 verification and non-mutating planning above the family contracts.

No engine imports, project discovery, credentials, or consumer data. CLI extraction
is allowed only after the full archive and all family payloads have verified.
"""
from __future__ import annotations

import argparse
import hashlib
import io
import json
from pathlib import Path
import sys
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "unreal"))
from asset_forge_contracts import (stable_json, validate_archive_inventory, validate_json_schema,
    register_schemas, safe_package_path, validate_manifest_v3, validate_plan_package_source_parity, validate_plan)

ROOT = Path(__file__).resolve().parents[2]
SCHEMA_ROOT = "https://nobodyworld.example/schemas/"
MAX_BYTES = 512 * 1024 * 1024


def sha(value: bytes) -> str:
    return hashlib.sha256(value).hexdigest()


def canonical(value) -> str:
    """Workspace/collection JSON uses full precision, unlike family recipe rounding."""
    if isinstance(value, dict):
        return "{" + ",".join(canonical(key) + ":" + canonical(value[key]) for key in sorted(value, key=lambda key: key.encode("utf-16-be"))) + "}"
    if isinstance(value, list):
        return "[" + ",".join(canonical(item) for item in value) + "]"
    if isinstance(value, float):
        import math
        from decimal import Decimal
        if not math.isfinite(value):
            raise ValueError("Nonfinite collection number")
        if value == 0:
            return "0"
        number = repr(value).lower()
        if 1e-6 <= abs(value) < 1e21:
            return format(Decimal(number), "f").rstrip("0").rstrip(".") if "." in format(Decimal(number), "f") else format(Decimal(number), "f")
        mantissa, exponent = number.split("e")
        return mantissa.removesuffix(".0") + "e" + ("+" if int(exponent) >= 0 else "-") + str(abs(int(exponent)))
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def identity(value) -> str:
    return sha(canonical(value).encode("utf-8"))


def json_bytes(value: bytes):
    def pairs(items):
        result = {}
        for key, item in items:
            if key in result:
                raise ValueError("Duplicate JSON member: " + key)
            result[key] = item
        return result
    return json.loads(value.decode("utf-8"), object_pairs_hook=pairs, parse_constant=lambda value: (_ for _ in ()).throw(ValueError("Nonfinite JSON")))


def registry():
    result = register_schemas([json_bytes(path.read_bytes()) for path in (ROOT / "schemas").glob("*.schema.json") if path.name != "asset-build-manifest-v2-extended.schema.json"])
    result.update({key.rsplit("/", 1)[-1]: value for key, value in list(result.items())})
    return result


def schema(value, name, contracts):
    validate_json_schema(value, SCHEMA_ROOT + name + ".schema.json", contracts)


def validate_source(source, contracts=None):
    schema(source, "collection-source-v1", contracts or registry())
    ids = [member["id"].lower() for member in source["members"]]
    if len(set(ids)) != len(ids):
        raise ValueError("Collection member IDs collide case-insensitively")
    for member in source["members"]:
        selections = [canonical(selection) for selection in member["selections"]]
        if len(set(selections)) != len(selections):
            raise ValueError("Duplicate explicit selection")
        if member["buildability"]["state"] == "ready" and not selections:
            raise ValueError("Ready member requires an explicit selection")


def zip_payloads(data: bytes, collection=False):
    if not 22 <= len(data) <= MAX_BYTES:
        raise ValueError("Collection ZIP size limit")
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        infos = archive.infolist()
        if len(infos) > 4096 or sum(entry.file_size for entry in infos) > MAX_BYTES:
            raise ValueError("Collection expanded ZIP limit")
        if collection:
            paths = [safe_package_path(entry.filename) for entry in infos]
            if len(set(path.casefold() for path in paths)) != len(paths) or any(entry.is_dir() or entry.flag_bits & 1 or entry.compress_type not in [0, 8] for entry in infos):
                raise ValueError("Invalid collection ZIP inventory")
        else:
            validate_archive_inventory([{"path": entry.filename, "directory": entry.is_dir(), "encrypted": bool(entry.flag_bits & 1), "compressionMethod": entry.compress_type} for entry in infos])
        for entry in infos:
            if (entry.external_attr >> 16) & 0o170000 == 0o120000:
                raise ValueError("ZIP symlinks forbidden")
        return {entry.filename: archive.read(entry) for entry in infos if not entry.is_dir()}


def verify_collection(data: bytes):
    contracts = registry()
    payloads = zip_payloads(data, collection=True)
    manifest = json_bytes(payloads["collection-manifest.json"])
    if manifest.get("schemaVersion") == "1.0":
        raise ValueError("Collection delivery v1.0 requires reassembly as v1.1 from verified family builds; native provenance claims are not portable build evidence")
    schema(manifest, "collection-manifest-v1.1", contracts)
    if identity({key: value for key, value in manifest.items() if key != "deliveryId"}) != manifest["deliveryId"]:
        raise ValueError("Collection identity mismatch")
    names = [entry["path"] for entry in manifest["entries"]]
    if len(set(name.casefold() for name in names)) != len(names) or set(names) | {"collection-manifest.json"} != set(payloads):
        raise ValueError("Collection inventory mismatch")
    for entry in manifest["entries"]:
        content = payloads[entry["path"]]
        if len(content) != entry["byteLength"] or sha(content) != entry["sha256"]:
            raise ValueError("Collection payload mismatch: " + entry["path"])
    source = json_bytes(payloads[manifest["source"]["path"]])
    validate_source(source, contracts)
    revision = json_bytes(payloads[manifest["source"]["revisionPath"]])
    schema(revision, "native-revision-record-v2", contracts)
    if source["id"] != manifest["collectionId"] or sha(payloads[manifest["source"]["path"]]) != manifest["source"]["sha256"]:
        raise ValueError("Collection source mismatch")
    if identity({key: value for key, value in revision.items() if key not in {"revisionId", "identityCanonicalSha256", "createdAt"}}) != revision["revisionId"] or revision["revisionId"] != manifest["source"]["revisionId"] or revision["sourceRootHash"] != manifest["source"]["sourceRootHash"]:
        raise ValueError("Collection revision mismatch")
    if identity({"schemaVersion": revision["schemaVersion"], "canonicalization": "asset-forge-canonical-json-v1", "entries": revision["contentObjects"]}) != revision["sourceRootHash"]:
        raise ValueError("Collection source-root mismatch")
    if revision["identityCanonicalSha256"] != revision["revisionId"]:
        raise ValueError("Revision canonical identity mismatch")
    object_paths = [entry["sourcePath"] for entry in revision["contentObjects"]]
    if object_paths != sorted(object_paths) or len({path.lower() for path in object_paths}) != len(object_paths):
        raise ValueError("Revision source paths collide or are unordered")
    for entry in revision["contentObjects"]:
        if entry["objectPath"] != "revisions/objects/sha256/" + entry["sha256"][:2] + "/" + entry["sha256"] + ".json":
            raise ValueError("Revision source object address mismatch")
    objects = {entry["sourcePath"]: entry for entry in revision["contentObjects"]}
    collection_object = objects["source/collections/" + source["id"] + ".forgecollection.json"]
    if collection_object["kind"] != "collection" or collection_object["byteLength"] != len(payloads[manifest["source"]["path"]]) or collection_object["sha256"] != manifest["source"]["sha256"]:
        raise ValueError("Revision omitted collection source")
    if len(manifest["members"]) != len(source["members"]):
        raise ValueError("Collection omitted a requested member")
    families = []
    refs = {manifest["source"]["path"], manifest["source"]["revisionPath"], manifest["preview"]["path"], manifest["guidancePath"]}
    for member, selected in zip(manifest["members"], source["members"]):
        for key in ["familyId", "candidateId", "selections", "targetProfile", "quality"]:
            if member[key] != selected[key]:
                raise ValueError("Exact member selection mismatch")
        if member["memberId"] != selected["id"]:
            raise ValueError("Member order mismatch")
        package_bytes = payloads[member["packagePath"]]
        if sha(package_bytes) != member["packageSha256"] or member["packagePath"] != "families/" + member["packageSha256"] + ".forgepack.zip":
            raise ValueError("Family package mismatch")
        family_payloads = zip_payloads(package_bytes)
        family = json_bytes(family_payloads["manifest.json"])
        validate_manifest_v3(family, contracts)
        if family["technicalEligibility"] != "passed" or family["packageDisposition"] != "ordinary-review" or family["familyReview"]["board"]["providerClassification"] != "production-webgl":
            raise ValueError("Non-production or blocked family")
        for key in ["familyId", "candidateId", "targetProfile", "quality"]:
            if member[key] != family[key]:
                raise ValueError("Family build identity mismatch")
        if [variant["selection"] for variant in family["variants"]] != member["selections"]:
            raise ValueError("Family exact selection mismatch")
        binding = member["build"]
        if member["familySourcePath"] != "source/families/" + sha(payloads[member["familySourcePath"]]) + ".json" or member["metadataPath"] != "builds/" + sha(payloads[member["metadataPath"]]) + ".json":
            raise ValueError("Family source/build metadata content address mismatch")
        if binding["buildId"] != family["buildId"] or binding["packageChecksum"] != member["packageSha256"] or binding["recipeChecksum"] != family["recipeChecksum"] or binding["manifestChecksum"] != sha(family_payloads["manifest.json"]) or binding["manifestChecksum"] != member["manifestSha256"] or binding["technicalEligibility"] != "passed":
            raise ValueError("Immutable build binding mismatch")
        family_source_bytes = payloads[member["familySourcePath"]]
        family_object = objects["source/families/" + member["familyId"] + ".forgeasset.json"]
        if family_object["kind"] != "family" or family_object["byteLength"] != len(family_source_bytes) or sha(family_source_bytes) != family_object["sha256"]:
            raise ValueError("Revision family source mismatch")
        family_source = json_bytes(family_source_bytes)["family"]
        recipe = json_bytes(family_payloads["recipe.json"])
        candidates = [item for item in family_source["candidates"] if item["id"] == member["candidateId"]]
        if family_source["id"] != member["familyId"] or family_source["spec"]["family"]["familyId"] != member["familyId"] or len(candidates) != 1:
            raise ValueError("Ambiguous or foreign family source identity")
        candidate = candidates[0]
        if stable_json(recipe["spec"]) != stable_json(family_source["spec"]) or stable_json(recipe["selectedCandidate"]) != stable_json(candidate):
            raise ValueError("Recipe differs from revision source")
        metadata = json_bytes(payloads[member["metadataPath"]])
        record = metadata["record"]
        if stable_json(record["manifest"]) != stable_json(family):
            raise ValueError("Build metadata differs from packaged manifest")
        if record["id"] != family["buildId"] or record["targetProfile"] != family["targetProfile"] or record["quality"] != family["quality"] or record["createdAt"] != family["generatedAt"]:
            raise ValueError("Build record identity/timestamp differs from packaged manifest")
        # Reconstruct every retained field; native workspace/source/cache provenance
        # is deliberately absent from the v1.1 delivery reference.
        expected_build = {
            "schemaVersion": "1.0", "recordKind": "build", "buildId": record["id"],
            "recipeChecksum": family["recipeChecksum"], "manifestChecksum": sha(family_payloads["manifest.json"]),
            "packageChecksum": sha(package_bytes), "target": record["targetProfile"], "quality": record["quality"],
            "technicalEligibility": family["technicalEligibility"], "humanApproval": family["humanArtApproval"],
            "engineAcceptance": family["nativeEngineAcceptance"], "projectAcceptance": family["projectAcceptance"],
            "createdAt": record["createdAt"],
        }
        if binding != expected_build:
            raise ValueError("Family build reference differs from reopened production evidence")
        declared = [(family["familyReview"]["boardPath"], family["familyReview"]["boardChecksum"])]
        declared += [(entry["path"], entry["checksum"]) for material in family["materials"] for entry in material["channels"]]
        declared += [(entry["path"], entry["checksum"]) for variant in family["variants"] for entry in variant["lods"] + variant["evidence"]]
        for path, checksum in declared:
            if sha(family_payloads[path]) != checksum:
                raise ValueError("Declared family payload checksum mismatch: " + path)
        if "adapters/unreal/import-plan.json" in family_payloads:
            plan = json_bytes(family_payloads["adapters/unreal/import-plan.json"])
            validate_plan(plan, contracts)
            validate_plan_package_source_parity(plan, family, recipe, family_payloads.__getitem__, contracts)
        families.append({"member": member, "source": selected, "manifest": family, "payloads": family_payloads})
        refs.update([member["packagePath"], member["metadataPath"], member["familySourcePath"]])
    if refs != set(names) or manifest["preview"]["scope"] != "final-glb-coordinated-scene":
        raise ValueError("Collection requires exact production preview and referenced inventory")
    return {"manifest": manifest, "source": source, "payloads": payloads, "families": families, "archiveSha256": sha(data)}


def slot_id(collection_id, member_id):
    return "afc_" + identity({"collectionId": collection_id, "memberId": member_id})[:32]


def create_plan(manifest, snapshot):
    schema(snapshot, "collection-engine-snapshot-v1", registry())
    if snapshot["collectionId"] != manifest["collectionId"]:
        raise ValueError("Collection inspection identity mismatch")
    if len({entry["memberId"] for entry in snapshot["members"]}) != len(snapshot["members"]) or len({entry["slotId"] for entry in snapshot["members"]}) != len(snapshot["members"]):
        raise ValueError("Conflicting engine member inventory")
    actions = []
    for member in manifest["members"]:
        slot = slot_id(manifest["collectionId"], member["memberId"])
        prior = next((entry for entry in snapshot["members"] if entry["memberId"] == member["memberId"]), None)
        action, reason = "create", "Create one stable member placement using the verified family adapter."
        supported = member["targetProfile"] in (["unreal-realtime", "engine-neutral-glb"] if snapshot["engine"] == "unreal-5.3" else ["unity-hdrp-realtime", "engine-neutral-glb"])
        if not supported or manifest["preview"]["scope"] != "final-glb-coordinated-scene":
            action, reason = "unsupported", "Executable production evidence and a matching engine target are required."
        elif snapshot["dirty"] or (prior and (prior["familyId"] != member["familyId"] or prior["slotId"] != slot or prior["managedState"] != "verified")) or (not prior and slot in snapshot["occupiedSlots"]):
            action, reason = "explicit-conflict", "Dirty state, occupied identity or managed content drift must be resolved before any mutation."
        elif prior:
            action = "verified-reuse" if prior["packageSha256"] == member["packageSha256"] else "deterministic-update"
            reason = "Exact verified package and managed placement; zero asset, placement or save operations." if action == "verified-reuse" else "Update this member through the family adapter; retain stable placement, unrelated members and game-authored overrides."
        actions.append({"memberId": member["memberId"], "slotId": slot, "action": action, "reason": reason, "fromPackageSha256": prior["packageSha256"] if prior else None, "toPackageSha256": member["packageSha256"]})
    for prior in snapshot["members"]:
        if not any(member["memberId"] == prior["memberId"] for member in manifest["members"]):
            actions.append({"memberId": prior["memberId"], "slotId": prior["slotId"], "action": "explicit-conflict", "reason": "A previously placed member was removed from the source. Explicitly resolve its placement before import.", "fromPackageSha256": prior["packageSha256"], "toPackageSha256": prior["packageSha256"]})
    plan = {"schemaVersion": "1.0", "adapterVersion": "1.0.0", "familyAdapter": "unreal-1.2.0" if snapshot["engine"] == "unreal-5.3" else "unity-hdrp-1.0.0", "collectionId": manifest["collectionId"], "deliveryId": manifest["deliveryId"], "engine": snapshot["engine"], "snapshotSha256": identity(snapshot), "executable": all(entry["action"] not in ["explicit-conflict", "unsupported"] for entry in actions), "actions": actions}
    plan["planId"] = identity(plan)
    return plan


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("archive", type=Path)
    parser.add_argument("--inspection", type=Path)
    parser.add_argument("--prepare-unity", type=Path)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    verified = verify_collection(args.archive.read_bytes())
    output = {key: verified[key] for key in ["manifest", "source", "archiveSha256"]}
    if args.inspection:
        output["plan"] = create_plan(verified["manifest"], json_bytes(args.inspection.read_bytes()))
    if args.prepare_unity:
        destination = args.prepare_unity.resolve()
        if ROOT == destination or ROOT in destination.parents:
            raise ValueError("Unity fixture preparation must be external to the repository")
        destination.mkdir(parents=True, exist_ok=False)
        output["families"] = []
        for family in verified["families"]:
            folder = destination / family["member"]["memberId"]
            folder.mkdir()
            for path, data in family["payloads"].items():
                target = folder / path
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(data)
            output["families"].append({key: family[key] for key in ["member", "source", "manifest"]})
        (destination / "verified-collection.json").write_text(canonical(output), encoding="utf-8")
    if args.output:
        args.output.write_text(canonical(output), encoding="utf-8")
    print(json.dumps({"accepted": True, "archiveSha256": verified["archiveSha256"], "deliveryId": verified["manifest"]["deliveryId"], "members": len(verified["families"])}))


if __name__ == "__main__":
    main()
