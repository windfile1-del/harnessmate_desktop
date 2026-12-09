// This opt-in is only used by the explicit browser development launcher.
process.env.HARNESSMATE_DEV = '1';
await import('../src/index.ts');
