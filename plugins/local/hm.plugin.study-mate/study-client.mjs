import { createHash, X509Certificate } from 'node:crypto';
import { request } from 'node:https';
import { isIPv4 } from 'node:net';
import { checkServerIdentity } from 'node:tls';

const connectionKey = 'study-connection:v1';
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const token = /^[\w-]{32,128}$/;
const pinFor = (cert) => createHash('sha256')
  .update(cert.publicKey.export({ type: 'spki', format: 'der' })).digest('base64');
const privateAddress = (value) => typeof value === 'string' && isIPv4(value) &&
  /^(127\.0\.0\.1$|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(value);
const portValid = (value) => Number.isInteger(value) && value >= 1 && value <= 65535;

export class StudyError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export class SerialQueue {
  #tail = Promise.resolve();

  run(action) {
    const result = this.#tail.then(action);
    this.#tail = result.catch(() => {});
    return result;
  }
}

export function parsePairingInfo(json) {
  let data;
  try {
    if (typeof json !== 'string' || json.length > 12_000) throw new Error();
    data = JSON.parse(json);
    const hostname = `${data.serverId}.studymate.local`;
    if (data.version !== 1 || !uuid.test(data.serverId) || data.hostname !== hostname ||
        !portValid(data.port) ||
        !Array.isArray(data.addresses) || !token.test(data.secret) ||
        !Number.isFinite(Date.parse(data.expiresAt)) || Date.parse(data.expiresAt) <= Date.now()) {
      throw new Error();
    }
    const address = data.addresses.find(privateAddress);
    if (!address || typeof data.certificate !== 'string') throw new Error();
    const cert = new X509Certificate(Buffer.from(data.certificate, 'base64'));
    const pin = pinFor(cert);
    if (pin !== data.pin || !cert.checkHost(hostname)) throw new Error();
    return { endpoint: { serverId: data.serverId, hostname, address, port: data.port, ca: cert.toString(), pin },
      secret: data.secret, expiresAt: data.expiresAt };
  } catch {
    throw new StudyError('INVALID_PAIR_CODE', '配对信息无效或已过期。请在 Study Mate 重新生成二维码后再扫码。');
  }
}

function send(endpoint, path, { method = 'GET', body, bearer, binary = false } = {}) {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const maxBytes = binary ? 2_500_000 : 16 * 1024 * 1024;
  return new Promise((resolve, reject) => {
    const req = request({
      hostname: endpoint.address, servername: endpoint.hostname, port: endpoint.port,
      ca: endpoint.ca, rejectUnauthorized: true, minVersion: 'TLSv1.2',
      checkServerIdentity(hostname, cert) {
        return checkServerIdentity(hostname, cert) ||
          (endpoint.pin !== pinFor(new X509Certificate(cert.raw)) ? new Error('证书指纹已改变') : undefined);
      },
      path, method, agent: false, signal: AbortSignal.timeout(4300),
      headers: {
        ...(payload === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }),
        ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
      },
    }, (res) => {
      let size = 0;
      const chunks = [];
      res.on('error', reject);
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > maxBytes) {
          reject(new StudyError('TOO_LARGE', '资源超过插件传输上限。'));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        try {
          const bytes = Buffer.concat(chunks);
          const mime = String(res.headers['content-type'] || '').split(';')[0];
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve(binary ? { bytes, mime } : JSON.parse(bytes.toString('utf8')));
            return;
          }
          const error = mime === 'application/json' ? JSON.parse(bytes.toString('utf8')).error : null;
          throw new StudyError(res.statusCode === 401 ? 'UNPAIRED' : error?.code || 'HTTP_ERROR',
            error?.message || `Study Mate 请求失败（HTTP ${res.statusCode}）。`);
        } catch (error) {
          reject(error instanceof SyntaxError
            ? new StudyError('INVALID_RESPONSE', 'Study Mate 返回的响应无法读取。') : error);
        }
      });
    });
    req.on('error', () => reject(new StudyError('CONNECTION', '无法建立与 Study Mate 的安全连接。请检查连接服务及配对地址。')));
    req.end(payload);
  });
}

function credentials(value) {
  if (!uuid.test(value?.deviceId) || !token.test(value?.accessToken) ||
      !token.test(value?.refreshToken) || !Number.isFinite(Date.parse(value.expiresAt))) {
    throw new StudyError('INVALID_RESPONSE', 'Study Mate 返回的设备凭据无效。');
  }
  return {
    deviceId: value.deviceId, accessToken: value.accessToken,
    refreshToken: value.refreshToken, expiresAt: value.expiresAt,
  };
}

export class StudyClient {
  #pending;
  #connection;
  #queue = new SerialQueue();

