// 用途：小票图片解码、缩放压缩与 Base64 编码（自 receipt-capture.mjs 原样拆出，行为不变）。

export const MAX_RECEIPT_EDGE_PX = 1600;
export const MAX_RECEIPT_DECODED_BYTES = Math.floor(1.2 * 1024 * 1024); // < 1.2 MiB

export async function blobToBase64(blob) {
  const buf = await blob.arrayBuffer();
  const bytes = new Uint8Array(buf);
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return { imageBase64: btoa(bin), mime: blob.type || 'image/jpeg', bytes: bytes.length };
}

async function decodeImageInBrowser(file) {
  if (typeof createImageBitmap === 'function') {
    const bmp = await createImageBitmap(file);
    return { source: bmp, width: bmp.width, height: bmp.height, close: () => bmp.close?.() };
  }
  if (typeof Image !== 'undefined' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
    const u = URL.createObjectURL(file);
    try {
      const img = await new Promise((res, rej) => {
        const el = new Image();
        el.onload = () => res(el);
        el.onerror = () => rej(new Error('图片解码失败'));
        el.src = u;
      });
      return { source: img, width: img.naturalWidth || img.width, height: img.naturalHeight || img.height, close: () => {} };
    } finally {
      URL.revokeObjectURL(u);
    }
  }
  return null;
}

/** Compresses a receipt image to longest edge <= 1600px and JPEG decoded size < 1.2 MiB. */
export async function compressReceiptImage(file, {
  maxEdge = MAX_RECEIPT_EDGE_PX,
  maxDecodedBytes = MAX_RECEIPT_DECODED_BYTES,
  decodeImage = decodeImageInBrowser,
  createCanvas = null,
} = {}) {
  if (!file) throw new Error('未选择图片文件');
  const isImage = /^image\//i.test(file.type || '');
  if (!isImage) {
    return { blob: file, width: 0, height: 0, compressed: false, mime: file.type || 'application/octet-stream' };
  }
  const canvasFactory = createCanvas
    || (typeof document !== 'undefined' ? () => {
      const c = document.createElement('canvas');
      return typeof c?.getContext === 'function' ? c : null;
    } : null);

  let decoded = null;
  try {
    decoded = canvasFactory ? await decodeImage(file) : null;
  } catch {
    decoded = null;
  }

  if (!decoded || !canvasFactory) {
    if (file.size > maxDecodedBytes) {
      throw new Error('小票图片过大（需小于 1.2MB），请在浏览器中压缩后再试。');
    }
    return { blob: file, width: 0, height: 0, compressed: false, mime: file.type || 'image/jpeg' };
  }

  try {
    const origW = Math.max(1, Number(decoded.width) || 1);
    const origH = Math.max(1, Number(decoded.height) || 1);
    const scale = Math.min(1, maxEdge / Math.max(origW, origH));
    let targetW = Math.max(1, Math.round(origW * scale));
    let targetH = Math.max(1, Math.round(origH * scale));

    const qualities = [0.86, 0.78, 0.68, 0.56, 0.45];
    let bestBlob = null;
    for (let pass = 0; pass < 2; pass++) {
      const canvas = canvasFactory(targetW, targetH);
      if (!canvas) break;
      canvas.width = targetW;
      canvas.height = targetH;
      const ctx = canvas.getContext('2d');
      ctx?.drawImage?.(decoded.source, 0, 0, targetW, targetH);
      for (const q of qualities) {
        const blob = await new Promise((resolve) => {
          if (typeof canvas.toBlob === 'function') {
            canvas.toBlob((b) => resolve(b), 'image/jpeg', q);
          } else if (typeof canvas.toDataURL === 'function') {
            const dataUrl = canvas.toDataURL('image/jpeg', q);
            const raw = atob(dataUrl.split(',')[1] || '');
            const arr = new Uint8Array(raw.length);
            for (let i = 0; i < raw.length; i++) arr[i] = raw.charCodeAt(i);
            resolve(new Blob([arr], { type: 'image/jpeg' }));
          } else {
            resolve(null);
          }
        });
        if (!blob) continue;
        bestBlob = blob;
        if (blob.size < maxDecodedBytes) {
          return { blob, width: targetW, height: targetH, compressed: true, mime: 'image/jpeg' };
        }
      }
      targetW = Math.max(400, Math.round(targetW * 0.75));
      targetH = Math.max(400, Math.round(targetH * 0.75));
    }
    if (bestBlob && bestBlob.size < maxDecodedBytes) {
      return { blob: bestBlob, width: targetW, height: targetH, compressed: true, mime: 'image/jpeg' };
    }
    throw new Error('小票图片压缩后仍超过 1.2MB，请换一张清晰近拍图。');
  } finally {
    decoded.close?.();
  }
}

/** Auto-uploads active receipt and flushes pending queue; opens consent popup only on explicit click. */
