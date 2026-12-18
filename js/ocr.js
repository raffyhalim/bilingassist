// Local OCR of patient stickers via tesseract.js. Nothing leaves the device:
// the worker, wasm core and language data are all served from ./vendor.

let workerPromise = null;

// The single-file build injects BILINGASSIST_TESSERACT with blob/data URLs for
// the worker, wasm core and language data; otherwise they load from ./vendor.
function tesseractPaths() {
  if (globalThis.BILINGASSIST_TESSERACT) return globalThis.BILINGASSIST_TESSERACT;
  const base = new URL('./vendor/tesseract/', document.baseURI).href;
  return {
    workerPath: base + 'worker.min.js',
    corePath: base,
    langPath: base.replace(/\/$/, ''),
  };
}

function getWorker() {
  if (!workerPromise) {
    workerPromise = Tesseract.createWorker('eng', 1, tesseractPaths());
  }
  return workerPromise;
}

export async function recognizeSticker(blob) {
  const worker = await getWorker();
  const { data } = await worker.recognize(blob);
  const lines = collectLines(data);
  const textLines = lines.map((l) => l.text).filter(Boolean);
  const candidates = nameCandidates(lines);
  return {
    text: data.text,
    lines: textLines,
    candidates,
    details: extractDetails(textLines, candidates),
  };
}

// tesseract gives each line a bounding box; its height stands in for font size.
function collectLines(data) {
  let raw = data.lines;
  if (!raw && data.blocks) {
    raw = [];
    for (const block of data.blocks) {
      for (const para of block.paragraphs || []) {
        for (const line of para.lines || []) raw.push(line);
      }
    }
  }
  return (raw || [])
    .map((l) => ({
      text: (l.text || '').replace(/\s+/g, ' ').trim(),
      height: l.bbox ? l.bbox.y1 - l.bbox.y0 : 0,
      top: l.bbox ? l.bbox.y0 : 0,
      bbox: l.bbox || null,
      confidence: l.confidence || 0,
    }))
    .filter((l) => l.text);
}

// Words that appear on stickers but are never part of the patient's name.
// The clinician, religion and admission fields earn their place here: on a real
// label those lines are the same size as the name and otherwise score like one.
const NOISE = /hospital|health|clinic|centre|center|ward|admission|admitted|medicare|m\/care|fund|member|memb\b|mship|address|street|road|avenue|suburb|episode|visit|account|doctor|consultant|surgeon|\bdr\b|\brel\b|\badm\b|\bph\b|gender|male|female|sex|dob|d\.o\.b|born|mrn|urn?\b|record|label|phone|tel\b|exp\b/i;

// Below this, the best line is not convincing enough to put in the name field.
// A wrong name filled in silently is worse than an empty one: on a two-column
// label the reading runs across both columns, so the "name" can come back as
// the clinician or the address, and that is not obvious at a glance.
const NAME_CONFIDENCE = 60;

// The patient name is almost always the largest text on a hospital label —
// printed big precisely so it can be read at a glance. That geometric signal
// beats any wording heuristic, so size leads and the text rules only tune it.
// The ranked list is returned, not just the winner, so the UI can offer the
// runners-up when the top pick is wrong.
function nameCandidates(lines) {
  if (!lines.length) return [];
  const heights = lines.map((l) => l.height).filter((h) => h > 0).sort((a, b) => a - b);
  const median = heights.length ? heights[Math.floor(heights.length / 2)] : 1;

  const scored = [];
  for (const line of lines) {
    const t = line.text;
    const alpha = (t.match(/[A-Za-z]/g) || []).length;
    const digits = (t.match(/\d/g) || []).length;
    if (alpha < 3) continue;
    // A line with more digits than letters is a date, a number or an address,
    // never a name — drop it so it can't clutter the alternatives either.
    if (digits > alpha) continue;
    // Barcodes are the trap here: they read as tall "text", which the height
    // score rewards, and they carry no digits or keywords to penalise. They do
    // come back with poor confidence, which is what separates them from a name
    // printed large and clear.
    if (line.confidence && line.confidence < 65) continue;

    let score = (line.height / (median || 1)) * 100;
    if (digits) score -= 80 + (digits / t.length) * 120;  // names carry no numbers
    if (NOISE.test(t)) score -= 110;
    const words = t.split(/\s+/).filter(Boolean);
    if (words.length > 6) score -= 40;
    if (words.length < 2) score -= 15;
    // "SURNAME, Given" is the standard label form.
    if (/^[A-Za-z''-]{2,},\s*[A-Za-z]/.test(t)) score += 60;
    if (line.confidence < 60) score -= 20;

    // bbox travels with the candidate so the name-box picker can open already
    // positioned over the most likely line.
    scored.push({ score, text: cleanName(t), raw: t, bbox: line.bbox });
  }
  // No score floor: the runners-up exist precisely for when the top pick is
  // wrong, so they have to survive even when they score badly.
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, 5);
}

