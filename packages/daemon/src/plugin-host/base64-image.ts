/**
 * Verify the same canonical inline Base64 and magic bytes required by model
 * tool results, without allocating or re-encoding the entire image. The
 * unused low bits of the last alphabet character must be zero (RFC 4648 §3.5).
 * This is transport-shape validation, NOT a pixel/codec decoder.
 */
const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const nonAlphabet = /[^A-Za-z0-9+/]/;
const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function canonicalImageByteLength(data: string, mime: 'image/png' | 'image/jpeg', maxBytes: number): number {
  const size = data.length;
  if (!size || size % 4 !== 0 || size > Math.ceil(maxBytes / 3) * 4) return 0;
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  const bytes = size / 4 * 3 - padding;
  const minimum = mime === 'image/png' ? 8 : 3;
  if (bytes < minimum || bytes > maxBytes) return 0;
  const bodyEnd = size - padding;
  if (padding && (alphabet.indexOf(data.charAt(bodyEnd - 1)) & (padding === 2 ? 15 : 3)) !== 0) return 0;
  // Decode only the header. For a complete canonical image its first twelve
  // characters decode to at least eight bytes; the rest still must be scanned.
  if (mime === 'image/png') {
    if (!Buffer.from(data.slice(0, 12), 'base64').subarray(0, 8).equals(pngSignature)) return 0;
  } else if (!data.startsWith('/9j/')) return 0;
  if (nonAlphabet.test(padding ? data.slice(0, bodyEnd) : data)) return 0;
  return bytes;
}
