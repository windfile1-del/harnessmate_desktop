import crypto from 'node:crypto';

const DEVICES_KEY = 'remote-lite.devices.v1';

function hashToken(raw) {
  return crypto.createHash('sha256').update(String(raw)).digest('hex');
}

export async function apply(ctx) {
  let activePairing = null;
  let devices = [];
  let loadedFromStorage = false;

  const ensureLoaded = async () => {
    if (loadedFromStorage) return;
    try {
      const saved = await ctx.storage.plugin.get(DEVICES_KEY);
      if (Array.isArray(saved)) devices = saved;
      loadedFromStorage = true;
    } catch {
      // storage:plugin permission may not be granted yet during initial activation
    }
  };
  await ensureLoaded();

  const saveDevices = async () => {
    try {
      await ctx.storage.plugin.set(DEVICES_KEY, devices);
      loadedFromStorage = true;
    } catch {
      // keep in-memory state if storage:plugin permission is not granted
    }
  };

  const getActivePairing = () => {
    if (!activePairing) return null;
    if (Date.now() > activePairing.expiresAt) {
      activePairing = null;
      return null;
    }
    return activePairing;
  };

  const createPairing = (ttlMs = 5 * 60_000) => {
    const code = String(crypto.randomInt(100_000, 999_999));
    activePairing = {
      code,
      expiresAt: Date.now() + ttlMs,
      qrUri: `harnessmate://remote-lite-pair?instance=${encodeURIComponent(ctx.instanceId)}&code=${code}`,
    };
    return activePairing;
  };

  const exchangePairing = async ({ pairingCode, deviceName, platform }) => {
    const active = getActivePairing();
    if (!active || active.code !== String(pairingCode || '').trim()) {
      return { ok: false, error: { code: 'permission_denied', message: 'Invalid or expired pairing code' } };
    }
    activePairing = null;
    const token = `hmrl_${crypto.randomBytes(24).toString('base64url')}`;
    const now = Date.now();
    const record = {
      id: `rl_${crypto.randomBytes(6).toString('hex')}`,
      deviceName: String(deviceName || 'Remote Lite Client').trim() || 'Remote Lite Client',
      platform: platform === 'ios' || platform === 'web' ? platform : 'android',
      tokenHash: hashToken(token),
      createdAt: now,
      lastSeenAt: now,
      revokedAt: null,
    };
    devices.unshift(record);
    await saveDevices();
    const { tokenHash: _ignored, ...publicDevice } = record;
    return {
      ok: true,
      value: {
        protocolVersion: '1',
        desktopId: ctx.instanceId,
        desktopName: 'Remote Lite',
        device: publicDevice,
        token,
      },
    };
  };

  const listPublicDevices = () => devices.map(({ tokenHash: _h, ...rest }) => rest);

  const revokeDevice = async (deviceId) => {
    const target = devices.find((d) => d.id === deviceId && !d.revokedAt);
    if (!target) return false;
    target.revokedAt = Date.now();
    await saveDevices();
    ctx.auth?.revokePrincipal(deviceId, 'Remote Lite device revoked');
    return true;
  };

  const authenticate = async (token) => {
    if (!token || !String(token).startsWith('hmrl_')) return null;
    const h = hashToken(token);
    const match = devices.find((d) => d.tokenHash === h && !d.revokedAt);
    if (!match) return null;
    match.lastSeenAt = Date.now();
    const { tokenHash: _h, ...publicDevice } = match;
    return {
      kind: 'device',
      principalId: match.id,
      device: publicDevice,
    };
  };

  // Register revocable auth provider via public ctx.auth primitive
  ctx.auth?.registerProvider({ authenticate });

  const buildStatus = () => ({
    protocolVersion: '1',
    desktopId: ctx.instanceId,
    desktopName: 'Remote Lite',
    port: 0,
    lanEnabled: true,
    lanAddresses: [],
    tailscaleAddresses: [],
    activePairing: getActivePairing(),
    pairedDevices: listPublicDevices(),
  });

  ctx.provide(
    'remote.access.v1',
    {
      getStatus: async () => ({ ok: true, value: buildStatus() }),
      updateConfig: async () => ({ ok: true, value: buildStatus() }),
      createPairing: async (input) => {
        createPairing(input?.ttlMs);
        return { ok: true, value: buildStatus() };
      },
      exchangePairing: async (input) => exchangePairing(input || {}),
      listDevices: async () => ({ ok: true, value: { devices: listPublicDevices() } }),
      revokeDevice: async (input) => {
        const revoked = await revokeDevice(input?.deviceId);
        return revoked
          ? { ok: true, value: { revoked: true } }
          : { ok: false, error: { code: 'not_found', message: 'Device not found' } };
      },
      authenticateToken: async (input) => ({
        ok: true,
        value: { principal: await authenticate(input?.token) },
      }),
    },
    { version: '1.0.0', metadata: { title: 'Remote Lite' } },
  );

  ctx.routes.register(
    '/status',
    (req) => ({
      status: 200,
      body: {
        ...buildStatus(),
        callerKind: req.principal?.kind ?? 'unknown',
        callerPrincipalId: req.principal?.principalId ?? null,
      },
    }),
    { auth: 'authenticated' },
  );

  ctx.routes.register(
    '/pair/create',
    (req) => {
      if (req.principal?.kind !== 'local') {
        return { status: 403, body: { error: 'Pairing codes require local desktop principal' } };
      }
      createPairing();
      return { status: 200, body: buildStatus() };
    },
    { auth: 'local' },
  );

  ctx.routes.register(
    '/pair/exchange',
    async (req) => {
      const res = await exchangePairing(req.body || {});
      if (!res.ok) return { status: 401, body: { error: res.error.message } };
      return { status: 201, body: res.value };
    },
    { auth: 'public' },
  );

  ctx.routes.register(
    '/devices',
    async (req) => {
      const match = /^\/devices\/([^/]+)$/.exec(req.path);
      if (req.method === 'DELETE' && match) {
        if (req.principal?.kind !== 'local') {
          return { status: 403, body: { error: 'Device revocation requires local desktop principal' } };
        }
        const revoked = await revokeDevice(decodeURIComponent(match[1]));
        if (!revoked) return { status: 404, body: { error: 'Device not found' } };
        return { status: 200, body: { revoked: true } };
      }
      return { status: 200, body: { devices: listPublicDevices() } };
    },
    { auth: 'authenticated' },
  );

  // Bounded remote session sync route accessible by authenticated remote devices
  ctx.routes.register(
    '/sync/sessions',
    async (req) => {
      const limit = Math.min(50, Math.max(1, Number(req.query?.limit || 20) || 20));
      const resolution = await ctx.services.resolve('session.data.v1', { allowSingleCandidate: true });
      if (resolution.status !== 'ready') {
        return { status: 503, body: { error: 'Session data provider unavailable', status: resolution.status } };
      }
      const listed = await ctx.services.call(
        'session.data.v1',
        'listSessions',
        [{ includeArchived: false }],
        { instanceId: resolution.instanceId },
      );
      const sessions = listed?.ok && Array.isArray(listed.value?.sessions)
        ? listed.value.sessions.slice(0, limit).map((s) => ({
            id: s.id,
            title: s.title,
            status: s.status,
            lastSeq: s.lastSeq,
            updatedAt: s.updatedAt,
          }))
        : [];
      return {
        status: 200,
        body: {
          principalKind: req.principal?.kind ?? 'unknown',
          deviceId: req.principal?.principalId ?? null,
          sessions,
          truncated: listed?.ok && Array.isArray(listed.value?.sessions) ? listed.value.sessions.length > limit : false,
        },
      };
    },
    { auth: 'authenticated' },
  );

  ctx.effect(() => () => {
    activePairing = null;
  });
}
