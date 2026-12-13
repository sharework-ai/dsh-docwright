// PPTX exporter for shot-compose v4 (motion v2). Deterministic pure function:
// artifact + image bytes in, PPTX (ZIP of OOXML) bytes out. No npm
// dependencies: the ZIP is store-only with a hand-rolled CRC32.
//
// Usage: node export-pptx.js <artifact.json> [--images-dir <dir>] [--out <file>]
//
// One slide per step; every shot of the step sits on the slide at its display
// rect and the motion comes from motion-lib.buildPlayback keyframes translated
// into the slide's timing tree:
// - enter/exit slide transitions: animMotion paths (old shot out to the
//   right, new shot in from the left)
// - pan / zoom / restore: simultaneous p:anim of ppt_x/ppt_y/ppt_cw/ppt_ch
//   (fixed-point zoom via target rect computed from the anchor)
// - boxes: fade entrances; focus transfer animates the box rect geometry
// - final shot: image holds, boxes fade out
// All delays are keyframe-relative to the slide start, so the deck plays the
// same choreography as the SVG.

import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import {
  buildPlayback, validatePlan, captionPlaylist, displayRect, esc, fmt, normalize05, PX_PER_INCH
} from './motion-lib.js'

const EMU = 914400 // OOXML English Metric Units per inch

// ---------- minimal store-only ZIP ----------

const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()

function crc32(bytes) {
  let c = 0xffffffff
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

/** Build a store-only ZIP from { name -> Buffer|Uint8Array }. */
export function buildZip(entries) {
  const names = Object.keys(entries)
  const chunks = []
  const central = []
  let offset = 0
  const enc = new TextEncoder()
  for (const name of names) {
    const data = Buffer.from(entries[name])
    const nameBytes = enc.encode(name)
    const crc = crc32(data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0, 6)
    local.writeUInt16LE(0, 8)
    local.writeUInt16LE(0, 10)
    local.writeUInt16LE(0x2100, 12) // fixed date for determinism
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(nameBytes.length, 26)
    local.writeUInt16LE(0, 28)
    chunks.push(local, nameBytes, data)
    const cd = Buffer.alloc(46)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt16LE(20, 4)
    cd.writeUInt16LE(20, 6)
    cd.writeUInt32LE(crc, 16)
    cd.writeUInt32LE(data.length, 20)
    cd.writeUInt32LE(data.length, 24)
    cd.writeUInt16LE(nameBytes.length, 28)
    cd.writeUInt32LE(offset, 42)
    central.push(Buffer.concat([cd, nameBytes]))
    offset += local.length + nameBytes.length + data.length
  }
  const cdBytes = Buffer.concat(central)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(names.length, 8)
  eocd.writeUInt16LE(names.length, 10)
  eocd.writeUInt32LE(cdBytes.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...chunks, cdBytes, eocd])
}

// ---------- OOXML plumbing ----------

const CONTENT_TYPES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Default Extension="png" ContentType="image/png"/>
<Default Extension="jpg" ContentType="image/jpeg"/>
<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>
<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>
<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>
</Types>`

const ROOT_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
</Relationships>`

const THEME = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="plain">
<a:themeElements>
<a:clrScheme name="plain"><a:dk1><a:srgbClr val="1F2933"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="0F172A"/></a:dk2><a:lt2><a:srgbClr val="F5F7FA"/></a:lt2><a:accent1><a:srgbClr val="E02B2B"/></a:accent1><a:accent2><a:srgbClr val="1F2933"/></a:accent2><a:accent3><a:srgbClr val="6B7480"/></a:accent3><a:accent4><a:srgbClr val="9AA4AF"/></a:accent4><a:accent5><a:srgbClr val="DFE3E8"/></a:accent5><a:accent6><a:srgbClr val="D9E2EC"/></a:accent6><a:hlink><a:srgbClr val="0563C1"/></a:hlink><a:folHlink><a:srgbClr val="954F72"/></a:folHlink></a:clrScheme>
<a:fontScheme name="plain"><a:majorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont><a:minorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont></a:fontScheme>
<a:fmtScheme name="plain">
<a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>
<a:lnStyleLst><a:ln><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>
<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>
<a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst>
</a:fmtScheme>
</a:themeElements>
</a:theme>`

const PRESENTATION_RELS_PREFIX = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>`

