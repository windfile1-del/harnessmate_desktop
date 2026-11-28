import react from '@vitejs/plugin-react';
import path from 'node:path';
import { defineConfig } from 'vite';
import { trustedModuleExternalsPlugin } from './vite.shared-module';

export default defineConfig({
  plugins: [
    trustedModuleExternalsPlugin(),
    react(),
    {
      name: 'remote-mobile-ownership-check',
      generateBundle(_options, bundle) {
        for (const item of Object.values(bundle)) {
          if (
            item.type === 'chunk' &&
            Object.keys(item.modules).some((id) =>
              id.replaceAll('\\', '/').endsWith('/stores/app-store.ts'),
            )
          ) {
            throw new Error('Remote mobile plugin UI may not import private host app-store');
          }
        }
      },
    },
  ],
  define: {
    'process.env.NODE_ENV': '"production"',
  },
  build: {
    outDir: path.resolve('../../plugins/bundled/core.remote-mobile/ui'),
    emptyOutDir: false,
    target: 'es2022',
    minify: 'esbuild',
    lib: {
      entry: path.resolve('src/plugins/remote-mobile/module.tsx'),
      formats: ['es'],
      fileName: () => 'module.mjs',
    },
    rollupOptions: {
      output: {
        inlineDynamicImports: true,
      },
    },
  },
});
