import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

function isChild(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

export function createAcceptanceWorkspace(parentDir) {
  fs.mkdirSync(parentDir, { recursive: true });
  const parent = fs.realpathSync(parentDir);
  const root = fs.mkdtempSync(path.join(parent, 'harnessmate-exe-acceptance-'));
  return {
    root,
    removeOwnedChild(candidate) {
      const target = path.resolve(candidate);
      if (!isChild(root, target)) throw new Error('Refusing cleanup outside the acceptance run: ' + target);

      // Never follow a path that has been replaced with a symlink or junction.
      let resolved;
      try {
        resolved = fs.realpathSync(target);
      } catch (error) {
        if (error?.code === 'ENOENT') return;
        throw error;
      }
      if (path.relative(target, resolved) !== '' || !isChild(root, resolved)) {
        throw new Error('Refusing cleanup through a redirected acceptance path: ' + target);
      }
      fs.rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}

export function stopAcceptanceProcess(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  try {
    const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
    execFileSync(taskkill, ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore', timeout: 5000, windowsHide: true });
  } catch {
    // Fall back to the owned process handle, never a global executable-name kill.
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
}
