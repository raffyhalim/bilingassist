import * as db from './db.js';
import { openCamera } from './camera.js';
import { openEditor } from './editor.js';
import { processSticker } from './image.js';
import { recognizeSticker, recognizeName } from './ocr.js';
import {
  buildPdf, durationMinutes, fmtDate, fmtDateRange, billingFlags,
} from './pdf.js';
import {
  parseCatalogue, saveCatalogue, searchCodes, rememberUsage, catalogueSummary, exportCsv,
} from './codes.js';
import {
  loadSettings, saveSettings, billingSubject, downloadPdf,
  sendDetails, canShareFile, shareFile, openDraft, copyText,
} from './share.js';

const $ = (id) => document.getElementById(id);

// ---------- state ----------
let editingId = null;        // patient id being edited, or null when adding
let stickerBlob = null;      // current form's sticker image
let nameBoxHint = null;      // where OCR thinks the name line sits, in sticker px
const selected = new Set();  // patient ids ticked for export

// ---------- tabs ----------
const tabs = ['tab-add', 'tab-list', 'tab-exported'];
document.querySelectorAll('.nav-btn').forEach((btn) => {
  btn.addEventListener('click', () => showTab(btn.dataset.tab));
});

function showTab(tabId) {
  tabs.forEach((id) => { $(id).hidden = id !== tabId; });
  document.querySelectorAll('.nav-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === tabId);
  });
  if (tabId === 'tab-list') renderPatientList();
  if (tabId === 'tab-exported') renderExportList();
}

