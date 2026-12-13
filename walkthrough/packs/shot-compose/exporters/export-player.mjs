#!/usr/bin/env node
// Export a self-contained interactive player HTML from a shot-compose 0.5
// draft artifact (regions shape, see convert-0.4-to-0.5.mjs). Zero npm
// dependencies; export tooling only — the docwright engine ignores this
// directory.
//
// Usage:
//   node export-player.mjs <artifact.json> [--images-dir <dir>] [--out <file>]
//                          [--full-ms 1200] [--focus-ms 2600] [--step-ms 600]
//                          [--max-zoom 4] [--inline-assets]
//
// Output layout follows the pack convention: derived renders go to the
// artifact directory's generate/ subdir by default. Screenshots are resolved
// from --images-dir (default: <artifactDir>/assets) and referenced relative
// to the output file, or embedded as base64 with --inline-assets.

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

function argValue(name, fallback) {
  const i = process.argv.indexOf(name)
  return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : fallback
}

const input = process.argv[2]
if (!input) {
  console.error('usage: node export-player.mjs <artifact.json> [--images-dir <dir>] [--out <file>] [--inline-assets]')
  process.exit(2)
}

const artifactPath = resolve(input)
const artifactDir = dirname(artifactPath)
const artifact = JSON.parse(readFileSync(artifactPath, 'utf8'))
if (artifact.docType !== 'shot-compose') {
  console.error(`not a shot-compose artifact: docType=${artifact.docType}`)
  process.exit(2)
}
if (!Array.isArray(artifact.steps) || artifact.steps.length === 0) {
  console.error('artifact has no steps; nothing to play')
  process.exit(2)
}

const imagesDir = resolve(argValue('--images-dir', join(artifactDir, 'assets')))
const outPath = resolve(argValue('--out', join(artifactDir, 'generate', `${artifact.shotId ?? 'shot'}-player.html`)))
const inline = process.argv.includes('--inline-assets')
const langArg = process.argv.indexOf('--lang') >= 0 ? process.argv[process.argv.indexOf('--lang') + 1] : undefined
const config = {
    // Render-time language for player UI strings (zh default; 'en-US' etc.).
    lang: langArg ?? artifact.language ?? 'zh-CN',
  fullMs: Number(argValue('--full-ms', 1200)),
  focusMs: Number(argValue('--focus-ms', 2600)),
  stepMs: Number(argValue('--step-ms', 600)),
  maxZoom: Number(argValue('--max-zoom', 4)),
}
const themeText = argValue('--theme-text', undefined)
const themeMarker = argValue('--theme-marker', undefined)
if (themeText !== undefined || themeMarker !== undefined) {
  config.theme = {}
  if (themeText !== undefined) config.theme.text = themeText
  if (themeMarker !== undefined) config.theme.marker = themeMarker
}
const chapterTitle = argValue('--chapter', undefined)
const courseTitle = argValue('--course', undefined)

function imageSrc(file) {
  const path = join(imagesDir, file)
  if (!existsSync(path)) return null
  if (inline) {
    const ext = file.toLowerCase().endsWith('.jpg') || file.toLowerCase().endsWith('.jpeg') ? 'image/jpeg' : 'image/png'
    return `data:${ext};base64,${readFileSync(path).toString('base64')}`
  }
  const rel = relative(dirname(outPath), path)
  return rel.startsWith('.') ? rel : './' + rel
}

let missing = 0
const steps = artifact.steps.map((step) => ({
  index: step.index,
  title: step.title,
  description: step.description,
  shots: (step.shots ?? []).map((shot) => {
    const src = imageSrc(shot.file)
    if (!src) {
      missing++
      console.warn(`warning: screenshot not found: ${path2show(shot.file)}`)
    }
    return {
      file: shot.file,
      src: src ?? '',
      nativeW: shot.nativeW,
      nativeH: shot.nativeH,
      regions: (shot.regions ?? []).map((r) => ({
        id: r.id,
        label: r.label,
        desc: r.desc,
        rect: r.rect,
        ...(r.pin !== undefined ? { pin: r.pin } : {}),
      })),
    }
  }),
}))

function path2show(file) {
  return join(imagesDir, file)
}

if (missing > 0 && !inline) {
  console.error(`${missing} screenshot(s) missing; pass --images-dir or place images under ${imagesDir}`)
  process.exit(2)
}

const payload = {
  operation: artifact.operation,
  ...(chapterTitle !== undefined ? { chapter: { title: chapterTitle } } : {}),
  ...(courseTitle !== undefined ? { course: { title: courseTitle } } : {}),
  config,
  steps,
}

const playerDir = join(dirname(fileURLToPath(import.meta.url)), 'player')
const css = readFileSync(join(playerDir, 'player.css'), 'utf8')
const js = readFileSync(join(playerDir, 'player.js'), 'utf8')

const html = `<!doctype html>
<html lang="${config.lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(artifact.operation ?? '操作演示')}</title>
<style>${css}</style>
<style>
/* Demo page: shows how a host embeds the player components with placeholders.
   The components themselves are styled by player.css; the host only sizes the
   containers and lays them out. */
body { margin: 0; padding: 24px; background: #f7f7f0; color: #173e38;
       font: 14px/1.6 "Microsoft YaHei UI", "Microsoft YaHei", "PingFang SC", sans-serif;
       display: flex; justify-content: center; }
.demo { width: min(1060px, 96vw); display: flex; flex-direction: column; gap: 0; }
.demo-head { display: flex; align-items: center; gap: 10px; padding: 10px 4px; }
.demo-head .sc-op { flex: 1; min-width: 0; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.demo-head [data-sc="original"] { padding: 5px 10px; border-radius: 5px; background: #ecefe5; font-size: 12px; border: none; cursor: pointer; color: inherit; }
.demo-head [data-sc="original"]:hover { background: #173e38; color: #fff; }
.demo-body { display: grid; grid-template-columns: 300px 1fr; border: 1px solid #dce3db; border-radius: 10px; overflow: hidden; background: #fffef8; }
.demo-body [data-sc="fields"] { height: 460px; border-right: 1px solid #dce3db; }
.demo-body [data-sc="canvas"] { height: 460px; }
.demo [data-sc="foot"] { padding: 10px 4px; }
</style>
</head>
<body>
<div class="demo">
  <div class="demo-head">
    <span data-sc="course"></span><span data-sc="chapter"></span>
    <span class="sc-op" data-sc="operation"></span>
    <span data-sc="step-pos"></span>
    <button data-sc="original"></button>
  </div>
  <div class="demo-body">
    <div data-sc="fields">
      <h3 data-sc="step-title"></h3>
      <p data-sc="step-desc"></p>
      <div data-sc="region-list"></div>
      <p data-sc="region-desc"></p>
    </div>
    <div data-sc="canvas"></div>
  </div>
  <div data-sc="foot"></div>
</div>
<script id="payload" type="application/json">${JSON.stringify(payload).replace(/</g, '\\u003c')}</script>
<script type="module">
${js}
mountPlayer(document.querySelector('.demo'), JSON.parse(document.getElementById('payload').textContent))
</script>
</body>
</html>
`

function escapeHtml(v) {
  return String(v ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))
}

mkdirSync(dirname(outPath), { recursive: true })
writeFileSync(outPath, html, 'utf8')
const regionTotal = steps.reduce((n, s) => n + s.shots.reduce((m, sh) => m + sh.regions.length, 0), 0)
console.log(`wrote ${outPath} (${steps.length} steps, ${regionTotal} regions, inline=${inline})`)
