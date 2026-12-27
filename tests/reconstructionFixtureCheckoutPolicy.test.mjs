import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

const fixtureDir = 'docs/design/reconstruction-contract-draft/examples';
const trackedPayloads = [
  'source.txt',
  'recipe.json'
];

describe('Reconstruction draft exact-byte checkout contract', () => {
  it('pins the source/hash fixture payloads to LF across Windows checkouts', async () => {
    const attributes = (await readFile('.gitattributes', 'utf8')).split(/\r?\n/);
    for (const filename of trackedPayloads) {
      expect(attributes, filename).toContain(`${fixtureDir}/${filename} text eol=lf`);
    }
  });

  it('checks the actual local fixture bytes against their frozen descriptors', async () => {
    const fixture = JSON.parse(
      await readFile(`${fixtureDir}/synthetic-box.exchange.json`, 'utf8')
    );
    const descriptors = [
      { filename: 'source.txt', value: fixture.sources[0].capturedArtifact },
      { filename: 'recipe.json', value: fixture.assetBindings[0].nativeSource.artifact }
    ];
    expect(fixture.representations[0].artifact).toEqual(descriptors[1].value);
    for (const { filename, value } of descriptors) {
      expect(value.locator, filename).toBe(`examples/${filename}`);
      const bytes = await readFile(`${fixtureDir}/${filename}`);
      expect(bytes.byteLength, filename).toBe(value.byteLength);
      expect(createHash('sha256').update(bytes).digest('hex'), filename).toBe(value.sha256);
    }
  });
});