// ---------- toast ----------
let toastTimer = null;
function toast(msg, ms = 2600) {
  const el = $('toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, ms);
}

// ---------- sticker capture ----------
async function captureSticker() {
  let shot;
  try {
    shot = await openCamera();
  } catch {
    // No camera / permission denied — fall back to the native picker.
    $('stickerFile').click();
    return;
  }
  if (shot) acceptSticker(shot.blob, shot.crop);
}

$('stickerBox').addEventListener('click', captureSticker);
$('retakeBtn').addEventListener('click', captureSticker);

$('stickerFile').addEventListener('change', (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (file) acceptSticker(file);
});

// Crop/rotate first, then binarise to high-contrast B&W, then OCR. The preview
// is the processed image on purpose: what you see is exactly what the PDF will
// carry, so a bad capture is obvious immediately and can be retaken.
async function acceptSticker(raw, initialCrop) {
  const status = $('ocrStatus');
  let cropped;
  try {
    cropped = await openEditor(raw, { initialCrop });
  } catch {
    toast('Could not open that image');
    return;
  }
  if (!cropped) return; // backed out of the editor

  status.hidden = false;
  status.textContent = 'Processing sticker…';
  try {
    const processed = await processSticker(cropped);
    setSticker(processed);
    await ocrSticker(processed);
  } catch {
    status.textContent = 'Could not process that image — please try again.';
    setTimeout(() => { status.hidden = true; }, 6000);
  }
}

function setSticker(blob) {
  stickerBlob = blob;
  const img = $('stickerPreview');
  if (img.src) URL.revokeObjectURL(img.src);
  if (blob) {
    img.src = URL.createObjectURL(blob);
    img.hidden = false;
    $('stickerPlaceholder').hidden = true;
  } else {
    img.removeAttribute('src');
    img.hidden = true;
    $('stickerPlaceholder').hidden = false;
  }
  $('stickerBox').classList.toggle('has-image', Boolean(blob));
  $('retakeBtn').hidden = !blob;
  $('pickNameBtn').disabled = !blob;
}

// Draw a box around the name and read only that. On a two-column label this is
// the only thing that works: whole-sticker OCR reads straight across the
// columns, so the name comes back fused with the DOB or the clinician beside
// it, and on some labels the surname and given name are on separate lines.
$('pickNameBtn').addEventListener('click', async () => {
  if (!stickerBlob) return;
  const status = $('ocrStatus');
  let region;
  try {
    region = await openEditor(stickerBlob, { mode: 'name', initialCrop: nameBoxFromHint() });
  } catch {
    toast('Could not open the sticker');
    return;
  }
  if (!region) return;

  status.hidden = false;
  status.textContent = 'Reading name…';
  try {
    const name = await recognizeName(region);
    const words = name ? name.split(' ').filter(Boolean).length : 0;
    if (!name) {
      status.textContent = 'Nothing readable in that box — try again.';
    } else if (words > 5) {
      // The box caught other rows. Say so rather than dropping a paragraph into
      // the field: overwriting a good name with a wall of text is worse than
      // doing nothing, and the field is hard to inspect on a phone.
      status.textContent = 'That box caught too much — draw a tighter one around just the name.';
    } else {
      $('nameInput').value = name;
      status.textContent = 'Name read — check it before saving.';
    }
  } catch {
    status.textContent = 'Could not read that region.';
  }
  setTimeout(() => { status.hidden = true; }, 6000);
});

// Open the box over the line OCR liked best, padded enough that a second name
// line just above or below is one short drag away. The line's own box spans the
// full width because the reading runs across both columns, so the width is
// pulled back to the left portion where the name actually is.
function nameBoxFromHint() {
  if (!nameBoxHint) return undefined;
  const { x0, y0, x1, y1 } = nameBoxHint;
  const h = Math.max(1, y1 - y0);
  return {
    x: Math.max(0, x0 - h * 0.3),
    y: Math.max(0, y0 - h * 0.5),
    w: Math.max(h * 4, (x1 - x0) * 0.6),
    h: h * 2,
  };
}

$('clearNameBtn').addEventListener('click', () => {
  $('nameInput').value = '';
  $('nameInput').focus();
});

async function ocrSticker(blob) {
  const status = $('ocrStatus');
  status.hidden = false;
  status.textContent = 'Reading sticker…';
  try {
    const { details, candidates } = await recognizeSticker(blob);
    if (blob !== stickerBlob) return; // user replaced the image meanwhile
    nameBoxHint = details.nameBox || null;
    if (details.name && !$('nameInput').value) $('nameInput').value = details.name;
    if (details.ur && !$('urInput').value) $('urInput').value = details.ur;
    if (details.age && !$('ageInput').value) $('ageInput').value = details.age;
    showNameChoices(candidates);
    status.textContent = details.name
      ? 'Sticker read — check the name is right.'
      : 'Sticker captured — couldn’t read a name, please type it.';
  } catch {
    status.textContent = 'Sticker captured — OCR unavailable, please type the name.';
  }
  setTimeout(() => { status.hidden = true; }, 6000);
}

// Picking the name off a label is a guess, however good the heuristic, so show
// the other lines that were read and let one tap correct it. Cheaper than
// asking for a second crop around the name on every single capture.
function showNameChoices(candidates) {
  const box = $('nameChoices');
  box.innerHTML = '';
  const current = $('nameInput').value.trim().toLowerCase();
  const others = (candidates || []).filter((c) => c.text && c.text.toLowerCase() !== current);
  if (!others.length) {
    box.hidden = true;
    return;
  }
  // Collapsed by default: the alternatives are only wanted when the top pick
  // is wrong, and three rows of chips on every capture is a lot of form to
  // scroll past for a case that mostly does not arise.
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'name-toggle';
  toggle.textContent = 'Not the name? Show other lines';

  const chips = document.createElement('div');
  chips.className = 'name-chip-row';
  chips.hidden = true;

  toggle.addEventListener('click', () => {
    chips.hidden = !chips.hidden;
    toggle.textContent = chips.hidden
      ? 'Not the name? Show other lines'
      : 'Other lines read from the sticker:';
  });

  for (const c of others.slice(0, 4)) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'name-chip';
    chip.textContent = c.text.length > 28 ? `${c.text.slice(0, 27)}…` : c.text;
    chip.title = c.text;
    chip.addEventListener('click', () => {
      $('nameInput').value = c.text;
      showNameChoices(candidates);
    });
    chips.appendChild(chip);
  }

  box.append(toggle, chips);
  box.hidden = false;
}

// ---------- form fields ----------
// ---------- time defaults ----------
// A manual start edit pushes stop to start + 1 min, so the pair is never left
// half-filled. Auto-fill from the previous patient must NOT do that: there the
// stop time is genuinely unknown and should stay empty for the warning to show.
function cascadeStop() {
  const start = $('startInput').value;
  if (!start) return;
  const stop = $('stopInput').value;
  // Leave a real stop time alone — correcting a typo in start should not wipe
  // an end time already recorded. Only fill a blank or an impossible one.
  if (stop && minutesOf(stop) > minutesOf(start)) return;
  $('stopInput').value = addMinutes(start, 1);
}

const minutesOf = (hhmm) => {
  const [h, m] = hhmm.split(':').map(Number);
  return Number.isFinite(h) && Number.isFinite(m) ? h * 60 + m : NaN;
};

function addMinutes(hhmm, delta) {
  const total = (minutesOf(hhmm) + delta + 1440) % 1440;
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

const nowHHMM = () => {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

// Only a real interaction with the control fires 'change'; setting .value from
// code does not. So this covers the picker without catching auto-fill or the
// load of a saved patient.
$('startInput').addEventListener('change', cascadeStop);

document.querySelectorAll('.now-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    $(btn.dataset.target).value = nowHHMM();
    // Tapping Now is a manual selection, and setting .value fires no event.
    if (btn.dataset.target === 'startInput') cascadeStop();
  });
});

