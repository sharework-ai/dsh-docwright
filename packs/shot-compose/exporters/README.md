# shot-compose exporters

Deterministic exporters for shot-compose 0.5 (regions storage; the 0.3/0.4
legacy `boxes`/`circles` shape was retired — `convert-0.4-to-0.5.mjs`
migrates old artifacts). Regions are normalized to the shot; motion-lib's
`normalize05` converts them to pixel boxes at every exporter entry. Plain
Node-loadable ESM JavaScript, zero npm dependencies, no build step — same
contract as the pack's `rules/functions.js`. These are export tooling only:
they never enter generation or validation; the docwright engine ignores this
directory.

## Region margin

Regions carry an optional `margin` (number, default 0): a red-box outward
expansion as a fraction of the shot, per axis (width horizontally, height
vertically), applied on all four sides. Every renderer honors it — static SVG
boxes, motion/PPTX playback boxes (`boxRectPx` in motion-lib), and the
interactive player overlay — so the box reads identically across formats.
The grown box must stay inside the image (rule `shot/region-margin`).

## Usage

```sh
node export-svg.js  <artifact.json> [--images-dir <dir>] [--out <file>]
node export-pptx.js <artifact.json> [--images-dir <dir>] [--out <file>]
```

Output layout follows the pack convention (docwright authoring guide,
"output subdirectory responsibilities"): screenshots live in
`<artifactDir>/assets/` (the `--images-dir` default), derived renders go to
`<artifactDir>/generate/` (the `--out` default: `motion.svg`, `static.svg`,
`<artifact>.pptx`). `record.mjs` writes screenshots to `<out>/assets/` and
its draft artifact to `<out>/shot-compose-draft.json` where `<out>` is the
topic's output root.

Both read the artifact JSON (green shot-compose artifact with the optional
`timeline` array). Screenshots are resolved from `--images-dir` (default: the
artifact's directory). Missing images render as dashed placeholders (SVG) or
are skipped (PPTX) so geometry stays reviewable.

- **export-svg.js** — one self-contained animated SVG (images base64-embedded,
  SMIL animations): per-step windows with fade/cut transitions, camera
  translate+scale moves with keySplines easing, mark pulses, click ripples,
  type/scroll event tags, caption bar. Static artifacts (no `timeline`)
  render a plain layout drawing.
- **export-pptx.js** — one slide per step, minimal OOXML package (store-only
  ZIP with hand-rolled CRC32): base screenshot + red boxes (region-derived) +
  caption text box; the camera zoom is simulated per the design by a cropped
  copy of the big screenshot (`a:srcRect`) fading in over the base; marks get
  appear + pulse emphasis animations in the slide timing tree.

## Keyframe plan contract

The interchange contract between motion-lib and every renderer is
`buildPlayback`'s plan, documented in
[plan.schema.json](plan.schema.json) and enforced by
`validatePlan()` in motion-lib.js (zero-dependency, fail-loud; renderers
call it at entry). See RENDERING.md for the full rendering spec.

## Rendering technical spec

**[RENDERING.md](RENDERING.md)** is the authoritative description of the
rendering implementation — coordinate systems, the keyframe plan schema,
zoom-focus math, the SVG SMIL mapping table (incl. known browser
constraints), the PPTX timing mapping, and the checklist for adding a new
renderer. Read it before touching any renderer or adding a new export
target.

## Files

- `motion-lib.js` — v4 motion keyframe derivation (pure functions): zoom-focus
  anchor/scale math, per-shot playback plan (enter/exit/transforms/box events),
  speed param merging. Exporters make no motion decisions of their own.
- `export-svg.js` — motion demo SVG (SMIL) from the keyframe plan, plus the
  static page-layout SVG (`--static`); CLI wrappers around
  `renderMotionSvg` / `renderStaticSvg`.
- `export-pptx.js` — one slide per step, minimal OOXML package (store-only
  ZIP with hand-rolled CRC32): every shot of the step sits on the slide and
  the motion is the keyframe plan translated into the timing tree (slide-in
  `animMotion`, pan/zoom/restore as simultaneous `ppt_x/y/cw/ch` anims, box
  fades and focus transfers, hold-and-fade on the final shot).
- `record.mjs` — recording pipeline (motion-v2.md T5): drives Playwright
  through a scripted operation (steps.json), screenshots each step's
  PRE-action page (the 0.2 convention: boxes frame the elements the step
  operates on; the last action's result lands in the next step's shot), and
  derives red boxes from the real input events' element bounding boxes —
  coordinates grounded by construction. Small controls (< 40px tall) are
  emitted scope=motion (zoom focus shows them); steps without events get no
  circle. Playwright resolves from the npx cache (`PLAYWRIGHT_NODE_MODULES`
  overrides).
- `selftest.mjs` — fixture-based selftest (motion unit assertions, SVG
  structure/determinism, PPTX package checks, zip round-trip) using generated
  placeholder PNGs; writes `sample-output/` for human inspection.
- `sample-output/` — `golden.svg` (motion demo), `golden-static.svg` (page
  layout), `golden.pptx` (per-step slides with timing animations).

Run the selftest:

```sh
node selftest.mjs
```
