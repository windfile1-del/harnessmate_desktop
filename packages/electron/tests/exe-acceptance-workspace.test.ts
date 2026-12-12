import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createAcceptanceWorkspace } from '../../../scripts/lib/exe-acceptance.mjs';

describe('EXE acceptance workspace', () => {
  it('creates separate runs without clearing the parent or another run', () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-exe-acceptance-test-'));
    const marker = path.join(parent, 'existing-user-file.txt');
    fs.writeFileSync(marker, 'keep');
    const one = createAcceptanceWorkspace(parent);
    const two = createAcceptanceWorkspace(parent);
    try {
      expect(path.dirname(one.root)).toBe(fs.realpathSync(parent));
      expect(path.dirname(two.root)).toBe(fs.realpathSync(parent));
      expect(one.root).not.toBe(two.root);
      expect(() => one.removeOwnedChild(parent)).toThrow('outside the acceptance run');
      expect(() => one.removeOwnedChild(one.root)).toThrow('outside the acceptance run');
      expect(() => one.removeOwnedChild(two.root)).toThrow('outside the acceptance run');
      expect(fs.readFileSync(marker, 'utf8')).toBe('keep');
      expect(fs.existsSync(two.root)).toBe(true);
    } finally {
      fs.unlinkSync(marker);
      fs.rmdirSync(one.root);
      fs.rmdirSync(two.root);
      fs.rmdirSync(parent);
    }
  });
});
