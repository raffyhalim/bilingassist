// Crop and rotate step between capturing a sticker and processing it.
//
// openEditor(blob, { initialCrop }) resolves with a cropped JPEG Blob, or null
// if the user backs out. When the shot came from the camera, initialCrop is the
// guide rectangle in image pixels.
//
// Rotation is applied to the pixels immediately rather than tracked as a
// transform: every rotate produces a new source canvas, so the crop rectangle
// only ever has to map between one image and one on-screen box.

import { detectStickerBounds } from './image.js';

const MIN_CROP = 24;      // image px, stops the box collapsing under a fingertip
const CORNER_GRAB = 44;   // screen px — a fingertip, per touch-target guidance
const EDGE_GRAB = 28;
// Patient labels are wide, so an unguided default box is landscape regardless
// of which way the phone was held.
const DEFAULT_ASPECT = 2;
const DEFAULT_FILL = 0.92;

const modal = document.getElementById('editorModal');
const stage = document.getElementById('editorStage');
const canvas = document.getElementById('editorCanvas');
const cropBox = document.getElementById('editorCrop');
const hint = document.querySelector('.editor-hint');
const rotateBtn = document.getElementById('editorRotate');
const resetBtn = document.getElementById('editorReset');
const cancelBtn = document.getElementById('editorCancel');
const doneBtn = document.getElementById('editorDone');

let source = null;   // canvas holding the image at its current rotation
let crop = null;     // { x, y, w, h } in source pixels
let view = null;     // { left, top, scale } mapping source px -> stage px
let drag = null;
let nameMode = false;

// mode 'crop' frames the whole label; mode 'name' picks just the name out of an
// already-cropped sticker, which is the only reliable way on a two-column label
// — OCR reads right across both columns, so the name line comes back fused with
// whatever sits beside it, and on some labels the name spans two lines anyway.
export async function openEditor(blob, { initialCrop, mode = 'crop' } = {}) {
  source = await toCanvas(blob);

  let detected = null;
  if (mode === 'crop') {
    // Prefer what we can find in the photo; fall back to where the camera guide
    // was, then to a plain landscape box.
    try {
      detected = detectStickerBounds(source);
    } catch {
      detected = null;
    }
  }
  crop = clampCrop(mode === 'name'
    ? (initialCrop || nameDefaultCrop())
    : (detected || initialCrop || defaultCrop()));

  if (mode === 'name') {
    hint.textContent = 'Drag the box over the name only';
    doneBtn.textContent = 'Read name';
    rotateBtn.hidden = true;
  } else {
    hint.textContent = detected
      ? 'Sticker found — adjust the corners if needed'
      : 'Drag the corners to frame the label';
    doneBtn.textContent = 'Use photo';
    rotateBtn.hidden = false;
  }
  nameMode = mode === 'name';
  modal.hidden = false;
  layout();

  const onResize = () => layout();
  const onRotate = () => {
    source = rotate90(source);
    crop = defaultCrop();
    layout();
  };
  const onReset = () => {
    crop = clampCrop(nameMode ? nameDefaultCrop() : defaultCrop());
    layout();
  };
  let onDone;
  let onCancel;

  window.addEventListener('resize', onResize);
  rotateBtn.addEventListener('click', onRotate);
  resetBtn.addEventListener('click', onReset);

  try {
    return await new Promise((resolve, reject) => {
      onDone = () => {
        try {
          resolve(exportCrop());
        } catch (err) {
          reject(err);
        }
      };
      onCancel = () => resolve(null);
      doneBtn.addEventListener('click', onDone);
      cancelBtn.addEventListener('click', onCancel);
    });
  } finally {
    window.removeEventListener('resize', onResize);
    rotateBtn.removeEventListener('click', onRotate);
    resetBtn.removeEventListener('click', onReset);
    doneBtn.removeEventListener('click', onDone);
    cancelBtn.removeEventListener('click', onCancel);
    modal.hidden = true;
    source = null;
    crop = null;
  }
}

