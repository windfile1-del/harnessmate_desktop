import { PEER_CONTRACTS, isReservedServiceName } from '@harnessmate/plugin-api';
export { requiresResourcePeerAuthorization } from '@harnessmate/plugin-api';

export function isHostPrivateService(contract: string): boolean {
  return isReservedServiceName(contract) || contract.endsWith('.internal')
    || contract === 'remote' || contract.startsWith('_');
}

export function isCallablePeerMethod(method: string): boolean {
  return /^[a-zA-Z][a-zA-Z0-9_.-]{0,127}$/.test(method)
    && !Object.prototype.hasOwnProperty.call(Object.prototype, method)
    && method !== 'prototype' && method !== 'then';
}

export function isSessionDataPeer(contract: string): boolean {
  return contract === PEER_CONTRACTS.sessionData || contract === PEER_CONTRACTS.hmSessionData;
}

const sessionReads = new Set([
  'getSession', 'listEvents', 'listTurnItems', 'getTurnItem', 'listSessionRuns',
  'getTurnReceipt', 'getHarnessBinding', 'listHarnessBindings', 'getLatestCompletedTurnSeq',
]);

export function sessionDataPeerOperation(method: string): 'session-read' | 'workspace-read' | 'global-read' | 'runtime-write' | 'deny' {
  if (sessionReads.has(method)) return 'session-read';
  if (['getWorkspace', 'listSessions', 'readSearchSnapshot', 'readCommittedChanges'].includes(method)) return 'workspace-read';
  if (['getStreamInfo', 'getUsageAggregatesByInstance', 'listWorkspaces', 'getWorkspaceByPath'].includes(method)) return 'global-read';
  if (method === 'commitBatch' || method === 'updateSession') return 'runtime-write';
  return 'deny';
}


/** Internal adapter operations are unavailable to both plugin processes and pages. */
export function isHostHarnessOperation(contract: string, method: string): boolean {
  switch (contract) {
    case PEER_CONTRACTS.harnessMcpConfig:
    case PEER_CONTRACTS.sessionModelTools:
      return true;
    case PEER_CONTRACTS.sessionFailover:
      return method !== 'recommend' && method !== 'getPolicy';
    case PEER_CONTRACTS.harnessUsage:
      return method !== 'listAccounts' && method !== 'collectInstanceUsage';
    case PEER_CONTRACTS.harnessModelCatalog:
      return method !== 'listModels';
    default:
      return false;
  }
}
