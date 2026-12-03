// Motion keyframe derivation for shot-compose v0.5. Pure functions, no I/O:
// structure facts (steps -> shots -> regions, normalized to the shot) come in,
// deterministic keyframe plan out. Exporters translate the plan into SMIL /
// OOXML timing and never make motion decisions themselves.
//
// Playback model (see docs/shot-compose/motion-v2.md):
// - Shots play one by one in array order across all steps.
// - Entering shot slides in while the previous shot exits simultaneously
//   (slide out, or fade when the previous shot was panned/zoomed).
// - Box reveal: boxReveal "all" fades every box together; "sequence" presents
//   boxes in order — first box fades or zoom-focuses; consecutive boxes
//   restore the image first, then fade in or focus-transfer to the next box.
// - Zoom focus: anchor = box center; anchors inside the core region get panned
//   out to 80% of the half-extent; the image scales around the anchor until
//   the box's longest edge reaches 50% of the image's corresponding edge.
// - The very last shot holds (boxes fade out only); boxes never persist
//   across shots.

function num(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}

function arr(v) {
  return Array.isArray(v) ? v : []
}

export const PX_PER_INCH = 96
export const DEFAULT_MOTION = {
  transitionMs: 750,
  fadeInMs: 750,
  fadeOutMs: 250,
  boxMoveMs: 750,
  imageMoveMs: 750,
  imageZoomMs: 750,
  zoomHoldMs: 1500,
  minShotMs: 4000,
  boxGapMs: 500,
  captions: true,
  captionMinMs: 2000
}
export const TRANSITION_STYLES = ['slideRight', 'slideLeft']

