import { archetypeTemplates, type ArchetypeTemplate } from '../data/templates';
import type { NormalizedDomain, ScopeLane } from '../types';
import { slugify } from './ids';

const terrainTerms = ['terrain', 'heightmap', 'island topology', 'biome placement', 'world map', 'ocean system'];
const audioTerms = ['audio', 'music', 'voice', 'sfx', 'soundscape', 'sound effect', 'ambient loop'];
const uiTerms = ['ui', 'hud', 'menu', 'notification', 'cursor', 'interface', 'font', 'localization'];
const vfxTerms = ['vfx', 'particle', 'muzzle flash', 'explosion', 'smoke', 'fire effect', 'trail', 'post-processing'];
const animationTerms = ['animation', 'locomotion', 'walk cycle', 'attack clip', 'crew sequence'];
const dataTerms = ['scriptableobject', 'definition', 'data table', 'blueprint data', 'localization file'];

function containsAny(text: string, terms: string[]): boolean {
  return terms.some((term) => {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, 'i').test(text);
  });
}

export function findTemplateById(templateId: string): ArchetypeTemplate | undefined {
  return archetypeTemplates.find((template) => template.id === templateId);
}

export function inferTemplate(text: string): ArchetypeTemplate | undefined {
  const lower = text.toLowerCase();
  let best: ArchetypeTemplate | undefined;
  let bestScore = 0;
  for (const template of archetypeTemplates) {
    const score = template.keywords.reduce(
      (total, keyword) => total + (lower.includes(keyword) ? Math.max(2, keyword.length / 4) : 0),
      lower.includes(template.id) ? 4 : 0
    );
    if (score > bestScore) {
      best = template;
      bestScore = score;
    }
  }
  return best;
}

export type GeneratorTemplateResolution =
  | { status: 'supported'; template: ArchetypeTemplate }
  | { status: 'planning-only'; reason: 'no-supported-generator' };

export function resolveGeneratorTemplate(text: string): GeneratorTemplateResolution {
  const template = inferTemplate(text);
  return template
    ? { status: 'supported', template }
    : { status: 'planning-only', reason: 'no-supported-generator' };
}

export function classifyScope(text: string): ScopeLane {
  const lower = text.toLowerCase();
  if (containsAny(lower, terrainTerms)) return 'terrain-world';
  if (containsAny(lower, audioTerms)) return 'external-audio';
  if (containsAny(lower, dataTerms)) return 'project-data';
  if (containsAny(lower, uiTerms)) return 'derive-2d';
  if (containsAny(lower, vfxTerms)) return 'generate-vfx';
  if (containsAny(lower, animationTerms)) return 'generate-animation';
  return 'generate-3d';
}

export function inferDomain(text: string, lane = classifyScope(text)): NormalizedDomain {
  const lower = text.toLowerCase();
  if (lane === 'terrain-world') return 'terrain-world';
  if (lane === 'external-audio') return 'audio';
  if (lane === 'derive-2d') return 'ui-system';
  if (lane === 'generate-vfx') return 'vfx-destruction';
  if (lane === 'generate-animation') return 'animation-packs';
  if (lane === 'project-data') return 'project-data';
  if (/armor|helmet|helm|gauntlet|boot|greave|cloak|belt|wearable|clothing/.test(lower)) return 'wearables';
  if (/arrow|bolt|cannonball|chain shot|ammunition|ammo|projectile|bomb/.test(lower)) return 'projectiles-ammunition';
  if (/bow|crossbow/.test(lower)) return 'flexible-weapons';
  if (/sword|axe|spear|hammer|pickaxe|staff|dagger|shield|tool|musket|javelin|halberd/.test(lower)) return 'handheld-hard-surface';
  if (/cannon|ballista|mortar|siege tower|ramming prow|swivel gun|carronade/.test(lower)) return 'mounted-siege-weapons';
  if (/ship section|mast|sail|rudder|keel|deck|hull section|anchor|figurehead|rigging/.test(lower)) return 'ship-assemblies';
  if (/ship|sloop|brig|galleon|dreadnought|rowboat|fishing boat|watercraft/.test(lower)) return 'naval-vehicles';
  if (/creature|wolf|boar|deer|bear|crab|dragon|leviathan|golem|elemental|animal|beast|bird|snake|spider/.test(lower)) return 'creatures';
  if (/character|npc|worker|troop|warrior|archer|knight|mage|scout|commander|hero|humanoid|follower/.test(lower)) return 'humanoids';
  if (/wall|foundation|gate|tower|bridge|fortification|battlement/.test(lower)) return 'modular-fortifications';
  if (/building|farm|mine|workshop|storage|blacksmith|barracks|house|temple|inn|shipyard|dock|sawmill|forge/.test(lower)) return 'settlement-buildings';
  if (/campfire|tent|cookpot|lantern|workstation|banner|cart/.test(lower)) return 'camp-workstation-props';
  if (/resource|ingot|ore|board|rope|leather|crystal|food|potion|scroll|crate|barrel|sack|component|reagent/.test(lower)) return 'inventory-world-props';
  return 'unclassified';
}

export function proposeFamilySlug(displayName: string, domain: NormalizedDomain): string {
  const clean = slugify(displayName)
    .replace(/\b(t[0-9]+|common|rare|epic|legendary|mythic|basic|advanced)\b/g, '')
    .replace(/-{2,}/g, '-')
    .replace(/^-|-$/g, '');
  return slugify(`${domain}-${clean || 'unclassified'}`);
}

export function detectCatalogFlags(input: {
  sourceId?: string;
  tier?: string;
  rawText: string;
  lane: ScopeLane;
  domain: NormalizedDomain;
}): string[] {
  const flags: string[] = [];
  const lower = input.rawText.toLowerCase();
  if (input.sourceId && /^[A-Z0-9]+(?:-[A-Z0-9]+)+$/.test(input.sourceId)) flags.push('project-specific-id-style');
  if (input.tier && /t(?:7|8|9|\d{2,})/i.test(input.tier)) flags.push('tier-outside-t0-t6');
  if (/\burp\b|standard shader/.test(lower)) flags.push('stale-renderer-reference');
  if (/ui-only|icon-only|no 3d/.test(lower)) flags.push('non-3d-record');
  if (input.domain === 'unclassified') flags.push('manual-classification-required');
  if (input.lane === 'terrain-world') flags.push('owned-by-world-pipeline');
  if (/scriptableobject|definition|data table/.test(lower)) flags.push('project-data-not-family');
  return flags;
}
