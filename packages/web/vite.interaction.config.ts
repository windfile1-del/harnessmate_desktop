import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';
import { defineConfig } from 'vite';
import { trustedModuleExternalsPlugin } from './vite.shared-module';

export default defineConfig(({ mode })=>{
  if(mode!=='web-use' && mode!=='computer-use') throw new Error('Unknown interaction module');
  return {
    plugins:[trustedModuleExternalsPlugin(),react()],
    build:{outDir:resolve('../../plugins/bundled/hm.plugin.'+mode+'/ui'),emptyOutDir:false,target:'es2022',
      lib:{ entry:resolve('src/plugins/interaction/'+mode+'.tsx'),formats:['es'],fileName:()=> 'module.mjs' },
      rollupOptions:{output:{inlineDynamicImports:true}},
    },
  };
});