const SESSION_GAP_MINUTES = 4 * 60;

// When the app opens, carry on from the last patient rather than making the
// user retype the date and time. Within four hours of the last case we are
// still on the same list, so continue from where it finished; after that it is
// a new day's work and today/now is the better guess.
async function applyTimeDefaults() {
  $('dateInput').value = todayIso();
  const last = await lastPatient();

  // No history, or the last case finished long enough ago that this is a new
  // list rather than a continuation.
  const finished = last ? endMoment(last) : null;
  if (!last || !finished || Date.now() - finished > SESSION_GAP_MINUTES * 60000) {
    $('startInput').value = nowHHMM();
    return;
  }
  $('dateInput').value = last.date || todayIso();
  if (last.stopTime) $('startInput').value = addMinutes(last.stopTime, 1);
}

async function lastPatient() {
  const all = await db.getAllPatients();
  if (!all.length) return null;
  return all.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0)).pop();
}

// When the previous case actually ended, as a timestamp. Falls back through
// start time then the record's own creation time, so a patient saved without
// times still anchors the four-hour window somewhere sensible.
function endMoment(p) {
  const time = p.stopTime || p.startTime;
  if (p.date && time) {
    const [y, mo, d] = p.date.split('-').map(Number);
    const [h, mi] = time.split(':').map(Number);
    const t = new Date(y, mo - 1, d, h, mi).getTime();
    if (!Number.isNaN(t)) return t;
  }
  return p.updatedAt || p.createdAt || null;
}

function todayIso() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// ---------- MBS/RVG code rows ----------
function addCodeRow(code = '', units = '') {
  const row = document.createElement('div');
  row.className = 'code-row';
  row.innerHTML = `
    <span class="code-field">
      <input class="code-input" placeholder="MBS / RVG code" value="">
      <button type="button" class="code-search" aria-label="Search MBS codes">
        <svg viewBox="0 0 24 24" width="19" height="19"><path fill="currentColor" d="M15.5 14h-.79l-.28-.27A6.47 6.47 0 0 0 16 9.5 6.5 6.5 0 1 0 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0A4.5 4.5 0 1 1 14 9.5 4.5 4.5 0 0 1 9.5 14z"/></svg>
      </button>
    </span>
    <input class="unit-input" placeholder="Units" inputmode="decimal" value="">
    <button type="button" class="row-remove" aria-label="Remove row">
      <svg viewBox="0 0 24 24" width="22" height="22"><path fill="currentColor" d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm0 18a8 8 0 1 1 0-16 8 8 0 0 1 0 16zm3.6-12.9L12 10.6 8.4 7.1 7 8.5l3.6 3.5L7 15.5l1.4 1.4 3.6-3.5 3.6 3.5 1.4-1.4-3.6-3.5 3.6-3.5-1.4-1.4z"/></svg>
    </button>`;
  row.querySelector('.code-input').value = code;
  row.querySelector('.unit-input').value = units;
  row.querySelector('.code-search').addEventListener('click', () => pickCode(row));
  row.querySelector('.row-remove').addEventListener('click', () => {
    row.remove();
    if (!$('codeRows').children.length) addCodeRow();
  });
  $('codeRows').appendChild(row);
  return row;
}

$('addRowBtn').addEventListener('click', () => {
  addCodeRow().querySelector('.code-input').focus();
});

// ---------- MBS code picker ----------
let pickerRow = null;
let searchSeq = 0;

async function pickCode(row) {
  pickerRow = row;
  showCodesView('search');
  $('codesModal').hidden = false;
  const query = $('codesQuery');
  query.value = row.querySelector('.code-input').value.trim();
  await runCodeSearch();
  query.focus();
  query.select();
}

function closeCodes() {
  $('codesModal').hidden = true;
  pickerRow = null;
}

function showCodesView(view) {
  $('codesSearchView').hidden = view !== 'search';
  $('codesManageView').hidden = view !== 'manage';
  $('codesTitle').textContent = view === 'manage' ? 'Code list' : 'MBS codes';
  $('codesManageBtn').textContent = view === 'manage' ? 'Search' : 'Manage';
  if (view === 'manage') refreshCodesSummary();
}

$('codesClose').addEventListener('click', closeCodes);
$('codesManageBtn').addEventListener('click', () => {
  showCodesView($('codesManageView').hidden ? 'manage' : 'search');
});
$('codesQuery').addEventListener('input', () => runCodeSearch());

