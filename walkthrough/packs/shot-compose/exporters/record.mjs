// Recording pipeline for shot-compose v4 (motion-v2.md T5). Drives a real
// browser through a scripted operation, captures one clean screenshot per
// step, and turns the real input events of each step into red boxes: the
// clicked / filled element's bounding box in shot-local native pixels, so
// box coordinates are grounded in what actually happened instead of guessed.
//
// Usage: node record.mjs <steps.json> --out <dir> [--region-margin <px>]  (default 8: region rect grows by this many viewport px per side)
// steps.json shape:
// {
//   "operation": "…",                       // artifact operation text
//   "startUrl": "https://…",
//   "viewport": { "width": 1440, "height": 900 },
//   "steps": [
//     { "title": "…",
//       "actions": [
//         { "click": "text=cosmic" },       // playwright selector or text=
//         { "fill": "input", "text": "cosmic" },
//         { "press": "Enter" },
//         { "wait": 1500 }
//       ] }
//   ]
// }
// Output: <out>/artifact.json (v4 draft: shots ordered as recorded, boxes per
// step, circles n=step at a fixed safe corner, layout.big = last shot) plus
// the screenshots. Coordinates then pass through vision review / manual
// touch-up before export — see docs/shot-compose/motion-v2.md.
//
// Playwright is resolved from the local npx cache (same convention as
// capture.mjs); override with PLAYWRIGHT_NODE_MODULES if needed.

import { writeFile, mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createRequire } from 'node:module'

const NODE_MODULES = process.env.PLAYWRIGHT_NODE_MODULES ?? '/home/sharework/.npm/_npx/db89d7302a373f10/node_modules'
const require = createRequire(join(NODE_MODULES, 'playwright/index.js'))
const { chromium } = require('playwright')

const args = process.argv.slice(2)
const stepsPath = args.find((a) => !a.startsWith('--'))
// --out is the topic's output ROOT: screenshots land in <out>/assets/, the
// draft artifact at <out>/shot-compose-draft.json.
const outRoot = args.includes('--out') ? args[args.indexOf('--out') + 1] : join(process.cwd(), 'output')
const outDir = join(outRoot, 'assets')
if (!stepsPath) {
  console.error('usage: node record.mjs <steps.json> --out <dir>')
  process.exit(2)
}
const plan = JSON.parse(await readFile(stepsPath, 'utf8'))
const vw = plan.viewport?.width ?? 1440
const vh = plan.viewport?.height ?? 900

await mkdir(outDir, { recursive: true })
const browser = await chromium.launch()
const page = await browser.newPage({ viewport: { width: vw, height: vh }, deviceScaleFactor: 1 })
if (plan.startUrl) {
  await page.goto(plan.startUrl, { timeout: 30000, waitUntil: 'networkidle' })
  await page.waitForTimeout(1200)
}

const steps = []
for (const [si, step] of (plan.steps ?? []).entries()) {
  const events = []
  // Step semantics (0.2 convention): the screenshot shows the page the step
  // operates ON (pre-action); the result of the last action lands in the next
  // step's screenshot.
  const file = `step-${si + 1}.png`
  await page.screenshot({ path: join(outDir, file) })
  for (const action of step.actions ?? []) {
    if (action.wait !== undefined) {
      await page.waitForTimeout(Number(action.wait))
    } else if (action.press !== undefined) {
      await page.keyboard.press(action.press)
    } else if (action.click !== undefined) {
      const el = page.locator(action.click).first()
      await Promise.all([
        page.waitForLoadState('networkidle', { timeout: 6000 }).catch(() => {}),
        el.click()
      ])
      const bb = await el.boundingBox().catch(() => null)
      const label = (((await el.textContent().catch(() => '')) ?? '') || action.click).trim().slice(0, 30)
      if (bb) events.push({ kind: 'click', desc: `点击：${label.replace(/\s+/g, " ")}`, rect: bb })
    } else if (action.fill !== undefined) {
      const el = page.locator(action.fill).first()
      await el.click()
      await el.fill(String(action.text ?? ''))
      const bb = await el.boundingBox()
      events.push({ kind: 'type', desc: `输入：${action.text ?? ''}`, rect: bb })
    } else if (action.type !== undefined) {
      const el = page.locator(action.type).first()
      await el.click()
      await el.pressSequentially(String(action.text ?? ''), { delay: 100 })
      const bb = await el.boundingBox()
      events.push({ kind: 'type', desc: `输入：${action.text ?? ''}`, rect: bb })
    }
    await page.waitForTimeout(300)
  }
  steps.push({ index: si + 1, title: step.title ?? `步骤 ${si + 1}`, file, events })
  console.error(`step ${si + 1}: ${events.length} event(s), screenshot ${file}`)
}
await browser.close()

