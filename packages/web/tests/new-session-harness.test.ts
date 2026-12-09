import { describe, expect, it } from 'vitest';
import { resolveNewSessionHarness } from '../src/lib/new-session-harness';

const codex = { id: 'codex', health: 'ready' } as const;
const claude = { id: 'claude', health: 'unavailable' } as const;

describe('new session engine selection', () => {
  it('updates the default when discovery finishes after opening', () => {
    expect(resolveNewSessionHarness([], null, null)).toBeUndefined();
    expect(resolveNewSessionHarness([claude, codex], null, null)).toBe(codex);
  });

  it('honors a late preset, then keeps a valid explicit choice', () => {
    expect(resolveNewSessionHarness([], null, claude.id)).toBeUndefined();
    expect(resolveNewSessionHarness([codex, claude], null, claude.id)).toBe(claude);
    expect(resolveNewSessionHarness([claude, codex], codex.id, claude.id)).toBe(codex);
  });

  it('does not submit an id from outside the current registry', () => {
    expect(resolveNewSessionHarness([], 'removed', 'unknown')).toBeUndefined();
    expect(resolveNewSessionHarness([codex], 'removed', 'unknown')).toBe(codex);
  });

  it('preserves the registry fallback when no installed engine is ready', () => {
    expect(resolveNewSessionHarness([claude], null, null)).toBe(claude);
  });
});
