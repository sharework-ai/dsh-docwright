// Selftest for the shot-compose exporters (v4 motion):
// motion-lib unit checks, motion/static SVG structure + determinism, and the
// PPTX package built from the same keyframe plan.
// Run: node selftest.mjs

import { writeFile, mkdir, readFile, rm } from 'node:fs/promises'
import { deflateSync } from 'node:zlib'
import { join } from 'node:path'
import { renderMotionSvg, renderStaticSvg, renderSvg } from './export-svg.js'
import { buildPptx, buildZip } from './export-pptx.js'
import {buildPlayback, zoomFocus, effectiveMotion, boxRectPx } from './motion-lib.js'

const here = new URL('.', import.meta.url).pathname
const golden = JSON.parse(await readFile(join(here, '../samples/golden.json'), 'utf8'))

// ---------- deterministic PNG generator (node zlib only) ----------

function crc32(bytes) {
  let c = ~0
  for (const b of bytes) {
    c ^= b
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1))
  }
  return ~c >>> 0
}

function chunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([len, body, crc])
}

function makePng(w, h, [r, g, b], accent = [91, 33, 182]) {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const stride = w * 3 + 1
  const raw = Buffer.alloc(stride * h)
  for (let y = 0; y < h; y++) {
    raw[y * stride] = 0
    for (let x = 0; x < w; x++) {
      const i = y * stride + 1 + x * 3
      const header = y < Math.round(h * 0.12)
      const sidebar = x < Math.round(w * 0.18)
      const accentBox =
        x >= Math.round(w * 0.45) && x < Math.round(w * 0.75) &&
        y >= Math.round(h * 0.45) && y < Math.round(h * 0.75)
      const shade = Math.floor((x / w) * 24)
      let [cr, cg, cb] = header ? [52, 73, 94] : sidebar ? [236, 240, 245] : [r + shade, g + shade, b + shade]
      if (accentBox) { [cr, cg, cb] = accent }
      raw[i] = cr; raw[i + 1] = cg; raw[i + 2] = cb
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0))
  ])
}

