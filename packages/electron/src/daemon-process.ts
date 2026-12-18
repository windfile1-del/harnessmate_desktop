import { execFile, spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';

const READY = 'harnessmate:daemon-ready';
const STOP = 'harnessmate:daemon-stop';

interface DaemonProcessOptions {
  env?: NodeJS.ProcessEnv;
  startTimeoutMs?: number;
  stopTimeoutMs?: number;
  onStderr?: (chunk: string) => void;
}

export interface DaemonExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
}

export interface ManagedDaemonProcess {
  readonly child: ChildProcess;
  readonly ready: Promise<number>;
  readonly exited: Promise<DaemonExitInfo>;
  stop(): Promise<void>;
}

function forceStop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) return Promise.resolve();
  if (process.platform !== 'win32') {
    child.kill('SIGKILL');
    return Promise.resolve();
  }
  const taskkill = process.env.SystemRoot ? path.join(process.env.SystemRoot, 'System32', 'taskkill.exe') : 'taskkill.exe';
  return new Promise((resolve) => {
    execFile(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 4000 }, (error) => {
      if (error && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      resolve();
    });
  });
}

export function startManagedDaemon(
  executable: string,
  args: readonly string[],
  { env, startTimeoutMs = 90_000, stopTimeoutMs = 12_000, onStderr }: DaemonProcessOptions = {},
): ManagedDaemonProcess {
  // Only the owned subprocess can announce readiness or receive the stop request.
  const child = spawn(executable, args, { env, stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true });
  let stderr = '';
  let exited = false;
  let resolveExit: (info: DaemonExitInfo) => void;
  const exit = new Promise<DaemonExitInfo>((resolve) => { resolveExit = resolve; });
  function onExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (exited) return;
    exited = true;
    resolveExit({ code, signal });
  }
  child.once('exit', (code, signal) => onExit(code, signal));
  child.on('error', (error) => {
    if (child.pid === undefined) onExit(null, null);
    onStderr?.(error.message);
  });
  child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
    stderr = (stderr + chunk).slice(-4000);
    onStderr?.(chunk);
  });

  const ready = new Promise<number>((resolve, reject) => {
    function cleanUp(): void {
      clearTimeout(timer);
      child.off('message', onMessage);
      child.off('error', onError);
      child.off('close', onClose);
    }
    function fail(reason: string): void {
      cleanUp();
      reject(new Error(stderr ? reason + '\n' + stderr.trimEnd() : reason));
    }
    function onMessage(message: unknown): void {
      if (message === null || typeof message !== 'object' || !('type' in message) || message.type !== READY) return;
      const port = 'port' in message ? message.port : undefined;
      if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
        fail('HarnessMate 后台返回了无效的监听端口。');
        return;
      }
      cleanUp();
      resolve(port);
    }
    function onError(error: Error): void { fail('无法启动 HarnessMate 后台：' + error.message); }
    function onClose(code: number | null, signal: NodeJS.Signals | null): void {
      fail('HarnessMate 后台启动时退出（' + (code ?? signal ?? '未知原因') + '）。');
    }
    const timer = setTimeout(() => fail('等待 HarnessMate 后台启动超过 ' + startTimeoutMs / 1000 + ' 秒。'), startTimeoutMs);
    child.on('message', onMessage);
    child.once('error', onError);
    child.once('close', onClose);
  });

  function waitForExit(timeout: number): Promise<boolean> {
    if (exited) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), timeout);
      void exit.then(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  let stopping: Promise<void> | undefined;
  function stop(): Promise<void> {
    stopping ??= (async () => {
      if (exited) return;
      if (child.connected) {
        child.send({ type: STOP }, (error) => { if (error && !exited) onStderr?.(error.message); });
      }
      if (await waitForExit(stopTimeoutMs)) return;
      onStderr?.('HarnessMate 后台未能在期限内关闭，将强制停止。');
      await forceStop(child);
      if (!await waitForExit(3000)) throw new Error('无法确认 HarnessMate 后台已经停止。');
    })();
    return stopping;
  }

  return { child, ready, exited: exit, stop };
}
