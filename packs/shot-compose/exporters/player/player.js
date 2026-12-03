// shot-compose interactive player runtime.
// Exports mountPlayer(root, payload). Payload shape:
// {
//   operation,
//   chapter?: { title },   // context passed by the embedding host (walkthrough)
//   course?: { title },
//   config: { fullMs, focusMs, stepMs, maxZoom, theme: { text, marker } },
//   steps: [{ index, title, description, shots: [{ file, src, nativeW, nativeH,
//     regions: [{ id, label, desc, rect:[l,t,r,b], pin?:[x,y]|false }] }] }]
// }
// Images resolve via src (already made relative by the exporter).
//
// The player is a COMPONENT LIBRARY: the host page provides placeholder
// elements tagged data-sc="canvas" (width/height set by the host),
// data-sc="fields" (width/height by host), data-sc="step-pos" (inline
// element), data-sc="original" (a button; host styles it), data-sc="foot"
// (width by host), plus narrative placeholders data-sc="operation",
// data-sc="chapter", data-sc="course" (static) and data-sc="step-title",
// data-sc="step-desc" (re-filled on every step change). mountPlayer fills the
// placeholders it finds inside root. When root has no placeholders, a default
// demo layout is built inside root — that is what the exported
// xx-player.html demo page uses.

export function mountPlayer(root, payload) {
  // UI strings: resolved at render time from payload.config.lang (set by the
  // exporter's --lang); falls back to the host page <html lang>. zh default.
  const LANG_EN = /^(en)/i.test(String(payload?.config?.lang ?? (typeof document !== 'undefined' ? document.documentElement?.lang || '' : '')))
  const STR = LANG_EN ? {
  shotPrev: '‹ Prev shot', shotNext: 'Next shot ›',
  playSegment: '▷ Play segment', playAll: '▷▶ Play all', pause: '⏸ Pause',
  original: 'Original size ↗', pos: (i, n) => `Step ${i} / ${n}`,
  dialogTitle: 'Original screenshot', dialogNative: 'Toggle native size', dialogClose: 'Close ×',
  chooseStep: 'Choose step',
} : {
  shotPrev: '‹ 上一张', shotNext: '下一张 ›',
  playSegment: '▷ 播放本段', playAll: '▷▶ 播放全部', pause: '⏸ 暂停',
  original: '放大原图 ↗', pos: (i, n) => `第 ${i} 步 / 共 ${n} 步`,
  dialogTitle: '原始截图', dialogNative: '切换原始尺寸', dialogClose: '关闭 ×',
  chooseStep: '选择步骤',
}
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
  const cfg = {
    fullMs: 1200,
    focusMs: 2600,
    stepMs: 600,
    maxZoom: 4,
    panSkipRatio: 0.1,
    zoomSkipRatio: 0.5,
    ...(payload.config ?? {}),
  }
  const steps = payload.steps ?? []
  const reduced = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches

  // Theme: two colors — text/primary (ink) and marker (focus field border +
  // circle). Everything else is a variant of these. Accept hex or rgb() for
  // marker; normalize to an "r, g, b" triplet so CSS can build alpha variants.
  function normalizeMarker(v) {
    const s = String(v ?? '').trim()
    let m = s.match(/^#([0-9a-f]{6})$/i)
    if (m) {
      const n = parseInt(m[1], 16)
      return `${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}`
    }
    m = s.match(/(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/)
    if (m) return `${m[1]}, ${m[2]}, ${m[3]}`
    return null
  }
  function applyTheme(el) {
    const theme = cfg.theme ?? {}
    if (theme.text) el.style.setProperty('--sc-ink', theme.text)
    const marker = normalizeMarker(theme.marker)
    if (marker) el.style.setProperty('--sc-marker-rgb', marker)
  }

  const state = { step: 0, shot: 0, region: -1, focused: false, playing: false, timer: null, playToken: 0, playMode: 'segment' }

  // --- placeholders -------------------------------------------------------
  const supplied = new Map()
  root.querySelectorAll('[data-sc]').forEach((el) => supplied.set(el.dataset.sc, el))

  if (supplied.size === 0) {
    // Default demo layout: build the placeholders, then fall through.
    root.classList.add('sc-player')
    root.innerHTML = `
      <div class="sc-head">
        <span class="sc-op">${esc(payload.operation)}</span>
        <span data-sc="step-pos"></span>
        <button data-sc="original"></button>
      </div>
      <div class="sc-body">
        <div data-sc="fields"></div>
        <div data-sc="canvas"></div>
      </div>
      <div data-sc="foot"></div>`
    root.querySelectorAll('[data-sc]').forEach((el) => supplied.set(el.dataset.sc, el))
  }

  function take(kind, html, cls) {
    const host = supplied.get(kind)
    if (!host) return null
    host.classList.add(cls)
    // A host may compose a component from its own nested placeholders (e.g.
    // fields built from step-title / region-list placeholders) — keep its
    // markup in that case, tag each nested placeholder with its component
    // class, and skip the default inner HTML.
    const nested = host.querySelector('[data-sc]')
    if (!nested) host.innerHTML = html
    else host.querySelectorAll('[data-sc]').forEach((el) => el.classList.add(`sc-${el.dataset.sc}`))
    applyTheme(host)
    return host
  }

  const canvasEl = take('canvas', `
      <div class="sc-viewport"><div class="sc-layer"></div></div>
      <div class="sc-shot-pager">
        <button data-act="shot-prev">${STR.shotPrev}</button>
        <button data-act="shot-next">${STR.shotNext}</button>
      </div>`, 'sc-canvas')
  const fieldsEl = take('fields', `
      <h3 class="sc-step-title"></h3>
      <p class="sc-step-desc"></p>
      <div class="sc-region-list"></div>
      <p class="sc-region-desc"></p>`, 'sc-fields')
  const footEl = take('foot', `
      <div class="sc-steps"></div>
      <div class="sc-play">
        <button data-act="play-segment">${STR.playSegment}</button>
        <button data-act="play-all">${STR.playAll}</button>
        <span class="sc-progress"><i></i></span>
      </div>`, 'sc-foot')

  const posEl = supplied.get('step-pos')
  if (posEl) applyTheme(posEl)
  const originalEl = supplied.get('original')
  if (originalEl) {
    if (!originalEl.textContent.trim()) originalEl.textContent = STR.original
    applyTheme(originalEl)
  }

  // Static narrative placeholders: filled once from the payload and context.
  // chapter / course come from payload.chapter / payload.course when the
  // embedding host (e.g. the walkthrough document) passes them in.
  const staticFill = { operation: payload.operation, chapter: payload.chapter?.title, course: payload.course?.title }
  for (const [kind, value] of Object.entries(staticFill)) {
    root.querySelectorAll(`[data-sc="${kind}"]`).forEach((el) => {
      if (value !== undefined && value !== '') el.textContent = value
      applyTheme(el)
    })
  }

  // Dynamic narrative placeholders: re-filled on every step change. A host can
  // place any number of these anywhere; the fields component carries its own
  // internal copies.
  const dynamic = (kind) => {
    const list = [...root.querySelectorAll(`[data-sc="${kind}"]`)]
    const inner = fieldsEl?.querySelector(kind === 'step-title' ? '.sc-step-title' : '.sc-step-desc')
    if (inner && !list.includes(inner)) list.push(inner)
    return list
  }
  const stepTitleEls = dynamic('step-title')
  const stepDescEls = dynamic('step-desc')

  const layer = canvasEl?.querySelector('.sc-layer')
  const viewport = canvasEl?.querySelector('.sc-viewport')
  const regionList = fieldsEl?.querySelector('.sc-region-list, [data-sc="region-list"]')
  const regionDesc = fieldsEl?.querySelector('.sc-region-desc, [data-sc="region-desc"]')
  const els = {
    pos: posEl,
    stepTitleEls,
    stepDescEls,
    regionList,
    regionDesc,
    progress: footEl?.querySelector('.sc-progress i'),
    pagerPrev: canvasEl?.querySelector('[data-act="shot-prev"]'),
    pagerNext: canvasEl?.querySelector('[data-act="shot-next"]'),
    playSegment: footEl?.querySelector('[data-act="play-segment"]'),
    playAll: footEl?.querySelector('[data-act="play-all"]'),
  }

  const currentStep = () => steps[state.step]
  const currentShot = () => currentStep()?.shots?.[state.shot]
  const regions = () => currentShot()?.regions ?? []

  // --- layout -----------------------------------------------------------

  function cameraOf(shot, region) {
    const [l, t, r, b] = region.rect
    const W = shot.nativeW
    const H = shot.nativeH
    const marginX = (r - l) * 0.12
    const marginY = (b - t) * 0.12
    // Framing size always follows the region; what pan-skip changes is the
    // framing CENTER: near the image center we zoom in place instead of panning.
    const w = Math.min(1, (r - l) + 2 * marginX)
    const h = Math.min(1, (b - t) + 2 * marginY)
    const cx = ((l + r) / 2) * W
    const cy = ((t + b) / 2) * H
    const panDist = Math.hypot(cx - W / 2, cy - H / 2)
    const skipPan = panDist < Math.hypot(W, H) * (cfg.panSkipRatio ?? 0.1)
    const centerX = skipPan ? 0.5 : (l + r) / 2
    const centerY = skipPan ? 0.5 : (t + b) / 2
    const camL = Math.max(0, Math.min(1 - w, centerX - w / 2))
    const camT = Math.max(0, Math.min(1 - h, centerY - h / 2))
    return [camL, camT, camL + w, camT + h]
  }

  function applyTransform(animated = true) {
    const shot = currentShot()
    if (!shot) return
    const vw = viewport.clientWidth
    const vh = viewport.clientHeight
    if (!vw || !vh) return
    const fit = Math.min(vw / shot.nativeW, vh / shot.nativeH)
    let scale = fit
    let tx = (vw - shot.nativeW * fit) / 2
    let ty = (vh - shot.nativeH * fit) / 2
    const region = regions()[state.region]
    if (state.focused && region) {
      // Zoom-skip: a region spanning a large share of the image side is
      // already readable at fullpage zoom; stay put.
      const [l, t, r, b] = region.rect
      const skip = (r - l) >= (cfg.zoomSkipRatio ?? 0.5) || (b - t) >= (cfg.zoomSkipRatio ?? 0.5)
      if (!skip) {
        const cam = cameraOf(shot, region)
        const camW = (cam[2] - cam[0]) * shot.nativeW
        const camH = (cam[3] - cam[1]) * shot.nativeH
        scale = Math.min(vw / camW, vh / camH, cfg.maxZoom * fit)
        const cx = ((cam[0] + cam[2]) / 2) * shot.nativeW
        const cy = ((cam[1] + cam[3]) / 2) * shot.nativeH
        tx = vw / 2 - cx * scale
        ty = vh / 2 - cy * scale
      }
    }
    root.classList.toggle('no-anim', !animated || reduced())
    layer.style.transform = `translate(${tx}px, ${ty}px) scale(${scale})`
    viewport.classList.toggle('zoomed', scale > fit * 1.01)
    paintOverlay(scale, tx, ty, vw, vh)
  }

  // Markers live inside the transformed layer, so their positions are
  // layer-local native pixels — the layer's transform places them on screen.
  // Sizes are divided by the current scale so circle, border and font keep a
  // constant on-screen size at every zoom level. Markers render only while a
  // region is being presented (state.region >= 0); the fullpage view is clean.
  function paintOverlay(scale, tx, ty, vw, vh) {
    layer.querySelectorAll('.sc-circle, .sc-region-box').forEach((el) => el.remove())
    const shot = currentShot()
    const region = regions()[state.region]
    if (!shot || !region) return
    const R = PIN_RADIUS / scale
    const c = PIN_CLEARANCE / scale
    const [l, t, r, b] = region.rect
    const m = Number(region.margin) || 0
    const mx = m * shot.nativeW
    const my = m * shot.nativeH
    const box = document.createElement('div')
    box.className = 'sc-region-box'
    box.style.left = l * shot.nativeW - mx + 'px'
    box.style.top = t * shot.nativeH - my + 'px'
    box.style.width = (r - l) * shot.nativeW + 2 * mx + 'px'
    box.style.height = (b - t) * shot.nativeH + 2 * my + 'px'
    box.style.borderWidth = Math.max(1.5, 2 / scale) + 'px'
    box.style.borderRadius = 3 / scale + 'px'
    layer.append(box)
    // Placement is judged in screen space against the current viewport, so a
    // zoomed camera never pushes the circle out of view.
    const view = { x: tx, y: ty, w: vw, h: vh, scale }
    const pos = circlePosition(shot, region, R, c, view)
    if (!pos) return
    const circle = document.createElement('span')
    circle.className = 'sc-circle'
    circle.textContent = String(state.region + 1)
    circle.style.left = pos[0] + 'px'
    circle.style.top = pos[1] + 'px'
    circle.style.width = 2 * R + 'px'
    circle.style.height = 2 * R + 'px'
    circle.style.fontSize = 14 / scale + 'px'
    circle.style.borderWidth = 2 / scale + 'px'
    layer.append(circle)
  }

  // Screen-space circle radius and clearance; converted to native px by the
  // caller so placement checks stay correct at any zoom level.
  const PIN_CLEARANCE = 26
  const PIN_RADIUS = 14

  // Circle placement: outside the box with a clearance, direction priority
  // left → top → right → bottom; along the chosen edge try center, then the
  // box-aligned corners (左中右 for top/bottom, 上中下 for left/right).
  // Constraints, all checked in screen space against the viewport after the
  // current transform: the whole circle stays inside the image, and fully
  // inside the viewport. An explicit pin override is honored only while it
  // remains visible; otherwise the algorithm takes over. If nothing fits,
  // the circle is omitted.
  function circlePosition(shot, region, R, c, view) {
    const inView = (x, y) => {
      const sx = view.x + x * view.scale
      const sy = view.y + y * view.scale
      return sx - R * view.scale >= 0 && sx + R * view.scale <= view.w && sy - R * view.scale >= 0 && sy + R * view.scale <= view.h
    }
    if (Array.isArray(region.pin)) {
      const pos = [region.pin[0] * shot.nativeW, region.pin[1] * shot.nativeH]
      if (inView(pos[0], pos[1])) return pos
    }
    if (region.pin === false) return null
    const [l, t, r, b] = region.rect
    const x0 = l * shot.nativeW
    const y0 = t * shot.nativeH
    const x1 = r * shot.nativeW
    const y1 = b * shot.nativeH
    const W = shot.nativeW
    const H = shot.nativeH
    const xm = (x0 + x1) / 2
    const ym = (y0 + y1) / 2
    const edges = [
      { x: x0 - c, y: [ym, y0, y1] },
      { y: y0 - c, x: [xm, x0, x1] },
      { x: x1 + c, y: [ym, y0, y1] },
      { y: y1 + c, x: [xm, x0, x1] },
    ]
    const inImage = (x, y) => x - R >= 0 && x + R <= W && y - R >= 0 && y + R <= H
    for (const edge of edges) {
      const xs = Array.isArray(edge.x) ? edge.x : [edge.x]
      const ys = Array.isArray(edge.y) ? edge.y : [edge.y]
      for (const x of xs) {
        for (const y of ys) {
          if (inImage(x, y) && inView(x, y)) return [x, y]
        }
      }
    }
    return null
  }

  // --- rendering --------------------------------------------------------

  function renderStep() {
    const step = currentStep()
    if (els.pos) els.pos.textContent = STR.pos(state.step + 1, steps.length)
    els.stepTitleEls.forEach((el) => {
      el.textContent = step?.title ?? ''
    })
    els.stepDescEls.forEach((el) => {
      el.textContent = step?.description ?? ''
    })
    root.querySelectorAll('.sc-steps button').forEach((b, i) => b.classList.toggle('active', i === state.step))
    root.querySelectorAll('.sc-steps .sc-steps-select').forEach((sel) => {
      sel.value = String(state.step)
    })
    state.shot = 0
    renderShot()
    renderRegions()
  }

  function renderShot() {
    const shot = currentShot()
    const single = (currentStep()?.shots?.length ?? 0) <= 1
    if (els.pagerPrev) {
      if (els.pagerPrev) els.pagerPrev.hidden = single
      els.pagerPrev.disabled = state.shot <= 0
    }
    if (els.pagerNext) {
      els.pagerNext.hidden = single
      els.pagerNext.disabled = state.shot >= (currentStep()?.shots?.length ?? 1) - 1
    }
    layer.innerHTML = shot
      ? `<div class="sc-shot-box"><img alt="${esc(shot.file)}" src="${esc(shot.src)}"></div>`
      : ''
    const img = layer.querySelector('img')
    if (img) {
      img.style.width = shot.nativeW + 'px'
      img.style.height = shot.nativeH + 'px'
      const box = img.parentElement
      box.style.width = shot.nativeW + 'px'
      box.style.height = shot.nativeH + 'px'
    }
    state.region = -1
    state.focused = false
    els.regionDesc.textContent = ''
    requestAnimationFrame(() => applyTransform(false))
  }

  function renderRegions() {
    if (!els.regionList) return
    els.regionList.innerHTML = regions()
      .map(
        (r, i) =>
          `<button data-region="${i}" title="${esc(r.desc)}"><b>${i + 1}</b><span>${esc(r.label)}</span></button>`
      )
      .join('')
  }

  function selectRegion(i, { focus = true } = {}) {
    state.region = i
    state.focused = focus && i >= 0
    root.querySelectorAll('[data-region]').forEach((b, bi) => b.classList.toggle('active', bi === i))
    const region = regions()[i]
    if (els.regionDesc) els.regionDesc.textContent = region ? region.desc : ''
    // Manual selection feedback: show the position within the step. Playback
    // drives the bar on its own rAF loop, so don't fight it here.
    if (!state.playing) {
      const n = regions().length
      setProgress(i >= 0 && n > 0 ? (i + 1) / n : 0)
    }
    applyTransform()
  }

  function gotoStep(i, { keepPlayback = false } = {}) {
    if (!keepPlayback) stopPlayback()
    state.step = Math.max(0, Math.min(steps.length - 1, i))
    renderStep()
  }

  // --- playback ---------------------------------------------------------

  function setProgress(ratio) {
    if (els.progress) els.progress.style.width = Math.round(ratio * 100) + '%'
  }

  function setPlayingButtons(on, label) {
    state.playing = on
    if (els.playSegment) els.playSegment.classList.toggle('playing', on && state.playMode === 'segment')
    if (els.playAll) els.playAll.classList.toggle('playing', on && state.playMode === 'all')
    if (label !== undefined) {
      if (els.playSegment) els.playSegment.textContent = on && state.playMode === 'segment' ? STR.pause : STR.playSegment
      if (els.playAll) els.playAll.textContent = on && state.playMode === 'all' ? STR.pause : STR.playAll
    }
  }

  function stopPlayback() {
    state.playToken++
    if (state.timer) clearTimeout(state.timer)
    state.timer = null
    cancelAnimationFrame(progressRAF)
    setPlayingButtons(false)
    setProgress(0)
  }

  // Step bar fits or folds: when the spread buttons overflow the bar width,
  // switch that bar to a picker list (CSS hides the buttons, shows the select).
  // The bar is allowed to wrap, so the measurement itself runs with wrapping
  // temporarily disabled — otherwise wrap absorbs the overflow and it never
  // looks like one.
  function syncStepsMode() {
    root.querySelectorAll('.sc-steps').forEach((box) => {
      const select = box.querySelector('.sc-steps-select')
      if (!select) return
      const wasCompact = box.classList.contains('select-mode')
      if (wasCompact) box.classList.remove('select-mode')
      // Flex would shrink the buttons instead of overflowing, so measure the
      // content width directly: sum of button widths + gaps.
      const buttons = [...box.querySelectorAll('[data-step]')]
      const needed = buttons.reduce((n, b) => n + b.offsetWidth, 0) + Math.max(buttons.length - 1, 0) * 5
      const overflow = needed > box.clientWidth + 1
      box.classList.toggle('select-mode', overflow)
    })
  }

  // Progress bar: a rAF loop advances it across the whole planned playback;
  // manual field selection (outside playback) shows the position in the step.
  let progressRAF = 0
  function startProgress(totalMs, token) {
    cancelAnimationFrame(progressRAF)
    if (!(totalMs > 0)) return
    const t0 = performance.now()
    const tick = () => {
      if (token !== state.playToken) return
      setProgress(Math.min(1, (performance.now() - t0) / totalMs))
      progressRAF = requestAnimationFrame(tick)
    }
    progressRAF = requestAnimationFrame(tick)
  }

  // Expected duration of the planned playback, for the progress bar.
  function planTotalMs(mode) {
    const perRegion = cfg.fullMs + cfg.focusMs + cfg.fullMs / 2
    const stepMs = (st) =>
      (st.shots ?? []).reduce((n, sh) => n + Math.max(sh.regions.length, 1) * perRegion, 0)
    if (mode === 'segment') {
      let ms = 0
      ;(currentStep()?.shots ?? []).forEach((sh, si) => {
        if (si >= state.shot) ms += Math.max(sh.regions.length, 1) * perRegion
      })
      return ms
    }
    let ms = 0
    steps.forEach((st) => {
      ms += stepMs(st)
    })
    return ms + Math.max(steps.length - 1, 0) * cfg.stepMs
  }

  // Play the current step: for each region — fullpage hold, focus hold, back.
  // playMode 'segment' stops after the step; 'all' continues to the next step.
  function playStep(token, mode, regionStart = 0) {
    const shotCount = currentStep()?.shots?.length ?? 1
    const playShot = (si, ri) => {
      if (token !== state.playToken) return
      if (si !== state.shot) {
        state.shot = si
        renderShot()
      }
      const list = regions()
      const done = () => {
        if (token !== state.playToken) return
        if (ri + 1 < list.length) return playShot(si, ri + 1)
        if (si + 1 < shotCount) return playShot(si + 1, 0)
        // step finished
        if (mode === 'all' && state.step + 1 < steps.length) {
          state.timer = setTimeout(() => {
            if (token !== state.playToken) return
            gotoStep(state.step + 1, { keepPlayback: true })
            state.timer = setTimeout(() => playStep(token, mode), cfg.stepMs)
          }, cfg.stepMs)
        } else {
          stopPlayback()
        }
      }
      selectRegion(ri, { focus: false })
      state.timer = setTimeout(() => {
        if (token !== state.playToken) return
        selectRegion(ri)
        state.timer = setTimeout(() => {
          if (token !== state.playToken) return
          selectRegion(-1)
          state.timer = setTimeout(done, cfg.fullMs / 2)
        }, cfg.focusMs)
      }, cfg.fullMs)
    }
    playShot(state.shot, regionStart)
  }

  // --- events -----------------------------------------------------------

  root.addEventListener('click', (e) => {
    const item = e.target.closest('[data-region]')
    if (item) {
      stopPlayback()
      selectRegion(Number(item.dataset.region))
      return
    }
    const act = e.target.closest('[data-act]')?.dataset.act
    if (act === 'shot-prev' && state.shot > 0) {
      stopPlayback()
      state.shot--
      renderShot()
    }
    if (act === 'shot-next') {
      stopPlayback()
      state.shot++
      renderShot()
    }
    if (act === 'original') showOriginal()
  })
  // Host-provided original button: bind the same action.
  originalEl?.addEventListener('click', () => showOriginal())

  // Click the zoomed image to restore the fullpage view.
  viewport?.addEventListener('click', (e) => {
    if (!state.focused) return
    if (e.target.closest('.sc-circle, .sc-region-box')) return
    if (e.target.closest('img')) selectRegion(-1)
  })

  els.playSegment?.addEventListener('click', () => {
    if (state.playing && state.playMode === 'segment') return stopPlayback()
    stopPlayback()
    state.playMode = 'segment'
    setPlayingButtons(true)
    const token = ++state.playToken
    startProgress(planTotalMs('segment'), token)
    playStep(token, 'segment', 0)
  })
  els.playAll?.addEventListener('click', () => {
    if (state.playing && state.playMode === 'all') return stopPlayback()
    stopPlayback()
    gotoStep(0, { keepPlayback: true })
    state.playMode = 'all'
    setPlayingButtons(true)
    const token = ++state.playToken
    startProgress(planTotalMs('all'), token)
    playStep(token, 'all', 0)
  })

  // Original image dialog: fit window or native size. Host styles or binds it
  // via the data-sc="original" placeholder when provided.
  function showOriginal() {
    const shot = currentShot()
    if (!shot) return
    stopPlayback()
    const wrap = document.createElement('div')
    wrap.className = 'sc-dialog-layer'
    wrap.innerHTML = `
      <div class="sc-dialog" role="dialog" aria-label="${STR.dialogTitle}">
        <div class="sc-dialog-head">
          <span>${esc(shot.file)} · ${shot.nativeW}×${shot.nativeH}</span>
          <button data-dlg="native">${STR.dialogNative}</button>
          <button data-dlg="close">${STR.dialogClose}</button>
        </div>
        <div class="sc-dialog-img-wrap"><img src="${esc(shot.src)}" alt="${esc(shot.file)}"></div>
      </div>`
    const close = () => wrap.remove()
    wrap.addEventListener('click', (e) => {
      if (e.target === wrap || e.target.closest('[data-dlg="close"]')) close()
      if (e.target.closest('[data-dlg="native"]')) wrap.querySelector('img').classList.toggle('native')
    })
    document.body.append(wrap)
  }

  // Keyboard: only when the player holds focus, so page shortcuts survive.
  root.setAttribute('tabindex', '0')
  root.addEventListener('keydown', (e) => {
    if (e.target !== root) return
    if (e.key === 'ArrowRight') gotoStep(state.step + 1)
    else if (e.key === 'ArrowLeft') gotoStep(state.step - 1)
    else if (e.key === 'ArrowDown') selectRegion(Math.min(state.region + 1, regions().length - 1))
    else if (e.key === 'ArrowUp') selectRegion(Math.max(state.region - 1, -1))
    else return
    e.preventDefault()
  })

  window.addEventListener('resize', () => {
    applyTransform(false)
    syncStepsMode()
  })

  // --- boot -------------------------------------------------------------
  root.querySelectorAll('.sc-steps').forEach((box) => {
    box.innerHTML = steps
      .map((s, i) => `<button data-step="${i}"><b>${i + 1}</b>${esc(s.title)}</button>`)
      .join('')
    // Compact fallback: when the bar overflows its width, swap the spread
    // buttons for a picker list instead of wrapping into a wall of chips.
    const labels = steps.map((s, i) => `${i + 1} · ${s.title}`)
    const select = document.createElement('select')
    select.className = 'sc-steps-select'
    select.setAttribute('aria-label', STR.chooseStep)
    select.innerHTML = labels.map((t, i) => `<option value="${i}">${esc(t)}</option>`).join('')
    select.addEventListener('change', () => gotoStep(Number(select.value)))
    box.append(select)
    box.addEventListener('click', (e) => {
      const b = e.target.closest('[data-step]')
      if (b) gotoStep(Number(b.dataset.step))
    })
    // Hosts may resize the foot without a window resize event.
    if (typeof ResizeObserver !== 'undefined') {
      new ResizeObserver(() => syncStepsMode()).observe(box)
    }
  })
  syncStepsMode()
  renderStep()

  return { gotoStep, selectRegion, stopPlayback }
}
