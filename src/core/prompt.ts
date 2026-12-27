import type { AssetFamilySpec } from '../types';

export function buildChatGptSchemaPrompt(description: string, draft?: AssetFamilySpec): string {
  const base = draft ? JSON.stringify(draft, null, 2) : '{}';
  return `You are preparing an AssetFamilySpec for app-3d-asset-forge.

USER INTENT
${description.trim()}

RULES
1. Return one JSON object only. No markdown fences or commentary.
2. Use schemaVersion "1.0".
3. Classify by physical production characteristics, not game rarity, faction, tier, quest role, or external catalog naming.
4. Canonical familySlug values use lowercase kebab-case.
5. Project-specific names and IDs belong only in projectBindings.
6. Families represent shared production lineage. A materially different topology, skeleton, silhouette grammar, or assembly strategy should become a child family rather than a loose variant.
7. Keep generation deterministic: seedPolicy must be "fixed-per-candidate" and baseSeed must be an integer.
8. Keep variant axes bounded. Do not select a full Cartesian product when representative variants are enough.
9. Do not emit executable code, vertex arrays, shell commands, Blender scripts, or unsupported plugin nodes.
10. Preserve or improve the supplied draft rather than replacing valid fields arbitrarily.

REQUIRED TOP-LEVEL KEYS
schemaVersion, family, styleProfile, generation, targets, validationProfile, projectBindings, createdAt, updatedAt

CURRENT DRAFT
${base}`;
}
