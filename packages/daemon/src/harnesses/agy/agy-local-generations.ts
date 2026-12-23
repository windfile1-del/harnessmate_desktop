import { DatabaseSync } from 'node:sqlite';
import { resolveManagedProfilePathSync } from './agy-profile-manager.js';

type Generation = { timestamp: number; inputTokens: number; outputTokens: number; cachedTokens: number };

// Only inspect selected wire fields. Never decode step_payload, prompts or model output.
// Unknown wire types, truncated values and schema changes must not become usage.
function fields(bytes: Uint8Array, wanted: number[]) {
  const result = new Map<number, number | Uint8Array>();
  let offset = 0;
  function uint() {
    let value = 0;
    for (let i = 0; i < 10 && offset < bytes.length; i++) {
      const b = bytes[offset++]!;
      value += (b & 127) * 2 ** (7 * i);
      if (b < 128) return value;
    }
    throw Error('invalid varint');
  }
  while (offset < bytes.length) {
    const key = uint();
    if (key < 8 || key > 0xffffffff) throw Error('invalid field');
    const tag = key >>> 3;
    const wire = key & 7;
    const keep = wanted.includes(tag);
    if (keep && result.has(tag)) throw Error('duplicate usage field');
    if (wire === 0) {
      const n = uint();
      if (keep) result.set(tag, n);
    } else if (wire === 2) {
      const size = uint();
      if (keep) result.set(tag, bytes.subarray(offset, offset + size));
      offset += size;
    } else if (!keep && (wire === 1 || wire === 5)) {
      offset += wire === 1 ? 8 : 4;
    } else throw Error('unexpected field type');
    if (offset > bytes.length) throw Error('truncated field');
  }
  return result;
}

export function decodeAgyGeneration(bytes: Uint8Array): Generation | null {
  try {
    // Local AGY planner step metadata: 1 = created timestamp, 9 = model usage.
    const step = fields(bytes, [1, 9]);
    const time = step.get(1), counters = step.get(9);
    if (!(time instanceof Uint8Array) || !(counters instanceof Uint8Array)) return null;
    const stamp = fields(time, [1, 2]), usage = fields(counters, [1, 2, 3, 5]);
    const seconds = stamp.get(1), nanos = stamp.get(2) ?? 0;
    const fresh = usage.get(2) ?? 0, output = usage.get(3) ?? 0, cached = usage.get(5) ?? 0;
    if (typeof seconds !== 'number' || seconds < 1 || seconds > 0xffffffff ||
        typeof nanos !== 'number' || nanos >= 1e9 || typeof usage.get(1) !== 'number' ||
        typeof fresh !== 'number' || typeof output !== 'number' || typeof cached !== 'number' ||
        fresh + cached + output > 100_000_000 || fresh + cached + output === 0) return null;
    return { timestamp: seconds * 1000 + Math.floor(nanos / 1e6), inputTokens: fresh + cached,
      outputTokens: output, cachedTokens: cached };
  } catch { return null; }
}

export function readAgyGenerations(root: string, nativeSessionId: string): Generation[] {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(nativeSessionId)) return [];
  const file = resolveManagedProfilePathSync(root, ['conversations', nativeSessionId + '.db'], 'file');
  if (!file) return [];
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(file.path, { readOnly: true });
    db.exec('PRAGMA query_only=ON; PRAGMA temp_store=MEMORY');
    const generations: Generation[] = [];
    const steps = db.prepare('SELECT metadata FROM steps WHERE step_type=15 AND length(metadata) BETWEEN 1 AND 65536');
    for (const { metadata } of steps.iterate()) {
      if (!(metadata instanceof Uint8Array)) continue;
      const row = decodeAgyGeneration(metadata);
      if (row) generations.push(row);
    }
    return generations;
  } catch { return []; }
  finally { db?.close(); }
}
