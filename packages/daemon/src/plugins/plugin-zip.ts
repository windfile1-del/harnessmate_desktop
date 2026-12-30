import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const EOCD_SIG = 0x06054b50;
const CEN_SIG = 0x02014b50;
const LOC_SIG = 0x04034b50;
const MAX_EOCD_SEARCH = 65_557;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let j = 0; j < 8; j += 1) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc = (CRC_TABLE[(crc ^ buf[i]!) & 0xff]! ^ (crc >>> 8)) >>> 0;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export interface SafeZipLimits {
  maxEntries?: number;
  maxCompressedBytes?: number;
  maxUncompressedBytes?: number;
  maxEntryBytes?: number;
}

export interface ZipReadResult {
  files: Map<string, Buffer>;
  sha256: string;
  totalBytes: number;
}

function normalizeZipPath(rawName: string): string {
  if (!rawName || rawName.includes('\0')) {
    throw new Error(`ZIP 包含非法路径: ${rawName}`);
  }
  const slash = rawName.replace(/\\/g, '/');
  if (slash.startsWith('/') || /^[a-zA-Z]:/.test(slash)) {
    throw new Error(`ZIP 不允许绝对路径: ${rawName}`);
  }
  const segments = slash.split('/').filter((s) => s.length > 0);
  if (segments.some((seg) => seg === '.' || seg === '..')) {
    throw new Error(`ZIP 包含越界路径: ${rawName}`);
  }
  return segments.join('/');
}

/**
 * Reads a standard ZIP archive strictly in memory without executing any code or
 * following links. Supports Stored (0) and Deflate (8), validates CRC-32, rejects
 * encrypted entries, symlinks, ZIP64, path traversal, duplicate paths, and bombs.
 */