  constructor(storage) {
    this.storage = storage;
    this.ready = storage.get(connectionKey).then((saved) => { this.#connection = saved; });
  }

  get identity() {
    const link = this.#connection;
    return link && `${link.endpoint.serverId}:${link.deviceId}`;
  }

  status() {
    const link = this.#connection;
    return {
      paired: !!link, pending: !!this.#pending && Date.parse(this.#pending.expiresAt) > Date.now(),
      address: link ? `${link.endpoint.address}:${link.endpoint.port}` : null,
    };
  }

  pair(json) {
    return this.#queue.run(async () => {
      await this.ready;
      if (this.#connection) throw new StudyError('ALREADY_PAIRED', '请先断开当前连接。');
      const { endpoint, secret, expiresAt } = parsePairingInfo(json);
      const hello = await send(endpoint, '/v1/hello');
      if (hello.apiVersion !== 1 || hello.serverId !== endpoint.serverId ||
          !hello.capabilities?.notes || !hello.capabilities?.chat) {
        throw new StudyError('INCOMPATIBLE', '此 Study Mate 实例未提供插件所需的接口。');
      }
      const pending = await send(endpoint, '/v1/pair', { method: 'POST', body: { secret, name: 'HarnessMate · Study Mate 插件' } });
      if (!uuid.test(pending?.pairingId) || !token.test(pending?.pollToken)) {
        throw new StudyError('INVALID_RESPONSE', 'Study Mate 返回的配对申请无效。');
      }
      this.#pending = { endpoint, expiresAt: new Date(Math.max(Date.parse(expiresAt), Date.now() + 180_000)).toISOString(),
        pairingId: pending.pairingId, pollToken: pending.pollToken };
      return this.status();
    });
  }

  checkPairing() {
    return this.#queue.run(async () => {
      const pending = this.#pending;
      if (!pending) return this.status();
      const { endpoint, pairingId, pollToken } = pending;
      const result = await send(endpoint, '/v1/pair/status', { method: 'POST', body: { pairingId, pollToken } })
        .catch((error) => {
          if (error.code === 'PAIR_EXPIRED') this.#pending = undefined;
          throw error;
        });
      if (result.status === 'pending') return this.status();
      this.#pending = undefined;
      if (result.status !== 'approved') throw new StudyError('PAIR_REJECTED', 'Study Mate 未批准配对。');
      const connection = { endpoint, ...credentials(result) };
      await this.storage.set(connectionKey, connection);
      this.#connection = connection;
      return this.status();
    });
  }

  disconnect() {
    return this.#queue.run(async () => {
      await this.ready;
      await this.storage.delete(connectionKey);
      this.#connection = undefined;
      this.#pending = undefined;
      return this.status();
    });
  }

  reconnect(value) {
    return this.#queue.run(async () => {
      await this.ready;
      const link = this.#connection;
      if (!link) throw new StudyError('UNPAIRED', '请先配对 Study Mate。');
      const [address, rawPort, extra] = typeof value === 'string' ? value.trim().split(':') : [];
      const port = Number(rawPort);
      if (extra !== undefined || !privateAddress(address) || !/^\d{1,5}$/.test(rawPort) || !portValid(port)) {
        throw new StudyError('INVALID_INPUT', '请输入 Study Mate 显示的局域网 IPv4 地址和端口。');
      }
      const endpoint = { ...link.endpoint, address, port };
      const hello = await send(endpoint, '/v1/hello');
      if (hello.serverId !== link.endpoint.serverId || hello.apiVersion !== 1) {
        throw new StudyError('INCOMPATIBLE', '该地址不属于已配对的 Study Mate。');
      }
      const updated = credentials(await send(endpoint, '/v1/auth/refresh', {
        method: 'POST', body: { refreshToken: link.refreshToken },
      }));
      if (updated.deviceId !== link.deviceId) throw new StudyError('UNPAIRED', 'Study Mate 的连接已更改。');
      const next = { endpoint, ...updated };
      await this.storage.set(connectionKey, next);
      this.#connection = next;
      return this.status();
    });
  }

  #refresh(link, rejected = false) {
    return this.#queue.run(async () => {
      if (!this.#connection || this.#connection.deviceId !== link.deviceId) {
        throw new StudyError('UNPAIRED', 'Study Mate 的连接已更改。');
      }
      if (this.#connection !== link) return this.#connection;
      if (!rejected && Date.parse(link.expiresAt) > Date.now() + 15_000) return link;
      const updated = credentials(await send(link.endpoint, '/v1/auth/refresh', {
        method: 'POST', body: { refreshToken: link.refreshToken },
      }));
      if (updated.deviceId !== link.deviceId) throw new StudyError('UNPAIRED', 'Study Mate 的连接已更改。');
      const next = { endpoint: link.endpoint, ...updated };
      await this.storage.set(connectionKey, next);
      this.#connection = next;
      return next;
    });
  }

  async api(path, options, expectedIdentity) {
    await this.ready;
    const initial = this.#connection;
    if (!initial) throw new StudyError('UNPAIRED', '请先配对 Study Mate。');
    const identity = this.identity;
    if (expectedIdentity && expectedIdentity !== identity) throw new StudyError('UNPAIRED', 'Study Mate 的连接已更改。');
    const link = await this.#refresh(initial);
    const call = (current) => send(current.endpoint, path, { ...options, bearer: current.accessToken });
    const result = await call(link).catch(async (error) => {
      if (error.code !== 'UNPAIRED') throw error;
      return call(await this.#refresh(link, true));
    });
    if (this.identity !== identity) throw new StudyError('UNPAIRED', 'Study Mate 的连接已更改。');
    return result;
  }
}