async function runCodeSearch() {
  const seq = (searchSeq += 1);
  const q = $('codesQuery').value;
  const results = await searchCodes(q);
  if (seq !== searchSeq) return; // a later keystroke already won

  const list = $('codesResults');
  list.innerHTML = '';
  for (const item of results) {
    const el = document.createElement('button');
    el.type = 'button';
    el.className = 'code-result';
    const units = item.units ? `<span class="code-units">${item.units} units</span>` : '';
    el.innerHTML = `<span class="code-num">${item.code}</span>${units}<span class="code-desc"></span>`;
    el.querySelector('.code-desc').textContent = item.description || '';
    el.addEventListener('click', () => applyCode(item.code, item.units));
    list.appendChild(el);
  }

  const empty = $('codesEmpty');
  const typed = q.trim();
  if (results.length) {
    empty.hidden = true;
  } else {
    empty.hidden = false;
    empty.innerHTML = '';
    const msg = document.createElement('span');
    msg.textContent = typed
      ? 'No match in your code list. '
      : 'Your code list is empty. Import the MBS file from Manage, or just save patients — codes you use are remembered automatically. ';
    empty.appendChild(msg);
    if (typed) {
      const use = document.createElement('button');
      use.type = 'button';
      use.className = 'text-btn';
      use.textContent = `Use "${typed}" anyway`;
      use.addEventListener('click', () => applyCode(typed, ''));
      empty.appendChild(use);
    }
  }
}

function applyCode(code, units) {
  if (pickerRow) {
    pickerRow.querySelector('.code-input').value = code;
    const unitInput = pickerRow.querySelector('.unit-input');
    // Only fill units if we have a value and the user hasn't typed one, so a
    // case-specific figure is never silently overwritten.
    if (units && !unitInput.value.trim()) unitInput.value = units;
  }
  closeCodes();
}

async function refreshCodesSummary() {
  const s = await catalogueSummary();
  const when = s.importedAt
    ? new Date(s.importedAt).toLocaleDateString('en-AU', { day: 'numeric', month: 'short', year: 'numeric' })
    : null;
  const parts = [];
  if (s.byKind.anaesthesia) parts.push(`${s.byKind.anaesthesia} anaesthesia`);
  if (s.byKind.consult) parts.push(`${s.byKind.consult} consultation`);
  if (s.byKind.custom) parts.push(`${s.byKind.custom} custom`);
  if (s.byKind.used) parts.push(`${s.byKind.used} from use`);
  if (s.byKind.other) parts.push(`${s.byKind.other} other`);
  $('codesSummary').textContent = s.total
    ? `${s.total} codes — ${parts.join(', ')}${when ? ` · imported ${when}` : ''}`
    : 'No codes yet.';
}

let pendingImport = null;

$('codesFile').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  $('codesPreview').hidden = false;
  $('codesPreview').textContent = `Reading ${file.name}…`;
  try {
    previewImport(await file.text(), file.name);
  } catch {
    $('codesPreview').textContent = 'Could not read that file.';
  }
});

$('codesParse').addEventListener('click', () => {
  const text = $('codesPaste').value.trim();
  if (!text) {
    toast('Paste some rows first');
    return;
  }
  previewImport(text, 'pasted rows');
});