function extractDetails(lines, candidates) {
  const details = { name: '', dob: '', age: '', ur: '', nameBox: null };

  for (const line of lines) {
    // UR / MRN number, e.g. "UR: 1234567" or "MRN 04821973"
    if (!details.ur) {
      const ur = line.match(/\b(?:UR|URN|MRN)\s*(?:NO\.?|#|:)?\s*([A-Z]?\d{4,10})\b/i);
      if (ur) details.ur = ur[1];
    }
    // Date of birth, e.g. "DOB: 03/07/1958"
    if (!details.dob) {
      const labelled = line.match(/\b(?:DOB|D\.O\.B\.?|BORN)\s*[:.]?\s*(\d{1,2}[\/\-.]\d{1,2}[\/\-.]\d{2,4})/i);
      if (labelled) details.dob = labelled[1];
    }
    // An explicitly labelled name beats the size heuristic.
    if (!details.name) {
      const labelled = line.match(/\b(?:NAME|SURNAME|PATIENT)\s*[:.]?\s+([A-Za-z' -]{2,}(?:,\s*[A-Za-z' -]{2,})?)/i);
      if (labelled && !NOISE.test(labelled[1])) details.name = cleanName(labelled[1]);
    }
  }

  if (!details.name && candidates.length && candidates[0].score >= NAME_CONFIDENCE) {
    details.name = candidates[0].text;
    // Only hand the picker a starting box when the same line was trusted
    // enough to fill the field. Seeding from a line we did not believe just
    // relocates the error — better to fall back to a neutral default.
    details.nameBox = candidates[0].bbox || null;
  }

  if (details.dob) {
    const age = ageFromDob(details.dob);
    if (age !== null) details.age = String(age);
  }
  return details;
}

// Read just the region the user drew a box around. Page segmentation is forced
// to "single block" because the crop is a couple of lines at most, and the
// default layout analysis tries to find columns that are not there.
export async function recognizeName(blob) {
  const worker = await getWorker();
  await worker.setParameters({ tessedit_pageseg_mode: '6' });
  try {
    const { data } = await worker.recognize(blob);
    return cleanName(data.text);
  } finally {
    await worker.setParameters({ tessedit_pageseg_mode: '3' });
  }
}

const TITLE = /\b(MR|MRS|MS|MISS|MSTR|MASTER|DR|PROF|REV)\b\.?/i;

// Field labels a slightly loose box picks up along with the name. None of them
// is a plausible surname, so dropping them is safe and saves the user deleting
// "Ur Adm" from the front of the field.
const FIELD_WORDS = new Set([
  'ur', 'urn', 'mrn', 'adm', 'dob', 'dor', 'sex', 'age', 'gender', 'ph', 'tel',
  'rel', 'fund', 'mship', 'medicare', 'mcare', 'exp', 'name', 'surname',
  'patient', 'no', 'memb', 'member', 'w', 'h', 'm',
]);

// Australian hospital labels print the name surname-first, with the title
// between the two parts — "OKONKWO / MR DANIEL" over two lines, or
// "BELLWETHER MS Marion" on one. Splitting on the title recovers both, and the
// comma form ("SMITH, John Andrew") is handled the same way.
function cleanName(raw) {
  let name = String(raw)
    .replace(/\s+/g, ' ')
    .replace(/[^A-Za-z'’\-, ]/g, ' ') // digits and punctuation are never a name
    .replace(/\s+/g, ' ')
    .trim();
  name = name
    .split(' ')
    .filter((w) => w && !FIELD_WORDS.has(w.replace(/[,'’-]/g, '').toLowerCase()))
    .join(' ');
  if (!name) return '';

  const comma = name.match(/^([A-Za-z'’\- ]+),\s*(.+)$/);
  if (comma) {
    name = `${comma[2].trim()} ${comma[1].trim()}`;
  } else {
    const title = name.match(TITLE);
    if (title) {
      const before = name.slice(0, title.index).trim();
      const after = name.slice(title.index + title[0].length).trim();
      name = (before && after) ? `${after} ${before}` : (before || after);
    }
  }

  return name
    .replace(/,/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .map((w) => (w === w.toUpperCase() || w === w.toLowerCase()
      ? w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()
      : w))
    .join(' ');
}

function ageFromDob(dob) {
  const m = dob.match(/(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})/);
  if (!m) return null;
  let [, d, mo, y] = m.map(Number);
  if (y < 100) y += y > (new Date().getFullYear() % 100) ? 1900 : 2000;
  const birth = new Date(y, mo - 1, d);
  if (Number.isNaN(birth.getTime())) return null;
  const now = new Date();
  let age = now.getFullYear() - birth.getFullYear();
  if (now.getMonth() < birth.getMonth()
    || (now.getMonth() === birth.getMonth() && now.getDate() < birth.getDate())) age -= 1;
  return age >= 0 && age <= 120 ? age : null;
}