let failed = 0
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : ` — ${detail}`}`)
  if (!ok) failed++
}

// ---------- fixtures ----------
const assets = new Map([
  ['login-page.png', makePng(822, 431, [214, 224, 235])],
  ['login-submit.png', makePng(822, 431, [214, 224, 235])],
  ['reset-dialog.png', makePng(360, 240, [233, 238, 244])],
  ['reset-sent.png', makePng(360, 240, [233, 238, 244])]
])

// ---------- motion-lib unit checks ----------
const m = effectiveMotion(golden.steps[0])
check('effective defaults', m.transitionMs === 750 && m.fadeOutMs === 250)
const mo = effectiveMotion({ motion: { fadeInMs: 300 } })
check('step override wins', mo.fadeInMs === 300 && mo.boxMoveMs === 750)

// boxRectPx margin: per-axis marginX/marginY grow the drawn rect; legacy
// uniform margin falls back for both axes when the axis fields are absent.
const mr = boxRectPx({ x: 100, y: 80, w: 40, h: 30, marginX: 10, marginY: 5 })
check('boxRectPx per-axis margin', mr.x === 90 && mr.y === 75 && mr.w === 60 && mr.h === 40, JSON.stringify(mr))
const mru = boxRectPx({ x: 100, y: 80, w: 40, h: 30, margin: 10 })
check('boxRectPx legacy uniform margin', mru.x === 90 && mru.y === 70 && mru.w === 60 && mru.h === 50, JSON.stringify(mru))

// Corner box: OUTER zone — anchor inset at the near edge, no pan;
// scale = 0.5 / max ratio.
const f1 = zoomFocus(
  { nativeW: 1000, nativeH: 500 },
  { x: 40, y: 20, w: 100, h: 60, margin: 0 }
)
check('corner anchor no pan', f1.pan.x === 0 && f1.pan.y === 0, JSON.stringify(f1.panTarget))
check('zoom scale 50% rule', Math.abs(f1.scale - 0.5 / 0.12) < 1e-9, `${f1.scale}`)

// Central box (CENTER zone): anchor stays the box centre, the image is pushed
// outward a little (safe-area algorithm) to reserve zoom room.
const f3 = zoomFocus(
  { nativeW: 1000, nativeH: 500 },
  { x: 440, y: 190, w: 120, h: 80, margin: 0 }
)
check('centre box pushes outward in place', f3.panTarget.x === 500 && f3.panTarget.y === 230 && f3.pan.y === -30 && f3.scale === 3.125, JSON.stringify(f3))

// Big box already at 50%: no zoom, no pan (outside core region).
const f2 = zoomFocus(
  { nativeW: 1000, nativeH: 500 },
  { x: 700, y: 300, w: 500, h: 250, margin: 0 }
)
check('big box no zoom', f2.scale === 1 && f2.pan.x === 0 && f2.pan.y === 0, JSON.stringify(f2))

const plan = buildPlayback(golden)
check('plan shot count', plan.shots.length === 4, `${plan.shots.length}`)
check('first shot no enter', plan.shots[0].enter === null)
check('second shot enters by slide', plan.shots[1].enter?.style === 'slideRight')
// zoom region (account-input, outer zone): zoom in place, no pan.
check('zoom focus emits transform', plan.shots[0].transforms.some((e) => e.kind === 'zoom') && plan.shots[0].transforms.every((e) => e.kind !== 'pan'))
// b2 (fade) after zoomed b1: restore precedes it.
const b2ev = plan.shots[0].boxEvents.find((e) => e.box?.id === 'login-button')
const restore = plan.shots[0].transforms.find((e) => e.kind === 'restore')
check('restore before b2 fade', b2ev && restore && restore.t0 + restore.dur <= b2ev.t0)
// b4 is a zoom box after zoomed b3: restore then re-zoom.
const b4fade = plan.shots[1].boxEvents.find((e) => e.box?.id === 'submit-button' && e.kind === 'fadeIn')
check('b4 fades after restore', b4fade && plan.shots[1].transforms.map((e) => e.kind).join(',') === 'zoom,restore,zoom')
// per-box choreography: zoom boxes pan/zoom + hold zoomHoldMs, restore +
// blur before the next box; fade boxes just fade in in place.
const blurEv = plan.shots[0].boxEvents.find((e) => e.box?.id === 'account-input' && e.kind === 'blur')
const b2fade = plan.shots[0].boxEvents.find((e) => e.box?.id === 'login-button' && e.kind === 'fadeIn')
check('zoom box held then restored', plan.shots[0].transforms.map((e) => e.kind).join(',') === 'zoom,restore'
  && plan.shots[0].transforms[1].t0 === 3000)
check('b1 blurred at restore, b2 fades after', blurEv?.t0 === 3000 && b2fade?.t0 === 3750)
check('zoom-to-zoom re-zooms image (submit-button)', plan.shots[1].transforms.map((e) => e.kind).join(',') === 'zoom,restore,zoom'
  && plan.shots[1].boxEvents.find((e) => e.box?.id === 'submit-button' && e.kind === 'transfer') === undefined)
check('minShot dwell pads exit', plan.shots[0].exit?.t0 === 5750, `${plan.shots[0].exit?.t0}`)
const lastShotPlan = plan.shots[plan.shots.length - 1]
check('last shot holds without fading boxes', lastShotPlan.exit?.style === 'holdBoxes' && lastShotPlan.exit?.dur === 0)
const dwellOverrideShot = buildPlayback(
  { ...golden, steps: [{ ...golden.steps[0], motion: { minShotMs: 1000, boxGapMs: 0, zoomHoldMs: 500 } }] }
).shots[0]
check('override via step.motion respected', dwellOverrideShot.exit?.t0 === 4750, `${dwellOverrideShot.exit?.t0}`)

// zoomHold: zoom starts 750 (after the fadeIn), restore deferred to 3000
// (zoom end 1500 + hold 1500).
check('zoomHold honored', plan.shots[0].transforms.find((e) => e.kind === 'zoom')?.t0 === 750
  && plan.shots[0].transforms.find((e) => e.kind === 'restore')?.t0 === 3000)

// static-scope filtering: b5 (both) present, no static-only boxes injected.
check('motion boxes exclude static scope', plan.shots.every((s) => s.boxes.every((b) => b.scope !== 'static')))
// last shot holds: exit style holdBoxes, image never fades.
check('last shot holds', plan.shots[3].exit?.style === 'holdBoxes')
check('totalMs positive', plan.totalMs > 0, `${plan.totalMs}`)

// ---------- motion SVG ----------
const svg1 = renderMotionSvg(golden, assets)
const svg2 = renderMotionSvg(golden, assets)
check('motion svg deterministic', svg1 === svg2)
check('motion svg is svg', svg1.startsWith('<svg ') && svg1.includes('data-mode="motion"'))
check('motion svg shot count', (svg1.match(/data-shot=/g) ?? []).length === 4)
check('motion svg slide transitions', (svg1.match(/from="0 0" to="\d+ 0"/g) ?? []).length === 1) // only the never-zoomed last shot slides out // restored shots slide out; mid-focus shots fade
check('motion svg exit fades', (svg1.match(/values="1;0"/g) ?? []).length >= 1)
check('motion svg zoom fixture', svg1.includes('type="scale"'))
check('motion svg box count', (svg1.match(/data-box=/g) ?? []).length === 6)
check('motion svg caption entries', (svg1.match(/data-captext/g) ?? []).length === 6)
check('motion svg caption bars skip disabled', (svg1.match(/data-captionbar/g) ?? []).length === 4)
check('motion svg clip', svg1.includes('clipPath'))
check('motion svg playback controls', svg1.includes('svg-controls') && svg1.includes('pauseAnimations') && svg1.includes('setCurrentTime'))

const staticSvg = renderStaticSvg(golden, assets)
check('static svg no animation', !staticSvg.includes('<animate') && !staticSvg.includes('animateTransform'))
check('static svg regions', (staticSvg.match(/data-region=/g) ?? []).length === 3) // big 2 + small 1
check('static svg step badges', (staticSvg.match(/data-step-badge=/g) ?? []).length === 2)
check('static svg circles', (staticSvg.match(/data-circle=/g) ?? []).length === 3)
const staticSvg2 = renderSvg(golden, assets, {}, 'static')
check('renderSvg static mode', staticSvg2 === staticSvg)

// ---------- PPTX exporter (v4: one slide per step, keyframe timing) ----------
const pptxAssets = new Map([
  ['login-page.png', makePng(822, 431, [214, 224, 235])],
  ['login-submit.png', makePng(822, 431, [214, 224, 235])],
  ['reset-dialog.png', makePng(360, 240, [233, 238, 244])],
  ['reset-sent.png', makePng(360, 240, [233, 238, 244])]
])
const pptx1 = buildPptx(golden, pptxAssets)
const pptx2 = buildPptx(golden, pptxAssets)
check('pptx deterministic', pptx1.equals(pptx2))
check('pptx zip signature', pptx1[0] === 0x50 && pptx1[1] === 0x4b)
const eocdOffset = pptx1.length - 22
check('pptx eocd', pptx1.readUInt32LE(eocdOffset) === 0x06054b50)

function readZipEntries(buf) {
  const entries = {}
  let p = 0
  while (buf.readUInt32LE(p) === 0x04034b50) {
    const nameLen = buf.readUInt16LE(p + 26)
    const extraLen = buf.readUInt16LE(p + 28)
    const size = buf.readUInt32LE(p + 18)
    const name = buf.slice(p + 30, p + 30 + nameLen).toString()
    const dataStart = p + 30 + nameLen + extraLen
    entries[name] = buf.slice(dataStart, dataStart + size)
    p = dataStart + size
  }
  return entries
}
const unzipped = readZipEntries(pptx1)
const slideNames = Object.keys(unzipped).filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
check('pptx slide count = steps', slideNames.length === 3, `${slideNames.length}`)
check('pptx has media', Object.keys(unzipped).some((n) => n.startsWith('ppt/media/')))
const slide1 = unzipped['ppt/slides/slide1.xml'].toString()
check('pptx timing present', slide1.includes('<p:timing'))
check('pptx slide-in motion', slide1.includes('<p:animMotion'))
check('pptx rect anims for zoom', slide1.includes('<p:attrName>ppt_cw</p:attrName>'))
check('pptx box shapes', slide1.includes('name="box-account-input"'))
check('pptx all xml well-formed-ish', [...slideNames, 'ppt/presentation.xml'].every((n) => unzipped[n].toString().startsWith('<?xml')))

const zip1 = buildZip({ a: Buffer.from('hello'), b: Buffer.from([1, 2, 3]) })
const zip2 = buildZip({ a: Buffer.from('hello'), b: Buffer.from([1, 2, 3]) })
check('zip writer deterministic', zip1.equals(zip2))
check('zip crc sane', zip1.readUInt32LE(14) === crc32(Buffer.from('hello')))
const round = readZipEntries(buildZip({ a: Buffer.from('hello') }))
check('zip round-trip', round.a.toString() === 'hello')

// ---------- write sample outputs for human inspection ----------
const outDir = join(here, 'sample-output')
await rm(outDir, { recursive: true, force: true })
await mkdir(outDir, { recursive: true })
for (const [name, bytes] of assets) await writeFile(join(outDir, name), bytes)
await writeFile(join(outDir, 'golden.svg'), svg1)
await writeFile(join(outDir, 'golden-static.svg'), staticSvg)
await writeFile(join(outDir, 'golden.pptx'), pptx1)
console.log(`\nmotion plan totalMs = ${plan.totalMs}`)
console.log(`sample outputs written to ${outDir}`)
process.exit(failed ? 1 : 0)
