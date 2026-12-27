"""Execute the shared Unreal contract corpus with the pure Python validator."""

from __future__ import annotations

import copy
import json
import sys
from pathlib import Path
from typing import Any, Dict, List, Tuple


DEFAULT_BASE_BY_KIND = {
    "plan": "plan",
    "request": "request-with-plan",
    "result": "failed-result",
}


def _tokens(pointer: str) -> List[str]:
    if not pointer.startswith("/"):
        raise ValueError("fixture pointer must start with /")
    return [token.replace("~1", "/").replace("~0", "~") for token in pointer[1:].split("/")]


def _parent(value: Any, pointer: str) -> Tuple[Any, str]:
    tokens = _tokens(pointer)
    current = value
    for token in tokens[:-1]:
        current = current[int(token)] if isinstance(current, list) else current[token]
    return current, tokens[-1]


def _get(value: Any, pointer: str) -> Any:
    current = value
    for token in _tokens(pointer):
        current = current[int(token)] if isinstance(current, list) else current[token]
    return current


def _set(value: Any, pointer: str, replacement: Any) -> None:
    parent, token = _parent(value, pointer)
    if isinstance(parent, list):
        parent[int(token)] = replacement
    else:
        parent[token] = replacement


def _delete(value: Any, pointer: str) -> None:
    parent, token = _parent(value, pointer)
    if isinstance(parent, list):
        parent.pop(int(token))
    else:
        del parent[token]


def _mutate(base: Any, fixture: Dict[str, Any]) -> Any:
    value = copy.deepcopy(base)
    operation = fixture["operation"]
    if operation == "none":
        return value
    if operation == "set":
        _set(value, fixture["path"], copy.deepcopy(fixture["value"]))
    elif operation == "delete":
        _delete(value, fixture["path"])
    elif operation == "swap":
        left = copy.deepcopy(_get(value, fixture["path"]))
        right = copy.deepcopy(_get(value, fixture["otherPath"]))
        _set(value, fixture["path"], right)
        _set(value, fixture["otherPath"], left)
    elif operation == "copy":
        _set(value, fixture["path"], copy.deepcopy(_get(value, fixture["from"])))
    elif operation == "copy-lowercase":
        source = str(_get(value, fixture["from"]))
        prefix = "/Game/AssetForgeImports/"
        _set(value, fixture["path"], prefix + source[len(prefix):].lower() if source.startswith(prefix) else source.lower())
    elif operation == "append-copy":
        target = _get(value, fixture["path"])
        if not isinstance(target, list):
            raise TypeError("append-copy target is not an array: %s" % fixture["path"])
        target.append(copy.deepcopy(_get(value, fixture["from"])))
    else:
        raise ValueError("unsupported fixture operation: %s" % operation)
    return value


def main() -> int:
    payload = json.load(sys.stdin)
    repository_root = Path(payload["repositoryRoot"])
    sys.path.insert(0, str(repository_root / "adapters" / "unreal"))
    from asset_forge_contracts import repository_schema_registry, validate_contract  # pylint: disable=import-outside-toplevel

    registry = repository_schema_registry(repository_root)
    corpus = json.loads((repository_root / "tests" / "fixtures" / "unreal-contract-corpus.json").read_text(encoding="utf-8"))
    outcomes = []
    for fixture in corpus:
        base_name = fixture.get("base", DEFAULT_BASE_BY_KIND[fixture["kind"]])
        value = _mutate(payload["bases"][base_name], fixture)
        outcomes.append({"name": fixture["name"], **validate_contract(fixture["kind"], value, registry)})
    json.dump(outcomes, sys.stdout, separators=(",", ":"))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
