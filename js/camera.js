// Camera capture with a sticker-shaped guide rectangle.
//
// openCamera() resolves with { blob, crop } — the full frame as a JPEG, plus
// the guide rectangle in that frame's pixels — or null if the user cancels.
// Throws if getUserMedia is unavailable/denied so the caller can fall back to
// a file input.
//
// The whole frame is kept rather than cropped to the guide: the crop editor
// runs next, and pre-cropping here would throw away pixels the user may want
// back. The guide only seeds the editor's initial rectangle.

const MAX_OUTPUT_WIDTH = 2000;

const modal = document.getElementById('cameraModal');
const video = document.getElementById('cameraVideo');
const guide = document.getElementById('cameraGuide');
const captureBtn = document.getElementById('cameraCapture');
const cancelBtn = document.getElementById('cameraCancel');

let stream = null;

export async function openCamera() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    throw new Error('camera-unavailable');
  }
  stream = await navigator.mediaDevices.getUserMedia({
    video: {
      facingMode: { ideal: 'environment' },
      width: { ideal: 1920 },
      height: { ideal: 1080 },
    },
    audio: false,
  });
  video.srcObject = stream;
  modal.hidden = false;

  let onCapture;
  let onCancel;
  try {
    return await new Promise((resolve, reject) => {
      onCapture = () => {
        try {
          resolve(captureCrop());
        } catch (err) {
          reject(err);
        }
      };
      onCancel = () => resolve(null);
      captureBtn.addEventListener('click', onCapture);
      cancelBtn.addEventListener('click', onCancel);
    });
  } finally {
    captureBtn.removeEventListener('click', onCapture);
    cancelBtn.removeEventListener('click', onCancel);
    closeCamera();
  }
}

function closeCamera() {
  modal.hidden = true;
  video.srcObject = null;
  if (stream) {
    stream.getTracks().forEach((t) => t.stop());
    stream = null;
  }
}

// Grab the full frame, and map the on-screen guide rectangle back into its
// pixels. The video fills the viewport with object-fit: cover, so part of the
// frame is off-screen; that part is kept too.
function captureCrop() {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (!vw || !vh) throw new Error('camera-not-ready');

  const box = video.getBoundingClientRect();
  const g = guide.getBoundingClientRect();
  const cover = Math.max(box.width / vw, box.height / vh);
  const visibleX = (vw - box.width / cover) / 2;
  const visibleY = (vh - box.height / cover) / 2;

  const outW = Math.min(MAX_OUTPUT_WIDTH, vw);
  const scale = outW / vw;
  const outH = Math.round(vh * scale);

  const canvas = document.createElement('canvas');
  canvas.width = outW;
  canvas.height = outH;
  canvas.getContext('2d').drawImage(video, 0, 0, vw, vh, 0, 0, outW, outH);

  const crop = {
    x: (visibleX + (g.left - box.left) / cover) * scale,
    y: (visibleY + (g.top - box.top) / cover) * scale,
    w: (g.width / cover) * scale,
    h: (g.height / cover) * scale,
  };

  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve({ blob, crop }) : reject(new Error('capture-failed'))),
      'image/jpeg',
      0.95,
    );
  });
}

