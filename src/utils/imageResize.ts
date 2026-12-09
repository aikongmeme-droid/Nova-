export interface PreparedFoodPhoto {
  base64: string;
  mimeType: string;
  previewUrl: string;
}

const MAX_IMAGE_DIMENSION = 1024;
const MAX_RAW_FILE_BYTES = 18 * 1024 * 1024;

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

/**
 * Compresses & downscales a selected food photo into a compact JPEG payload
 * suitable for fast mobile Telegram WebView & Cloudflare Worker vision requests.
 */
export async function prepareFoodPhotoUpload(file: File): Promise<PreparedFoodPhoto> {
  if (!file || !file.type.startsWith('image/')) {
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
    };
  }

  try {
    const img = await loadImageElement(rawDataUrl);
    const srcW = img.naturalWidth || img.width || 1;
    const srcH = img.naturalHeight || img.height || 1;
    const scale = Math.min(1, MAX_IMAGE_DIMENSION / Math.max(srcW, srcH));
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
      };
    }

    ctx.drawImage(img, 0, 0, targetW, targetH);
    const compressedUrl = canvas.toDataURL('image/jpeg', 0.82);
    const outComma = compressedUrl.indexOf(',');
    const outBase64 = outComma >= 0 ? compressedUrl.slice(outComma + 1) : compressedUrl;

    if (!outBase64) {
      return {
        base64: rawBase64,
        mimeType: file.type || 'image/jpeg',
        previewUrl: rawDataUrl,
      };
    }

    return {
      base64: outBase64,
      mimeType: 'image/jpeg',
      previewUrl: compressedUrl,
    };
  } catch {
    return {
      base64: rawBase64,
      mimeType: file.type || 'image/jpeg',
      previewUrl: rawDataUrl,
    };
  }
}
