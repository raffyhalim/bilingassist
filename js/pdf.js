// PDF export via jsPDF (bundled locally). A4 landscape, 8 patient cards
// per page (4 columns x 2 rows), each card: sticker image, times, ASA,
// MBS/RVG codes and notes.

const PAGE_W = 297;
const PAGE_H = 210;
const MARGIN = 7;
const GUTTER = 4;
const COLS = 4;
const ROWS = 2;
const CARD_W = (PAGE_W - 2 * MARGIN - (COLS - 1) * GUTTER) / COLS;
const CARD_H = (PAGE_H - 2 * MARGIN - (ROWS - 1) * GUTTER) / ROWS;
const PAD = 3;
// The sticker carries Medicare and health-fund numbers that staff read off the
// printed page, so it gets as much of the card as the text will spare.
const STICKER_MAX_H = 52;
const LINE = 3.6;

export async function buildPdf(patients) {
  const { jsPDF } = window.jspdf;
  const doc = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' });

  const images = await Promise.all(
    patients.map((p) => (p.sticker ? blobToImage(p.sticker).catch(() => null) : null)),
  );

  const perPage = COLS * ROWS;
  const pages = Math.ceil(patients.length / perPage) || 1;

  patients.forEach((patient, i) => {
    const page = Math.floor(i / perPage);
    if (page > 0 && i % perPage === 0) doc.addPage();
    const slot = i % perPage;
    const col = slot % COLS;
    const row = Math.floor(slot / COLS);
    const x = MARGIN + col * (CARD_W + GUTTER);
    const y = MARGIN + row * (CARD_H + GUTTER);
    drawCard(doc, patient, images[i], x, y);
  });

  const now = new Date();
  for (let p = 1; p <= pages; p += 1) {
    doc.setPage(p);
    doc.setFontSize(7);
    doc.setTextColor(130);
    doc.text(
      `Generated ${fmtDateTime(now)}  ·  page ${p}/${pages}`,
      PAGE_W - MARGIN,
      PAGE_H - 2.5,
      { align: 'right' },
    );
  }

  const stamp = `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-${pad2(now.getHours())}${pad2(now.getMinutes())}`;
  return {
    blob: doc.output('blob'),
    filename: `billing-export-${stamp}.pdf`,
  };
}

function drawCard(doc, patient, image, x, y) {
  doc.setDrawColor(180);
  doc.setLineWidth(0.25);
  doc.roundedRect(x, y, CARD_W, CARD_H, 1.5, 1.5);

  const innerW = CARD_W - 2 * PAD;
  let cy = y + PAD;

  if (image) {
    const scale = Math.min(innerW / image.w, STICKER_MAX_H / image.h);
    const w = image.w * scale;
    const h = image.h * scale;
    // Two-tone images deflate to almost nothing, so pay the extra ~40ms an
    // image for 'SLOW': a full page of 8 stickers lands at ~20KB instead of
    // ~4.5MB uncompressed, which is the difference between emailable and not.
    doc.addImage(image.dataUrl, 'PNG', x + PAD + (innerW - w) / 2, cy, w, h, undefined, 'SLOW');
    cy += h + 2;
  }

  doc.setTextColor(0);
  doc.setFontSize(9);
  doc.setFont('helvetica', 'bold');
  doc.text(truncate(doc, patient.name || '(no name)', innerW), x + PAD, cy + 3);
  cy += LINE + 1.4;

  doc.setFontSize(8);
  doc.setFont('helvetica', 'normal');
  const metaParts = [fmtDate(patient.date)];
  if (patient.ur) metaParts.push(`UR ${patient.ur}`);
  if (patient.age) metaParts.push(`${patient.age} yrs`);
  doc.text(truncate(doc, metaParts.join('  ·  '), innerW), x + PAD, cy + 2.6);
  cy += LINE;

  const timeParts = [];
  if (patient.startTime || patient.stopTime) {
    let t = `${patient.startTime || '?'} – ${patient.stopTime || '?'}`;
    const mins = durationMinutes(patient.startTime, patient.stopTime);
    if (mins !== null) t += `  (${mins} min)`;
    timeParts.push(t);
  }
  if (patient.asa) timeParts.push(`ASA ${patient.asa}${patient.emergency ? 'E' : ''}`);
  else if (patient.emergency) timeParts.push('EMERGENCY');
  if (timeParts.length) {
    doc.text(truncate(doc, timeParts.join('  ·  '), innerW), x + PAD, cy + 2.6);
    cy += LINE;
  }

  // Billing arrangement, in bold — it decides how the claim is raised, so it
  // should not be something staff have to hunt for in the notes.
  const flags = billingFlags(patient);
  if (flags.length) {
    doc.setFont('helvetica', 'bold');
    doc.text(truncate(doc, flags.join('  ·  '), innerW), x + PAD, cy + 2.6);
    doc.setFont('helvetica', 'normal');
    cy += LINE;
  }

  const items = (patient.items || []).filter((it) => it.code || it.units);
  if (items.length) {
    cy += 0.8;
    doc.setFont('helvetica', 'bold');
    doc.text('Codes:', x + PAD, cy + 2.6);
    doc.setFont('helvetica', 'normal');
    const bottom = y + CARD_H - PAD;
    const maxCodeLines = Math.max(0, Math.floor((bottom - cy - 2 * LINE) / LINE));
    const shown = items.slice(0, maxCodeLines);
    shown.forEach((it) => {
      const units = it.units ? `  —  ${it.units} units` : '';
      doc.text(truncate(doc, `${it.code || '?'}${units}`, innerW - 12), x + PAD + 12, cy + 2.6);
      cy += LINE;
    });
    if (items.length > shown.length) {
      doc.text(`+${items.length - shown.length} more`, x + PAD + 12, cy + 2.6);
      cy += LINE;
    }
  }

  if (patient.notes) {
    cy += 0.8;
    const bottom = y + CARD_H - PAD;
    const maxLines = Math.floor((bottom - cy - 2) / LINE);
    if (maxLines > 0) {
      doc.setFont('helvetica', 'italic');
      doc.setTextColor(70);
      let lines = doc.splitTextToSize(patient.notes, innerW);
      if (lines.length > maxLines) {
        lines = lines.slice(0, maxLines);
        lines[lines.length - 1] += ' …';
      }
      lines.forEach((line) => {
        doc.text(line, x + PAD, cy + 2.6);
        cy += LINE;
      });
      doc.setTextColor(0);
    }
  }
}

