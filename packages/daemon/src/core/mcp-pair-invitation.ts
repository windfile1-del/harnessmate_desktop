import { isIP } from 'node:net';

const requiredFields = ['v', 'hosts', 'port', 'tls', 'invite', 'secret'] as const;

export interface McpPairInvitation {
  endpoints: string[];
  inviteId: string;
  secret: string;
  certFingerprintSha256?: string;
}

// WP-09A signs the TLS leaf out of band. Parsing an invitation does not verify any peer.
export function parseMcpPairInvitation(input: string): McpPairInvitation {
  const invalid = () => new Error('Invalid HarnessMate MCP pairing invitation');
  if (input.length > 12_288) throw invalid();
  let uri: URL;
  try { uri = new URL(input.trim()); } catch { throw invalid(); }
  if (uri.protocol !== 'harnessmate-mcp:' || uri.host !== 'pair' || uri.pathname
      || uri.username || uri.password || uri.hash) throw invalid();

  const params = uri.searchParams;
  if (requiredFields.some((key) => params.getAll(key).length !== 1)
      || params.getAll('fp').length > 1
      || [...params.keys()].some((key) => key !== 'fp' && !requiredFields.some((field) => field === key))) {
    throw invalid();
  }
  const hosts = params.get('hosts')!.split(',');
  const port = params.get('port')!;
  const tls = params.get('tls');
  const fp = params.get('fp') || undefined;
  const inviteId = params.get('invite')!;
  const secret = params.get('secret')!;
  if (params.get('v') !== '1' || !/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65_535
      || !['0', '1'].includes(tls ?? '') || !/^[A-Za-z0-9_-]{22}$/.test(inviteId)
      || !/^[A-Za-z0-9_-]{43}$/.test(secret)
      || (tls === '1' ? !fp || !/^[0-9a-f]{64}$/i.test(fp) : fp !== undefined)
      || hosts.length > 32) throw invalid();

  const endpoints = hosts.map((host) => {
    const address = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
    const ipVersion = isIP(address);
    const validName = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/i.test(address);
    if ((!ipVersion && (!validName || /^[\d.]+$/.test(address)))
        || (address !== host && ipVersion !== 6) || address.includes('%')) throw invalid();
    const endpoint = new URL(`${tls === '1' ? 'https' : 'http'}://${ipVersion === 6 ? `[${address}]` : address}:${port}/mcp`);
    if (endpoint.hostname === 'localhost' || endpoint.hostname.endsWith('.localhost')
        || endpoint.hostname === '[::1]' || endpoint.hostname === '[::]'
        || endpoint.hostname.startsWith('[::ffff:') || /^127\./.test(endpoint.hostname)
        || endpoint.hostname === '0.0.0.0') throw invalid();
    return endpoint.href;
  });
  return { endpoints: [...new Set(endpoints)], inviteId, secret, certFingerprintSha256: fp?.toLowerCase() };
}
