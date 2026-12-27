import generatorManifest from '../data/generator-capabilities-v3.json';
import { findTemplateById } from './taxonomy';
import { canonicalJson } from '../workspace/contracts';
import { sha256HexSync } from './syncHash';

export function catalogTemplateEvidence(templateId: string) {
  const template = findTemplateById(templateId);
  const capability = generatorManifest.capabilities.find((item) => item.templateId === templateId);
  if (!template || !capability) throw new Error('Unsupported template evidence: ' + templateId);
  const json = canonicalJson({ template, capability, generatorVersion: generatorManifest.generatorVersion, contract: 'asset-forge-reviewed-template-v1' });
  return { templateId, canonicalJson: json, canonicalHash: sha256HexSync(json) };
}
