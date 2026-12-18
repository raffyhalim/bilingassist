// Searchable MBS code catalogue.
//
// The catalogue is imported from the official MBS XML (or a CSV of your own)
// and kept on-device like everything else. Nothing is bundled with the app:
// the MBS is reissued at least annually, so a baked-in snapshot would quietly
// go stale and start producing wrong claims.
//
// Download the XML from:
//   https://www.mbsonline.gov.au/internet/mbsonline/publishing.nsf/Content/downloads

import * as db from './db.js';

// Only consultations and anaesthesia are kept from the full schedule, which
// otherwise runs to tens of thousands of items that would bury the search.
//
// The filter reads the file's own Category and Group rather than guessing from
// item numbers, because the numbering is not something to be confident about
// from memory — dropping a code the user bills is a silent, annoying failure.
// The numeric band below is only a backstop for the RVG range, "Import all
// items" turns the filter off entirely, and a list the user supplies by hand
// is never filtered at all.
const RVG_ITEM_MIN = 20100;
const RVG_ITEM_MAX = 25999;

export function classify(item) {
  const group = (item.group || '').toUpperCase();
  const num = Number.parseInt(item.code, 10);
  // T7 nerve blocks, T10 relative value guide for anaesthesia.
  if (/^T(7|10)$/.test(group)) return 'anaesthesia';
  if (Number.isFinite(num) && num >= RVG_ITEM_MIN && num <= RVG_ITEM_MAX) return 'anaesthesia';
  if (/anaesthe/i.test(item.groupName || '')) return 'anaesthesia';
  if (item.category === '1' || /^A\d+$/.test(group)) return 'consult';
  return null;
}

// --- parsing --------------------------------------------------------------

export function parseCatalogue(text, { importAll = false } = {}) {
  const isXml = text.trimStart().startsWith('<');
  const items = isXml ? parseMbsXml(text) : parseDelimited(text);

  const kept = [];
  const counts = {
    anaesthesia: 0, consult: 0, custom: 0, other: 0, skipped: 0, withUnits: 0,
  };
  for (const item of items) {
    if (!item.code) continue;
    let kind = classify(item);
    if (!isXml) {
      // A list the user assembled themselves is taken as given — they already
      // chose what belongs in it.
      kind = kind || 'custom';
    } else if (!kind) {
      if (!importAll) {
        counts.skipped += 1;
        continue;
      }
      kind = 'other';
    }
    counts[kind] += 1;
    if (item.units !== '' && item.units != null) counts.withUnits += 1;
    kept.push({ ...item, kind });
  }
  return { items: kept, counts, total: items.length, isXml };
}

// The MBS release is a flat <MBS><Data>…</Data></MBS>. It is parsed by regex
// rather than DOMParser on purpose: the file runs to ~8MB, and building a DOM
// that size on a phone is far heavier than one linear scan.
const DATA_RE = /<Data\b[^>]*>([\s\S]*?)<\/Data>/gi;
const PAIR_RE = /<([A-Za-z0-9_]+)>([\s\S]*?)<\/\1>/g;

function parseMbsXml(text) {
  const items = [];
  let block;
  DATA_RE.lastIndex = 0;
  while ((block = DATA_RE.exec(text))) {
    const fields = {};
    PAIR_RE.lastIndex = 0;
    let pair;
    while ((pair = PAIR_RE.exec(block[1]))) {
      fields[pair[1].toLowerCase()] = decodeXml(pair[2]).trim();
    }
    if (!fields.itemnum) continue;
    items.push({
      code: fields.itemnum,
      description: collapse(fields.description || ''),
      category: fields.category || '',
      group: fields.group || '',
      groupName: fields.groupname || fields.subheading || '',
      fee: fields.schedulefee || '',
      // The XML has no dedicated units column in every release, so take one
      // only if it is genuinely there. Never infer it — a wrong unit value is
      // a wrong claim.
      units: pickUnits(fields),
    });
  }
  return items;
}

function pickUnits(fields) {
  for (const key of Object.keys(fields)) {
    if (/unit/i.test(key) && /^\d+(\.\d+)?$/.test(fields[key])) return fields[key];
  }
  return '';
}

// CSV/TSV, for a list of your own — e.g. pasted straight out of a spreadsheet.
function parseDelimited(text) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  if (!lines.length) return [];
  const delim = countOf(lines[0], '\t') >= countOf(lines[0], ',') ? '\t' : ',';

  let header = null;
  const first = splitRow(lines[0], delim).map((c) => c.trim().toLowerCase());
  if (first.some((c) => /item|code|num/.test(c)) && !/^\d+$/.test(first[0])) {
    header = first;
    lines.shift();
  }

  const idx = header
    ? {
      code: header.findIndex((c) => /item|code|num/.test(c)),
      units: header.findIndex((c) => /unit|rvg|value/.test(c)),
      description: header.findIndex((c) => /desc|name|text/.test(c)),
    }
    : { code: 0, units: 1, description: 2 };

  return lines.map((line) => {
    const cells = splitRow(line, delim);
    const at = (i) => (i >= 0 && i < cells.length ? cells[i].trim() : '');
    const units = at(idx.units);
    return {
      code: at(idx.code).replace(/[^0-9A-Za-z]/g, ''),
      units: /^\d+(\.\d+)?$/.test(units) ? units : '',
      description: collapse(at(idx.description)),
      category: '',
      group: '',
      groupName: '',
      fee: '',
    };
  });
}

