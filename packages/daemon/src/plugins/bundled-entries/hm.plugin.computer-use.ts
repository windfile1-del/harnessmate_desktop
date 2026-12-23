import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import type { SessionManager } from '../../core/session-manager.js';
import type { HostPluginContext } from '../../plugin-host/runtime/lifecycle.js';
import { registerPanel, type HudUpdate, type NativeUserInput, type NativeWindow } from '../interaction/provider.js';
import type { Observation } from '../interaction/tools.js';

function readSessionHudFlags(sm: SessionManager | undefined, sessionId: string) {
  if (!sm) return Promise.resolve({ isRunning: false, canSteer: false });
  return sm.getSessionAsync(sessionId).then((session) => {
    if (!session) return { isRunning: false, canSteer: false };
    const isRunning = session.status === 'running' || session.status === 'awaiting_approval';
    const reg = (sm as unknown as { registry?: { get(id: string): { capabilitiesV2?: { supportsActiveSteering?: boolean } } | undefined } }).registry;
    const canSteer = Boolean(isRunning && reg?.get(session.harnessId)?.capabilitiesV2?.supportsActiveSteering);
    return { isRunning, canSteer };
  }).catch(() => ({ isRunning: false, canSteer: false }));
}

function openWindow(
  sessionId: string,
  stop: () => void,
  onUserInput: ((input: NativeUserInput) => void) | undefined,
  getSm: () => SessionManager | undefined,
): NativeWindow {
  if (process.platform !== 'win32') throw new Error('仅支持 Windows');
  const exe = fileURLToPath(new URL('./WindowAgent.exe', import.meta.url));
  const child = spawn(exe, [sessionId], { windowsHide: false, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stderr?.on('data', (chunk) => {
    const text = String(chunk).trim();
    if (text) console.warn('[computer-use]', text.slice(0, 400));
  });
  let ready = false;
  let title = '';
  let lastSerialized = '';
  let lastSentAt = 0;
  let statusTimer: ReturnType<typeof setInterval> | undefined;
  let pending: { resolve: (result: Observation) => void; reject: (error: Error) => void } | undefined;
  const writeState = (payload: HudUpdate) => {
    if (!ready || child.exitCode !== null || child.killed) return;
    try {
      const serialized = JSON.stringify(payload);
      if (!payload.showOverlay && !payload.notice && serialized === lastSerialized) return;
      lastSerialized = serialized;
      child.stdin.write(serialized + '\n');
    } catch {
      stop();
    }
  };
  const close = () => {
    ready = false;
    if (statusTimer) {
      clearInterval(statusTimer);
      statusTimer = undefined;
    }
    pending?.reject(new Error('窗口授权已结束'));
    pending = undefined;
    if (child.exitCode === null && !child.killed) child.kill();
  };
  child.on('error', stop).on('exit', stop);
  child.stdin.on('error', stop);
  createInterface({ input: child.stdout }).on('line', (line) => {
    try {
      const msg = JSON.parse(line);
      if (msg.ready === true) {
        ready = true;
        title=String(msg.title??'').slice(0,160);
        const pushStatus = () => {
          void readSessionHudFlags(getSm(), sessionId).then((flags) => writeState(flags));
        };
        pushStatus();
        statusTimer = setInterval(pushStatus, 1000);
        statusTimer.unref?.();
        return;
      }
      if (typeof msg.userInput === 'string') {
        const text = msg.userInput.trim();
        const now = Date.now();
        if (!text || text.length > 4000 || now - lastSentAt < 400) return;
        lastSentAt = now;
        const mode: NativeUserInput['mode'] = msg.mode === 'interrupt_and_send' ? 'interrupt_and_send' : 'auto';
        onUserInput?.({ text, mode });
        return;
      }
      if (!pending) return;
      if (msg.error) pending.reject(new Error(msg.error));
      else if (typeof msg.text === 'string') pending.resolve({ text: msg.text, jpeg: msg.jpeg });
      else throw new Error('窗口响应无效');
      pending = undefined;
    } catch {
      stop();
    }
  });
  return {
    get title(){return title;},
    get ready() { return ready; },
    close,
    update(state) {
      if (typeof state === 'string') writeState({ caption: state });
      else writeState(state);
    },
    execute(action) {
      return new Promise<Observation>((resolve, reject) => {
        if (!ready || pending) {
          reject(new Error('请先选择活动窗口'));
          return;
        }
        pending = { resolve, reject };
        child.stdin.write(JSON.stringify(action) + '\n');
      });
    },
  };
}

export function apply(ctx: HostPluginContext) {
  const getSm = () => ctx.host?.get<SessionManager>('session.manager.internal');
  registerPanel(
    ctx,
    (sessionId, stop, onUserInput) => openWindow(sessionId, stop, onUserInput, getSm),
    (sessionId, input, reply) => {
      const sm = getSm();
      if (!sm) {
        reply({ notice: '会话服务暂不可用' });
        return;
      }
      void (async () => {
        try {
          if (input.mode === 'interrupt_and_send') {
            await sm.interruptSession(sessionId).catch(() => {});
            for (let i = 0; i < 20; i += 1) {
              const s = await sm.getSessionAsync(sessionId).catch(() => null);
              if (!s || (s.status !== 'running' && s.status !== 'awaiting_approval')) break;
              await new Promise((r) => setTimeout(r, 150));
            }
            await sm.sendTurn(sessionId, input.text);
            reply({ notice: '已停止上轮并发送新需求', isRunning: true });
            return;
          }
          const flags = await readSessionHudFlags(sm, sessionId);
          if (flags.isRunning && !flags.canSteer) {
            reply({ notice: '当前引擎不支持追加，请点「停+发」', isRunning: true, canSteer: false });
            return;
          }
          await sm.sendTurn(sessionId, input.text);
          reply({ notice: flags.isRunning ? '已追加到当前轮次' : '已发送新需求', isRunning: true, canSteer: flags.canSteer });
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          reply({ notice: `发送失败：${msg.slice(0, 60)}` });
        }
      })();
    },
  );
}