// Used only when detection declines. A wide frame is probably already just the
// label, so keep all of it — trimming edges blindly could cut off the end of a
// Medicare number. A portrait frame gets a landscape box, the shape of a label,
// so shooting portrait needs no rotation.
function defaultCrop() {
  if (source.width >= source.height * 1.2) {
    return { x: 0, y: 0, w: source.width, h: source.height };
  }
  let w = source.width * DEFAULT_FILL;
  let h = w / DEFAULT_ASPECT;
  const maxH = source.height * DEFAULT_FILL;
  if (h > maxH) {
    h = maxH;
    w = Math.min(h * DEFAULT_ASPECT, source.width * DEFAULT_FILL);
  }
  return { x: (source.width - w) / 2, y: (source.height - h) / 2, w, h };
}

// Names sit top-left on every label seen so far, and the right-hand column is
// what pollutes the reading — so start over the left portion of the upper band
// and let the user nudge from there.
function nameDefaultCrop() {
  return {
    x: source.width * 0.01,
    y: source.height * 0.02,
    w: source.width * 0.58,
    h: source.height * 0.24,
  };
}

function clampCrop(c) {
  const w = Math.max(MIN_CROP, Math.min(c.w, source.width));
  const h = Math.max(MIN_CROP, Math.min(c.h, source.height));
  return {
    x: Math.max(0, Math.min(c.x, source.width - w)),
    y: Math.max(0, Math.min(c.y, source.height - h)),
    w,
    h,
  };
}

// Fit the image into the stage and paint it, then place the crop overlay.
function layout() {
  const bounds = stage.getBoundingClientRect();
  const scale = Math.min(bounds.width / source.width, bounds.height / source.height);
  const w = source.width * scale;
  const h = source.height * scale;
  view = { left: (bounds.width - w) / 2, top: (bounds.height - h) / 2, scale };

  canvas.style.left = `${view.left}px`;
  canvas.style.top = `${view.top}px`;
  canvas.style.width = `${w}px`;
  canvas.style.height = `${h}px`;
  canvas.width = source.width;
  canvas.height = source.height;
  canvas.getContext('2d').drawImage(source, 0, 0);

  paintCrop();
}

function paintCrop() {
  cropBox.style.left = `${view.left + crop.x * view.scale}px`;
  cropBox.style.top = `${view.top + crop.y * view.scale}px`;
  cropBox.style.width = `${crop.w * view.scale}px`;
  cropBox.style.height = `${crop.h * view.scale}px`;
}

// --- dragging -------------------------------------------------------------

// Listeners sit on the modal, not the stage: a fingertip aiming at a corner
// often lands just outside the image area, and those grabs must still count.
modal.addEventListener('pointerdown', (e) => {
  if (!source) return;
  if (e.target.closest('.editor-controls')) return; // let the buttons be buttons
  const bounds = stage.getBoundingClientRect();
  const px = e.clientX - bounds.left;
  const py = e.clientY - bounds.top;

  const x0 = view.left + crop.x * view.scale;
  const y0 = view.top + crop.y * view.scale;
  const x1 = x0 + crop.w * view.scale;
  const y1 = y0 + crop.h * view.scale;

  // Corners win over edges, and edges over moving: grabbing a corner is the
  // common intent, and on a small box the zones would otherwise overlap.
  const corners = [
    { left: true, top: true, cx: x0, cy: y0 },
    { right: true, top: true, cx: x1, cy: y0 },
    { left: true, bottom: true, cx: x0, cy: y1 },
    { right: true, bottom: true, cx: x1, cy: y1 },
  ];
  let picked = null;
  let bestDist = CORNER_GRAB;
  for (const c of corners) {
    const d = Math.hypot(px - c.cx, py - c.cy);
    if (d <= bestDist) {
      bestDist = d;
      picked = { left: !!c.left, right: !!c.right, top: !!c.top, bottom: !!c.bottom };
    }
  }

  if (!picked) {
    const withinY = py >= y0 - EDGE_GRAB && py <= y1 + EDGE_GRAB;
    const withinX = px >= x0 - EDGE_GRAB && px <= x1 + EDGE_GRAB;
    if (withinY && Math.abs(px - x0) <= EDGE_GRAB) picked = { left: true };
    else if (withinY && Math.abs(px - x1) <= EDGE_GRAB) picked = { right: true };
    else if (withinX && Math.abs(py - y0) <= EDGE_GRAB) picked = { top: true };
    else if (withinX && Math.abs(py - y1) <= EDGE_GRAB) picked = { bottom: true };
  }

  const insideBox = px >= x0 && px <= x1 && py >= y0 && py <= y1;
  if (!picked && !insideBox) return;

  drag = {
    mode: picked ? 'resize' : 'move',
    edges: picked || {},
    startX: px,
    startY: py,
    origin: { ...crop },
  };
  modal.setPointerCapture(e.pointerId);
  e.preventDefault();
});