function presentationXml(slideCount) {
  const ids = Array.from({ length: slideCount }, (_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 2}"/>`).join('')
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" saveSubsetFonts="1">
<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>
<p:sldIdLst>${ids}</p:sldIdLst>
<p:sldSz cx="${fmt(8.57 * EMU)}" cy="${fmt(4.49 * EMU)}" type="custom"/>
<p:notesSz cx="6858000" cy="9144000"/>
</p:presentation>`
}

const SLIDE_MASTER = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
<p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>
<p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr></p:spTree></p:cSld>
<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>
<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>
</p:sldMaster>`

const SLIDE_LAYOUT = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" type="blank" preserve="1">
<p:cSld name="blank"><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr></p:spTree></p:cSld>
<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>
</p:sldLayout>`

// ---------- keyframe -> timing translation ----------

/**
 * Per-slide effect accumulator. Every effect is one <p:par> whose cTn carries
 * the keyframe delay; children animate the target shape.
 */
class SlideTimeline {
  constructor() {
    this.effects = []
    this.nextId = 100
  }

  id() {
    return this.nextId++
  }

  /** Wrap one behavior group with a delay-keyed par. */
  par(delay, inner, nodeType = 'afterEffect') {
    const outer = this.id()
    const innerId = this.id()
    this.effects.push(
      `<p:par><p:cTn id="${outer}" fill="hold"><p:stCondLst><p:cond delay="${delay}"/></p:stCondLst><p:childTnLst>` +
      `<p:par><p:cTn id="${innerId}" fill="hold" grpId="0" nodeType="${nodeType}"><p:stCondLst><p:cond delay="0"/></p:stCondLst><p:childTnLst>${inner}</p:childTnLst></p:cTn></p:par>` +
      `</p:childTnLst></p:cTn></p:par>`
    )
  }

  setVisible(shapeId, delay, dur, filter, transition) {
    const a = this.id()
    const b = this.id()
    const set = this.id()
    this.par(
      delay,
      `<p:set><p:cBhvr><p:cTn id="${set}" dur="1" fill="hold"><p:stCondLst><p:cond delay="0"/></p:stCondLst></p:cTn><p:tgtEl><p:spTgt spid="${shapeId}"/></p:tgtEl><p:attrNameLst><p:attrName>style.visibility</p:attrName></p:attrNameLst></p:cBhvr><p:to><p:strVal val="visible"/></p:to></p:set>` +
      `<p:animEffect transition="${transition}" filter="${filter}"><p:cBhvr><p:cTn id="${a}" dur="${dur}"/><p:tgtEl><p:spTgt spid="${shapeId}"/></p:tgtEl></p:cBhvr></p:animEffect>`,
      'afterEffect'
    )
    void b
  }

  fadeOut(shapeId, delay, dur) {
    const a = this.id()
    this.par(
      delay,
      `<p:animEffect transition="out" filter="fade"><p:cBhvr><p:cTn id="${a}" dur="${dur}"/><p:tgtEl><p:spTgt spid="${shapeId}"/></p:tgtEl></p:cBhvr></p:animEffect>`,
      'afterEffect'
    )
  }

  /** Simultaneous ppt_x/y/cw/ch animation from the shape's current rect to target (slide fractions). */
  moveRect(shapeId, delay, dur, to) {
    const ids = [this.id(), this.id(), this.id(), this.id()]
    const attrs = ['ppt_x', 'ppt_y', 'ppt_cw', 'ppt_ch']
    const vals = [to.x, to.y, to.w, to.h]
    const anims = attrs
      .map(
        (attr, i) =>
          `<p:anim calcmode="lin" valueType="num"><p:cBhvr additive="replace"><p:cTn id="${ids[i]}" dur="${dur}"/><p:tgtEl><p:spTgt spid="${shapeId}"/></p:tgtEl><p:attrNameLst><p:attrName>${attr}</p:attrName></p:attrNameLst></p:cBhvr><p:tavLst><p:tav tm="0"><p:val><p:strVal val="#${attr}"/></p:val></p:tav><p:tav tm="100000"><p:val><p:fltVal val="${vals[i]}"/></p:val></p:tav></p:tavLst></p:anim>`
      )
      .join('')
    this.par(delay, anims, 'afterEffect')
  }

  /** Slide-in from off-left (enter) or off-right (exit) via animMotion. */
  slideX(shapeId, delay, dur, dir) {
    const from = dir === 'in' ? -1 : 1
    const a = this.id()
    this.par(
      delay,
      `<p:animMotion origin="layout" path="M ${fmt(from)} 0 L 0 0" pathEditMode="relative"><p:cBhvr><p:cTn id="${a}" dur="${dur}"/><p:tgtEl><p:spTgt spid="${shapeId}"/></p:tgtEl></p:cBhvr></p:animMotion>`,
      'afterEffect'
    )
  }

  timing() {
    if (this.effects.length === 0) return ''
    return (
      `<p:timing><p:tnLst><p:par><p:cTn id="1" dur="indefinite" restart="never" nodeType="tmRoot"><p:childTnLst>` +
      `<p:seq concurrent="1" nextAc="seek"><p:cTn id="2" dur="indefinite" nodeType="mainSeq"><p:childTnLst>` +
      `<p:par><p:cTn id="3" fill="hold"><p:stCondLst><p:cond delay="indefinite"/></p:stCondLst><p:childTnLst>${this.effects.join('')}</p:childTnLst></p:cTn></p:par>` +
      `</p:childTnLst></p:cTn><p:prevCondLst><p:cond evt="onPrev" delay="0"><p:tgtEl><p:sldTgt/></p:tgtEl></p:cond></p:prevCondLst>` +
      `<p:nextCondLst><p:cond evt="onNext" delay="0"><p:tgtEl><p:sldTgt/></p:tgtEl></p:cond></p:nextCondLst></p:seq>` +
      `</p:childTnLst></p:cTn></p:par></p:tnLst></p:timing>`
    )
  }
}

// ---------- slide assembly ----------

/**
 * Render the artifact to a PPTX buffer.
 * assetBytes: Map<file, Buffer> (png/jpg bytes). Missing shots render as an
 * empty placeholder rect shape.
 */
export function buildPptx(artifact, assetBytes = new Map(), params = {}) {
  const model = buildPlayback(artifact, params)
  const planIssues = validatePlan(model)
  if (planIssues.length > 0) throw new Error(`invalid keyframe plan: ${planIssues.join('; ')}`)
  const slideW = Number(artifact?.canvas?.w ?? 8.57) || 8.57
  const slideH = Number(artifact?.canvas?.h ?? 4.49) || 4.49
  const entries = {}
  const mediaRels = new Map()
  const mediaEntries = []

  for (const shot of model.shots) {
    if (assetBytes.has(shot.file)) {
      const idx = mediaEntries.length + 1
      const ext = /\.(jpe?g)$/i.test(shot.file) ? 'jpg' : 'png'
      const name = `image${idx}.${ext}`
      entries[`ppt/media/${name}`] = assetBytes.get(shot.file)
      mediaRels.set(shot.file, `rIdM${idx}`)
      mediaEntries.push(`<Relationship Id="rIdM${idx}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/${name}"/>`)
    }
  }

  // Group shots into steps (shots arrive flattened, keep step boundaries).
  const stepGroups = []
  for (const shot of model.shots) {
    const last = stepGroups[stepGroups.length - 1]
    if (last && last.stepIndex === shot.stepIndex) last.shots.push(shot)
    else stepGroups.push({ stepIndex: shot.stepIndex, shots: [shot], subtitle: shot.subtitle })
  }

  const slides = stepGroups.map((group, slideIdx) => {
    const slideStart = group.shots[0].visibleFrom
    const tl = new SlideTimeline()
    let shapeId = 10
    const shapes = []
    const step = (arr(artifact?.steps) || []).find((s) => Number(s?.index) === group.stepIndex)
    const motionOf = step ?? {}

    // Fraction helpers: canvas px -> slide fraction.
    const fx = (px) => px / (slideW * PX_PER_INCH)
    const fy = (px) => px / (slideH * PX_PER_INCH)

    for (const shot of group.shots) {
      const id = shapeId++
      const dRect = displayRect(shot, slideW * PX_PER_INCH, slideH * PX_PER_INCH)
      const off = `${fmt(dRect.x * EMU)},${fmt(dRect.y * EMU)}`
      const ext = `${fmt(dRect.w * EMU)},${fmt(dRect.h * EMU)}`
      const rel = mediaRels.get(shot.file)
      const picBody = rel
        ? `<p:blipFill><a:blip r:embed="${rel}"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>`
        : `<p:blipFill><a:blip r:embed=""/><a:stretch><a:fillRect/></a:stretch></p:blipFill><a:prstGeom prst="rect"><a:avLst/></a:prstGeom>`
      shapes.push(
        `<p:pic><p:nvPicPr><p:cNvPr id="${id}" name="${esc(shot.file)}"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>` +
        picBody +
        `<p:spPr><a:xfrm><a:off x="${fmt(dRect.x * EMU)}" y="${fmt(dRect.y * EMU)}"/><a:ext cx="${fmt(dRect.w * EMU)}" cy="${fmt(dRect.h * EMU)}"/></a:xfrm>` +
        `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`
      )
      shot._shapeId = id
      shot._dRect = dRect

      // Enter: first slide's first shot is static; others slide in from left.
      if (shot.enter) {
        tl.setVisible(id, shot.enter.t0 - slideStart, 1, 'fade', 'in')
        tl.slideX(id, shot.enter.t0 - slideStart, shot.enter.dur, 'in')
      }
      // Exit: slide out (untouched) or fade out (was panned/zoomed).
      if (shot.exit && shot.exit.style === 'slideRight') {
        tl.slideX(id, shot.exit.t0 - slideStart, shot.exit.dur, 'out')
      } else if (shot.exit && shot.exit.style === 'fade') {
        tl.fadeOut(id, shot.exit.t0 - slideStart, shot.exit.dur)
      }

      // Pan / zoom / restore: animate the picture rect (slide fractions).
      const base = { x: fx(dRect.x), y: fy(dRect.y), w: fx(dRect.w), h: fy(dRect.h) }
      for (const e of shot.transforms) {
        const delay = e.t0 - slideStart
        if (e.kind === 'pan') {
          const target = {
            x: base.x + fx(e.pan.x),
            y: base.y + fy(e.pan.y),
            w: base.w,
            h: base.h
          }
          tl.moveRect(id, delay, e.dur, target)
        } else if (e.kind === 'zoom') {
          const s = e.scale
          const ax = fx(dRect.x + e.anchor.x * (dRect.w / shot.nativeW))
          const ay = fy(dRect.y + e.anchor.y * (dRect.h / shot.nativeH))
          const target = {
            x: base.x + ax - ax * s,
            y: base.y + ay - ay * s,
            w: base.w * s,
            h: base.h * s
          }
          tl.moveRect(id, delay, e.dur, target)
        } else if (e.kind === 'restore') {
          tl.moveRect(id, delay, e.dur, base)
        }
      }

      // Boxes for this shot (motion scope), positioned inside the picture rect.
      const dRectS = dRect
      const ds = dRectS.scale
      shot.boxes.forEach((box, bi) => {
        const bid = shapeId++
        const r = box._rect
        const bx = dRectS.x + r.x * ds
        const by = dRectS.y + r.y * ds
        const bw = r.w * ds
        const bh = r.h * ds
        shapes.push(
          `<p:sp><p:nvSpPr><p:cNvPr id="${bid}" name="box-${esc(String(box?.id ?? bi))}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>` +
          `<p:spPr><a:xfrm><a:off x="${fmt(bx * EMU)}" y="${fmt(by * EMU)}"/><a:ext cx="${fmt(bw * EMU)}" cy="${fmt(bh * EMU)}"/></a:xfrm>` +
          `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/><a:ln w="28575"><a:solidFill><a:srgbClr val="E02B2B"/></a:solidFill></a:ln></p:spPr></p:sp>`
        )
        const evs = shot.boxEvents.filter((e) => e.box === box)
        const transferEv = evs.find((e) => e.kind === 'transfer')
        if (transferEv) {
          const from = transferEv.fromRect
          const f = {
            x: fx(dRectS.x + from.x * ds),
            y: fy(dRectS.y + from.y * ds),
            w: fx(from.w * ds),
            h: fy(from.h * ds)
          }
          // Start invisible at fromRect, then animate rect to its own in one motion.
          const ids = [tl.id(), tl.id(), tl.id(), tl.id(), tl.id()]
          const attrs = ['ppt_x', 'ppt_y', 'ppt_cw', 'ppt_ch']
          const fromVals = [f.x, f.y, f.w, f.h]
          const toVals = [fx(bx), fy(by), fx(bw), fy(bh)]
          const anims = attrs
            .map(
              (attr, i) =>
                `<p:anim calcmode="lin" valueType="num"><p:cBhvr additive="replace"><p:cTn id="${ids[i + 1]}" dur="${transferEv.dur}"/><p:tgtEl><p:spTgt spid="${bid}"/></p:tgtEl><p:attrNameLst><p:attrName>${attr}</p:attrName></p:attrNameLst></p:cBhvr><p:tavLst><p:tav tm="0"><p:val><p:fltVal val="${fromVals[i]}"/></p:val></p:tav><p:tav tm="100000"><p:val><p:fltVal val="${toVals[i]}"/></p:val></p:tav></p:tavLst></p:anim>`
            )
            .join('')
          tl.par(
            transferEv.t0 - slideStart,
            `<p:set><p:cBhvr><p:cTn id="${ids[0]}" dur="1" fill="hold"><p:stCondLst><p:cond delay="0"/></p:stCondLst></p:cTn><p:tgtEl><p:spTgt spid="${bid}"/></p:tgtEl><p:attrNameLst><p:attrName>style.visibility</p:attrName></p:attrNameLst></p:cBhvr><p:to><p:strVal val="visible"/></p:to></p:set>` +
              anims,
            'afterEffect'
          )
        }
        // Non-transfer events: fade-in/focus shows the box, blur hides it.
        for (const ev of evs) {
          if (ev.kind === 'fadeIn' || ev.kind === 'fadeAll' || ev.kind === 'focus') {
            tl.setVisible(bid, ev.t0 - slideStart, Math.min(ev.dur, 300), 'fade', 'in')
          } else if (ev.kind === 'blur') {
            tl.fadeOut(bid, ev.t0 - slideStart, ev.dur)
          }
        }
      })

      // Motion renders no numbered circles — they belong to the static layout.
    }

    // Caption bar: step subtitle with a dark step-number badge at its left.
    // Skipped entirely when the step disables captions.
    if (group.shots[0].showCaptions === false) {
      const slide = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>
${shapes.join('')}
</p:spTree></p:cSld></p:sld>`
      entries[`ppt/slides/slide${slideIdx + 1}.xml`] = slide
      const relsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rIdL1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
${mediaEntries.join('\n')}
</Relationships>`
      entries[`ppt/slides/_rels/slide${slideIdx + 1}.xml.rels`] = relsXml
      return slide
    }
    const capBase = shapeId + 10
    shapeId += 10
    const stepNo = String(group.stepIndex ?? '')
    shapes.push(
      `<p:sp><p:nvSpPr><p:cNvPr id="${capBase}" name="caption-bar"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>` +
      `<p:spPr><a:xfrm><a:off x="0" y="${fmt((slideH - 0.38) * EMU)}"/><a:ext cx="${fmt(slideW * EMU)}" cy="${fmt(0.38 * EMU)}"/></a:xfrm>` +
      `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="1F2933"><a:alpha val="90000"/></a:srgbClr></a:solidFill><a:ln><a:noFill/></a:ln></p:spPr></p:sp>`
    )
    shapes.push(
      `<p:sp><p:nvSpPr><p:cNvPr id="${capBase + 1}" name="step-badge"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>` +
      `<p:spPr><a:xfrm><a:off x="${fmt(0.14 * EMU)}" y="${fmt((slideH - 0.31) * EMU)}"/><a:ext cx="${fmt(0.26 * EMU)}" cy="${fmt(0.26 * EMU)}"/></a:xfrm>` +
      `<a:prstGeom prst="ellipse"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="334155"/></a:solidFill><a:ln w="9525"><a:solidFill><a:srgbClr val="64748B"/></a:solidFill></a:ln></p:spPr>` +
      `<p:txBody><a:bodyPr anchor="ctr"/><a:lstStyle/><a:p><a:pPr algn="ctr"/><a:r><a:rPr lang="zh-CN" sz="1100" b="1"><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill></a:rPr><a:t>${esc(stepNo)}</a:t></a:r></a:p></p:txBody></p:sp>`
    )
    const shotStart = group.shots[0].visibleFrom
    for (const [ei, e] of captionPlaylist(group.shots[0]).entries()) {
      const tid = shapeId++
      shapes.push(
        `<p:sp><p:nvSpPr><p:cNvPr id="${tid}" name="captext-${ei}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>` +
        `<p:spPr><a:xfrm><a:off x="${fmt(0.48 * EMU)}" y="${fmt((slideH - 0.38) * EMU)}"/><a:ext cx="${fmt((slideW - 0.6) * EMU)}" cy="${fmt(0.38 * EMU)}"/></a:xfrm>` +
        `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/><a:ln><a:noFill/></a:ln></p:spPr>` +
        `<p:txBody><a:bodyPr anchor="ctr" lIns="0"/><a:lstStyle/><a:p><a:r><a:rPr lang="zh-CN" sz="1400"><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill></a:rPr><a:t>${esc(e.text)}</a:t></a:r></a:p></p:txBody></p:sp>`
      )
      const inDelay = Math.max(0, e.t0 - shotStart)
      tl.setVisible(tid, inDelay, 300, 'fade', 'in')
      if (!e.hold) tl.fadeOut(tid, inDelay + e.dur, 300)
    }

    const slide = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>
