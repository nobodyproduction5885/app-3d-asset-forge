import type { AssetFamilySpec, CatalogIntakeState, FamilyRecord, ProjectAssetBinding } from '../types';
import { createFamilySpecFromDescription } from './spec';
import { findTemplateById } from './taxonomy';
import { activeCatalogMappings, compatibleCatalogTemplates, latestCatalogDisposition } from './catalogIntake';
import { CATALOG_PARSER_VERSION } from './catalogIdentity';
import { assertCatalogIntake } from './catalogContracts';
import { canonicalJson } from '../workspace/contracts';
import { catalogTemplateEvidence } from './catalogTemplateEvidence';

export interface CatalogMaterialization {
  spec: AssetFamilySpec;
  existingFamilyId: string | null;
  mappingId: string;
  templateId: string;
}

export function materializeAcceptedCatalogMapping(
  intake: CatalogIntakeState,
  mappingId: string,
  families: FamilyRecord[] = []
): CatalogMaterialization {
  assertCatalogIntake(intake);
  const mapping = intake.mappings.find((item) => item.id === mappingId);
  if (!mapping) throw new Error('Catalog mapping was not found.');
  if (!activeCatalogMappings(intake).some((item) => item.id === mappingId)) throw new Error('Historical proposals are retained evidence, not active generation targets.');
  if (mapping.recordIds.some((id) => intake.records.find((record) => record.id === id)?.sourceKind === 'derived')) throw new Error('Derived/source alias proposals cannot materialize physical families.');
  if (latestCatalogDisposition(intake, mappingId) !== 'accepted') {
    throw new Error('Only an explicitly accepted mapping may create or update a family.');
  }
  if (['no-physical-asset', 'unresolved', 'project-only-alias-binding'].includes(mapping.relationship)) {
    throw new Error('The accepted mapping does not represent an independently materializable physical asset.');
  }
  if (mapping.relationship !== 'canonical-family') throw new Error('This relationship remains planning-only; relationship-aware materialization is not supported.');
  const facetIds = new Set(mapping.facetIds);
  if (!intake.facets.some((facet) => facetIds.has(facet.id) && facet.kind === 'generate-3d')) {
    throw new Error('The accepted mapping has no physical generate-3d facet.');
  }
  const capability = mapping.capabilityId ? intake.capabilities.find((item) => item.id === mapping.capabilityId) : undefined;
  if (!capability || mapping.selectedTemplateId === null) {
    throw new Error('A supported generator template must be selected explicitly before family materialization.');
  }
  const capabilityFacet = intake.facets.find((facet) => facet.id === capability.facetId);
  if (!capabilityFacet || capabilityFacet.kind !== 'generate-3d' || !facetIds.has(capability.facetId)
    || !capability.compatibleTemplateIds.includes(mapping.selectedTemplateId)) {
    throw new Error('The selected generator template is outside the exact compatibility set.');
  }
  const capabilityRecord = intake.records.find((record) => record.id === capabilityFacet.recordId);
  if (!capabilityRecord || !compatibleCatalogTemplates(capabilityRecord, capabilityFacet.kind, CATALOG_PARSER_VERSION).includes(mapping.selectedTemplateId)) {
    throw new Error('The current parser no longer supports this generation; re-import the source and explicitly re-review. Historical evidence remains unchanged.');
  }
  const decision = intake.ledgers.flatMap((ledger) => ledger.decisions)
    .filter((item) => item.mappingId === mapping.id)
    .sort((left, right) => right.sequence - left.sequence)[0];
  if (!decision || decision.disposition !== 'accepted' || decision.mappingCanonicalHash !== mapping.canonicalHash
    || decision.selectedTemplateId !== mapping.selectedTemplateId || decision.capabilityCanonicalHash !== capability.canonicalHash) {
    throw new Error('The accepted decision does not bind the exact proposal and template capability evidence.');
  }
  const template = findTemplateById(mapping.selectedTemplateId);
  const reviewedTemplate = capability.templateEvidence.find((item) => item.templateId === mapping.selectedTemplateId);
  if (!reviewedTemplate || reviewedTemplate.canonicalHash !== catalogTemplateEvidence(mapping.selectedTemplateId).canonicalHash) throw new Error('Generator/template implementation evidence changed; explicit proposal supersession and re-review are required.');
  if (!template) throw new Error('The selected generator template is not declared by Asset Forge.');
  const records = mapping.recordIds
    .map((recordId) => intake.records.find((record) => record.id === recordId))
    .filter((record): record is NonNullable<typeof record> => Boolean(record));
  const primary = records.find((record) => record.sourceKind === 'primary') ?? records[0];
  if (!primary) throw new Error('The accepted mapping has no reconstructable source record.');
  const description = primary.displayName + '. Explicitly mapped through template ' + template.id + ' as a reusable project-neutral family.';
  const spec = createFamilySpecFromDescription(description, template.id);
  if (mapping.proposedFamilySlug) spec.family.familySlug = mapping.proposedFamilySlug;
  spec.family.summary = primary.displayName + '. Materialized from accepted catalog demand; consumer identifiers remain project bindings only.';

  const snapshot = intake.snapshots.find((item) => item.snapshotId === primary.snapshotId);
  const externalAssetIds = records.map((record) => record.sourceKey).filter((value): value is string => Boolean(value));
  const faction = primary.rawFields.faction || undefined;
  const binding: ProjectAssetBinding = {
    projectId: snapshot?.repository ?? primary.location.repository,
    externalAssetIds: [...new Set(externalAssetIds)].sort(),
    displayName: primary.displayName,
    gameplayTier: primary.tier ?? undefined,
    faction,
    notes: 'Catalog mapping ' + mapping.id + '; source record ' + primary.id + '. External naming is evidence and alias data only.'
  };
  spec.projectBindings = [binding];
  const existing = families.find((family) => family.spec.family.familySlug === spec.family.familySlug);
  if (existing && (canonicalJson(existing.spec.family.classification) !== canonicalJson(spec.family.classification)
    || canonicalJson(existing.spec.family.familyDna) !== canonicalJson(spec.family.familyDna)
    || canonicalJson(existing.spec.family.variantAxes) !== canonicalJson(spec.family.variantAxes)
    || existing.spec.validationProfile !== spec.validationProfile)) {
    throw new Error('An existing family with this slug is incompatible with the reviewed template; choose a distinct proposal.');
  }
  return {
    spec,
    existingFamilyId: existing?.id ?? null,
    mappingId,
    templateId: mapping.selectedTemplateId
  };
}
