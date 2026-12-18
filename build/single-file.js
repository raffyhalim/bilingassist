#!/usr/bin/env node
// Builds dist/bilingassist.html: the whole app as one self-contained file that
// runs straight from disk (file://) with no server and no network.
//
//   node build/single-file.js
//
// The ES modules are flattened into one classic script (file:// blocks module
// imports), and jsPDF plus the tesseract.js worker, wasm core and language data
// are embedded as data: URLs. A shim inside the worker redirects tesseract's
// asset requests to those URLs, since data: URLs have no directory to resolve
// relative paths against.

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const readB64 = (p) => fs.readFileSync(path.join(ROOT, p)).toString('base64');
const dataUrl = (p, mime) => `data:${mime};base64,${readB64(p)}`;

// Order matters: a module must come before anything that uses its consts.
const MODULES = [
  'js/db.js', 'js/codes.js', 'js/share.js', 'js/camera.js', 'js/image.js',
  'js/editor.js', 'js/ocr.js', 'js/pdf.js', 'js/app.js',
];

function exportedNames(src) {
  const names = [];
  const re = /^export\s+(?:async\s+)?(?:function|const|let|var)\s+([A-Za-z0-9_$]+)/gm;
  let m;
  while ((m = re.exec(src))) names.push(m[1]);
  return names;
}

// Strip module syntax; record `import * as ns` so we can rebuild the namespace.
function flatten(src) {
  const namespaces = [];
  let out = src.replace(
    /^import\s+\*\s+as\s+([A-Za-z0-9_$]+)\s+from\s+'\.\/([^']+)';?\s*$/gm,
    (_, ns, file) => {
      namespaces.push({ ns, file: `js/${file}` });
      return '';
    },
  );
  out = out.replace(/^import\s+[^;]*?from\s+'[^']+';?\s*$/gms, '');
  out = out.replace(/^export\s+/gm, '');
  return { code: out.trim(), namespaces };
}

const bodies = [];
const declared = new Map();

// Namespace imports (`import * as db`) become one object literal per target
// module, emitted right after it. Collected up front and keyed by target so
// that two modules importing the same namespace don't each declare it — that
// is a duplicate `const` at top level, which kills the whole bundle.
const namespacesFor = new Map();
for (const file of MODULES) {
  for (const { ns, file: target } of flatten(read(file)).namespaces) {
    if (!namespacesFor.has(target)) namespacesFor.set(target, new Set());
    namespacesFor.get(target).add(ns);
  }
}

for (const file of MODULES) {
  const src = read(file);
  const { code } = flatten(src);
  const names = exportedNames(src);

  // Each module keeps its own scope, as it would as a real module — several
  // legitimately use the same private names (`modal`, `canvas`, `source`).
  // Only the exports are lifted to the top level, so only those can collide.
  for (const name of names) {
    const prev = declared.get(name);
    if (prev) throw new Error(`"${name}" is exported by both ${prev} and ${file}`);
    declared.set(name, file);
  }

  let chunk = `\n/* ===== ${file} ===== */\n`;
  chunk += names.length
    ? `const { ${names.join(', ')} } = (function () {\n${code}\nreturn { ${names.join(', ')} };\n})();\n`
    : `(function () {\n${code}\n})();\n`;

  for (const ns of namespacesFor.get(file) || []) {
    chunk += `\nconst ${ns} = { ${names.join(', ')} };\n`;
  }
  bodies.push(chunk);
}

// --- tesseract assets, embedded ------------------------------------------
// Only the SIMD core ships; every browser that can run this app supports it,
// and the scalar fallback would add ~5MB of base64 for nothing.
const ASSET_SOURCES = {
  'tesseract-core-simd-lstm.wasm.js': ['vendor/tesseract/tesseract-core-simd-lstm.wasm.js', 'text/javascript'],
  'eng.traineddata.gz': ['vendor/tesseract/eng.traineddata.gz', 'application/gzip'],
};

const assetUrls = Object.fromEntries(
  Object.entries(ASSET_SOURCES).map(([name, [file, mime]]) => [name, dataUrl(file, mime)]),
);

