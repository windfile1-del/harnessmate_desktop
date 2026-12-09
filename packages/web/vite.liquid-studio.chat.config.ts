import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import { defineConfig } from 'vite';
import { trustedModuleExternalsPlugin } from './vite.shared-module';

const outDir = process.env.HM_LIQUID_OUT_DIR
  ? path.resolve(process.env.HM_LIQUID_OUT_DIR)
  : path.resolve('../../plugins/external/hm.plugin.liquid-studio/ui');

export default defineConfig({
  plugins: [
    trustedModuleExternalsPlugin(),
    react(),
    tailwindcss(),
    {
      name: 'liquid-chat-module-ownership-check',
      generateBundle(_options, bundle) {
        for (const output of Object.values(bundle)) {
          if (
            output.type === 'chunk' &&
            Object.keys(output.modules).some((id) =>
              id.replaceAll('\\', '/').endsWith('/stores/app-store.ts'),
            )
          ) {
            throw new Error('Liquid Studio chat trusted module must never bundle the host app-store');
          }
        }
      },
    },
  ],
  resolve: {
    alias: [
      {
        find: /.*\/stores\/app-store$/,
        replacement: path.resolve('src/plugins/chat-default/store.ts'),
      },
    ],
  },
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
      entry: path.resolve('src/plugins/liquid-studio/chat-module.tsx'),
      formats: ['es'],
      fileName: () => 'chat-module.mjs',
    },
    rollupOptions: {
      output: {
        inlineDynamicImports: true,
      },
    },
  },
});