modal.addEventListener('pointermove', (e) => {
  if (!drag) return;
  const bounds = stage.getBoundingClientRect();
  const dx = (e.clientX - bounds.left - drag.startX) / view.scale;
  const dy = (e.clientY - bounds.top - drag.startY) / view.scale;
  const o = drag.origin;

  if (drag.mode === 'move') {
    crop = clampCrop({ x: o.x + dx, y: o.y + dy, w: o.w, h: o.h });
  } else {
    let { x, y, w, h } = o;
    if (drag.edges.left) {
      const nx = Math.min(o.x + dx, o.x + o.w - MIN_CROP);
      x = Math.max(0, nx);
      w = o.x + o.w - x;
    }
    if (drag.edges.right) {
      w = Math.max(MIN_CROP, Math.min(o.w + dx, source.width - o.x));
    }
    if (drag.edges.top) {
      const ny = Math.min(o.y + dy, o.y + o.h - MIN_CROP);
      y = Math.max(0, ny);
      h = o.y + o.h - y;
    }
    if (drag.edges.bottom) {
      h = Math.max(MIN_CROP, Math.min(o.h + dy, source.height - o.y));
    }
    crop = clampCrop({ x, y, w, h });
  }
  paintCrop();
  e.preventDefault();
});

const endDrag = (e) => {
  if (!drag) return;
  drag = null;
  if (modal.hasPointerCapture(e.pointerId)) modal.releasePointerCapture(e.pointerId);
};
modal.addEventListener('pointerup', endDrag);
modal.addEventListener('pointercancel', endDrag);

// --- image helpers --------------------------------------------------------

function rotate90(src) {
  const out = document.createElement('canvas');
  out.width = src.height;
  out.height = src.width;
  const ctx = out.getContext('2d');
  ctx.translate(out.width / 2, out.height / 2);
  ctx.rotate(Math.PI / 2);
  ctx.drawImage(src, -src.width / 2, -src.height / 2);
  return out;
}

function exportCrop() {
  const out = document.createElement('canvas');
  out.width = Math.round(crop.w);
  out.height = Math.round(crop.h);
  out.getContext('2d').drawImage(
    source,
    Math.round(crop.x), Math.round(crop.y), out.width, out.height,
    0, 0, out.width, out.height,
  );
  // The name region is cut from an already-binarised sticker and goes straight
  // to OCR, so keep it lossless — JPEG ringing around two-tone strokes is
  // exactly the noise that costs characters.
  const type = nameMode ? 'image/png' : 'image/jpeg';
  return new Promise((resolve, reject) => {
    out.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('crop-failed'))),
      type,
      0.95,
    );
  });
}

async function toCanvas(blob) {
  const bitmap = await createBitmap(blob);
  const out = document.createElement('canvas');
  out.width = bitmap.width || bitmap.naturalWidth;
  out.height = bitmap.height || bitmap.naturalHeight;
  out.getContext('2d').drawImage(bitmap, 0, 0);
  if (bitmap.close) bitmap.close();
  return out;
}

function createBitmap(blob) {
  if (typeof createImageBitmap === 'function') return createImageBitmap(blob);
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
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
