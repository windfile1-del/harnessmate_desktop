import fs from 'node:fs';
import path from 'node:path';
import { redactHandoffTextSync } from './handoff-redactor.js';

// Fail closed on common credential containers, transitory files and path aliases.
// A matching Git entry and canonical containment are additionally required.
const privateFile = /(?:^|\/)(?:\.(?:git|gitconfig|gitmodules|hg|svn|harnessmate|codex|claude|ssh|aws|gnupg|config|docker|kube|azure|gcloud|npmrc|netrc|pypirc|yarnrc|gradle|kdbx|idea|npm|cache)|(?:.*\.)?env(?:[./_-]|$)|[^/]*(?:credentials?|secrets?|token[s]?|passwords?|passwd|private[-_]?key|auth[-_]?key|api[-_]?key|service[-_]?account|keystore|truststore|id_rsa|id_ed25519|id_ecdsa|oauth)[^/]*|auth\.json|local\.properties|gradle\.properties|\.gitcredentials|\.git-credentials|\.npmrc|\.env[^/]*|[^/]*\.(?:pem|key|crt|cert|cer|pfx|p12|jks|der|asc|kdbx|ovpn|pkcs12|sops|keystore|db|sqlite|sqlite3|bak|swp|log))(?:$|\/)/i;

export function permittedReviewPath(value: string): boolean {
  if (!value || value.trim() !== value || value.length > 500 || /[\\:*?<>"|\x00-\x1f\x7f\uFFFD]/.test(value) ||
      privateFile.test(value) || value.normalize('NFKC') !== value && privateFile.test(value.normalize('NFKC'))) return false;
  return !value.split('/').some((part) =>
    !part || part === '..' || part === '.' || /[ .]$/.test(part) ||
    /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part));
}

// Check every component rather than checking a string prefix (and disable
// aliases pointing to the same inode). A deleted path may lack its last
// components, but no existing prefix may be a junction or symlink.
export function snapshotReviewFile(root: string, relative: string): string | null {
  if (!permittedReviewPath(relative)) return null;
  let current = root;
  try {
    if (path.relative(root, fs.realpathSync.native(root))) return null;
    const parts = relative.split('/');
    for (const [index, part] of parts.entries()) {
      current = path.join(current, part);
      const stat = fs.lstatSync(current, { throwIfNoEntry: false, bigint: true });
      if (!stat) return 'missing';
      if (stat.isSymbolicLink() || path.relative(current, fs.realpathSync.native(current))) return null;
      if (index === parts.length - 1) {
        return stat.isFile() && stat.nlink === 1n
          ? [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join(':') : null;
      }
      if (!stat.isDirectory()) return null;
    }
  } catch { /* permissions or concurrent edits: do not publish */ }
  return null;
}

export function scrubText(value: string): string {
  // Skip pathological minified/base64 lines before applying credential
  // matchers; never return an unreviewed suffix of a partially redacted line.
  const text = redactHandoffTextSync(value.replace(/^[^\r\n]{4097,}$/gm, '[REDACTED:long_line]')).text;
  return text
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, '[REDACTED]')
    .replace(/(\b(?:[A-Z0-9_]*(?:PASSWORD|PASSWD|API_?KEY|SECRET|ACCESS_?TOKEN|AUTH_?TOKEN|PRIVATE_?KEY)|TOKEN|Authorization|Cookie|Set-Cookie)['"]?\s*[:=]\s*)[^\r\n]+/gi, '$1[REDACTED]')
    .replace(/(\bBearer\s+)[A-Za-z0-9._~+/=-]{4,}/gi, '$1[REDACTED]');
}