// Always preview before committing. A silent import that mapped the columns
// wrongly would put bad unit values behind a search box, which is exactly the
// sort of error that ends up on a claim.
function previewImport(text, source) {
  const box = $('codesPreview');
  box.hidden = false;
  let parsed;
  try {
    parsed = parseCatalogue(text, { importAll: $('codesAll').checked });
  } catch {
    box.textContent = 'Could not parse that file.';
    return;
  }
  if (!parsed.items.length) {
    box.textContent = `Found no consultation or anaesthesia items in ${source}`
      + `${parsed.total ? ` (${parsed.total} items read, none matched)` : ''}.`;
    pendingImport = null;
    return;
  }
  pendingImport = { items: parsed.items, source };

  box.innerHTML = '';
  const parts = [];
  if (parsed.counts.anaesthesia) parts.push(`${parsed.counts.anaesthesia} anaesthesia`);
  if (parsed.counts.consult) parts.push(`${parsed.counts.consult} consultation`);
  if (parsed.counts.custom) parts.push(`${parsed.counts.custom} from your list`);
  if (parsed.counts.other) parts.push(`${parsed.counts.other} other`);
  const summary = document.createElement('p');
  summary.className = 'preview-summary';
  summary.textContent = `${parsed.items.length} items to import from ${source}: `
    + `${parts.join(', ')} · ${parsed.counts.withUnits} with unit values`
    + (parsed.counts.skipped ? ` · ${parsed.counts.skipped} other items skipped` : '');
  box.appendChild(summary);

  if (!parsed.counts.withUnits) {
    const note = document.createElement('p');
    note.className = 'preview-warn';
    note.textContent = 'This file carries no unit values, so units stay blank. '
      + 'Enter them as you bill and they will be remembered per code.';
    box.appendChild(note);
  }

  const sample = document.createElement('div');
  sample.className = 'preview-rows';
  for (const item of parsed.items.slice(0, 5)) {
    const row = document.createElement('div');
    row.textContent = `${item.code}  ${item.units ? `${item.units}u  ` : ''}${(item.description || '').slice(0, 60)}`;
    sample.appendChild(row);
  }
  box.appendChild(sample);

  const confirmBtn = document.createElement('button');
  confirmBtn.type = 'button';
  confirmBtn.className = 'filled-btn';
  confirmBtn.textContent = `Import ${parsed.items.length} codes`;
  confirmBtn.addEventListener('click', async () => {
    confirmBtn.disabled = true;
    confirmBtn.textContent = 'Importing…';
    try {
      const n = await saveCatalogue(pendingImport.items, pendingImport.source);
      pendingImport = null;
      box.hidden = true;
      $('codesPaste').value = '';
      await refreshCodesSummary();
      toast(`Imported ${n} codes`);
    } catch {
      confirmBtn.disabled = false;
      confirmBtn.textContent = 'Import failed — try again';
    }
  });
  box.appendChild(confirmBtn);
}

