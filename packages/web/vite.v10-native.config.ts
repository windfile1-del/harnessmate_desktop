import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';
import { defineConfig } from 'vite';
import { preventMixedFrontend } from './vite.v10-native-guard';

function manualChunks(id: string): string | undefined {
  const normalized = id.replaceAll('\\', '/');
  if (normalized.includes('/node_modules/')) {
    if (normalized.includes('/react-dom/') || normalized.includes('/react/') || normalized.includes('/scheduler/')) {
      return 'vendor-react';
    }
    if (
      normalized.includes('/react-markdown/') ||
      normalized.includes('/remark-') ||
      normalized.includes('/rehype-') ||
      normalized.includes('/micromark') ||
      normalized.includes('/mdast-') ||
      normalized.includes('/hast-') ||
      normalized.includes('/unified/') ||
      normalized.includes('/unist-') ||
      normalized.includes('/vfile')
    ) {
      return 'vendor-markdown';
    }
    if (normalized.includes('/zod/')) {
      return 'vendor-zod';
    }
  }
  if (normalized.includes('/v10-html-native/') && normalized.includes('.css')) {
    return 'v10-styles';
  }
  return undefined;
}

export default defineConfig({
  root: resolve('src/plugins/v10-html-native'),
  base: './',
  publicDir: false,
  plugins: [preventMixedFrontend(), react()],
  build: {
    outDir: resolve('../../plugins/bundled/hm.plugin.v10-html-native/ui'),
    emptyOutDir: true,
    target: 'es2022',
    rollupOptions: {
      output: { manualChunks },
    },
  },
});
