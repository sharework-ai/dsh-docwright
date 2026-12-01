#!/usr/bin/env node
// Convert a shot-compose 0.4 artifact (boxes + circles, shot-local native
// pixels) into the 0.5 draft shape (regions, normalized rects, shotId).
// One-shot migration tool; keeps the original file untouched and writes
// <name>.v05.json next to it.
//
// Usage: node convert-0.4-to-0.5.mjs <artifact.json> [shotId]
//
// Rules (see docs/shot-compose/interactive-player.md):
// - boxes[].x/y/w/h / nativeW / nativeH  ->  regions[].rect = [l,t,r,b] in 0..1
// - box.desc becomes label (first 16 chars) + desc
// - scope/present carry over; margin is dropped (rect is the drawn extent)
// - circles merge into the nearest box of the same shot as a pin override
//   ([x, y] normalized circle center); unmatched circles are dropped with a
//   warning — after 0.5 the pin sits at the region corner by default.

import { readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'

function argValue(name, fallback) {
  const i = process.argv.indexOf(name)
  return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : fallback
}

const input = process.argv[2]
if (!input) {
  console.error('usage: node convert-0.4-to-0.5.mjs <artifact.json> [shotId]')
  process.exit(2)
}
const shotId = argValue('--shot-id', undefined)

const artifact = JSON.parse(readFileSync(resolve(input), 'utf8'))
if (artifact.docType !== 'shot-compose') {
  console.error(`not a shot-compose artifact: docType=${artifact.docType}`)
  process.exit(2)
}

function centroid(b) {
  return [b.x + b.w / 2, b.y + b.h / 2]
}

function dist(ax, ay, bx, by) {
  return Math.hypot(ax - bx, ay - by)
}

let warnings = 0

const out = {
  docType: 'shot-compose',
  language: artifact.language,
  ...(shotId !== undefined ? { shotId } : {}),
  operation: artifact.operation,
  canvas: artifact.canvas,
  layout: artifact.layout,
  steps: artifact.steps.map((step) => ({
    index: step.index,
    title: step.title,
    description: step.description,
    ...(step.subtitle !== undefined ? { subtitle: step.subtitle } : {}),
    ...(step.uiAction !== undefined ? { uiAction: step.uiAction } : {}),
    shots: (step.shots ?? []).map((shot) => {
      const { nativeW, nativeH } = shot
      const boxes = shot.boxes ?? []
      const regions = boxes.map((b) => {
        const label = String(b.desc ?? '').slice(0, 16)
        return {
          id: b.id,
          label,
          desc: b.desc ?? '',
          rect: [
            round(b.x / nativeW),
            round(b.y / nativeH),
            round((b.x + b.w) / nativeW),
            round((b.y + b.h) / nativeH),
          ],
          ...(b.present !== undefined ? { present: b.present } : {}),
          ...(b.scope !== undefined ? { scope: b.scope } : {}),
        }
      })
      // Merge circles into the nearest region as pin overrides ([x, y] in 0..1).
      for (const c of shot.circles ?? []) {
        let best = -1
        let bestDist = Infinity
        boxes.forEach((b, i) => {
          const [cx, cy] = centroid(b)
          const d = dist(c.cx, c.cy, cx, cy)
          if (d < bestDist) {
            bestDist = d
            best = i
          }
        })
        if (best >= 0) {
          regions[best].pin = [round(c.cx / nativeW), round(c.cy / nativeH)]
        } else {
          warnings++
          console.warn(`warning: step ${step.index} shot ${shot.file}: circle n=${c.n} has no box to attach to; dropped`)
        }
      }
      return {
        file: shot.file,
        nativeW,
        nativeH,
        regions,
      }
    }),
  })),
}

function round(v) {
  return Math.round(v * 10000) / 10000
}

const outPath = join(dirname(resolve(input)), basename(input, '.json') + '.v05.json')
writeFileSync(outPath, JSON.stringify(out, null, 2) + '\n', 'utf8')
const regionCount = out.steps.reduce((n, s) => n + s.shots.reduce((m, sh) => m + sh.regions.length, 0), 0)
console.log(`wrote ${outPath} (${out.steps.length} steps, ${regionCount} regions, ${warnings} warnings)`)