$('codesExport').addEventListener('click', async () => {
  const csv = await exportCsv();
  const blob = new Blob([csv], { type: 'text/csv' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'mbs-codes.csv';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
});

$('codesClear').addEventListener('click', async () => {
  if (!confirm('Clear the whole code list? Patients already saved are not affected.')) return;
  await db.clearCodes();
  await refreshCodesSummary();
  toast('Code list cleared');
});

function readCodeRows() {
  return [...$('codeRows').querySelectorAll('.code-row')]
    .map((row) => ({
      code: row.querySelector('.code-input').value.trim(),
      units: row.querySelector('.unit-input').value.trim(),
    }))
    .filter((it) => it.code || it.units);
}

// ---------- save / edit / delete ----------
$('patientForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = $('nameInput').value.trim();
  if (!name && !stickerBlob) {
    toast('Capture a sticker or enter a name first');
    return;
  }

  const existing = editingId ? await db.getPatient(editingId) : null;
  const patient = {
    id: editingId || crypto.randomUUID(),
    name,
    ur: $('urInput').value.trim(),
    date: $('dateInput').value || todayIso(),
    startTime: $('startInput').value,
    stopTime: $('stopInput').value,
    asa: $('asaInput').value,
    emergency: $('emergencyInput').checked,
    age: $('ageInput').value,
    items: readCodeRows(),
    billing: {
      ifc: $('flagIfc').checked,
      fullFee: $('flagFullFee').checked,
      noGap: $('flagNoGap').checked,
    },
    notes: $('notesInput').value.trim(),
    sticker: stickerBlob,
    createdAt: existing ? existing.createdAt : Date.now(),
    updatedAt: Date.now(),
    exportedAt: existing ? existing.exportedAt : null,
  };

  await db.putPatient(patient);
  db.requestPersistence();
  // Codes billed here become searchable next time, with the units used, so the
  // list is useful even before any import.
  rememberUsage(patient.items).catch(() => {});

  const wasEditing = Boolean(editingId);
  resetForm();
  if (!wasEditing) applyTimeDefaults().catch(() => {});
  toast(wasEditing ? 'Patient updated' : 'Patient saved');
  if (wasEditing) showTab('tab-list');
});

$('editCancelBtn').addEventListener('click', () => {
  resetForm();
  showTab('tab-list');
});

$('deleteBtn').addEventListener('click', async () => {
  if (!editingId) return;
  if (!confirm('Delete this patient? This cannot be undone.')) return;
  await db.deletePatient(editingId);
  selected.delete(editingId);
  resetForm();
  toast('Patient deleted');
  showTab('tab-list');
});

function resetForm() {
  editingId = null;
  $('editBanner').hidden = true;
  $('deleteBtn').hidden = true;
  $('saveBtn').textContent = 'Save patient';
  $('patientForm').reset();
  $('dateInput').value = todayIso();
  $('codeRows').innerHTML = '';
  addCodeRow();
  setSticker(null);
  $('ocrStatus').hidden = true;
  $('nameChoices').hidden = true;
  $('nameChoices').innerHTML = '';
  $('pickNameBtn').disabled = true;
  nameBoxHint = null;
}

async function editPatient(id) {
  const p = await db.getPatient(id);
  if (!p) return;
  resetForm();
  editingId = id;
  $('editBanner').hidden = false;
  $('editBannerText').textContent = `Editing ${p.name || 'patient'}`;
  $('deleteBtn').hidden = false;
  $('saveBtn').textContent = 'Save changes';
  $('nameInput').value = p.name || '';
  $('urInput').value = p.ur || '';
  $('dateInput').value = p.date || todayIso();
  $('startInput').value = p.startTime || '';
  $('stopInput').value = p.stopTime || '';
  $('asaInput').value = p.asa || '';
  $('emergencyInput').checked = Boolean(p.emergency);
  $('ageInput').value = p.age || '';
  $('notesInput').value = p.notes || '';
  const flags = p.billing || {};
  $('flagIfc').checked = Boolean(flags.ifc);
  $('flagFullFee').checked = Boolean(flags.fullFee);
  $('flagNoGap').checked = Boolean(flags.noGap);
  $('codeRows').innerHTML = '';
  (p.items && p.items.length ? p.items : [{ code: '', units: '' }])
    .forEach((it) => addCodeRow(it.code, it.units));
  if (p.sticker) setSticker(p.sticker);
  showTab('tab-add');
}

// ---------- patient list ----------
async function renderPatientList() {
  const patients = await db.getAllPatients();
  const container = $('patientGroups');
  container.innerHTML = '';
  $('listEmpty').hidden = patients.length > 0;

  // prune selections for deleted patients
  const ids = new Set(patients.map((p) => p.id));
  [...selected].forEach((id) => { if (!ids.has(id)) selected.delete(id); });

  const byDate = new Map();
  patients
    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : a.createdAt - b.createdAt))
    .forEach((p) => {
      if (!byDate.has(p.date)) byDate.set(p.date, []);
      byDate.get(p.date).push(p);
    });

  for (const [date, group] of byDate) {
    const groupEl = document.createElement('div');
    groupEl.className = 'date-group';

    const header = document.createElement('div');
    header.className = 'date-header';
    const h2 = document.createElement('h2');
    h2.textContent = fmtDate(date);
    const rowChecks = [];
    const selectAll = document.createElement('input');
    selectAll.type = 'checkbox';
    selectAll.title = 'Select all for this day';
    selectAll.checked = group.every((p) => selected.has(p.id));
    selectAll.addEventListener('change', () => {
      group.forEach((p, i) => {
        if (selectAll.checked) selected.add(p.id); else selected.delete(p.id);
        rowChecks[i].checked = selectAll.checked;
      });
      updateExportBtn();
    });
    header.append(h2, selectAll);
    groupEl.appendChild(header);

    group.forEach((p) => {
      const row = document.createElement('div');
      row.className = 'patient-row';
      // Times drive the billable units, so a record missing one is the single
      // most costly thing to export unnoticed. Flag it in the list.
      const missing = missingTimes(p);
      if (missing) row.classList.add('needs-time');

      const main = document.createElement('div');
      main.className = 'patient-main';
      const nameEl = document.createElement('div');
      nameEl.className = 'patient-name';
      nameEl.textContent = p.name || '(no name)';
      const sub = document.createElement('div');
      sub.className = 'patient-sub';
      sub.textContent = patientSummary(p);
      main.append(nameEl, sub);
      if (missing) {
        const warn = document.createElement('div');
        warn.className = 'patient-warn';
        warn.textContent = missing;
        main.appendChild(warn);
      }

      const check = document.createElement('input');
      check.type = 'checkbox';
      check.checked = selected.has(p.id);
      check.addEventListener('click', (e) => e.stopPropagation());
      check.addEventListener('change', () => {
        if (check.checked) selected.add(p.id); else selected.delete(p.id);
        selectAll.checked = group.every((q) => selected.has(q.id));
        updateExportBtn();
      });
      rowChecks.push(check);

      row.appendChild(main);
      if (p.exportedAt) {
        const chip = document.createElement('span');
        chip.className = 'exported-chip';
        chip.textContent = 'exported';
        row.appendChild(chip);
      }
      row.appendChild(check);
      row.addEventListener('click', () => editPatient(p.id));
      groupEl.appendChild(row);
    });

    container.appendChild(groupEl);
  }
  updateExportBtn();
}

