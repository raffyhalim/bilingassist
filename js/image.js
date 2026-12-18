// Sticker image processing: downscale, then binarise to high-contrast black
// and white so small print (Medicare number, fund membership) stays legible
// once the sticker is scaled down into the exported PDF.
//
// Phone photos of glossy labels come with glare down one side and shadow on
// the other, so this runs in two stages.
//
// 1. Illumination correction. The local maximum over a window wider than the
//    lettering estimates the paper colour at each pixel; dividing the image by
//    it flattens both the glare and the shadow. Without this, glare crushes the
//    local contrast so far that thresholding erases the text outright — which
//    in testing wiped the Medicare line off the label completely.
// 2. Sauvola adaptive threshold on the corrected image:
//
//      t(x,y) = m(x,y) * (1 + k * (s(x,y) / R - 1))
//
//    where m and s are the local mean and standard deviation. In a flat region
//    s is ~0, so t settles below m and blank paper stays white instead of
//    breaking up into noise; near a stroke the variance rises and the threshold
//    follows the edge. k stays low because stage 1 has already normalised
//    contrast — a high k re-erases faint strokes.

const MAX_WIDTH = 1600;
const SAUVOLA_K = 0.12;
const SAUVOLA_R = 128;

export async function processSticker(source) {
  const bitmap = await toBitmap(source);
  const scale = Math.min(1, MAX_WIDTH / bitmap.width);
  const w = Math.max(1, Math.round(bitmap.width * scale));
  const h = Math.max(1, Math.round(bitmap.height * scale));

  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, 0, 0, w, h);
  if (bitmap.close) bitmap.close();

  const imageData = ctx.getImageData(0, 0, w, h);
  binarise(imageData);
  removeBackgroundBlobs(imageData);
  ctx.putImageData(imageData, 0, 0);

  // PNG, not JPEG: lossless keeps the strokes crisp, and a two-tone image
  // compresses far smaller as PNG than the equivalent JPEG anyway.
  return canvasToBlob(canvas, 'image/png');
}

// Find the sticker in a photo so the crop box lands on it without the user
// having to frame the shot precisely. A patient label is a bright rectangle on
// a darker background (notes, trolley, bedding), so: threshold with Otsu, take
// the largest bright blob, and use its bounding box.
//
// Returns null rather than a guess whenever the result looks implausible — a
// wrong box the user has to undo is worse than a sensible default.

const DETECT_WIDTH = 240;

export function detectStickerBounds(source) {
  const fullW = source.width || source.naturalWidth;
  const fullH = source.height || source.naturalHeight;
  const scale = Math.min(1, DETECT_WIDTH / fullW);
  const w = Math.max(1, Math.round(fullW * scale));
  const h = Math.max(1, Math.round(fullH * scale));

  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(source, 0, 0, w, h);
  const { data } = ctx.getImageData(0, 0, w, h);

  const gray = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i += 1) {
    const p = i * 4;
    gray[i] = (0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2]) | 0;
  }

  const threshold = otsu(gray);
  const mask = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i += 1) mask[i] = gray[i] > threshold ? 1 : 0;

  const box = largestBlobBounds(mask, w, h);
  if (!box) return null;

  const coverage = (box.w * box.h) / (w * h);
  const aspect = box.w / box.h;
  // Too small to be the label. A blob covering nearly everything is *not*
  // rejected: that means the label fills the frame, and the whole frame is
  // then the right answer.
  if (coverage < 0.05) return null;
  if (box.w < w * 0.15 || box.h < h * 0.05) return null;
  if (aspect < 0.35 || aspect > 12) return null;

  const mx = w * 0.012;
  const my = h * 0.012;
  const x0 = Math.max(0, box.x - mx);
  const y0 = Math.max(0, box.y - my);
  const x1 = Math.min(w, box.x + box.w + mx);
  const y1 = Math.min(h, box.y + box.h + my);
  return { x: x0 / scale, y: y0 / scale, w: (x1 - x0) / scale, h: (y1 - y0) / scale };
}

function otsu(gray) {
  const hist = new Float64Array(256);
  for (let i = 0; i < gray.length; i += 1) hist[gray[i]] += 1;
  const total = gray.length;
  let sum = 0;
  for (let i = 0; i < 256; i += 1) sum += i * hist[i];

  let sumB = 0;
  let wB = 0;
  let best = 0;
  let bestVar = -1;
  for (let t = 0; t < 256; t += 1) {
    wB += hist[t];
    if (wB === 0) continue;
    const wF = total - wB;
    if (wF === 0) break;
    sumB += t * hist[t];
    const mB = sumB / wB;
    const mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > bestVar) {
      bestVar = between;
      best = t;
    }
  }
  return best;
}

