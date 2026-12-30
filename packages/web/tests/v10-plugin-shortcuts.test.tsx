import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import type { TrustedModulePageBridge } from '../src/slots/TrustedPluginModuleHost';
import type { PublicSlotItemSummary } from '../src/slots/surface-mounter';
import type { DeskApp } from '../src/plugins/v10-html-native/desk-types';
import { PageShortcuts } from '../src/plugins/v10-html-native/WorkspacePages';
import { ExtensionTray } from '../src/plugins/v10-html-native/ExtensionTray';

const app = { route: {page:'home'}, plugins:[] } as unknown as DeskApp;
const bridge = {} as TrustedModulePageBridge;
const item = (id:string,slot:PublicSlotItemSummary['slot'],key?:string):PublicSlotItemSummary => ({
  id,slot,key,registrationKey:'demo:'+id,instanceId:'demo',pluginName:'Demo',title:'Tool '+id,
});

it('shows separate buttons even when a composer action and trait reuse the same id',()=>{
  const html=renderToStaticMarkup(<ExtensionTray app={app} bridge={bridge}
    items={[item('one','composer.actions'),{...item('one','composer.traits'),title:'Trait'}]}/>);
  expect(html.match(/aria-haspopup="dialog"/g)).toHaveLength(2);
  expect(html).toContain('Tool one');
  expect(html).toContain('Trait');
  expect(html).not.toContain('输入扩展');
});

it.each(['sidebar','appbar','composer'] as const)('places only opted-in pages on %s',placement=>{
  const html=renderToStaticMarkup(<PageShortcuts app={app} bridge={bridge} placement={placement}
    pages={[item('a','workspace.pages',placement),item('b','workspace.pages'),item('c','workspace.pages','other')]}/>);
  expect(html).toContain('Tool a');
  expect(html).not.toContain('Tool b');
  expect(html).not.toContain('Tool c');
});

it('leaves no navigation placeholders after unloading',()=>{
  expect(renderToStaticMarkup(<ExtensionTray app={app} bridge={bridge} items={[]} sidebar/>)).toBe('');
  expect(renderToStaticMarkup(<PageShortcuts app={app} bridge={bridge} placement="appbar" pages={[]}/>)).toBe('');
});