// Returns a short label when either time is absent, or '' when both are set.
function missingTimes(p) {
  const start = Boolean(p.startTime);
  const stop = Boolean(p.stopTime);
  if (start && stop) return '';
  if (!start && !stop) return 'No start or stop time';
  return start ? 'No stop time' : 'No start time';
}

function patientSummary(p) {
  const parts = [];
  if (p.startTime || p.stopTime) {
    let t = `${p.startTime || '?'}–${p.stopTime || '?'}`;
    const mins = durationMinutes(p.startTime, p.stopTime);
    if (mins !== null) t += ` (${mins}m)`;
    parts.push(t);
  }
  if (p.asa) parts.push(`ASA ${p.asa}${p.emergency ? 'E' : ''}`);
  else if (p.emergency) parts.push('E');
  const n = (p.items || []).filter((it) => it.code).length;
  if (n) parts.push(`${n} code${n === 1 ? '' : 's'}`);
  parts.push(...billingFlags(p));
  if (p.notes) parts.push('notes');
  return parts.join(' · ') || 'No details yet';
}

function updateExportBtn() {
  const btn = $('exportBtn');
  btn.disabled = selected.size === 0;
  btn.textContent = selected.size ? `Export (${selected.size})` : 'Export';
  const del = $('deleteSelectedBtn');
  del.hidden = selected.size === 0;
  del.textContent = selected.size ? `Delete (${selected.size})` : 'Delete';
}

// ---------- delete selected ----------
$('deleteSelectedBtn').addEventListener('click', async () => {
  if (!selected.size) return;
  const ids = [...selected];
  const all = await db.getAllPatients();
  const chosen = all.filter((p) => selected.has(p.id));
  const unexported = chosen.filter((p) => !p.exportedAt).length;

  // Deleting something never sent to billing is the mistake worth guarding
  // against, so say so rather than showing a generic count.
  const warning = unexported
    ? `\n\n${unexported} of them ${unexported === 1 ? 'has' : 'have'} never been exported.`
    : '';
  const msg = `Delete ${ids.length} patient${ids.length === 1 ? '' : 's'}?`
    + `${warning}\n\nThis cannot be undone. Exported PDFs are kept.`;
  if (!confirm(msg)) return;

  await Promise.all(ids.map((id) => db.deletePatient(id)));
  selected.clear();
  await renderPatientList();
  toast(`Deleted ${ids.length} patient${ids.length === 1 ? '' : 's'}`);
});

// ---------- export ----------
$('exportBtn').addEventListener('click', async () => {
  if (!selected.size) return;
  const btn = $('exportBtn');
  btn.disabled = true;
  btn.textContent = 'Building PDF…';
  try {
    const all = await db.getAllPatients();
    const chosen = all
      .filter((p) => selected.has(p.id))
      .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : (a.startTime || '').localeCompare(b.startTime || '')));

    const { blob, filename } = await buildPdf(chosen);

    const exp = {
      id: crypto.randomUUID(),
      createdAt: Date.now(),
      filename,
      count: chosen.length,
      dates: [...new Set(chosen.map((p) => p.date))].sort(),
      pdf: blob,
    };
    await db.putExport(exp);

    const now = Date.now();
    await Promise.all(chosen.map((p) => db.putPatient({ ...p, exportedAt: now })));

    selected.clear();
    renderPatientList();
    showTab('tab-exported');
    await openSendPanel(exp);
  } catch (err) {
    console.error(err);
    toast('Export failed — please try again');
  } finally {
    updateExportBtn();
  }
});

