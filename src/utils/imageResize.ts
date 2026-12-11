export interface PreparedFoodPhoto {
  base64: string;
  mimeType: string;
  previewUrl: string;
  imageHash: string;
  approxBytes: number;
}

export const FOOD_PHOTO_MAX_DIMENSION = 768;
export const FOOD_PHOTO_JPEG_QUALITY = 0.75;
const MAX_RAW_FILE_BYTES = 18 * 1024 * 1024;

export function isSupportedFoodImageFile(file?: Pick<File, 'type' | 'name'> | null): boolean {
  if (!file) return false;
  if (typeof file.type === 'string' && file.type.startsWith('image/')) return true;
  if (!file.type && typeof file.name === 'string') {
    return /\.(jpe?g|png|webp|gif|bmp|heic|heif)$/i.test(file.name);
  }
  return false;
}

/**
 * Computes a fast deterministic 64-bit hex fingerprint over compressed image base64
 * for instant duplicate-scan cache hits without redundant API calls.
 */
export function computeFoodPhotoHash(base64: string): string {
  const clean = (base64 || '').replace(/^data:[^;]+;base64,/, '').trim();
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  const step = clean.length > 16_000 ? Math.max(1, Math.floor(clean.length / 8000)) : 1;
  for (let i = 0; i < clean.length; i += step) {
    const code = clean.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code + (i & 255);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  const lenHex = clean.length.toString(16).padStart(6, '0');
  return `${lenHex}-${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string' && reader.result) {
        resolve(reader.result);
      } else {
        reject(new Error('Could not read selected photo.'));
      }
    };
    reader.onerror = () => reject(new Error('Could not read selected photo.'));
    reader.readAsDataURL(file);
  });
}

function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Unsupported image format.'));
    img.src = src;
  });
}

function approxBase64Bytes(base64: string): number {
  return Math.floor((base64.length * 3) / 4);
}

/**
 * Compresses & downscales a selected food photo via Canvas to max 768px and JPEG quality 0.75
 * (~80-150KB) for fast mobile Telegram WebView uploads and low-token vision calls.
 */
export async function prepareFoodPhotoUpload(file: File): Promise<PreparedFoodPhoto> {
  if (!isSupportedFoodImageFile(file)) {
    throw new Error('Please choose an image file (JPG, PNG, or WebP).');
  }
  if (file.size > MAX_RAW_FILE_BYTES) {
    throw new Error('Photo is too large. Please pick an image under 18 MB.');
  }

  const rawDataUrl = await readFileAsDataUrl(file);
  const commaIdx = rawDataUrl.indexOf(',');
  const rawBase64 = commaIdx >= 0 ? rawDataUrl.slice(commaIdx + 1) : rawDataUrl;

  if (typeof document === 'undefined') {
    return {
      base64: rawBase64,
      mimeType: file.type || 'image/jpeg',
      previewUrl: rawDataUrl,
      imageHash: computeFoodPhotoHash(rawBase64),
      approxBytes: approxBase64Bytes(rawBase64),
    };
  }

  try {
    const img = await loadImageElement(rawDataUrl);
    const srcW = img.naturalWidth || img.width || 1;
    const srcH = img.naturalHeight || img.height || 1;
    const scale = Math.min(1, FOOD_PHOTO_MAX_DIMENSION / Math.max(srcW, srcH));
    const targetW = Math.max(1, Math.round(srcW * scale));
    const targetH = Math.max(1, Math.round(srcH * scale));

    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      return {
        base64: rawBase64,
        mimeType: file.type || 'image/jpeg',
        previewUrl: rawDataUrl,
        imageHash: computeFoodPhotoHash(rawBase64),
        approxBytes: approxBase64Bytes(rawBase64),
      };
    }

    ctx.drawImage(img, 0, 0, targetW, targetH);
    const compressedUrl = canvas.toDataURL('image/jpeg', FOOD_PHOTO_JPEG_QUALITY);
    const outComma = compressedUrl.indexOf(',');
    const outBase64 = outComma >= 0 ? compressedUrl.slice(outComma + 1) : compressedUrl;

    if (!outBase64) {
      return {
        base64: rawBase64,
        mimeType: file.type || 'image/jpeg',
        previewUrl: rawDataUrl,
        imageHash: computeFoodPhotoHash(rawBase64),
        approxBytes: approxBase64Bytes(rawBase64),
      };
    }

    return {
      base64: outBase64,
      mimeType: 'image/jpeg',
      previewUrl: compressedUrl,
      imageHash: computeFoodPhotoHash(outBase64),
      approxBytes: approxBase64Bytes(outBase64),
    };
  } catch {
    return {
      base64: rawBase64,
      mimeType: file.type || 'image/jpeg',
      previewUrl: rawDataUrl,
      imageHash: computeFoodPhotoHash(rawBase64),
      approxBytes: approxBase64Bytes(rawBase64),
    };
  }
}

/**
 * Compresses & downscales a captured live-camera video/canvas frame to max 768px JPEG 0.75.
 */
export function prepareFoodPhotoFromCanvas(sourceCanvas: HTMLCanvasElement): PreparedFoodPhoto {
  const srcW = sourceCanvas.width || 1;
  const srcH = sourceCanvas.height || 1;
  const scale = Math.min(1, FOOD_PHOTO_MAX_DIMENSION / Math.max(srcW, srcH));
  const targetW = Math.max(1, Math.round(srcW * scale));
  const targetH = Math.max(1, Math.round(srcH * scale));

  let outCanvas = sourceCanvas;
  if (targetW !== srcW || targetH !== srcH) {
    const resized = document.createElement('canvas');
    resized.width = targetW;
    resized.height = targetH;
    const ctx = resized.getContext('2d');
    if (ctx) {
      ctx.drawImage(sourceCanvas, 0, 0, targetW, targetH);
      outCanvas = resized;
    }
  }

  const compressedUrl = outCanvas.toDataURL('image/jpeg', FOOD_PHOTO_JPEG_QUALITY);
  const commaIdx = compressedUrl.indexOf(',');
  const base64 = commaIdx >= 0 ? compressedUrl.slice(commaIdx + 1) : compressedUrl;
  return {
    base64,
    mimeType: 'image/jpeg',
    previewUrl: compressedUrl,
    imageHash: computeFoodPhotoHash(base64),
    approxBytes: approxBase64Bytes(base64),
  };
}