function splitRow(line, delim) {
  if (delim === '\t') return line.split('\t');
  const cells = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i += 1; } else if (ch === '"') quoted = false;
      else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { cells.push(cur); cur = ''; } else cur += ch;
  }
  cells.push(cur);
  return cells;
}

const countOf = (s, ch) => s.split(ch).length - 1;
const collapse = (s) => s.replace(/\s+/g, ' ').trim();

function decodeXml(s) {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/&amp;/g, '&');
}

// --- storage --------------------------------------------------------------

export async function saveCatalogue(items, source) {
  const existing = new Map((await db.getAllCodes()).map((c) => [c.code, c]));
  const importedAt = Date.now();
  const records = items.map((item) => {
    const prev = existing.get(item.code);
    return {
      ...item,
      // Never let an import blank out something already known. The MBS XML
      // carries no unit values, so re-importing it each year would otherwise
      // wipe the units from a personal RVG list — and units the user set
      // themselves outrank an import outright.
      units: (prev && prev.userSet) ? prev.units : (item.units || (prev ? prev.units : '')),
      description: item.description || (prev ? prev.description : ''),
      userSet: prev ? prev.userSet : false,
      useCount: prev ? prev.useCount : 0,
      lastUsed: prev ? prev.lastUsed : null,
      source,
      importedAt,
    };
  });
  await db.putCodes(records);
  return records.length;
}

// Learn from what actually gets billed: after a patient is saved, the codes on
// it become searchable with the units that were used, so a list builds itself
// even with no import at all.
export async function rememberUsage(items) {
  const existing = new Map((await db.getAllCodes()).map((c) => [c.code, c]));
  const now = Date.now();
  const records = [];
  for (const { code, units } of items) {
    if (!code) continue;
    const prev = existing.get(code);
    records.push({
      code,
      description: prev ? prev.description : '',
      category: prev ? prev.category : '',
      group: prev ? prev.group : '',
      groupName: prev ? prev.groupName : '',
      fee: prev ? prev.fee : '',
      kind: prev ? prev.kind : (classify({ code }) || 'used'),
      units: units || (prev ? prev.units : ''),
      userSet: units ? true : Boolean(prev && prev.userSet),
      useCount: (prev ? prev.useCount : 0) + 1,
      lastUsed: now,
      source: prev ? prev.source : 'used',
      importedAt: prev ? prev.importedAt : null,
    });
  }
  if (records.length) await db.putCodes(records);
}

export async function searchCodes(query, limit = 40) {
  const all = await db.getAllCodes();
  const q = query.trim().toLowerCase();

  const scored = [];
  for (const c of all) {
    let score = 0;
    if (!q) {
      score = 1; // no query: fall back to most-used
    } else {
      const code = c.code.toLowerCase();
      const desc = (c.description || '').toLowerCase();
      if (code === q) score = 1000;
      else if (code.startsWith(q)) score = 500;
      else if (code.includes(q)) score = 200;
      else if (desc.includes(q)) score = 100 - Math.min(90, desc.indexOf(q) / 4);
      else continue;
    }
    // Codes you actually use float up.
    score += Math.min(80, (c.useCount || 0) * 8);
    scored.push({ item: c, score });
  }

  scored.sort((a, b) => (b.score - a.score)
    || (b.item.useCount || 0) - (a.item.useCount || 0)
    || a.item.code.localeCompare(b.item.code, undefined, { numeric: true }));
  return scored.slice(0, limit).map((s) => s.item);
}

export async function catalogueSummary() {
  const all = await db.getAllCodes();
  const byKind = {
    anaesthesia: 0, consult: 0, custom: 0, used: 0, other: 0,
  };
  let imported = null;
  for (const c of all) {
    if (byKind[c.kind] !== undefined) byKind[c.kind] += 1;
    if (c.importedAt && (!imported || c.importedAt > imported)) imported = c.importedAt;
  }
  return { total: all.length, byKind, importedAt: imported };
}

export async function exportCsv() {
  const all = await db.getAllCodes();
  all.sort((a, b) => a.code.localeCompare(b.code, undefined, { numeric: true }));
  const esc = (v) => `"${String(v == null ? '' : v).replace(/"/g, '""')}"`;
  const rows = [['item', 'units', 'description', 'kind', 'timesUsed'].join(',')];
  for (const c of all) {
    rows.push([c.code, c.units || '', c.description || '', c.kind || '', c.useCount || 0].map(esc).join(','));
  }
  return rows.join('\n');
}