// ---------- exported tab ----------
async function renderExportList() {
  const exports = (await db.getAllExports()).sort((a, b) => b.createdAt - a.createdAt);
  const container = $('exportList');
  container.innerHTML = '';
  $('exportEmpty').hidden = exports.length > 0;

  exports.forEach((exp) => {
    const item = document.createElement('div');
    item.className = 'export-item';

    const avatar = document.createElement('div');
    avatar.className = 'export-avatar';
    avatar.textContent = String(exp.count);

    const main = document.createElement('div');
    main.className = 'export-main';
    const title = document.createElement('div');
    title.className = 'export-title';
    title.textContent = fmtDateRange(exp.dates);
    const sub = document.createElement('div');
    sub.className = 'export-sub';
    const d = new Date(exp.createdAt);
    const when = d.toLocaleString('en-AU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    sub.textContent = `${exp.count} patient${exp.count === 1 ? '' : 's'} · ${when}`;
    main.append(title, sub);
    main.addEventListener('click', () => {
      const url = URL.createObjectURL(exp.pdf);
      window.open(url, '_blank');
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    });

    const actions = document.createElement('div');
    actions.className = 'export-actions';
    actions.append(
      iconBtn('M20 4H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2zm0 4-8 5-8-5V6l8 5 8-5v2z', 'Email', () => openSendPanel(exp)),
      iconBtn('M12 16l-5-5 1.4-1.4 2.6 2.6V4h2v8.2l2.6-2.6L17 11l-5 5zm-7 4v-2h14v2H5z', 'Download', () => downloadPdf(exp)),
      iconBtn('M6 7h12l-1 14H7L6 7zm3-3h6l1 2H8l1-2zM4 5h16v2H4V5z', 'Delete', async () => {
        if (!confirm('Delete this exported PDF?')) return;
        await db.deleteExport(exp.id);
        renderExportList();
      }, true),
    );

    item.append(avatar, main, actions);
    container.appendChild(item);
  });
}

function iconBtn(path, label, onClick, danger = false) {
  const btn = document.createElement('button');
  btn.className = `icon-btn${danger ? ' danger' : ''}`;
  btn.type = 'button';
  btn.title = label;
  btn.setAttribute('aria-label', label);
  btn.innerHTML = `<svg viewBox="0 0 24 24" width="20" height="20"><path fill="currentColor" d="${path}"/></svg>`;
  btn.addEventListener('click', onClick);
  return btn;
}

// ---------- send panel ----------
// No web API can both attach a file and set the recipient: the share sheet
// carries the file but not the address, mailto: carries the address but not the
// file. So rather than guess, show both routes with everything copyable.
let sendingExport = null;

async function openSendPanel(exp) {
  sendingExport = exp;
  const d = await sendDetails(exp);
  $('sendTo').textContent = d.to;
  $('sendSubject').textContent = d.subject;
  $('sendBody').textContent = d.body;

  const shareable = canShareFile(exp);
  $('sendShare').hidden = !shareable;
  $('sendNote').textContent = shareable
    ? 'Your mail app supplies the To field itself — tap Copy next to the address and paste it in.'
    : 'This browser can’t attach a file to an email for you. Download the PDF, open the draft, and attach it.';
  $('sendModal').hidden = false;
}

$('sendClose').addEventListener('click', () => {
  $('sendModal').hidden = true;
  sendingExport = null;
});

$('sendShare').addEventListener('click', async () => {
  if (!sendingExport) return;
  const d = await sendDetails(sendingExport);
  // Copy first, without awaiting: the click's activation has to survive to
  // reach share(), and awaiting the clipboard can spend it.
  copyText(d.to);
  const result = await shareFile(sendingExport, d);
  if (result === 'shared') {
    $('sendModal').hidden = true;
    toast(`Address copied — paste ${d.to} into To`, 5000);
  }
});

$('sendDraft').addEventListener('click', async () => {
  if (!sendingExport) return;
  openDraft(await sendDetails(sendingExport));
});

$('sendDownload').addEventListener('click', () => {
  if (sendingExport) downloadPdf(sendingExport);
});

document.querySelectorAll('.copy-btn').forEach((btn) => {
  btn.addEventListener('click', async () => {
    const ok = await copyText($(btn.dataset.copy).textContent);
    btn.textContent = ok ? 'Copied' : 'Select it';
    setTimeout(() => { btn.textContent = 'Copy'; }, 1800);
  });
});

// ---------- email settings ----------
async function loadEmailSettings() {
  const s = await loadSettings();
  $('emailTo').value = s.emailTo;
  $('emailSuffix').value = s.subjectSuffix;
  $('emailBody').value = s.emailBody;
  updateSubjectPreview();
}

// Show the subject against real dates where we have them, so the format is
// concrete rather than a promise.
async function updateSubjectPreview() {
  const exports = await db.getAllExports();
  const latest = exports.sort((a, b) => b.createdAt - a.createdAt)[0];
  const dates = latest ? latest.dates : ['2026-09-09', '2026-09-12'];
  $('subjectPreview').textContent = billingSubject(dates, $('emailSuffix').value.trim());
}

$('emailSuffix').addEventListener('input', () => updateSubjectPreview());

$('emailSave').addEventListener('click', async () => {
  await saveSettings({
    emailTo: $('emailTo').value.trim(),
    subjectSuffix: $('emailSuffix').value.trim(),
    emailBody: $('emailBody').value,
  });
  toast('Email settings saved');
});

// ---------- init ----------
resetForm();
applyTimeDefaults().catch(() => {});
loadEmailSettings().catch(() => {});
// The single-file build has nothing to precache and file:// cannot host a
// service worker, so only register when running as the hosted multi-file app.
if ('serviceWorker' in navigator && !globalThis.BILINGASSIST_SINGLE_FILE
  && location.protocol !== 'file:') {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  });
}
