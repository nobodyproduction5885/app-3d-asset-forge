import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import common from '../../schemas/native-workspace-common-v1.schema.json';
import binding from '../../schemas/collection-build-reference-v1.schema.json';
import source from '../../schemas/collection-source-v1.schema.json';
import manifest from '../../schemas/collection-manifest-v1.1.schema.json';
import snapshot from '../../schemas/collection-engine-snapshot-v1.schema.json';
import plan from '../../schemas/collection-import-plan-v1.schema.json';

const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
for (const schema of [common, binding, source, manifest, snapshot, plan]) ajv.addSchema(schema);
export function assertCollectionJsonSchema(kind: 'manifest' | 'snapshot' | 'plan', value: unknown): void {
  const schema = { manifest, snapshot, plan }[kind];
  const validate = ajv.getSchema(schema.$id)!;
  if (!validate(value)) throw new Error(`Collection ${kind} schema rejected: ${validate.errors?.map((error) => `${error.instancePath} ${error.message}`).join('; ')}`);
}
