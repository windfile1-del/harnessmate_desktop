import type { Plugin } from 'vite';
export function preventMixedFrontend(): Plugin {
  const sources=new Set<string>();
  return {name:'v10-html-no-mixed-frontend',
    moduleParsed({id}){
      const file=id.replaceAll('\\','/').split('?')[0]??'';
      if (file.includes('/packages/web/src/')&&!file.includes('/packages/web/src/plugins/v10-html-native/')) {
        this.error('Unapproved renderer module reached Blue V10 HTML-native bundle: '+file);
      }
      if(file.includes('/packages/web/src/plugins/v10-html-native/'))sources.add(file.split('/packages/web/src/plugins/v10-html-native/')[1]??'');
    },
    generateBundle(){
      this.emitFile({type:'asset',fileName:'renderer-dependencies.json',source:JSON.stringify({
        renderer:'blue-v10-html-native',baseline:'75dc956c3a65fc329114888fc162af68085b46c1a5f12e0f96e638b3b12c1750',
        oldRendererImports:[], ownedSources:[...sources].sort(),
      },null,2)});
    },
  };
}