// Iterative 4-connected flood fill; recursion would blow the stack on a photo.
function largestBlobBounds(mask, w, h) {
  const seen = new Uint8Array(w * h);
  const stack = new Int32Array(w * h);
  let best = null;

  for (let start = 0; start < w * h; start += 1) {
    if (!mask[start] || seen[start]) continue;
    let top = 0;
    stack[top] = start;
    top += 1;
    seen[start] = 1;

    let area = 0;
    let minX = w;
    let minY = h;
    let maxX = -1;
    let maxY = -1;

    const push = (n) => {
      seen[n] = 1;
      stack[top] = n;
      top += 1;
    };

    while (top > 0) {
      top -= 1;
      const idx = stack[top];
      const x = idx % w;
      const y = (idx - x) / w;
      area += 1;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;

      if (x > 0 && mask[idx - 1] && !seen[idx - 1]) push(idx - 1);
      if (x < w - 1 && mask[idx + 1] && !seen[idx + 1]) push(idx + 1);
      if (y > 0 && mask[idx - w] && !seen[idx - w]) push(idx - w);
      if (y < h - 1 && mask[idx + w] && !seen[idx + w]) push(idx + w);
    }

    if (!best || area > best.area) {
      best = { area, x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 };
    }
  }
  return best;
}

// Erase large black areas that reach the edge of the frame. When the crop
// includes some of what the label was lying on — unavoidable when the label
// sits at a slight angle — that surround binarises to a black band, because
// within one window-width of the label the illumination step measures the
// label's white as the local paper level and everything darker collapses to
// ink.
//
// Text is safe from this: a stroke is tiny, and even a printed rule boxing the
// whole label in comes to well under 2% of the frame, where a surround band
// runs to 10% or more. Area alone separates them.
const BG_MIN_AREA = 0.03;   // of the frame

function removeBackgroundBlobs(imageData) {
  const { data, width: w, height: h } = imageData;
  const seen = new Uint8Array(w * h);
  const stack = new Int32Array(w * h);
  const pixels = new Int32Array(w * h);
  const isBlack = (i) => data[i * 4] === 0;

  const seeds = [];
  for (let x = 0; x < w; x += 1) seeds.push(x, (h - 1) * w + x);
  for (let y = 0; y < h; y += 1) seeds.push(y * w, y * w + w - 1);

  for (const seed of seeds) {
    if (seen[seed] || !isBlack(seed)) continue;
    let top = 0;
    let count = 0;
    stack[top] = seed;
    top += 1;
    seen[seed] = 1;

    const push = (n) => {
      seen[n] = 1;
      stack[top] = n;
      top += 1;
    };

    while (top > 0) {
      top -= 1;
      const idx = stack[top];
      pixels[count] = idx;
      count += 1;
      const x = idx % w;
      const y = (idx - x) / w;

      if (x > 0 && isBlack(idx - 1) && !seen[idx - 1]) push(idx - 1);
      if (x < w - 1 && isBlack(idx + 1) && !seen[idx + 1]) push(idx + 1);
      if (y > 0 && isBlack(idx - w) && !seen[idx - w]) push(idx - w);
      if (y < h - 1 && isBlack(idx + w) && !seen[idx + w]) push(idx + w);
    }

    if (count < BG_MIN_AREA * w * h) continue;

    for (let i = 0; i < count; i += 1) {
      const p = pixels[i] * 4;
      data[p] = 255;
      data[p + 1] = 255;
      data[p + 2] = 255;
    }
  }
}

