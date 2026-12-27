import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { sha256HexSync } from '../src/core/syncHash';

it.each([
  ['', 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'],
  ['abc', 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'],
  ['abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq', '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1'],
  ['a'.repeat(1_000_000), 'cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0']
])('matches a published SHA-256 known-answer vector %#', (input, expected) => {
  expect(sha256HexSync(input)).toBe(expected);
});

it('matches the independent native implementation for binary, UTF-8 and padding boundaries', () => {
  for (const length of [0, 1, 55, 56, 63, 64, 65, 119, 120, 127, 128, 1024]) {
    const bytes = Uint8Array.from({ length }, (_, index) => index % 256);
    expect(sha256HexSync(bytes)).toBe(createHash('sha256').update(bytes).digest('hex'));
  }
  expect(sha256HexSync('café 🛠')).toBe(createHash('sha256').update('café 🛠').digest('hex'));
});
