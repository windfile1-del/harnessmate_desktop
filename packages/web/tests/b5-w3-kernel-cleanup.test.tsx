import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { LEGACY_SHELL_BRIDGE_ADAPTERS, legacyDomainShellFields } from '../src/slots/shell-bridge';

describe('B5-W3: Minimal Kernel Frontend Cleanup & Remote UI Decoupling', () => {
  const webSrcRoot = path.resolve(__dirname, '../src');

  it('confirms LEGACY_SHELL_BRIDGE_ADAPTERS and legacyDomainShellFields are empty', () => {
    expect(LEGACY_SHELL_BRIDGE_ADAPTERS).toEqual([]);
    expect(legacyDomainShellFields).toEqual([]);
  });

  it('confirms RemotePairingModal and remote pairing state are removed from Modals and app-store', () => {
    const modals = fs.readFileSync(path.join(webSrcRoot, 'components/Modals.tsx'), 'utf8');
    const appStore = fs.readFileSync(path.join(webSrcRoot, 'stores/app-store.ts'), 'utf8');
    expect(modals).not.toContain('RemotePairingModal');
    expect(modals).not.toContain('QRCodeSVG');
    expect(appStore).not.toContain('refreshRemoteStatus');
    expect(appStore).not.toContain('toggleLanAccess');
    expect(appStore).not.toContain('generatePairingCode');
    expect(appStore).not.toContain('revokeDevice');
  });

  it('confirms core.remote-mobile UI plugin is independent of private app-store and never references localToken', () => {
    const pageSrc = fs.readFileSync(path.join(webSrcRoot, 'plugins/remote-mobile/RemoteMobilePage.tsx'), 'utf8');
    expect(pageSrc).not.toContain('app-store');
    expect(pageSrc).not.toContain('localToken');
    expect(pageSrc).toContain('remote.access.v1');
  });
});