export function readSafeZipBuffer(zipBytes: Buffer, limits?: SafeZipLimits): ZipReadResult {
  const maxEntries = limits?.maxEntries ?? 8192;
  const maxCompressedBytes = limits?.maxCompressedBytes ?? 192 * 1024 * 1024;
  const maxUncompressedBytes = limits?.maxUncompressedBytes ?? 256 * 1024 * 1024;
  const maxEntryBytes = limits?.maxEntryBytes ?? 24 * 1024 * 1024;

  if (zipBytes.length < 22) throw new Error('ZIP 文件过小或已损坏');
  if (zipBytes.length > maxCompressedBytes) {
    throw new Error(`ZIP 压缩包超过 ${Math.round(maxCompressedBytes / (1024 * 1024))} MiB 限制`);
  }

  const minOffset = Math.max(0, zipBytes.length - MAX_EOCD_SEARCH);
  let eocdOffset = -1;
  for (let i = zipBytes.length - 22; i >= minOffset; i -= 1) {
    if (zipBytes.readUInt32LE(i) === EOCD_SIG) {
      const commentLen = zipBytes.readUInt16LE(i + 20);
      if (i + 22 + commentLen === zipBytes.length) {
        eocdOffset = i;
        break;
      }
    }
  }
  if (eocdOffset < 0) throw new Error('找不到有效的 ZIP 目录尾（不支持 ZIP64 或文件已损坏）');

  const diskNo = zipBytes.readUInt16LE(eocdOffset + 4);
  const cdDiskNo = zipBytes.readUInt16LE(eocdOffset + 6);
  const entryCountOnDisk = zipBytes.readUInt16LE(eocdOffset + 8);
  const entryCount = zipBytes.readUInt16LE(eocdOffset + 10);
  const cdSize = zipBytes.readUInt32LE(eocdOffset + 12);
  const cdOffset = zipBytes.readUInt32LE(eocdOffset + 16);

  if (diskNo !== 0 || cdDiskNo !== 0 || entryCountOnDisk !== entryCount) {
    throw new Error('不支持分卷 ZIP 文件');
  }
  if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error('不支持 ZIP64 格式');
  }
  if (entryCount > maxEntries) {
    throw new Error(`ZIP 文件数量超过限制（>${maxEntries}）`);
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new Error('ZIP 中央目录边界无效');
  }

  const files = new Map<string, Buffer>();
  let totalBytes = 0;
  let ptr = cdOffset;
  const cdEnd = cdOffset + cdSize;

  for (let idx = 0; idx < entryCount; idx += 1) {
    if (ptr + 46 > cdEnd || zipBytes.readUInt32LE(ptr) !== CEN_SIG) {
      throw new Error('ZIP 中央目录记录损坏');
    }
    const flags = zipBytes.readUInt16LE(ptr + 8);
    const method = zipBytes.readUInt16LE(ptr + 10);
    const expectedCrc = zipBytes.readUInt32LE(ptr + 16);
    const compSize = zipBytes.readUInt32LE(ptr + 20);
    const uncompSize = zipBytes.readUInt32LE(ptr + 24);
    const nameLen = zipBytes.readUInt16LE(ptr + 28);
    const extraLen = zipBytes.readUInt16LE(ptr + 30);
    const commentLen = zipBytes.readUInt16LE(ptr + 32);
    const extAttrs = zipBytes.readUInt32LE(ptr + 38);
    const localOffset = zipBytes.readUInt32LE(ptr + 42);

    if (ptr + 46 + nameLen + extraLen + commentLen > cdEnd) {
      throw new Error('ZIP 条目元数据越界');
    }
    const rawName = zipBytes.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8');
    ptr += 46 + nameLen + extraLen + commentLen;

    if ((flags & 0x0001) !== 0) {
      throw new Error(`不支持加密 ZIP 条目: ${rawName}`);
    }
    if (compSize === 0xffffffff || uncompSize === 0xffffffff || localOffset === 0xffffffff) {
      throw new Error(`不支持 ZIP64 条目: ${rawName}`);
    }

    // Reject POSIX symlinks (S_IFLNK = 0o120000)
    const unixType = (extAttrs >>> 16) & 0o170000;
    if (unixType === 0o120000) {
      throw new Error(`ZIP 不允许符号链接: ${rawName}`);
    }

    const isDir = rawName.endsWith('/') || rawName.endsWith('\\');
    if (isDir) {
      if (rawName.replace(/\\/g, '/') !== '/') normalizeZipPath(rawName);
      continue;
    }

    const normalized = normalizeZipPath(rawName);
    if (!normalized) continue;
    if (files.has(normalized)) {
      throw new Error(`ZIP 包含重复文件路径: ${normalized}`);
    }
    if (uncompSize > maxEntryBytes) {
      throw new Error(`ZIP 内文件超过单文件大小上限: ${normalized}`);
    }
    if (totalBytes + uncompSize > maxUncompressedBytes) {
      throw new Error(`ZIP 解压总大小超过 ${Math.round(maxUncompressedBytes / (1024 * 1024))} MiB 限制`);
    }

    if (localOffset + 30 > cdOffset || zipBytes.readUInt32LE(localOffset) !== LOC_SIG) {
      throw new Error(`ZIP 本地文件头损坏: ${normalized}`);
    }
    const localNameLen = zipBytes.readUInt16LE(localOffset + 26);
    const localExtraLen = zipBytes.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > cdOffset) {
      throw new Error(`ZIP 文件数据越界: ${normalized}`);
    }

    const compressed = zipBytes.subarray(dataStart, dataEnd);
    let content: Buffer;
    if (method === 0) {
      if (compSize !== uncompSize) throw new Error(`ZIP 存储条目长度不一致: ${normalized}`);
      content = Buffer.from(compressed);
    } else if (method === 8) {
      const maxOut = Math.min(maxEntryBytes, Math.max(uncompSize + 1, 1));
      content = zlib.inflateRawSync(compressed, { maxOutputLength: maxOut });
      if (content.length !== uncompSize) {
        throw new Error(`ZIP 解压长度与声明不符: ${normalized}`);
      }
    } else {
      throw new Error(`不支持的 ZIP 压缩方式 (${method}): ${normalized}`);
    }

    if (crc32(content) !== expectedCrc) {
      throw new Error(`ZIP 校验和失败: ${normalized}`);
    }
    totalBytes += content.length;
    files.set(normalized, content);
  }

  return {
    files,
    sha256: crypto.createHash('sha256').update(zipBytes).digest('hex'),
    totalBytes,
  };
}

/**
 * Strips a single shared top-level wrapper folder if every file sits inside it
 * (common when users zip an update folder such as `1.2.0/harnessmate-update.json`).
 */
