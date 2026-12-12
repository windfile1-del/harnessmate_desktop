'use strict';

let scanVersion = 0;
const idleScan = '也可以在这里粘贴二维码截图。';

function qrStatus(message = idleScan) {
  $('qr-status').textContent = message;
}

function decodeAlignedQr(data, width, height) {
  const dark = (x, y) => {
    const offset = (y * width + x) * 4;
    return data[offset + 3] >= 128 && data[offset] + data[offset + 1] + data[offset + 2] < 360;
  };
  let left = width;
  let top = height;
  let right = 0;
  let bottom = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!dark(x, y)) continue;
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
    }
  }
  const columns = right - left + 1;
  const rows = bottom - top + 1;
  if (columns < 42 || Math.abs(rows - columns) > columns * 0.08 || !dark(left, top)) return;
  let finderWidth = 0;
  while (finderWidth < columns && dark(left + finderWidth, top)) finderWidth++;
  // Restore the module grid when a screenshot was scaled to fractional pixels per module.
  const approximateVersion = Math.round((7 * columns / finderWidth - 17) / 4);
  for (const version of [approximateVersion, approximateVersion + 1, approximateVersion - 1]) {
    if (version < 1 || version > 40) continue;
    const modules = 17 + 4 * version;
    const scale = 8;
    const quietZone = 4 * scale;
    const size = (modules + 8) * scale;
    const pixels = new Uint8ClampedArray(size * size * 4).fill(255);
    for (let row = 0; row < modules; row++) {
      const y = top + Math.floor((row + 0.5) * rows / modules);
      for (let column = 0; column < modules; column++) {
        const x = left + Math.floor((column + 0.5) * columns / modules);
        if (!dark(x, y)) continue;
        for (let dy = 0; dy < scale; dy++) {
          let offset = ((quietZone + row * scale + dy) * size + quietZone + column * scale) * 4;
          for (let dx = 0; dx < scale; dx++, offset += 4) pixels.fill(0, offset, offset + 3);
        }
      }
    }
    const match = window.jsQR(pixels, size, size, { inversionAttempts: 'dontInvert' })?.data;
    if (match) return match;
  }
}

async function decodeQr(source) {
  const response = typeof source === 'string'
    ? new Blob([Uint8Array.from(atob(source.split(',', 2)[1]), (char) => char.charCodeAt(0))], { type: 'image/jpeg' })
    : source;
  const bitmap = await createImageBitmap(response);
  try {
    const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const { data, width, height } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    return window.jsQR(data, width, height, { inversionAttempts: 'attemptBoth' })?.data
      || decodeAlignedQr(data, width, height);
  } finally {
    bitmap.close();
  }
}

function endScan(message) {
  const active = $('scan-qr').disabled;
  scanVersion++;
  $('scan-qr').disabled = false;
  $('stop-qr').hidden = true;
  $('qr-preview').hidden = true;
  $('qr-preview').removeAttribute('src');
  if (message) qrStatus(message);
  if (active) void bridge.call('camera.stop').catch(() => {});
}

async function scanCamera() {
  const version = ++scanVersion;
  $('scan-qr').disabled = true;
  try {
    if (!(await bridge.call('camera.start')) || version !== scanVersion) return;
    $('stop-qr').hidden = false;
    qrStatus('将二维码对准摄像头，让二维码尽量填满预览。');
    while (version === scanVersion) {
      const frame = await bridge.call('camera.frame');
      if (version !== scanVersion) return;
      if (frame) {
        $('qr-preview').hidden = false;
        $('qr-preview').src = frame;
        const code = await decodeQr(frame);
        if (version !== scanVersion) return;
        if (code) {
          endScan('已识别二维码。');
          await submitPairCode(code);
          return;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 220));
    }
  } finally {
    if (version === scanVersion) endScan();
  }
}

async function scanImage(file) {
  if (!file) return;
  if (file.size > 20 * 1024 * 1024) throw new Error('请选择小于 20 MiB 的二维码图片。');
  endScan('正在识别二维码…');
  const version = scanVersion;
  const code = await decodeQr(file);
  if (version !== scanVersion) return;
  if (!code) throw new Error('没有识别到二维码，请裁剪到二维码区域后重试。');
  qrStatus('已识别二维码。');
  await submitPairCode(code);
}

const scanError = (error) => qrStatus(error.message);
$('scan-qr').addEventListener('click', () => void scanCamera().catch(scanError));
$('stop-qr').addEventListener('click', () => endScan(idleScan));
$('upload-qr').addEventListener('click', () => $('qr-file').click());
$('qr-file').addEventListener('change', (event) => {
  void scanImage(event.target.files[0]).catch(scanError);
  event.target.value = '';
});
document.addEventListener('paste', (event) => {
  if ($('pairing').hidden || $('video-panel').hidden) return;
  const file = [...(event.clipboardData?.files || [])].find((item) => item.type.startsWith('image/'));
  if (!file) return;
  event.preventDefault();
  void scanImage(file).catch(scanError);
});
