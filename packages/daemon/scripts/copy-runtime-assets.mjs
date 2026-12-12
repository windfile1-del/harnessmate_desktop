import { copyFileSync, mkdirSync } from 'node:fs';

const source = new URL('../src/plugin-host/composition/harnessmate-core.json', import.meta.url);
const destination = new URL('../dist/plugin-host/composition/', import.meta.url);
mkdirSync(destination, { recursive: true });
copyFileSync(source, new URL('harnessmate-core.json', destination));
