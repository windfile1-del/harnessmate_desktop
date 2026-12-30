import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';
import { defineConfig } from 'vite';
import { trustedModuleExternalsPlugin } from './vite.shared-module';
import { preventMixedFrontend } from './vite.v10-native-guard';

// Avoid Vite `build.lib` ES-mode whitespace retention (which disables
// `esbuild.minifyWhitespace` and bloated `module.mjs` past the 2 MiB UI asset
// limit on existing desktop daemons) while preserving the single-file ESM
// `mount()` export expected by TrustedPluginModuleHost.
export default defineConfig({
  plugins: [preventMixedFrontend(), trustedModuleExternalsPlugin(), react()],
  define: {
    'process.env.NODE_ENV': '"production"',
  },
  build: {
    outDir: resolve('../../plugins/bundled/hm.plugin.v10-html-native/ui'),
    emptyOutDir: false,
    target: 'es2022',
    minify: 'esbuild',
    cssMinify: true,
    modulePreload: false,
    rollupOptions: {
      input: resolve('src/plugins/v10-html-native/mount.tsx'),
      preserveEntrySignatures: 'exports-only',
      output: {
        format: 'es',
        entryFileNames: 'module.mjs',
        inlineDynamicImports: true,
      },
    },
  },
});