function binarise(imageData) {
  const { data, width: w, height: h } = imageData;
  const n = w * h;

  const gray = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    const p = i * 4;
    gray[i] = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
  }

  flattenIllumination(gray, w, h);

  // Integral images of the values and their squares give O(1) window sums.
  const sum = new Float64Array((w + 1) * (h + 1));
  const sumSq = new Float64Array((w + 1) * (h + 1));
  for (let y = 0; y < h; y += 1) {
    let rowSum = 0;
    let rowSumSq = 0;
    for (let x = 0; x < w; x += 1) {
      const v = gray[y * w + x];
      rowSum += v;
      rowSumSq += v * v;
      const idx = (y + 1) * (w + 1) + (x + 1);
      sum[idx] = sum[idx - (w + 1)] + rowSum;
      sumSq[idx] = sumSq[idx - (w + 1)] + rowSumSq;
    }
  }

  // Window must comfortably exceed stroke width but stay small enough to
  // follow the lighting gradient across the label.
  let win = Math.max(15, Math.round(w / 24));
  if (win % 2 === 0) win += 1;
  const rad = (win - 1) / 2;

  for (let y = 0; y < h; y += 1) {
    const y0 = Math.max(0, y - rad);
    const y1 = Math.min(h - 1, y + rad);
    for (let x = 0; x < w; x += 1) {
      const x0 = Math.max(0, x - rad);
      const x1 = Math.min(w - 1, x + rad);
      const area = (x1 - x0 + 1) * (y1 - y0 + 1);

      const a = y0 * (w + 1) + x0;
      const b = y0 * (w + 1) + (x1 + 1);
      const c = (y1 + 1) * (w + 1) + x0;
      const d = (y1 + 1) * (w + 1) + (x1 + 1);

      const mean = (sum[d] - sum[b] - sum[c] + sum[a]) / area;
      const meanSq = (sumSq[d] - sumSq[b] - sumSq[c] + sumSq[a]) / area;
      const std = Math.sqrt(Math.max(0, meanSq - mean * mean));

      const threshold = mean * (1 + SAUVOLA_K * (std / SAUVOLA_R - 1));
      const value = gray[y * w + x] <= threshold ? 0 : 255;

      const p = (y * w + x) * 4;
      data[p] = value;
      data[p + 1] = value;
      data[p + 2] = value;
      data[p + 3] = 255;
    }
  }
}

// Divide the image by its local-maximum background, in place, so that paper
// reads as ~255 everywhere regardless of how the light fell across the label.
function flattenIllumination(gray, w, h) {
  // Window must be wider than the largest run of ink so that every window
  // still contains some bare paper to measure.
  let win = Math.max(31, Math.round(w / 12));
  if (win % 2 === 0) win += 1;

  const background = new Float64Array(gray.length);
  maxFilterRows(gray, background, w, h, win);
  maxFilterCols(background, background, w, h, win);

  for (let i = 0; i < gray.length; i += 1) {
    const bg = background[i];
    // A region this dark holds no recoverable detail; dividing there only
    // amplifies noise into blotches, so call it blank.
    gray[i] = bg > 8 ? Math.min(255, (gray[i] / bg) * 255) : 255;
  }
}

// Sliding-window maximum via a monotonic deque: O(1) amortised per pixel.
function maxFilterRows(src, dst, w, h, win) {
  const rad = (win - 1) / 2;
  const deque = new Int32Array(w);
  for (let y = 0; y < h; y += 1) {
    const row = y * w;
    let head = 0;
    let tail = 0;
    for (let x = 0; x < w + rad; x += 1) {
      if (x < w) {
        const v = src[row + x];
        while (tail > head && src[row + deque[tail - 1]] <= v) tail -= 1;
        deque[tail] = x;
        tail += 1;
      }
      const out = x - rad;
      if (out >= 0) {
        while (deque[head] < out - rad) head += 1;
        dst[row + out] = src[row + deque[head]];
      }
    }
  }
}

function maxFilterCols(src, dst, w, h, win) {
  const rad = (win - 1) / 2;
  const deque = new Int32Array(h);
  const column = new Float64Array(h);
  for (let x = 0; x < w; x += 1) {
    for (let y = 0; y < h; y += 1) column[y] = src[y * w + x];
    let head = 0;
    let tail = 0;
    for (let y = 0; y < h + rad; y += 1) {
      if (y < h) {
        const v = column[y];
        while (tail > head && column[deque[tail - 1]] <= v) tail -= 1;
        deque[tail] = y;
        tail += 1;
      }
      const out = y - rad;
      if (out >= 0) {
        while (deque[head] < out - rad) head += 1;
        dst[out * w + x] = column[deque[head]];
      }
    }
  }
}

async function toBitmap(source) {
  if (typeof createImageBitmap === 'function') {
    return createImageBitmap(source);
  }
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(source);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('image-load-failed'));
    };
    img.src = url;
  });
}

function canvasToBlob(canvas, type) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('encode-failed'))),
      type,
    );
  });
}
