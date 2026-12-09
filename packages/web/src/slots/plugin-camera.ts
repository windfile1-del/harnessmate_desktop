interface Capture {
  video: HTMLVideoElement;
  stop: () => void;
}

const cameras = new WeakMap<AbortSignal, Capture>();
const pendingStarts = new WeakMap<AbortSignal, AbortController>();

async function confirmCamera(owner: string, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted || document.querySelector('[data-plugin-camera-dialog]')) return false;
  const dialog = document.createElement('dialog');
  dialog.dataset.pluginCameraDialog = '';
  dialog.style.cssText = 'max-width:30rem;padding:1.25rem;border:1px solid #718380;border-radius:12px;background:var(--bg-surface);color:var(--text-primary)';
  const message = document.createElement('p');
  message.textContent = `允许 ${owner} 使用摄像头扫描二维码？摄像头将在扫码结束后关闭。`;
  const form = document.createElement('form');
  form.method = 'dialog';
  for (const [value, label] of [['cancel', '取消'], ['allow', '允许使用摄像头']] as const) {
    const button = document.createElement('button');
    button.type = 'submit';
    button.value = value;
    button.textContent = label;
    button.style.cssText = 'margin:0.6rem 0.6rem 0 0;padding:0.35rem 0.75rem;border:1px solid #718380;border-radius:6px';
    form.append(button);
  }
  dialog.append(message, form);
  document.body.append(dialog);
  const abort = () => dialog.close();
  signal.addEventListener('abort', abort, { once: true });
  try {
    return await new Promise<boolean>((resolve) => {
      dialog.addEventListener('close', () => resolve(dialog.returnValue === 'allow'), { once: true });
      dialog.showModal();
    });
  } finally {
    signal.removeEventListener('abort', abort);
    dialog.remove();
  }
}

export async function pluginCamera(owner: string, method: string, signal: AbortSignal, requestSignal: AbortSignal): Promise<unknown> {
  const capture = cameras.get(signal);
  if (method === 'stop') {
    pendingStarts.get(signal)?.abort();
    capture?.stop();
    return null;
  }
  if (method === 'frame') {
    if (!capture) throw new Error('摄像头已关闭。');
    const { video } = capture;
    if (video.readyState < 2 || !video.videoWidth) return null;
    const canvas = document.createElement('canvas');
    const scale = Math.min(1, 960 / Math.max(video.videoWidth, video.videoHeight));
    canvas.width = Math.round(video.videoWidth * scale);
    canvas.height = Math.round(video.videoHeight * scale);
    canvas.getContext('2d')?.drawImage(video, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', 0.8);
  }
  if (method !== 'start' || signal.aborted || !navigator.mediaDevices?.getUserMedia) {
    throw new Error('当前环境无法使用摄像头，请选择二维码图片。');
  }
  if (capture) return true;
  if (pendingStarts.has(signal)) return false;
  const controller = new AbortController();
  pendingStarts.set(signal, controller);
  const permissionSignal = AbortSignal.any([signal, requestSignal, controller.signal]);
  let stream: MediaStream;
  try {
    if (!(await confirmCamera(owner, permissionSignal)) || permissionSignal.aborted) return false;
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
    }).catch(() => { throw new Error('无法打开摄像头，请检查系统权限或选择二维码图片。'); });
  } finally {
    pendingStarts.delete(signal);
  }
  const video = document.createElement('video');
  const stop = () => {
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
    stream.getTracks().forEach((track) => track.stop());
    video.srcObject = null;
    cameras.delete(signal);
  };
  const timer = setTimeout(stop, 90_000);
  if (permissionSignal.aborted) {
    stop();
    return false;
  }
  signal.addEventListener('abort', stop, { once: true });
  cameras.set(signal, { video, stop });
  video.muted = true;
  video.playsInline = true;
  video.srcObject = stream;
  void video.play().catch(stop);
  return true;
}
