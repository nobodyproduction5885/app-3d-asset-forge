"""Source-bound regression for the shared native HDRP material adapter.

Evaluates its actual SetFloat expressions against the glTF metallic/roughness
equations and HDRP 17.5 mask-remap behavior. This is a focused source regression;
the separate Unity audit verifies shader keywords and real imported mask pixels.
"""
import ast
import operator
import os
from pathlib import Path
import re
import unittest


ROOT = Path(__file__).resolve().parents[1]
SOURCE = Path(os.environ.get("ASSET_FORGE_UNITY_ADAPTER_SOURCE", ROOT / "adapters/unity/Editor/AssetForgeCollectionAdapter.cs"))
PROPERTIES = ("_Metallic", "_Smoothness", "_MetallicRemapMin", "_MetallicRemapMax", "_SmoothnessRemapMin", "_SmoothnessRemapMax")
OPS = {ast.Add: operator.add, ast.Sub: operator.sub, ast.Mult: operator.mul, ast.Div: operator.truediv}


def evaluate(expression, values):
    """Tiny allowlisted arithmetic reader, never evaluates general source code."""
    expression = re.sub(r"\(float\)\s*", "", expression)
    expression = re.sub(r'pbr\["(metallicFactor|roughnessFactor)"\]', r"\1", expression)
    expression = re.sub(r"(?<=\d)[fFdD]\b", "", expression)

    def visit(node):
        if isinstance(node, ast.Expression):
            return visit(node.body)
        if isinstance(node, ast.Constant) and type(node.value) in (int, float):
            return node.value
        if isinstance(node, ast.Name) and node.id in values:
            return values[node.id]
        if isinstance(node, ast.UnaryOp) and isinstance(node.op, (ast.UAdd, ast.USub)):
            return visit(node.operand) * (-1 if isinstance(node.op, ast.USub) else 1)
        if isinstance(node, ast.BinOp) and type(node.op) in OPS:
            return OPS[type(node.op)](visit(node.left), visit(node.right))
        raise AssertionError("Unsupported material arithmetic expression: " + expression)
    return visit(ast.parse(expression.strip(), mode="eval"))


def adapter_values(metallic_factor, roughness_factor, properties=PROPERTIES):
    source = SOURCE.read_text(encoding="utf-8")
    method = source.split("Dictionary<string, Material> Materials(", 1)[1].split("static void AddIdentity(", 1)[0]
    values = {"metallicFactor": metallic_factor, "roughnessFactor": roughness_factor}
    # Support named local aliases without assuming the implementation's naming.
    for name, field in re.findall(r'(?:var|float)\s+(\w+)\s*=\s*\(float\)\s*pbr\["(metallicFactor|roughnessFactor)"\]\s*;', method):
        values[name] = values[field]
    assignments = re.findall(r'material\.SetFloat\("([^"]+)"\s*,\s*(.*?)\);', method)
    expressions = {name: expression for name, expression in assignments}
    missing = set(properties) - expressions.keys()
    if missing:
        raise AssertionError("Missing explicit HDRP properties: " + ", ".join(sorted(missing)))
    for name in properties:
        if sum(property_name == name for property_name, _ in assignments) != 1:
            raise AssertionError("Ambiguous material property assignment: " + name)
    return {name: evaluate(expressions[name], values) for name in properties}


class UnityMaterialMappingTests(unittest.TestCase):
    def test_masked_effective_metallic_and_smoothness_preserve_gltf_factors(self):
        # Source textures are normalized 8-bit channels. HDRP samples mask R
        # as metallic and A as smoothness, then lerps its explicit remap range.
        # Expected glTF results are independent: M=Mtexture*Mfactor and
        # S=1-Rtexture*Rfactor, not (1-Rtexture)*(1-Rfactor).
        for mf in (0, .2, .62, 1):
            for rf in (0, .28, .8, 1):
                values = adapter_values(mf, rf)
                for metallic in (0, 83 / 255, 1):
                    for roughness in (0, 127 / 255, 1):
                        with self.subTest(metallicFactor=mf, roughnessFactor=rf, metallic=metallic, roughness=roughness):
                            effective_metallic = values["_MetallicRemapMin"] + metallic * (values["_MetallicRemapMax"] - values["_MetallicRemapMin"])
                            mask_alpha = 1 - roughness
                            effective_smoothness = values["_SmoothnessRemapMin"] + mask_alpha * (values["_SmoothnessRemapMax"] - values["_SmoothnessRemapMin"])
                            self.assertAlmostEqual(effective_metallic, metallic * mf, places=12)
                            self.assertAlmostEqual(effective_smoothness, 1 - roughness * rf, places=12)

    def test_unmasked_scalar_fallback_preserves_gltf_factors(self):
        for mf in (0, .2, .62, 1):
            for rf in (0, .28, .8, 1):
                with self.subTest(metallicFactor=mf, roughnessFactor=rf):
                    values = adapter_values(mf, rf, ("_Metallic", "_Smoothness"))
                    self.assertAlmostEqual(values["_Metallic"], mf, places=12)
                    self.assertAlmostEqual(values["_Smoothness"], 1 - rf, places=12)


if __name__ == "__main__":
    unittest.main()
