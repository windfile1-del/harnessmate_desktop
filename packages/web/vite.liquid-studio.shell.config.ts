import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import { defineConfig } from 'vite';
import { trustedModuleExternalsPlugin } from './vite.shared-module';

const outDir = process.env.HM_LIQUID_OUT_DIR
  ? path.resolve(process.env.HM_LIQUID_OUT_DIR)
  : path.resolve('../../plugins/external/hm.plugin.liquid-studio/ui');

export default defineConfig({
  plugins: [trustedModuleExternalsPlugin(), react(), tailwindcss()],
  define: {
    'process.env.NODE_ENV': '"production"',
  },
  build: {
    outDir,
    emptyOutDir: false,
    target: 'es2022',
    minify: 'esbuild',
    cssCodeSplit: false,
    lib: {
      entry: path.resolve('src/plugins/liquid-studio/shell-module.tsx'),
      formats: ['es'],
      fileName: () => 'shell-module.mjs',
    },
    rollupOptions: {
      output: {
        inlineDynamicImports: true,
      },
    },
  },
});