export function unwrapSingleTopDirectory(files: Map<string, Buffer>, markerFiles: readonly string[]): Map<string, Buffer> {
  for (const marker of markerFiles) {
    if (files.has(marker)) return files;
  }
  let topDir: string | null = null;
  for (const key of files.keys()) {
    const idx = key.indexOf('/');
    if (idx <= 0) return files;
    const head = key.slice(0, idx);
    if (topDir === null) topDir = head;
    else if (topDir !== head) return files;
  }
  if (!topDir) return files;
  const prefix = `${topDir}/`;
  const unwrapped = new Map<string, Buffer>();
  for (const [key, value] of files) {
    unwrapped.set(key.slice(prefix.length), value);
  }
  return markerFiles.some((marker) => unwrapped.has(marker)) ? unwrapped : files;
}

/**
 * Extracts validated ZIP entries into an isolated cache directory (reusing it when
 * the archive digest already exists with a completion marker).
 */
export function extractSafeZipToCache(zipPath: string, cacheRoot: string, limits?: SafeZipLimits): {
  dir: string;
  sha256: string;
  totalBytes: number;
} {
  const realZip = fs.realpathSync(zipPath);
  const stat = fs.statSync(realZip);
  if (!stat.isFile()) throw new Error('ZIP 路径不是普通文件');
  const maxCompressedBytes = limits?.maxCompressedBytes ?? 192 * 1024 * 1024;
  if (stat.size > maxCompressedBytes) {
    throw new Error(`ZIP 压缩包超过 ${Math.round(maxCompressedBytes / (1024 * 1024))} MiB 限制`);
  }

  const zipBytes = fs.readFileSync(realZip);
  const sha256 = crypto.createHash('sha256').update(zipBytes).digest('hex');
  fs.mkdirSync(cacheRoot, { recursive: true });
  const realCacheRoot = fs.realpathSync(cacheRoot);
  const targetDir = path.join(realCacheRoot, sha256);
  const readyMarker = path.join(realCacheRoot, `${sha256}.ready`);

  if (fs.existsSync(readyMarker) && fs.existsSync(targetDir)) {
    const realTarget = fs.realpathSync(targetDir);
    if (realTarget === targetDir && fs.statSync(realTarget).isDirectory()) {
      return { dir: realTarget, sha256, totalBytes: 0 };
    }
  }

  const parsed = readSafeZipBuffer(zipBytes, limits);
  const files = unwrapSingleTopDirectory(parsed.files, ['harnessmate-update.json', 'harnessmate-plugin.json']);

  const stagingDir = path.join(realCacheRoot, `${sha256}.${crypto.randomUUID()}.tmp`);
  try {
    fs.mkdirSync(stagingDir, { recursive: true });
    for (const [relPath, buf] of files) {
      const dest = path.resolve(stagingDir, relPath);
      if (!dest.startsWith(stagingDir + path.sep)) {
        throw new Error(`ZIP 解压路径越界: ${relPath}`);
      }
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, buf, { flag: 'wx' });
    }
    fs.rmSync(targetDir, { recursive: true, force: true });
    fs.renameSync(stagingDir, targetDir);
    fs.writeFileSync(readyMarker, String(Date.now()));
  } catch (error) {
    fs.rmSync(stagingDir, { recursive: true, force: true });
    throw error;
  }

  return { dir: fs.realpathSync(targetDir), sha256: parsed.sha256, totalBytes: parsed.totalBytes };
}

/** Writes a deterministic standard ZIP archive (Deflate) with zero external deps. */
export function writeZipArchive(files: Map<string, Buffer>, outPath: string): void {
  const sorted = [...files.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const [rawName, data] of sorted) {
    const name = normalizeZipPath(rawName);
    const nameBuf = Buffer.from(name, 'utf8');
    const checksum = crc32(data);
    const deflated = zlib.deflateRawSync(data, { level: 6 });
    const useDeflate = deflated.length < data.length;
    const method = useDeflate ? 8 : 0;
    const payload = useDeflate ? deflated : data;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(LOC_SIG, 0);
    localHeader.writeUInt16LE(20, 4); // version needed
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 flag
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(data.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, payload);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(CEN_SIG, 0);
    centralHeader.writeUInt16LE(20, 4); // version made by
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8 flag
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(data.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + payload.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIG, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(sorted.length, 8);
  eocd.writeUInt16LE(sorted.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const tmp = `${outPath}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, Buffer.concat([...localParts, centralBuf, eocd]), { flag: 'wx' });
    fs.renameSync(tmp, outPath);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
}