${shapes.join('')}
</p:spTree></p:cSld>${tl.timing()}</p:sld>`
    entries[`ppt/slides/slide${slideIdx + 1}.xml`] = slide
    const relsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rIdL1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
${mediaEntries.join('\n')}
</Relationships>`
    entries[`ppt/slides/_rels/slide${slideIdx + 1}.xml.rels`] = relsXml
    return slide
  })

  const slideRels = slides
    .map((_, i) => `<Relationship Id="rId${i + 2}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${i + 1}.xml"/>`)
    .join('')

  entries['[Content_Types].xml'] = CONTENT_TYPES
  entries['_rels/.rels'] = ROOT_RELS
  entries['ppt/presentation.xml'] = presentationXml(slides.length)
  entries['ppt/_rels/presentation.xml.rels'] = PRESENTATION_RELS_PREFIX + slideRels + '\n</Relationships>'
  entries['ppt/theme/theme1.xml'] = THEME
  entries['ppt/slideMasters/slideMaster1.xml'] = SLIDE_MASTER
  entries['ppt/slideMasters/_rels/slideMaster1.xml.rels'] = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/>
</Relationships>`
  entries['ppt/slideLayouts/slideLayout1.xml'] = SLIDE_LAYOUT
  entries['ppt/slideLayouts/_rels/slideLayout1.xml.rels'] = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>
</Relationships>`
  return buildZip(entries)
}

function arr(v) {
  return Array.isArray(v) ? v : []
}

// CLI entry
if (process.argv[1]?.endsWith('export-pptx.js')) {
  const args = process.argv.slice(2)
  const artifactPath = args.find((a) => !a.startsWith('--'))
  if (!artifactPath) {
    console.error('usage: node export-pptx.js <artifact.json> [--images-dir <dir>] [--out <file>]  (default --out: <artifactDir>/generate/<artifact>.pptx)')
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
      const name = String(p.file).split('/').pop()
      try {
        assetBytes.set(p.file, await readFile(join(imagesDir, name)))
      } catch {
        try {
          assetBytes.set(p.file, await readFile(join(imagesDir, String(p.file))))
        } catch {
          // missing image: placeholder
        }
      }
    }
  }
  const pptx = buildPptx(artifact, assetBytes)
  const base = artifactPath.split(/[\\/]/).pop()?.replace(/\.json$/, '') ?? 'artifact'
  const out = get('--out') ?? join(artifactDir, 'generate', `${base}.pptx`)
  await mkdir(dirname(out), { recursive: true })
  await writeFile(out, pptx)
  console.error(`wrote ${out} (${pptx.length} bytes)`)
}