// Runs inside the worker ahead of tesseract's own code and rewrites the asset
// URLs it asks for — data: URLs have no directory for relative paths to
// resolve against. It patches importScripts, fetch and XHR because tesseract
// reaches for the core and the language data by different routes.
//
// Built as a string here and turned into a Blob in the page: base64-encoding
// the whole worker instead would re-encode the embedded assets a second time
// and inflate the file by another third.
const workerShim = `(function(){
  var ASSETS = __ASSETS__;
  function map(url){
    var s = String(url);
    if (s.slice(0, 5) === 'data:') return url;
    for (var k in ASSETS) if (s.indexOf(k) !== -1) return ASSETS[k];
    return url;
  }
  var origImport = self.importScripts;
  self.importScripts = function(){
    return origImport.apply(self, Array.prototype.map.call(arguments, map));
  };
  var origFetch = self.fetch;
  if (origFetch) self.fetch = function(u, o){ return origFetch.call(self, map(u), o); };
  var OrigXHR = self.XMLHttpRequest;
  if (OrigXHR) {
    self.XMLHttpRequest = function(){
      var x = new OrigXHR();
      var open = x.open;
      x.open = function(m, u){
        var rest = Array.prototype.slice.call(arguments, 2);
        return open.apply(x, [m, map(u)].concat(rest));
      };
      return x;
    };
  }
})();
`;

// Inline <script> cannot contain the literal end tag anywhere in its text.
const forScript = (s) => s.replace(/<\/script/gi, '<\\/script');

// --- assemble -------------------------------------------------------------
const html = read('index.html');
let body = html.slice(html.indexOf('<body>') + '<body>'.length, html.lastIndexOf('</body>'));
body = body.replace(/\n?\s*<script[^>]*><\/script>/g, '').trim();

const iconUrl = dataUrl('icons/icon-512.png', 'image/png');
const manifest = JSON.parse(read('manifest.webmanifest'));
manifest.icons = [
  { src: iconUrl, sizes: '512x512', type: 'image/png', purpose: 'any' },
  { src: dataUrl('icons/icon-maskable-512.png', 'image/png'), sizes: '512x512', type: 'image/png', purpose: 'maskable' },
];
delete manifest.start_url;
delete manifest.scope;

const out = `<!DOCTYPE html>
<html lang="en-AU">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>BilingAssist</title>
<meta name="theme-color" content="#f3edf7">
<link rel="icon" href="${iconUrl}">
<link rel="apple-touch-icon" href="${iconUrl}">
<link rel="manifest" href="data:application/manifest+json;base64,${Buffer.from(JSON.stringify(manifest), 'utf8').toString('base64')}">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="BilingAssist">
<style>
${read('css/app.css')}
</style>
</head>
<body>
${body}

<script>${forScript(read('vendor/jspdf.umd.min.js'))}</script>
<script>${forScript(read('vendor/tesseract/tesseract.min.js'))}</script>

<!-- tesseract worker source, assembled into a Blob URL below -->
<script type="text/plain" id="tess-worker-src">${forScript(read('vendor/tesseract/worker.min.js'))}</script>
<script>
globalThis.BILINGASSIST_SINGLE_FILE = true;
(function () {
  var assets = ${JSON.stringify(assetUrls)};
  var shim = ${JSON.stringify(workerShim)}.replace('__ASSETS__', JSON.stringify(assets));
  var src = document.getElementById('tess-worker-src').textContent;
  var blob = new Blob([shim, src], { type: 'text/javascript' });
  globalThis.BILINGASSIST_TESSERACT = {
    workerPath: URL.createObjectURL(blob),
    // Default true makes tesseract wrap workerPath in a second blob that does
    // importScripts(workerPath) — which fails from file://, where the blob
    // carries a null origin. Use our blob as the worker directly instead.
    workerBlobURL: false,
    corePath: 'tesseract-core-simd-lstm.wasm.js',
    langPath: '.'
  };
})();
</script>
<script>
${forScript(bodies.join('\n'))}
</script>
</body>
</html>
`;

fs.mkdirSync(path.join(ROOT, 'dist'), { recursive: true });
const outPath = path.join(ROOT, 'dist', 'bilingassist.html');
fs.writeFileSync(outPath, out);
console.log(`wrote ${path.relative(ROOT, outPath)} — ${(out.length / 1048576).toFixed(1)} MB`);