function blobToImage(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => resolve({ dataUrl: reader.result, w: img.naturalWidth, h: img.naturalHeight });
      img.onerror = () => reject(new Error('image-decode-failed'));
      img.src = reader.result;
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

function truncate(doc, text, maxWidth) {
  if (doc.getTextWidth(text) <= maxWidth) return text;
  let t = text;
  while (t.length > 1 && doc.getTextWidth(`${t}…`) > maxWidth) t = t.slice(0, -1);
  return `${t}…`;
}

// Shared by the PDF card and the patient list so the two never disagree.
export function billingFlags(patient) {
  const b = patient.billing || {};
  const out = [];
  if (b.ifc) out.push('As per IFC');
  if (b.fullFee) out.push('Full Fee');
  if (b.noGap) out.push('No Gap');
  return out;
}

export function durationMinutes(start, stop) {
  if (!start || !stop) return null;
  const [sh, sm] = start.split(':').map(Number);
  const [eh, em] = stop.split(':').map(Number);
  if ([sh, sm, eh, em].some(Number.isNaN)) return null;
  let mins = (eh * 60 + em) - (sh * 60 + sm);
  if (mins < 0) mins += 24 * 60; // crossed midnight
  return mins;
}

export function fmtDate(iso) {
  if (!iso) return '';
  const [y, m, d] = iso.split('-').map(Number);
  const date = new Date(y, m - 1, d);
  if (Number.isNaN(date.getTime())) return iso;
  const day = date.getDate();
  const suffix = [1, 21, 31].includes(day) ? 'st' : [2, 22].includes(day) ? 'nd' : [3, 23].includes(day) ? 'rd' : 'th';
  const month = date.toLocaleDateString('en-AU', { month: 'long' });
  return `${day}${suffix} ${month} ${date.getFullYear()}`;
}

// "28 Jul 2026", or "27 – 28 Jul 2026" across a span of dates.
export function fmtDateRange(dates) {
  if (!dates || !dates.length) return 'Export';
  const parse = (iso) => {
    const [y, m, d] = iso.split('-').map(Number);
    return new Date(y, m - 1, d);
  };
  const short = (d) => `${d.getDate()} ${d.toLocaleDateString('en-AU', { month: 'short' })} ${d.getFullYear()}`;
  const first = parse(dates[0]);
  const last = parse(dates[dates.length - 1]);
  if (dates.length === 1) return short(first);
  const sameMonth = first.getMonth() === last.getMonth() && first.getFullYear() === last.getFullYear();
  return sameMonth ? `${first.getDate()} – ${short(last)}` : `${short(first)} – ${short(last)}`;
}

function fmtDateTime(d) {
  return `${d.getDate()} ${d.toLocaleDateString('en-AU', { month: 'short' })} ${d.getFullYear()}, ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

const pad2 = (n) => String(n).padStart(2, '0');