// Regions from recorded events: element bounding box grown by --region-margin
// (default 8 viewport px per side), normalized to the viewport (0..1). Desc
// placeholder uses the action kind; vision review / manual pass refines it
// (and writes proper labels).
const regionMargin = Number(get('--region-margin'))
const MARGIN_PX = Number.isFinite(regionMargin) && regionMargin >= 0 ? regionMargin : 8
const boxes = new Map()
for (const step of steps) {
  const list = []
  for (const ev of step.events) {
    if (!ev.rect) continue
    const x0 = Math.max(0, ev.rect.x - MARGIN_PX)
    const y0 = Math.max(0, ev.rect.y - MARGIN_PX)
    const x1 = Math.min(vw, ev.rect.x + ev.rect.width + MARGIN_PX)
    const y1 = Math.min(vh, ev.rect.y + ev.rect.height + MARGIN_PX)
    const n4 = (v) => Math.round(v * 10000) / 10000
    list.push({
      id: `op${step.index}-${list.length + 1}`,
      label: ev.desc.slice(0, 16),
      desc: ev.desc,
      scope: ev.rect.height < 40 ? 'motion' : 'both',
      present: list.length === 0 && step.events.length > 0 ? 'zoom' : 'fade',
      rect: [n4(x0 / vw), n4(y0 / vh), n4(x1 / vw), n4(y1 / vh)]
    })
  }
  boxes.set(step.index, list)
}

const shotId = get('--shot-id')
const artifact = {
  docType: 'shot-compose',
  language: 'zh-CN',
  ...(shotId ? { shotId } : {}),
  operation: plan.operation ?? '录制的操作演示',
  canvas: { x: 4.52, y: 1.93, w: 8.57, h: 4.49 },
  steps: steps.map((s) => ({
    index: s.index,
    title: s.title,
    description: `${s.title}：本步录制了 ${boxes.get(s.index).length} 个界面交互点，截图见 ${s.file}。`,
    uiAction: true,
    shots: [
      {
        file: s.file,
        nativeW: vw,
        nativeH: vh,
        regions: boxes.get(s.index)
      }
    ]
  })),
  layout: {
    big: (() => {
      const last = steps[steps.length - 1]
      const scale = Math.min((8.57 - 0.1) * 96 / vw, (4.49 - 0.1) * 96 / vh)
      const w = (vw * scale) / 96
      const h = (vh * scale) / 96
      return {
        shot: last.file,
        x: 4.52 + 0.05,
        y: 1.93 + 0.05,
        w: Number(w.toFixed(3)),
        h: Number(h.toFixed(3)),
        scale: Number(scale.toFixed(4))
      }
    })()
  }
}

const get = (flag) => {
  const i = process.argv.indexOf(flag)
  return i >= 0 ? process.argv[i + 1] : undefined
}
const outPath = join(outRoot, 'shot-compose-draft.json')
await writeFile(outPath, JSON.stringify(artifact, null, 2))
console.log(`draft artifact written to ${outPath}`)
console.log(`screenshots written to ${outDir}`)
console.log('next: vision-review box coordinates, then doc_validate / export (exporters read images from output/assets by default)')
