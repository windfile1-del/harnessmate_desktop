import { describe, expect, it } from 'vitest';
import { DEFAULT_STRIP_ENV_KEYS, spawnCliProcess } from '../src/harnesses/process.js';

describe('spawnCliProcess HM_API_KEY isolation', () => {
  it('strips HM_API_KEY from child process while preserving parent process env', async () => {
    expect(DEFAULT_STRIP_ENV_KEYS).toContain('HM_API_KEY');

    const hadOriginal = Object.prototype.hasOwnProperty.call(process.env, 'HM_API_KEY');
    const originalValue = process.env.HM_API_KEY;
    const fakeKey = 'hm-fake-api-key-for-env-strip-test';

    process.env.HM_API_KEY = fakeKey;

    try {
      const child = spawnCliProcess(
        process.execPath,
        [
          '-e',
          'process.stdout.write(JSON.stringify({ hasKey: Object.prototype.hasOwnProperty.call(process.env, "HM_API_KEY"), value: process.env.HM_API_KEY ?? null }));',
        ],
        { cwd: process.cwd() },
      );

      const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
        (resolve, reject) => {
          let stdout = '';
          let stderr = '';
          child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
            stdout += chunk;
          });
          child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
            stderr += chunk;
          });
          child.once('error', reject);
          child.once('close', (code) => {
            resolve({ code, stdout, stderr });
          });
        },
      );

      expect(result.code).toBe(0);
      expect(result.stderr).toBe('');
      expect(JSON.parse(result.stdout)).toEqual({
        hasKey: false,
        value: null,
      });
      expect(process.env.HM_API_KEY).toBe(fakeKey);
    } finally {
      if (hadOriginal && originalValue !== undefined) {
        process.env.HM_API_KEY = originalValue;
      } else {
        delete process.env.HM_API_KEY;
      }
    }
  });
});