export function num2(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

/** Merge pack-level speeds with a step's optional overrides. */
export function effectiveMotion(step, params = {}) {
  const out = { ...DEFAULT_MOTION }
  for (const k of Object.keys(DEFAULT_MOTION)) {
    if (k === 'captions') {
      if (typeof params[k] === 'boolean') out[k] = params[k]
      if (typeof step?.motion?.[k] === 'boolean') out[k] = step.motion[k]
      continue
    }
    const p = num2(params[k])
    if (p !== null) out[k] = p
    const o = num2(step?.motion?.[k])
    if (o !== null) out[k] = o
  }
  return out
}


/**
 * v0.5 adapter: regions (normalized rects) -> boxes (shot-local native px).
 * Everything downstream of the exporters keeps consuming boxes; regions are
 * the storage format. Also maps camera onto the box for future use and clears
 * circles (numbered circles are renderer-derived in v0.5).
 */
export function normalize05(artifact) {
  if (!artifact || !Array.isArray(artifact.steps)) return artifact
  const steps = artifact.steps.map((step) => {
    if (!Array.isArray(step?.shots)) return step
    const shots = step.shots.map((shot) => {
      if (!Array.isArray(shot?.regions) || shot.regions.length === 0) return shot
      const W = Number(shot.nativeW) || 1
      const H = Number(shot.nativeH) || 1
      const boxes = shot.regions.map((r) => {
        const rect = Array.isArray(r?.rect) && r.rect.length === 4 ? r.rect : [0, 0, 0, 0]
        const num = (v) => Number(v) || 0
        const m = num(r?.margin)
        return {
          id: r.id,
          desc: r.desc ?? r.label ?? '',
          label: r.label,
          x: rect[0] * W,
          y: rect[1] * H,
          w: (rect[2] - rect[0]) * W,
          h: (rect[3] - rect[1]) * H,
          marginX: m * W,
          marginY: m * H,
          scope: r.scope ?? 'both',
          present: r.present ?? 'fade',
          camera: r.camera,
          pin: r.pin,
        }
      })
      return { ...shot, boxes, regions: shot.regions, circles: [] }
    })
    return { ...step, shots }
  })
  return { ...artifact, steps }
}

/** Drawn rect of a box in shot-local native pixels (grown by margin per axis; marginX/marginY are native px, legacy uniform margin falls back for both). */
export function boxRectPx(box) {
  const hasAxis = (v) => typeof v === 'number' && Number.isFinite(v)
  const mx = hasAxis(box?.marginX) ? box.marginX : num(box?.margin)
  const my = hasAxis(box?.marginY) ? box.marginY : num(box?.margin)
  return {
    x: (num(box?.x) || 0) - mx,
    y: (num(box?.y) || 0) - my,
    w: (num(box?.w) || 0) + 2 * mx,
    h: (num(box?.h) || 0) + 2 * my
  }
}

/** Anchor core-region analysis + zoom factor for one box on one shot. */
export function zoomFocus(shot, box) {
  const W = num(shot?.nativeW) || 0
  const H = num(shot?.nativeH) || 0
  const r = boxRectPx(box)
  // Zoom so the box's longest relative edge reaches 50% of the image edge
  // (never below 1 — a wide box fades in place without zooming).
  let scale = 0.5 / Math.max(r.w / W, r.h / H)
  if (!Number.isFinite(scale) || scale <= 1) scale = 1
  // Anchor & movement by zone:
  // - OUTER zone (box clearly off-centre): the anchor is the box's OUTER
  //   corner (the edge nearest the image edge it sits by); the image expands
  //   toward the opposite side — inward, toward the canvas — with no pan.
  // - CENTRE zone: no distinct direction available, so the image is first
  //   pushed OUTWARD a little (in the box's offset direction), reserving the
  //   room the stretch will use; the zoom then magnifies symmetrically about
  //   the (now slightly offset) box centre.
  const cx = r.x + r.w / 2
  const cy = r.y + r.h / 2
  const dx = cx - W / 2
  const dy = cy - H / 2
  const CENTER = Math.abs(dx) <= W * 0.18 && Math.abs(dy) <= H * 0.18
  let anchor
  let pan
  if (CENTER) {
    const kx = Math.max(1, Math.round(W * 0.06))
    const ky = Math.max(1, Math.round(H * 0.06))
    anchor = { x: cx, y: cy }
    pan = { x: (dx >= 0 ? 1 : -1) * kx, y: (dy >= 0 ? 1 : -1) * ky }
  } else {
    // Inset the outer anchor so the expanded box keeps a safe margin from the
    // canvas edge (it would otherwise hug the edge — at the bottom that sits
    // behind the caption bar and gets covered).
    const mx = Math.round(W * 0.012)
    const myTop = Math.round(H * 0.012)
    const myBottom = Math.round(H * 0.091) // margin + caption bar (34px of 431)
    anchor = {
      x: dx < 0 ? r.x + mx : r.x + r.w - mx,
      y: dy < 0 ? r.y + myTop : r.y + r.h - myBottom
    }
    pan = { x: 0, y: 0 }
  }
  // A box that needs no zoom must not move at all.
  if (!(scale > 1)) pan = { x: 0, y: 0 }
  return { rect: r, anchor, panTarget: anchor, pan, scale }
}

/** Motion-scope boxes of a shot, in playback order. */
export function motionBoxes(shot) {
  return arr(shot?.boxes)
    .filter((b) => b?.scope !== 'static') // motion | both | default(both)
    .map((b) => ({ ...b, _rect: boxRectPx(b) }))
}

/**
 * Build the full playback plan. params carries the effective pack-level
 * speeds; step.motion overrides win.
 */
export function buildPlayback(artifact, params = {}) {
  artifact = normalize05(artifact)
  // Canvas geometry for safe-area clamping of zoom anchors (caption bar sits
  // in the bottom 34px; keep a 6px margin off the other edges).
  const canvasW = ((params?.canvasW ?? 8.57) * PX_PER_INCH)
  const canvasH = ((params?.canvasH ?? 4.49) * PX_PER_INCH)
  const SAFE = { x0: 6, y0: 6, x1: canvasW - 6, y1: canvasH - 40 }

  const steps = arr(artifact?.steps)
  const shots = []
  let t = 0
  let first = true
  let lastShot = null
  steps.forEach((step) => {
    const motion = effectiveMotion(step, params)
    arr(step?.shots).forEach((shot) => {
      const shotMotion = { ...motion }
      const boxes = motionBoxes(shot)
      const entry = {
        file: shot?.file,
        nativeW: num(shot?.nativeW) || 1,
        nativeH: num(shot?.nativeH) || 1,
        stepIndex: num(step?.index),
        boxes,
        circles: arr(shot?.circles),
        subtitle: String(step?.subtitle ?? step?.title ?? ''),
        description: String(step?.description ?? ''),
        enter: null,
        exit: null,
        transforms: [],
        boxEvents: [],
        captions: []
      }
      if (!first) {
        // Entering: slide in; previous shot exits simultaneously. Direction
        // follows the shot's upcoming zoom pan so the enter slide and the
        // zoom move in ONE continuous direction (no enter-right-then-pan-left
        // reversal). No zoom -> default slideRight.
        const firstZoomBox = arr(shot.boxes).find((b) => b?.present === 'zoom')
        const zf = firstZoomBox ? zoomFocus(shot, firstZoomBox) : null
        const pansLeft = zf ? zf.pan.x < 0 : false
        entry.enter = { t0: t, dur: motion.transitionMs, style: pansLeft ? 'slideLeft' : 'slideRight' }
        if (lastShot) {
          // "Moved" = still panned/zoomed at exit time (a restored image slides).
          const moved = lastShot.transformed === true
          lastShot.exit = {
            t0: t,
            dur: moved ? motion.fadeOutMs : motion.transitionMs,
            style: moved ? 'fade' : 'slideRight'
          }
        }
        t += motion.transitionMs
      } else {
        first = false
      }
      entry.visibleFrom = t

      let focused = null
      let prevRect = null
      let transformed = false
      // Box reveal. Each box drives its own choreography via present:
      // - fade (default): the box fades in in place — after the image has
      //   restored if the previous box zoomed; no movement.
      // - zoom: the box fades in and the image pans/zooms to frame it, held
      //   >= zoomHoldMs; the box fades out together with the restore.
      // Boxes appear one at a time in array order.
      if (boxes.length > 0) {
        boxes.forEach((box, bi) => {
          const focus = zoomFocus(shot, box)
          // Anchor safe-area clamp: a box hugging the image bottom would keep
          // its fixed edge behind the caption bar; lift/clamp the anchor into
          // the safe canvas area and turn the shift into a small pan.
          if (focus.scale > 1) {
            // Clamp the FINAL (post-zoom) box rect into the canvas safe area —
            // a box hugging the image bottom would otherwise keep its fixed
            // edge behind the caption bar; the correction becomes a small pan.
            const dr = displayRect(shot, canvasW, canvasH)
            if (dr.scale > 0) {
              const aX = dr.x + focus.anchor.x * dr.scale
              const aY = dr.y + focus.anchor.y * dr.scale
              const r = focus.rect
              const L = dr.x + r.x * dr.scale
              const R = dr.x + (r.x + r.w) * dr.scale
              const T = dr.y + r.y * dr.scale
              const B = dr.y + (r.y + r.h) * dr.scale
              const fin = sval => aX + focus.scale * (sval - aX)
              const finY = sval => aY + focus.scale * (sval - aY)
              let dX = 0
              let dY = 0
              if (fin(R) > SAFE.x1) dX -= fin(R) - SAFE.x1
              if (fin(L) < SAFE.x0) dX += SAFE.x0 - fin(L)
              if (finY(B) > SAFE.y1) dY -= finY(B) - SAFE.y1
              if (finY(T) < SAFE.y0) dY += SAFE.y0 - finY(T)
              focus.pan.x += dX / dr.scale
              focus.pan.y += dY / dr.scale
            }
          }
          if (transformed) {
            // A zoomed image restores before the next box appears; the
            // focused box fades out together with the restore.
            if (boxes.length > bi + 1) t += motion.boxGapMs
            const restoreDur = Math.max(motion.imageMoveMs, motion.imageZoomMs)
            entry.transforms.push({ kind: 'restore', t0: t, dur: restoreDur })
            if (focused) entry.boxEvents.push({ kind: 'blur', t0: t, dur: 300, box: focused })
            focused = null
            t += restoreDur
            transformed = false
          }
          entry.boxEvents.push({ kind: 'fadeIn', t0: t, dur: motion.fadeInMs, box })
          const isZoom = box?.present === 'zoom'
          const focusCaptionDur = Math.max(
            motion.captionMinMs,
            motion.fadeInMs + (isZoom ? motion.imageMoveMs + motion.imageZoomMs : motion.boxGapMs) + 600
          )
          if (motion.captions && String(box?.desc ?? '').trim() !== '') {
            entry.captions.push({ t0: t, dur: focusCaptionDur, text: String(box?.desc ?? '') })
          }
          t += motion.fadeInMs
          if (isZoom) {
            // Pan and zoom share ONE start time: the exporter folds them into
            // a single pan+scale glide. Advancing the clock between them left
            // a dead beat (box visible, camera idle) right before the move —
            // the stop-and-go read that felt like wobble.
            // Pre-shift (short) then stretch: the pan reserves the room the
            // zoom is about to need, so the box ends centred instead of
            // biased toward the stretch side.
            const shiftDur = Math.round(motion.imageMoveMs * 0.4)
            if (focus.pan.x !== 0 || focus.pan.y !== 0) {
              entry.transforms.push({ kind: 'pan', t0: t, dur: shiftDur, pan: focus.pan })
              t += shiftDur
            }
            if (focus.scale > 1) {
              entry.transforms.push({ kind: 'zoom', t0: t, dur: motion.imageZoomMs, scale: focus.scale, anchor: focus.anchor })
              t += motion.imageZoomMs
            }
            // Hold the zoomed framing at least zoomHoldMs before restoring.
            if (boxes.length > bi + 1) t += motion.zoomHoldMs
            focused = box
            transformed = true
          } else if (boxes.length > bi + 1) {
            t += motion.boxGapMs
          }
        })
        entry.transformed = transformed
      } else {
        entry.transformed = false
      }
      // Captions must dwell: the next shot may not enter until the last
      // caption has been visible for captionMinMs.
      const lastCaptionEnd = Math.max(0, ...entry.captions.map((c) => c.t0 + c.dur))
      if (lastCaptionEnd > t) t = lastCaptionEnd
      entry.lastCaptionEnd = lastCaptionEnd
      // Minimum dwell: the shot stays on screen at least minShotMs from the
      // end of its entrance, covering all box animations.
      t = Math.max(t, entry.visibleFrom + motion.minShotMs)
      entry.minShotMs = shotMotion.minShotMs
      entry.showCaptions = shotMotion.captions
      entry.captionMinMs = shotMotion.captionMinMs
      entry.visibleUntil = null
      shots.push(entry)
      lastShot = entry
    })
  })

  // Exits: the last shot holds — only its boxes fade out at the very end.
  // The hold never starts before the shot's minimum dwell has elapsed.
  if (lastShot) {
    const boxEnd = Math.max(
      0,
      ...lastShot.boxEvents.map((e) => e.t0 + e.dur)
    )
    const holdStart = Math.max(boxEnd, lastShot.lastCaptionEnd ?? 0, (lastShot.visibleFrom ?? 0) + (lastShot.minShotMs ?? DEFAULT_MOTION.minShotMs))
    // Final shot holds indefinitely: image and boxes stay, nothing fades.
    lastShot.exit = { t0: holdStart, dur: 0, style: 'holdBoxes' }
    lastShot.visibleUntil = holdStart
    // Every earlier shot's visibleUntil ends when its exit animation ends.
    for (let i = 0; i < shots.length - 1; i++) {
      const e = shots[i].exit
      shots[i].visibleUntil = e ? e.t0 + e.dur : shots[i + 1].enter.t0
    }
    const lastEvent = Math.max(
      lastShot.exit.t0 + lastShot.exit.dur,
      ...shots.map((s) => (s.exit ? s.exit.t0 + s.exit.dur : 0))
    )
    shots.totalMs = Math.max(t, lastEvent)
  }
  const totalMs = shots.totalMs ?? t
  return { shots, totalMs, motion: DEFAULT_MOTION }
}

/** Display rect of a shot fitted (contain) into a canvas of px w×h. */
export function displayRect(shot, canvasW, canvasH) {
  const ds = Math.min(canvasW / shot.nativeW, canvasH / shot.nativeH)
  const w = shot.nativeW * ds
  const h = shot.nativeH * ds
  return { x: (canvasW - w) / 2, y: (canvasH - h) / 2, w, h, scale: ds }
}

/**
 * Single caption-bar playlist for one shot: the step subtitle fills the gaps,
 * zoom-focus captions override their segments, every entry dwells >=
 * captionMinMs (short gaps are absorbed into the previous entry), and the
 * last entry extends to the end of the shot. Renderers draw ONE bar with ONE
 * badge and switch the text per entry — no stacked/flickering bars.
 */
export function captionPlaylist(shot) {
  if (shot.showCaptions === false) return []
  const min = shot.captionMinMs ?? 2000
  const from = shot.visibleFrom ?? 0
  const until = shot.visibleUntil ?? Infinity
  // Parent-child semantics: box descriptions (desc) are the primary track.
  // The step description only fills shots whose boxes carry no descs at all.
  const hasBoxDesc = arr(shot.boxes).some((b) => String(b?.desc ?? '').trim() !== '')
  const filler = hasBoxDesc ? null : (shot.description ?? shot.subtitle ?? '')
  if (!hasBoxDesc) {
    // Holds forever like every final entry — the last caption never fades.
    return Number.isFinite(until) && until > from
      ? [{ text: filler, t0: from, dur: Infinity, hold: true }]
      : []
  }
  const caps = arr(shot.captions)
    .map((c) => ({ text: String(c.text ?? ''), t0: Math.max(Number(c.t0) || 0, from), t1: (Number(c.t0) || 0) + (Number(c.dur) || 0) }))
    .sort((a, b) => a.t0 - b.t0)
  // Enforce the minimum dwell per caption.
  for (const c of caps) if (c.t1 - c.t0 < min) c.t1 = c.t0 + min
  // Push subsequent captions past overlaps.
  for (let i = 1; i < caps.length; i++) {
    if (caps[i].t0 < caps[i - 1].t1) {
      caps[i].t0 = caps[i - 1].t1
      caps[i].t1 = Math.max(caps[i].t1, caps[i].t0 + min)
    }
  }
  for (const c of caps) c.t1 = Math.min(c.t1, until)
  // Merge: gaps between box captions stay empty (no step text) unless this
  // shot has no box descs at all, in which case the description fills it.
  const entries = []
  let cur = from
  for (const c of caps) {
    if (c.t0 <= cur) {
      const last = entries[entries.length - 1]
      if (last && last.text === c.text) { last.t1 = Math.max(last.t1 ?? 0, c.t1); cur = Math.max(cur, c.t1); continue }
      // Caption starts while we are still in a filler that is too short: trim
      // the filler and start the caption now.
      if (entries.length > 0) last.t1 = c.t0
      entries.push({ text: c.text, t0: Math.max(c.t0, cur), t1: Math.max(c.t1, Math.max(c.t0, cur) + min) })
      cur = entries[entries.length - 1].t1
      continue
    }
    if (c.t0 - cur >= min && filler) {
      entries.push({ text: filler, t0: cur, t1: c.t0 })
    } else if (entries.length > 0) {
      entries[entries.length - 1].t1 = c.t0 // absorb short filler into previous
    }
    entries.push({ text: c.text, t0: Math.max(c.t0, cur), t1: Math.max(c.t1, Math.max(c.t0, cur) + min) })
    cur = entries[entries.length - 1].t1
  }
  // The final entry never disappears — like the final shot's boxes, the last
  // caption stays on screen (hold: true, infinite dwell).
  if (entries.length > 0) {
    const last = entries[entries.length - 1]
    entries[entries.length - 1] = { text: last.text, t0: last.t0, dur: Infinity, hold: true }
  }
  return entries.map((e) => ({ text: e.text, t0: e.t0, dur: Math.max(1, e.t1 - e.t0), hold: e.hold === true }))
}

/**
 * Fail-loud structural validation of a keyframe plan (the interchange
 * contract between motion-lib and every renderer). Deterministic, zero
 * dependencies; renderers call it at entry so a corrupted plan throws
 * instead of silently mis-rendering.
 */
export function validatePlan(plan) {
  const issues = []
  const shots = arr(plan?.shots)
  if (shots.length === 0) issues.push('plan.shots is empty')
  if (!(Number.isFinite(plan?.totalMs) && plan.totalMs > 0)) issues.push('plan.totalMs must be a positive finite number')
  const BOX_EVENT_KINDS = ['fadeIn', 'fadeAll', 'focus', 'blur', 'transfer']
  const TRANSFORM_KINDS = ['pan', 'zoom', 'restore']
  const EXIT_STYLES = ['slideRight', 'slideLeft', 'fade', 'holdBoxes']
  shots.forEach((s, i) => {
    const at = `shots[${i}](${s?.file ?? '?'})`
    if (typeof s?.file !== 'string' || s.file === '') issues.push(`${at}.file must be a non-empty string`)
    if (!(Number.isFinite(s?.nativeW) && s.nativeW > 0) || !(Number.isFinite(s?.nativeH) && s.nativeH > 0)) issues.push(`${at}.nativeW/nativeH must be positive numbers`)
    if (!(Number.isFinite(s?.visibleFrom) && Number.isFinite(s?.visibleUntil))) issues.push(`${at}.visibleFrom/visibleUntil must be finite numbers`)
    if (s.visibleUntil < s.visibleFrom) issues.push(`${at}.visibleUntil < visibleFrom`)
    if (s.enter && (!(Number.isFinite(s.enter.t0) && Number.isFinite(s.enter.dur)) || !TRANSFORM_STYLES.includes(s.enter.style))) issues.push(`${at}.enter invalid`)
    if (!s.exit || !(Number.isFinite(s.exit.t0) && Number.isFinite(s.exit.dur)) || !EXIT_STYLES.includes(s.exit.style)) issues.push(`${at}.exit invalid`)
    for (const tr of arr(s?.transforms)) {
      if (!TRANSFORM_KINDS.includes(tr?.kind)) issues.push(`${at}.transforms: unknown kind ${JSON.stringify(tr?.kind)}`)
      if (!Number.isFinite(tr?.t0) || !Number.isFinite(tr?.dur) || tr.dur <= 0) issues.push(`${at}.transforms[${tr?.kind}]: t0/dur must be positive finite numbers`)
      if (tr.kind === 'pan' && (!Number.isFinite(tr.pan?.x) || !Number.isFinite(tr.pan?.y))) issues.push(`${at}.transforms[pan]: pan.x/y must be finite`)
      if (tr.kind === 'zoom' && !(Number.isFinite(tr.scale) && tr.scale > 1)) issues.push(`${at}.transforms[zoom]: scale must be > 1`)
    }
    for (const ev of arr(s?.boxEvents)) {
      if (!BOX_EVENT_KINDS.includes(ev?.kind)) issues.push(`${at}.boxEvents: unknown kind ${JSON.stringify(ev?.kind)}`)
      if (!Number.isFinite(ev?.t0) || !Number.isFinite(ev?.dur) || ev.dur <= 0) issues.push(`${at}.boxEvents[${ev?.kind}]: t0/dur must be positive finite numbers`)
      if ((ev.kind === 'fadeIn' || ev.kind === 'transfer') && !ev.box) issues.push(`${at}.boxEvents[${ev.kind}]: missing box`)
      if (ev.kind === 'transfer' && !ev.fromRect) issues.push(`${at}.boxEvents[transfer]: missing fromRect`)
    }
    if (typeof s?.showCaptions !== 'boolean') issues.push(`${at}.showCaptions must be a boolean`)
    if (!Number.isFinite(s?.captionMinMs)) issues.push(`${at}.captionMinMs must be a finite number`)
    if (!Number.isFinite(s?.minShotMs)) issues.push(`${at}.minShotMs must be a finite number`)
  })
  return issues
}

const TRANSFORM_STYLES = ['slideRight', 'slideLeft']

export function fmt(n) {
  return String(Math.round(n * 1000) / 1000)
}

export function esc(s) {
  return String(s)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}
