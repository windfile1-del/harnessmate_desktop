import type { PluginErrorCode, PublicHarnessDriverDescriptor } from './context.js';
import type { PluginRuntimeSlotDescriptor } from './slots.js';
import { FILE_PREVIEW_FEATURE } from './file-preview.js';

export const PLUGIN_RPC_PROTOCOL_VERSION = 1;

export const HOST_FEATURES_V5 = [
  'harness.driver.v2',
  'runtime.spawnCli',
  'handoff.protocol.v2',
  'sessions.items.read',
  'sessions.fork',
  'ui.slots.v5',
] as const;
export type HostFeatureV5 = typeof HOST_FEATURES_V5[number];

export const HOST_SUPPORTED_FEATURES = [
  'rpc.v1',
  'isolation.process',
  'services.third-party',
  'permissions.v4',
  'handoff.compose',
  'handoff.shouldOffer',
  'approvals.annotate',
  'tools.model',
  'tools.model.content.v1',
  'sessions.model-tools.evidence.v1',
  'session.orchestration.plugin-owned.v1',
  'commands.v4',
  'storage.kv',
  'fs.workspace',
  'net.fetch',
  'net.websocket.v1',
  'ui.slots',
  ...HOST_FEATURES_V5,
  'ui.workspace.pages',
  'runtime.trustedLocal',
  'runtime.requestHost',
  'peer.assembly.v1',
  'desktop.view.v1',
  'plugin.routes.v1',
  'approval.policy.v1',
  'auth.provider.v1',
  'sql.shared.v1',
  'remote.access.v1',
  FILE_PREVIEW_FEATURE,
] as const;
export type HostSupportedFeature = typeof HOST_SUPPORTED_FEATURES[number];

export interface PluginHandshakeRequest {
  trustedLocal?: boolean;
  dataDirectory?: string;
  protocolVersion: number;
  pluginApi: string;
  features: readonly string[];
  pluginId: string;
  instanceId?: string;
  bindings?: Readonly<Record<string, string>>;
  packageDigest: string;
  runId: string;
  config: Readonly<Record<string, unknown>>;
  declaredPermissions: readonly string[];
  services: readonly string[];
}

export interface PluginHandshakeResponse {
  sdkVersion: string;
  name?: string;
  requires?: readonly string[];
  inject?: readonly string[];
  optional?: readonly string[];
  provides?: readonly string[];
  serviceMethods?: Record<string, readonly string[]>;
  serviceMeta?: Record<string, { version?: string; metadata?: Record<string, unknown> }>;
  routes?: readonly string[];
  routeMeta?: Record<string, { auth?: 'local' | 'authenticated' | 'public' }>;
  hasAuthProvider?: boolean;
  commands?: readonly string[];
  tools?: Array<{ name: string; description: string; inputSchema: Record<string, unknown>; readOnly?: boolean }>;
  slots?: PluginRuntimeSlotDescriptor[];
  sections?: Array<{ id: string; order?: number; text: string }>;
  subscribedEvents?: readonly string[];
  hasHandoffCompose?: boolean;
  hasHandoffShouldOffer?: boolean;
  hasApprovalAnnotate?: boolean;
  hasFilePreview?: boolean;
  hasHandoffRedact?: boolean;
  registeredDrivers?: PublicHarnessDriverDescriptor[];
}

export interface PluginRpcErrorPayload {
  code: PluginErrorCode | 'E_INTERNAL';
  message: string;
}

export interface PluginRpcRequest {
  jsonrpc: '2.0';
  id: number;
  runId: string;
  method: string;
  params?: Record<string, unknown>;
}

export interface PluginRpcNotification {
  jsonrpc: '2.0';
  runId: string;
  method: string;
  params?: Record<string, unknown>;
}

export interface PluginRpcResponse {
  jsonrpc: '2.0';
  id: number;
  runId: string;
  result?: unknown;
  error?: PluginRpcErrorPayload;
}

export type PluginRpcMessage = PluginRpcRequest | PluginRpcNotification | PluginRpcResponse;
