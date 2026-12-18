# BilingAssist

A phone-first PWA for capturing anaesthesia billing data at the point of care
and exporting it as a PDF for your billing staff. It replaces the paper sheet.

**All patient data stays on the device.** There is no backend, no analytics and
no network calls of any kind. The sticker photo, OCR, database and PDF
generation all run locally in the browser; the app works fully offline after
the first load.

## What it does

1. **Add Patient** — photograph the sticker, crop and rotate it (the crop box
   finds the label on its own), and it is converted to high-contrast black and
   white then OCR'd on-device. *Pick name* reads just the name from a box you
   draw. Record date, start/stop times, ASA, emergency, age, any number of
   MBS/RVG code + unit rows, the billing arrangement, and notes.
2. **Patient List** — saved patients grouped by date. Tap to edit, tick to
   export or delete. Anything missing a start or stop time is flagged amber.
3. **Exported** — the PDFs you've generated, each re-sendable.

## Dates and times

Opening the app, or saving a patient, sets the date and start time for the next
one from where the last case finished:

- **Within four hours** of the last patient, you are still on the same list: the
  date stays on that patient's date and the start time becomes their stop time
  plus one minute.
- **Beyond four hours**, or with no history, it is a new session: today's date
  and the current time.

Auto-fill never sets a stop time — it is genuinely unknown, and leaving it
blank is what makes the amber warning work.

**Selecting a start time yourself** sets the stop time to start + 1 minute, so
the pair is never half-filled. That only happens on a real interaction (the
picker, or the *Now* button) — never on auto-fill or when reopening a saved
patient. It also won't overwrite a stop time you have already recorded, unless
that stop falls before the new start, which can only be a mistake.

## Billing arrangement

Three checkboxes above Notes — **As per IFC**, **Full Fee**, **No Gap** — record
how the case should be billed. They are independent, so more than one can apply.
Each appears in the patient list and in bold on the PDF card, above the codes,
since it decides how the claim is raised.

## Sticker processing

The sticker carries the patient's Medicare and health-fund details, so it has
to stay readable once scaled into a PDF card ~62 mm wide. Captures are converted
to pure black and white in three stages (`js/image.js`):

1. **Illumination correction.** A local-maximum filter estimates the paper
   colour at each pixel; dividing by it flattens glare and shadow. Without it,
   glare erases faint text — in testing the whole Medicare line disappeared.
2. **Sauvola adaptive threshold**, with a low `k` because stage 1 has already
   normalised contrast.
3. **Background removal.** Large black regions touching the frame edge are
   erased — that is the surround the crop caught, not ink.

## Reading the name

The name is picked as the largest text on the label, which beats any wording
heuristic. On a two-column label that still fails, because OCR reads straight
across both columns and fuses the name with the DOB beside it, and some labels
split surname and given name across two lines. So **Pick name** lets you draw a
box over the name and read only that; surname-first forms are reordered on the
title ("OKONKWO / MR DANIEL" becomes "Daniel Okonkwo").

A name is auto-filled only when the reading is convincing. Otherwise the field
is left empty — a wrong name filled silently can be the clinician, the address
or barcode gibberish, and none of that is obvious at a glance.

## MBS codes

The magnifier in a code row searches your code list and fills the item number
and units. Nothing clinical is bundled: the MBS is reissued at least annually,
so a baked-in snapshot would go stale and produce wrong claims. The list fills
two ways — it remembers every code you save with the units used, and you can
import the official MBS XML or your own CSV from *Manage*. Every import previews
what it parsed before saving.

## The PDF and emailing it

A4 landscape, **8 patients per page** in a 4 x 2 grid: sticker image, name,
date, UR, age, times with duration, ASA (with `E`), billing arrangement, codes
and notes. A full page of stickers costs about 20 KB.

Exporting opens a **Send panel** with recipient, subject and message, each
copyable. No web API can both attach a file and set the recipient — `mailto:`
cannot attach, the share sheet cannot prefill "To" — so there are two routes:
attach the PDF via the share sheet (address copied to your clipboard to paste),
or open a draft with everything filled and attach the PDF yourself.

## Hosting it

A plain static site. Every path is relative, so it works in a subfolder
(`/billing/`) as well as at a domain root. **HTTPS is required** — camera,
service worker and install all refuse plain HTTP.

Upload the folder beside WordPress at your web root, not inside a theme (themes
get replaced on update); WordPress's rewrites pass through real files. The
included `.htaccess` declares the `.webmanifest` MIME type and stops `sw.js`
being cached, which is how an installed copy ends up stuck on an old version.

Then open the URL on the phone and Add to Home Screen. iOS clears site storage
far more readily for pages not added to the home screen, and your patients live
in that storage, so install it and export regularly.

```sh
node build/single-file.js   # dist/bilingassist.html — the whole app in one file
python3 -m http.server 8099 # local development
```

## Layout

```
index.html                 markup for all three tabs
css/app.css                Material-style theme
js/app.js                  tab routing, form state, list and export flows
js/db.js                   IndexedDB wrapper (patients, exports, codes, settings)
js/camera.js               getUserMedia capture; keeps the full frame
js/editor.js               crop/rotate and name-box picking
js/image.js                illumination correction + adaptive binarisation
js/ocr.js                  tesseract.js worker + sticker field heuristics
js/codes.js                MBS catalogue: import, search, learn-from-use
js/share.js                billing subject line and the email hand-off
js/pdf.js                  jsPDF A4-landscape card layout
sw.js                      offline precache of the app and OCR assets
build/single-file.js       bundles everything into dist/bilingassist.html
vendor/                    jsPDF and tesseract.js, vendored so nothing is
                           fetched from a CDN at runtime
```

## Caveats

- **Data lives only in this browser profile on this device.** Export anything
  you need to keep.
- **No passcode.** The app relies on your phone's lock screen.
- **MBS unit values are yours to confirm.** Nothing clinical is bundled and the
  app never infers a unit value.
