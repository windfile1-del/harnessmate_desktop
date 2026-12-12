import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';
import { defineConfig } from 'vite';
import { trustedModuleExternalsPlugin } from './vite.shared-module';
import { preventMixedFrontend } from './vite.v10-native-guard';
export default defineConfig({
  plugins:[preventMixedFrontend(),trustedModuleExternalsPlugin(),react()],
  build:{outDir:resolve('../../plugins/bundled/hm.plugin.v10-html-native/ui'),emptyOutDir:false,target:'es2022',
    lib:{entry:resolve('src/plugins/v10-html-native/mount.tsx'),formats:['es'],fileName:()=> 'module.mjs'},
    rollupOptions:{output:{inlineDynamicImports:true}},
  },
});
