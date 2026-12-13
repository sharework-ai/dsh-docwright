// SVG exporter for shot-compose v4 (motion v2). Deterministic pure function:
// artifact + image bytes in, SVG string out. Motion decisions come from
// motion-lib.buildPlayback; this file only translates keyframes into SMIL so
// the file plays directly in any browser.
//
// Usage: node export-svg.js <artifact.json> [--images-dir <dir>] [--out <file>] [--static]
//   default renders the motion demo; --static renders the page layout.
//
// Rendering model (motion): one outer <g> per shot (enter/exit slide/fade);
// inside, three persistent transform groups — pan, zoom-translate-anchor,
// zoom-scale, zoom-translate-back — receive sequential SMIL animations for
// pan / zoom-focus / restore keyframes. Boxes fade in, fade together, or
// focus-transfer by animating their rect geometry from the previous box.

import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import {
  buildPlayback, validatePlan, displayRect, boxRectPx, captionPlaylist, esc, fmt, normalize05, PX_PER_INCH
} from './motion-lib.js'

const MARK_RED = '#e02b2b'
const EASE = 'calcMode="spline" keyTimes="0;1" keySplines="0.42 0 0.58 1"'

async function loadImageBytes(file, imagesDir, artifactDir) {
  const name = String(file).replace(/^\.\//, '')
  for (const p of [imagesDir && join(imagesDir, name), join(artifactDir ?? '.', name)].filter(Boolean)) {
    try {
      return await readFile(p)
    } catch {
      // try next candidate
    }
  }
  return null
}

function dataUrl(bytes) {
  return `data:image/png;base64,${bytes.toString('base64')}`
}

function placeholder(rect) {
  return (
    `<rect x="${fmt(rect.x)}" y="${fmt(rect.y)}" width="${fmt(rect.w)}" height="${fmt(rect.h)}" fill="#dfe3e8" stroke="#9aa4af" stroke-dasharray="6 4"/>` +
    `<text x="${fmt(rect.x + rect.w / 2)}" y="${fmt(rect.y + rect.h / 2)}" text-anchor="middle" font-size="14" fill="#6b7480">missing image</text>`
  )
}

const at = (name, values, dur, t0, ease = true) =>
  `<animate attributeName="${name}" values="${values}" dur="${dur}ms" begin="${t0}ms" fill="freeze"${ease ? ' ' + EASE : ''}/>`

const atf = (name, from, to, dur, t0) =>
  `<animateTransform attributeName="transform" type="${name}" from="${from}" to="${to}" dur="${dur}ms" begin="${t0}ms" fill="freeze" ${EASE}/>`

/** Motion SVG for one shot: returns the inner transform groups + content. */
function shotInner(shot, bytes, cw, ch) {
  const dRect = displayRect(shot, cw, ch)
  const ds = dRect.scale
  const disp = (r) => ({ x: dRect.x + r.x * ds, y: dRect.y + r.y * ds, w: r.w * ds, h: r.h * ds })

  const content =
    (bytes
      ? `<image x="${fmt(dRect.x)}" y="${fmt(dRect.y)}" width="${fmt(dRect.w)}" height="${fmt(dRect.h)}" preserveAspectRatio="none" xlink:href="${dataUrl(bytes)}"/>`
      : placeholder(dRect)) +
    shot.boxes
      .map((box, i) => {
        const r = disp(box._rect)
        const evs = shot.boxEvents.filter((e) => e.box === box)
        const transferEv = evs.find((e) => e.kind === 'transfer')
        let transferWrap = ''
        let opacityAnim = ''
        if (transferEv) {
          // Chromium SMIL cannot animate rect x/y/width/height (SVG2 geometry
          // is CSS there), so the rect is drawn at its TARGET rect and a
          // translate-scale-translate transform chain maps it onto the
          // fromRect at t0, easing back to identity at the target.
          const f = disp(transferEv.fromRect)
          const sx = r.w / f.w
          const sy = r.h / f.h
          transferWrap =
            `<g>${atf('translate', `${fmt(f.x)} ${fmt(f.y)}`, '0 0', transferEv.dur, transferEv.t0)}` +
            `<g>${atf('scale', `${fmt(sx)} ${fmt(sy)}`, '1 1', transferEv.dur, transferEv.t0)}` +
            `<g>${atf('translate', `${fmt(-r.x)} ${fmt(-r.y)}`, '0 0', transferEv.dur, transferEv.t0)}`
          opacityAnim = `<set attributeName="opacity" to="1" begin="${transferEv.t0}ms" fill="freeze"/>`
        }
        // Render EVERY opacity event: fade-in/focus shows the box, blur hides
        // it (a later-begun SMIL animation takes priority over earlier ones).
        for (const ev of evs) {
          if (ev.kind === 'fadeIn' || ev.kind === 'fadeAll' || ev.kind === 'focus') {
            opacityAnim += at('opacity', '0;1', Math.min(ev.dur, 300), ev.t0, false)
          } else if (ev.kind === 'blur') {
            opacityAnim += at('opacity', '1;0', ev.dur, ev.t0, false)
          }
        }
        const strokeFix = transferWrap ? ' vector-effect="non-scaling-stroke"' : ''
        const rectEl =
          `<rect x="${fmt(r.x)}" y="${fmt(r.y)}" width="${fmt(r.w)}" height="${fmt(r.h)}" fill="none" stroke="${MARK_RED}" stroke-width="3"${strokeFix}><title>${esc(String(box?.desc ?? ''))}</title></rect>`
        return (
          `<g id="shotbox-${shot.idx}-${i}" data-box="${esc(String(box?.id ?? i))}" opacity="0">` +
          (transferWrap ?? '') +
          rectEl +
          (transferWrap ? '</g></g></g>' : '') +
          opacityAnim +
          `</g>`
        )
      })
      .join('') +
    // Motion renders no numbered circles — they belong to the static layout.
    ''

  // Persistent transform groups; transforms list is sequential pan/zoom/restore.
  // Pan/anchor values arrive in shot-local px; content is placed in display
  // coords, so convert by the display scale (zoom anchor includes the offset).
  const panDisp = (p) => `${fmt(p.x * ds)} ${fmt(p.y * ds)}`
  const anchorDisp = (a) => `${fmt(dRect.x + a.x * ds)} ${fmt(dRect.y + a.y * ds)}`
  const anchorNeg = (a) => `${fmt(-(dRect.x + a.x * ds))} ${fmt(-(dRect.y + a.y * ds))}`
  const pans = shot.transforms.filter((e) => e.kind === 'pan')
  const zooms = shot.transforms.filter((e) => e.kind === 'zoom')
  const restores = shot.transforms.filter((e) => e.kind === 'restore')

  let panAnims = ''
  let scaleAnims = ''
  let translateAnims = ''
  // Camera model: ONE simultaneous interpolation from identity to the final
  // composite transform E = translate(Et) ∘ scale(s), where
  //   Et = (1 - s) * anchorCanvas + panCanvas
  // (anchorCanvas = box center on canvas, panCanvas = zoomFocus pan).
  // At u: pan u·Et and scale 1+u(s-1) compose so every content point glides
  // on a straight line from start to its final position — no overshoot, no
  // two-phase wobble; the zoom ends exactly framed on the box.
  let curPan = null
  let curZoom = null
  let curEt = null
  for (const e of shot.transforms) {
    if (e.kind === 'pan') {
      // Own timing: a short pre-shift that reserves room for the stretch.
      curPan = e.pan
      panAnims += atf('translate', '0 0', panDisp(e.pan), e.dur, e.t0)
    } else if (e.kind === 'zoom') {
      curZoom = e
      const s = Number(e.scale)
      const axc = dRect.x + e.anchor.x * ds
      const ayc = dRect.y + e.anchor.y * ds
      curEt = { x: (1 - s) * axc, y: (1 - s) * ayc }
      translateAnims += atf('translate', '0 0', `${fmt(curEt.x)} ${fmt(curEt.y)}`, e.dur, e.t0)
      scaleAnims += atf('scale', '1', fmt(s), e.dur, e.t0)
    } else if (e.kind === 'restore') {
      if (curPan) panAnims += atf('translate', panDisp(curPan), '0 0', e.dur, e.t0)
      translateAnims += atf('translate', curEt ? `${fmt(curEt.x)} ${fmt(curEt.y)}` : '0 0', '0 0', e.dur, e.t0)
      scaleAnims += atf('scale', fmt(curZoom ? curZoom.scale : 1), '1', e.dur, e.t0)
      curPan = null
      curZoom = null
      curEt = null
    }
  }

  const inner =
    `<g>${panAnims}` +
    `<g>${translateAnims}` +
    `<g>${scaleAnims}` +
    inner2(content) +
    `</g></g></g>`
  function inner2(c) {
    return c
  }
  return inner
}

/** Render the artifact as the motion demo SVG (SMIL animations). */
export function renderMotionSvg(artifact, assetBytes = new Map(), params = {}) {
  artifact = normalize05(artifact)
  const model = buildPlayback(artifact, params)
  const planIssues = validatePlan(model)
  if (planIssues.length > 0) throw new Error(`invalid keyframe plan: ${planIssues.join('; ')}`)
  const cw = Math.round((Number(artifact?.canvas?.w ?? 8.57) || 8.57) * PX_PER_INCH)
  const ch = Math.round((Number(artifact?.canvas?.h ?? 4.49) || 4.49) * PX_PER_INCH)
  const header =
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${cw}" height="${ch}" viewBox="0 0 ${cw} ${ch}" data-mode="motion" data-total-ms="${model.totalMs}">` +
    `<defs><clipPath id="cc"><rect x="0" y="0" width="${cw}" height="${ch}"/></clipPath></defs>` +
    `<rect x="0" y="0" width="${cw}" height="${ch}" fill="#ffffff"/>`

  // Playback controls (replay / pause-resume): script runs only when the SVG
  // is opened as a document (direct file:// or <object>), never inside <img>.
  const controls =
    `<script type="text/javascript"><![CDATA[
function svgCtl(act) {
  var s = document.documentElement;
  if (act === 'replay') { s.setCurrentTime(0); if (s.animationsPaused()) s.unpauseAnimations(); }
  else if (act === 'toggle') {
    if (s.animationsPaused()) { s.unpauseAnimations(); var lbl = '暂停'; }
    else { s.pauseAnimations(); lbl = '继续'; }
    var label = document.getElementById('ctl-toggle-label');
    if (label) label.textContent = lbl;
  }
}
document.addEventListener('keydown', function (e) {
  if (e.key === ' ') { svgCtl('toggle'); e.preventDefault(); }
  if (e.key === 'r' || e.key === 'R') svgCtl('replay');
});
]]></script>
    <g id="svg-controls" font-family="sans-serif" cursor="pointer">
      <g transform="translate(${cw - 118}, 8)" onclick="svgCtl('replay')"><rect width="34" height="24" rx="4" fill="#0f172a" opacity="0.7"/><text x="17" y="16" text-anchor="middle" font-size="13" fill="#ffffff">重放</text></g>
      <g transform="translate(${cw - 80}, 8)" onclick="svgCtl('toggle')"><rect width="34" height="24" rx="4" fill="#0f172a" opacity="0.7"/><text id="ctl-toggle-label" x="17" y="16" text-anchor="middle" font-size="13" fill="#ffffff">暂停</text></g>
    </g>`

  const body = model.shots
    .map((shot, idx) => {
      shot.idx = idx
      const bytes = assetBytes.get(shot.file)
      let open = `<g data-shot="${esc(shot.file)}"`
      let startOpacity = '1'
      let enterAnims = ''
      let openTransform = ''
      if (shot.enter) {
        const fromX = shot.enter.style === 'slideLeft' ? cw : -cw
        startOpacity = '0'
        openTransform = ` transform="translate(${fromX} 0)"`
        enterAnims =
          `<set attributeName="opacity" to="1" begin="${shot.enter.t0}ms" fill="freeze"/>` +
          atf('translate', `${fromX} 0`, '0 0', shot.enter.dur, shot.enter.t0)
      }
      open += `${openTransform} opacity="${startOpacity}">`
      let exitAnims = ''
      if (shot.exit) {
        if (shot.exit.style === 'fade') {
          exitAnims += at('opacity', '1;0', shot.exit.dur, shot.exit.t0, false)
        } else if (shot.exit.style === 'slideRight') {
          exitAnims += `<animateTransform attributeName="transform" type="translate" from="0 0" to="${cw} 0" additive="sum" dur="${shot.exit.dur}ms" begin="${shot.exit.t0}ms" fill="freeze" ${EASE}/>`
        } else if (shot.exit.style === 'slideLeft') {
          exitAnims += `<animateTransform attributeName="transform" type="translate" from="0 0" to="${-cw} 0" additive="sum" dur="${shot.exit.dur}ms" begin="${shot.exit.t0}ms" fill="freeze" ${EASE}/>`
        } else if (shot.exit.style === 'holdBoxes') {
          // Final shot: image AND boxes stay on screen (no fade) — the demo
          // ends on the annotated frame.
        }
      }
      // Single caption bar: one background + one step-number badge, text
      // switches along the caption playlist (step title <-> box descriptions).
      const playlist = captionPlaylist(shot)
      const barOpen = shot.showCaptions === false ? '' :
        `<g data-captionbar="${idx}"><rect x="0" y="${ch - 34}" width="${cw}" height="34" fill="#1f2933" opacity="0.9"/>` +
        `<circle cx="24" cy="${ch - 17}" r="12" fill="#334155" stroke="#64748b"/>` +
        `<text x="24" y="${ch - 12}" text-anchor="middle" font-size="14" font-weight="bold" fill="#ffffff">${esc(String(shot.stepIndex ?? ''))}</text>`
      const barClose = shot.showCaptions === false ? '' : '</g>'
      const capTexts = shot.showCaptions === false ? '' : playlist
        .map(
          (e, i) => {
            // The last entry holds forever: set-freeze instead of a fade-out.
            const opacityAnim = e.hold
              ? `<set attributeName="opacity" to="1" begin="${e.t0}ms" fill="freeze"/>`
              : at('opacity', '0;1;1;0', e.dur, e.t0, false)
            return (
              `<text data-captext="${i}" x="46" y="${ch - 12}" font-size="16" fill="#ffffff" opacity="${i === 0 ? 1 : 0}">` +
              opacityAnim +
              `${esc(e.text)}</text>`
            )
          }
        )
        .join('')
      return `${open}${enterAnims}${exitAnims}<g clip-path="url(#cc)">${shotInner(shot, bytes, cw, ch)}</g>${barOpen}${capTexts}${barClose}</g>`
    })
    .join('')

  return `${header}${body}${controls}</svg>`
}

/** Render the artifact as the static page layout SVG (no animation). */
export function renderStaticSvg(artifact, assetBytes = new Map(), params = {}) {
  artifact = normalize05(artifact)
  const canvas = artifact?.canvas ?? {}
  const originX = Number(canvas.x) || 0
  const originY = Number(canvas.y) || 0
  const cw = Math.round((Number(canvas.w) || 8.57) * PX_PER_INCH)
  const ch = Math.round((Number(canvas.h) || 4.49) * PX_PER_INCH)
  const layout = artifact?.layout ?? {}
  const shots = new Map()
  ;(artifact?.steps ?? []).forEach((step) =>
    (step?.shots ?? []).forEach((shot) => shots.set(shot?.file, { shot, step }))
  )
  const dIn = Number(params?.circleDiameter) || 0.3

  const header =
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${cw}" height="${ch}" viewBox="0 0 ${cw} ${ch}" data-mode="static">` +
    `<rect x="0" y="0" width="${cw}" height="${ch}" fill="#ffffff"/>`

  // Page inches -> canvas-relative px.
  const px = (pageInches) => (pageInches - originX) * PX_PER_INCH
  const py = (pageInches) => (pageInches - originY) * PX_PER_INCH

  const place = (kind) => {
    const p = layout[kind]
    if (!p) return ''
    const entry = shots.get(p?.shot) ?? {}
    const shot = entry.shot ?? {}
    const step = entry.step ?? {}
    const scale = Number(p.scale) || 0
    const x = px(Number(p.x) || 0)
    const y = py(Number(p.y) || 0)
    const W = Math.round((Number(p.w) || 0) * PX_PER_INCH)
    const H = Math.round((Number(p.h) || 0) * PX_PER_INCH)
    const bytes = assetBytes.get(p?.shot)
    const img = bytes
      ? `<image x="${x}" y="${y}" width="${W}" height="${H}" preserveAspectRatio="none" xlink:href="${dataUrl(bytes)}"/>`
      : `<rect x="${x}" y="${y}" width="${W}" height="${H}" fill="#dfe3e8" stroke="#9aa4af" stroke-dasharray="6 4"/>`
    // Step badge: the numbered circles are field-ordered in v0.5, so the shot
    // itself carries a badge naming the owning step (title, trimmed).
    const stepLabel = String(step?.title ?? '')
    const badgeText = (Number(step?.index) ? `${step.index}. ` : '') + stepLabel.slice(0, 12)
    const badgeW = 12 + badgeText.length * 11
    const badge =
      `<g data-step-badge="${esc(String(step?.index ?? ''))}">` +
      `<rect x="${fmt(x)}" y="${fmt(y)}" width="${fmt(Math.min(badgeW, W))}" height="22" fill="${MARK_RED}" fill-opacity="0.85"/>` +
      `<text x="${fmt(x + 6)}" y="${fmt(y + 15)}" font-size="12" font-weight="bold" fill="#ffffff">${esc(badgeText)}</text></g>`
    const Wpx = Number(shot?.nativeW) || 0
    const Hpx = Number(shot?.nativeH) || 0
    const boxes = (shot?.regions ?? [])
      .filter((r) => r?.scope !== 'motion')
      .map((r, i) => {
        const rect = Array.isArray(r?.rect) && r.rect.length === 4 ? r.rect : [0, 0, 0, 0]
        const l = Number(rect[0]) || 0
        const t = Number(rect[1]) || 0
        const rt = Number(rect[2]) || 0
        const bt = Number(rect[3]) || 0
        const m = Number(r?.margin) || 0
        const mx = m * Wpx * scale
        const my = m * Hpx * scale
        const bx = x + l * Wpx * scale - mx
        const by = y + t * Hpx * scale - my
        const bw = (rt - l) * Wpx * scale + 2 * mx
        const bh = (bt - t) * Hpx * scale + 2 * my
        return (
          `<rect data-region="${esc(String(r?.id ?? ''))}" x="${fmt(bx)}" y="${fmt(by)}" width="${fmt(bw)}" height="${fmt(bh)}" fill="${MARK_RED}" fill-opacity="0.1" stroke="${MARK_RED}" stroke-width="2"><title>${esc(String(r?.desc ?? ''))}</title></rect>` +
          circleFor(r, i, bx, by, bw, bh, Wpx * scale, Hpx * scale)
        )
      })
      .join('')
    return img + badge + boxes
  }

  // Numbered circle: placed outside the region (left, top, right, bottom
  // priority; sub-positions center/left/right), fully inside the image.
  const circleFor = (region, index, bx, by, bw, bh, imgW, imgH) => {
    if (region?.pin === false) return ''
    const rad = (dIn / 2) * PX_PER_INCH
    const gap = 8
    const num = String(index + 1)
    let cx = null
    let cy = null
    const mx = bx + bw / 2
    const my = by + bh / 2
    const fits = (x, y) => x - rad >= bx - rad * 0 && x + rad <= bx + imgW && y - rad >= by && y + rad <= by + imgH &&
      x - rad >= 0 && y - rad >= 0
    const cands = [
      [bx - rad - gap, my], [mx, by - rad - gap], [bx + bw + rad + gap, my], [mx, by + bh + rad + gap],
      [bx - rad - gap, by], [bx - rad - gap, by + bh],
      [mx - bw / 2, by - rad - gap], [bx + bw, by - rad - gap],
      [bx + bw + rad + gap, by], [bx + bw + rad + gap, by + bh],
      [mx, by + bh + rad + gap],
    ]
    for (const [x, y] of cands) {
      if (fits(x, y)) {
        cx = x
        cy = y
        break
      }
    }
    if (cx === null) return ''
    return (
      `<g data-circle="${esc(num)}">` +
      `<circle cx="${fmt(cx)}" cy="${fmt(cy)}" r="${fmt(rad)}" fill="${MARK_RED}" fill-opacity="0.85"/>` +
      `<text x="${fmt(cx)}" y="${fmt(cy + rad * 0.36)}" text-anchor="middle" font-size="${fmt(rad)}" font-weight="bold" fill="#ffffff">${esc(num)}</text></g>`
    )
  }

  return `${header}${place('big')}${place('small')}</svg>`
}

export function renderSvg(artifact, assetBytes = new Map(), params = {}, mode = 'motion') {
  return mode === 'static' ? renderStaticSvg(artifact, assetBytes, params) : renderMotionSvg(artifact, assetBytes, params)
}

// CLI entry
if (process.argv[1]?.endsWith('export-svg.js')) {
  const args = process.argv.slice(2)
  const artifactPath = args.find((a) => !a.startsWith('--'))
  if (!artifactPath) {
    console.error('usage: node export-svg.js <artifact.json> [--images-dir <dir>] [--out <file>] [--static]  (default --out: <artifactDir>/generate/{motion,static}.svg)')
    process.exit(2)
  }
  const get = (flag) => {
    const i = args.indexOf(flag)
    return i >= 0 ? args[i + 1] : undefined
  }
  const artifactDir = dirname(artifactPath)
  const artifact = JSON.parse(await readFile(artifactPath, 'utf8'))
  const imagesDir = get('--images-dir') ?? join(artifactDir, 'assets')
  const assetBytes = new Map()
  for (const step of artifact.steps ?? []) {
    for (const p of step.shots ?? []) {
      const bytes = await loadImageBytes(p.file, imagesDir, artifactDir)
      if (bytes) assetBytes.set(p.file, bytes)
    }
  }
  const isStatic = args.includes('--static')
  const svg = renderSvg(artifact, assetBytes, {}, isStatic ? 'static' : 'motion')
  // Default output: the artifact's output directory, under the generate/ subdir.
  const out = get('--out') ?? join(artifactDir, 'generate', isStatic ? 'static.svg' : 'motion.svg')
  await mkdir(dirname(out), { recursive: true })
  await writeFile(out, svg)
  console.error(`wrote ${out} (${svg.length} bytes)`)
}
