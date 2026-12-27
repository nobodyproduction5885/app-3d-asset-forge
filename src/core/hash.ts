function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stableValue);
  }
  if (value && typeof value === 'object') {
    const source = value as Record<string, unknown>;
    const target: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      const candidate = source[key];
      if (candidate !== undefined) {
        target[key] = stableValue(candidate);
      }
    }
    return target;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.round(value * 1_000_000) / 1_000_000;
  }
  return value;
}

export function stableStringify(value: unknown, spacing = 0): string {
  return JSON.stringify(stableValue(value), null, spacing);
}

export function fnv1aHash(input: string): string {
  let hash = 2166136261;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export function hashObject(value: unknown): string {
  return fnv1aHash(stableStringify(value));
}

export async function sha256Hex(input: string | Uint8Array): Promise<string> {
  const source = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  const bytes = new Uint8Array(source.byteLength);
  bytes.set(source);
  if (globalThis.crypto?.subtle) {
    const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
  }
  return fnv1aHash(Array.from(bytes).join(','));
}
