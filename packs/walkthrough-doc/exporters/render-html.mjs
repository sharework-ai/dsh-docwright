#!/usr/bin/env node
// walkthrough-doc exporter v2: render the self-contained TREE artifact into a
// static HTML guide. Every process embeds:
//   1. the interactive player (shot-compose player components, inlined) fed
//      from the process's demo, and
//   2. the static layout SVG composed by shot-compose's own exporter.
// Data-only for the tree itself: chapters/processes/results are rendered from
// the artifact; screenshots resolve from the topic's output/assets/.
//
// Usage: node render-html.mjs <artifact.json> [-o out.html] [--images-dir <dir>]
// Output default: <artifactDir>/generate/<name>.html

import { readFileSync, writeFileSync, mkdirSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { dirname, resolve, join, relative } from 'node:path'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'

function argValue(name, fallback) {
  const i = process.argv.indexOf(name)
  return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : fallback
}

const input = process.argv[2]
if (!input) {
  console.error('usage: node render-html.mjs <artifact.json> [-o out.html] [--images-dir <dir>] [--lang L] [--lead-page <html>] [--lead-content <md|txt>] [--tail-page <html>]\n  lead/tail pages: raw HTML (body content is extracted) inserted before/after the walkthrough sections.\n  --lead-content renders plain markdown-ish text into the built-in sample lead template.\n  With any --lead-* given, the built-in 走查范围/业务全景 sections are omitted.')
  process.exit(2)
}
const artifactPath = resolve(input)
const artifactDir = dirname(artifactPath)
const artifact = JSON.parse(readFileSync(artifactPath, 'utf8'))
const outPath = resolve(argValue('-o', join(artifactDir, 'generate', artifactPath.replace(/^.*[\\/]/, '').replace(/\.json$/i, '') + '.html')))
const imagesDir = resolve(argValue('--images-dir', join(artifactDir, 'assets')))


// Render-time language (--lang wins, else the artifact's declared language):
// one file, one language — doc chrome and player strings both bake it in.
const LANG = String(argValue('--lang', artifact?.language ?? 'zh-CN'))
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
const arr = v => Array.isArray(v) ? v : []
const EN = /^en/i.test(LANG)
const T = EN ? {
  toc: 'Contents', theme: 'Hue', huePine: 'Pine', hueIndigo: 'Indigo', hueUmber: 'Umber', hueChestnut: 'Chestnut', hueRouge: 'Rouge', toTop: 'Back to top', toggleToc: 'Contents',
  scope: 'Scope', overview: 'Overview', chapter: (i) => (i + 1) + '. ',
  chapterEyebrow: (i) => 'Chapter ' + (i + 1), excluded: 'Not in this release',
  demoPrefix: 'Demo · ', staticFigure: 'Static layout figure', missing: 'Some screenshots are missing',
  expected: 'Expected results', thExpected: 'Expected', thActual: 'Actual', thStatus: 'Status',
  issues: 'Issues', thTitle: 'Title', thSeverity: 'Severity', thDesc: 'Description',
  faq: 'FAQ', roles: 'Roles: ',
  noUi: 'No UI: textual record and checklist only.', empty: 'No walkthrough record for this chapter yet.',
  beat: (i) => 'Overview ' + (i + 1), testData: 'Test data: ', assumptions: 'Assumptions: ', remark: 'Remark: ',
  sev: { error: 'error', warning: 'needs check', advice: 'advice' },
} : {
  toc: '目录', theme: '色系', huePine: '墨绿', hueIndigo: '靛蓝', hueUmber: '黯', hueChestnut: '栗色', hueRouge: '胭脂', toTop: '回到顶部', toggleToc: '目录',
  scope: '走查范围', overview: '业务全景', chapter: (i) => (i + 1) + '. ',
  chapterEyebrow: (i) => '第 ' + (i + 1) + ' 章', excluded: '未纳入本次发布',
  demoPrefix: '操作演示 · ', staticFigure: '静态排版图', missing: '部分截图缺失',
  expected: '预期结果', thExpected: '预期', thActual: '实际', thStatus: '复核状态',
  issues: '问题记录', thTitle: '标题', thSeverity: '等级', thDesc: '说明',
  faq: '常见问答', roles: '角色：',
  noUi: '无界面流程：文字记录与核对清单。', empty: '本章流程尚未纳入走查记录。',
  beat: (i) => '全景 ' + (i + 1), testData: '测试数据：', assumptions: '假设条件：', remark: '备注：',
  sev: { error: '错误', warning: '需核实', advice: '建议' },
}

// --- lead / tail pages -------------------------------------------------------
// --lead-page / --tail-page: caller-supplied HTML (a full document or a body
// fragment) placed before / after the walkthrough sections. Elements marked
// data-slot="title|version|date|system|scope|access-urls|screenshot-note|overview"
// are filled from the artifact, so a STYLE TEMPLATE (see samples/lead-page.sample.html)
// can be handed over and filled here. --lead-content <file> renders plain text
// (markdown-ish: # h1, ## h2, - list, blank-line paragraphs) into the built-in
// sample lead template instead. With any lead input present, the built-in
// 走查范围 / 业务全景 sections are omitted.
function argValues(name) {
  const out = []
  for (let i = 2; i < process.argv.length; i++) if (process.argv[i] === name && process.argv[i + 1] !== undefined) out.push(process.argv[++i])
  return out
}
const leadPageFiles = argValues('--lead-page')
const leadContentFiles = argValues('--lead-content')
const tailPageFiles = argValues('--tail-page')
const leadTitles = argValues('--lead-title')
const tailTitles = argValues('--tail-title')
const hasLead = leadPageFiles.length > 0 || leadContentFiles.length > 0

function slotFragments(demoArtifact) {
  const escSlot = esc
  return {
    title: escSlot(demoArtifact?.meta?.title ?? ''),
    version: [demoArtifact?.meta?.version, demoArtifact?.meta?.date].filter(Boolean).map(escSlot).join(' · '),
    system: escSlot(demoArtifact?.course?.systemName ?? ''),
    scope: escSlot(demoArtifact?.course?.scope ?? ''),
    'screenshot-note': demoArtifact?.course?.screenshotNote ? `<p class="meta-line">${escSlot(demoArtifact.course.screenshotNote)}</p>` : '',
    'access-urls': arr(demoArtifact?.course?.accessUrls).map(u => `<p class="meta-line">入口：<code>${escSlot(u)}</code></p>`).join(''),
    overview: arr(demoArtifact?.overview?.beats).map((b, i) => `
      <div class="beat"><h2>${escSlot((T.beat ? T.beat(i) : '全景 ' + (i + 1)) + ' · ' + (b?.h1 ?? '').replace(/<br>/g, ' '))}</h2><p class="lede">${escSlot(b?.lede ?? '')}</p>
      <p><strong>${escSlot(b?.whyTitle ?? '')}</strong> ${escSlot(b?.why ?? '')}</p></div>`).join(''),
  }
}
function fillSlots(htmlText, demoArtifact) {
  const fills = slotFragments(demoArtifact)
  return htmlText.replace(/(<([a-zA-Z][^\s>]*)[^>]*\bdata-slot="([a-zA-Z0-9-]+)"[^>]*>)([\s\S]*?)(<\/\2>)/g,
    (m, open, tag, slot, inner, close) => fills[slot] !== undefined ? open + fills[slot] + close : m)
}
function readPageFragment(file) {
  const raw = readFileSync(resolve(file), 'utf8')
  const body = raw.match(/<body[^>]*>([\s\S]*?)<\/body>/i)
  const styles = [...raw.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)].map(m => m[1]).join('\n')
  const content = fillSlots(body ? body[1] : raw, artifact)
  const h1 = content.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)
  const title = h1 ? h1[1].replace(/<[^>]*>/g, '').trim() : ''
  return { content, styles, title }
}
const SIMPLE_MD_RE = /^(#{1,3})\s+(.*)$|^[-*]\s+(.*)$|(.+)$/gm
function simpleMarkdownToHtml(text) {
  return text.split(/\n\n+/).map(block => {
    const lines = block.split('\n').map(l => l.trim()).filter(Boolean)
    if (lines.length === 0) return ''
    const h = lines[0].match(/^(#{1,3})\s+(.*)$/)
    if (h && lines.length === 1) return `<h${h[1].length + 1}>${esc(h[2])}</h${h[1].length + 1}>`
    if (lines.every(l => /^[-*]\s+/.test(l))) return '<ul>' + lines.map(l => `<li>${esc(l.replace(/^[-*]\s+/, ''))}</li>`).join('') + '</ul>'
    return '<p>' + lines.map(l => esc(l)).join('<br>') + '</p>'
  }).join('\n')
}
const SAMPLE_LEAD_TEMPLATE = `
<section class="chapter lead-page" data-lead>
  <header class="masthead"><h1 data-slot="title"></h1><span class="ver" data-slot="version"></span><span class="ver" data-slot="system"></span></header>
  <div class="eyebrow">${T.scope}</div>
  <p class="lede" data-slot="scope"></p>
  <div data-slot="access-urls"></div>
  <div data-slot="screenshot-note"></div>
  <div class="eyebrow">${T.overview}</div>
  <div data-slot="overview"></div>
</section>`
// Each --lead-page/--lead-content occurrence becomes one lead page, in the
// order given; --lead-title values pair by position and override the page's
// own first <h1> (or the per-language default when a page has no heading).
const leadPages = []
leadPageFiles.forEach((file, i) => {
  const frag = readPageFragment(file)
  leadPages.push({ content: frag.content, styles: frag.styles, title: leadTitles[i] ?? frag.title })
})
leadContentFiles.forEach((file, i) => {
  const text = readFileSync(resolve(file), 'utf8')
  leadPages.push({
    content: fillSlots(SAMPLE_LEAD_TEMPLATE + '<section class="chapter lead-content">' + simpleMarkdownToHtml(text) + '</section>', artifact),
    styles: '', title: leadTitles[leadPageFiles.length + i] ?? (text.match(/^#{1,3}\s+(.+)$/m)?.[1] ?? ''),
  })
})
leadPages.forEach((pg, i) => {
  if (pg.title === '') pg.title = EN ? 'Introduction ' + (i + 1) : '导言 ' + (i + 1)
})
const leadHtml = leadPages.map((pg, i) => `<div id="lead-page-${i + 1}">${pg.content}</div>`).join('\n')
const leadStyles = leadPages.map((pg) => pg.styles).join('\n')
const tailPages = []
tailPageFiles.forEach((file, i) => {
  const frag = readPageFragment(file)
  tailPages.push({ content: frag.content, title: tailTitles[i] ?? frag.title })
})
tailPages.forEach((pg, i) => {
  if (pg.title === '') pg.title = EN ? 'Afterword ' + (i + 1) : '附言 ' + (i + 1)
})
const tailHtml = tailPages.map((pg, i) => `<div id="tail-page-${i + 1}">${pg.content}</div>`).join('\n')



// --- static layout figure via shot-compose's own exporter ------------------

const SHOT_EXPORTER = join(dirname(new URL(import.meta.url).pathname), '..', '..', 'shot-compose', 'exporters', 'export-svg.js')

function staticSvg(demo) {
  if (!demo || !existsSync(SHOT_EXPORTER)) return null
  const dir = mkdtempSync(join(tmpdir(), 'walkdoc-'))
  try {
    const file = join(dir, 'demo.json')
    writeFileSync(file, JSON.stringify(demo), 'utf8')
    const r = spawnSync(process.execPath, [SHOT_EXPORTER, file, '--images-dir', imagesDir, '--static', '--out', join(dir, 'static.svg')], { encoding: 'utf8' })
    const svg = join(dir, 'static.svg')
    if (r.status === 0 && existsSync(svg)) return readFileSync(svg, 'utf8')
    console.error(`[walkthrough-doc] static composition failed: ${(r.stderr || r.stdout || '').slice(0, 300)}`)
    return null
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// --- interactive player payload from the demo ------------------------------

function playerPayload(demo) {
  const src = f => {
    const p = join(imagesDir, f)
    return existsSync(p) ? relativeSrc(outPath, p) : null
  }
  return {
    lang: LANG,
    operation: demo?.operation ?? '',
    steps: arr(demo?.steps).map(step => ({
      index: step?.index,
      title: step?.title ?? '',
      description: step?.description ?? '',
      shots: arr(step?.shots).map(shot => {
        const s = src(shot?.file)
        if (!s) console.error(`[walkthrough-doc] screenshot missing: ${shot?.file} (looked in ${imagesDir})`)
        return {
          file: shot?.file ?? '',
          src: s ?? '',
          nativeW: shot?.nativeW ?? 1,
          nativeH: shot?.nativeH ?? 1,
          regions: arr(shot?.regions).map(r => ({ id: r?.id, label: r?.label, desc: r?.desc, rect: r?.rect, ...(r?.margin !== undefined ? { margin: r.margin } : {}), ...(r?.pin !== undefined ? { pin: r.pin } : {}) })),
        }
      }),
    })),
  }
}

function relativeSrc(from, to) {
  let rel = relative(dirname(from), to)
  if (!rel.startsWith('..')) rel = './' + rel
  return rel.split('\\').join('/')
}

// --- html assembly ---------------------------------------------------------

const playerCss = readFileSync(join(dirname(new URL(import.meta.url).pathname), '..', '..', 'shot-compose', 'exporters', 'player', 'player.css'), 'utf8')
// Inlined into a classic <script>: strip the ESM export keyword.
const playerJs = readFileSync(join(dirname(new URL(import.meta.url).pathname), '..', '..', 'shot-compose', 'exporters', 'player', 'player.js'), 'utf8').replace('export function mountPlayer', 'function mountPlayer')

const STATUS_COLOR = { 符合预期: '#1a7f4b', 未执行: '#8a8f98', 待核实: '#a8681f', 发现问题: '#b3362c' }
const SEVERITY_LABEL = { error: '错误', warning: '需核实', advice: '建议' }

let playerSeq = 0

function demoSection(demo, seq) {
  const svg = staticSvg(demo)
  const missing = arr(demo?.steps).some(st => arr(st.shots).some(sh => !existsSync(join(imagesDir, sh?.file ?? ''))))
  const note = missing ? `<p class="sc-missing">${T.missing}（${esc(imagesDir)}）。</p>` : ''
  return `
  <div class="demo-headline"><span class="sc-op no-prefix">${T.demoPrefix}${esc(demo?.operation ?? '')}</span></div>
  <div class="demo-body">
    <div class="demo-head" style="display:flex;align-items:center;gap:10px;grid-column:1 / -1;padding:8px 12px;border-bottom:1px solid var(--line)">
      <span data-sc="step-pos" style="font-size:12px;color:var(--muted)"></span>
      <span style="flex:1"></span>
      <button data-sc="original" style="font-size:12px"></button>
    </div>
    <div data-sc="fields" class="proc-fields"></div>
    <div data-sc="canvas" class="proc-canvas"></div>
  </div>
  <div data-sc="foot" class="proc-foot"></div>
  ${note}
  ${svg ? `<details class="static-figure"><summary>${T.staticFigure}</summary><div class="static-svg-wrap">${svg}</div></details>` : ''}
  <script type="application/json" data-player-payload="${seq}">${JSON.stringify(playerPayload(demo)).replace(/</g, '\\u003c')}</script>`
}

function processHtml(p) {
  const hasDemo = p?.demo !== undefined
  const seq = hasDemo ? ++playerSeq : null
  return `
  <section class="process" id="proc-${esc(p?.name ?? '')}">
    <h3>${esc(p?.title ?? '')} <code>${esc(p?.name ?? '')}</code></h3>
    <p class="lede">${esc(p?.description ?? '')}</p>
    ${p?.hint ? `<blockquote>${p?.hintTitle ? `<strong>${esc(p.hintTitle)}：</strong>` : ''}${esc(p.hint)}</blockquote>` : ''}
    ${p?.hasUi === false ? '<p class="no-ui">${T.noUi}</p>' : ''}
    <p class="roles">${T.roles}${arr(p?.roles).map(r => `${esc(r?.name)}（${esc(r?.duty)}）`).join('、')}</p>
    <p class="op-desc">${esc(p?.operationDescription ?? '')}</p>
    ${hasDemo ? `<div class="player" data-player="${seq}">${demoSection(p.demo, seq)}</div>` : ''}
    <h4>${T.expected}</h4>
    <table class="results"><tr><th>${T.thExpected}</th><th>${T.thActual}</th><th>${T.thStatus}</th></tr>
    ${arr(p?.expectedResults).map(r => `<tr><td>${esc(r?.description)}</td><td>${esc(r?.actual)}</td><td class="status st-${esc(String(r?.status ?? ''))}">${esc(r?.status ?? '')}</td></tr>`).join('')}
    </table>
    ${arr(p?.issues).length ? `<h4>${T.issues}</h4><table class="issues"><tr><th>${T.thTitle}</th><th>${T.thSeverity}</th><th>${T.thDesc}</th></tr>${arr(p.issues).map(i => `<tr><td>${esc(i?.title)}</td><td>${esc(T.sev[i?.severity] ?? i?.severity ?? '')}</td><td>${esc(i?.description)}</td></tr>`).join('')}</table>` : ''}
    ${arr(p?.faqs).length ? `<h4>${T.faq}</h4>${arr(p.faqs).map(f => `<p><strong>${esc(f?.question)}</strong> ${esc(f?.answer)}</p>`).join('')}` : ''}
    ${arr(p?.assumptions).length ? `<p class="meta-line">${T.assumptions}${arr(p.assumptions).map(a => esc(a)).join('；')}</p>` : ''}
    ${arr(p?.testData).length ? `<p class="meta-line">${T.testData}${arr(p.testData).map(t => esc(t)).join('；')}</p>` : ''}
    ${p?.remark ? `<p class="meta-line remark">${T.remark}${esc(p.remark)}</p>` : ''}
  </section>`
}

const spine = []
const tocItems = []
const chaptersHtml = arr(artifact?.chapters).map((c, ci) => {
  spine.push(`<button data-target="chapter-${ci}">${T.chapter(ci)}${esc(c?.title ?? '')}</button>`)
  tocItems.push(`<a class="toc-ch" href="#chapter-${ci}">${T.chapter(ci)}${esc(c?.title ?? '')}</a>`)
  const processesHtml = arr(c?.processes).map(p => processHtml(p)).join('')
  arr(c?.processes).forEach(p => tocItems.push(`<a class="toc-proc" href="#proc-${esc(p?.name ?? '')}">${esc(p?.title ?? '')}</a>`))
  const emptyNote = arr(c?.processes).length === 0 ? T.empty : ''
  return `
  <section class="chapter" id="chapter-${ci}">
    <div class="eyebrow">${T.chapterEyebrow(ci)}</div>
    <h2>${esc(c?.title ?? '')} <code>${esc(c?.name ?? '')}</code></h2>
    <p class="lede">${esc(c?.description ?? '')}</p>
    ${c?.hint ? `<blockquote>${c?.hintTitle ? `<strong>${esc(c.hintTitle)}：</strong>` : ''}${esc(c.hint)}</blockquote>` : ''}
    ${c?.remark ? `<p class="meta-line remark">${esc(c.remark)}</p>` : ''}
    ${processesHtml}${emptyNote}
  </section>`
}).join('')
tailPages.forEach((pg, i) => tocItems.push(`<a class="toc-ch" href="#tail-page-${i + 1}">${esc(pg.title)}</a>`) )

const overviewHtml = artifact?.overview ? `
  <section class="chapter" id="overview">
    <div class="eyebrow">业务全景</div>
    ${arr(artifact.overview.beats).map((b, i) => `
      <div class="beat"><h2>${T.beat(i)} · ${esc((b?.h1 ?? '').replace(/<br>/g, ' '))}</h2><p class="lede">${esc(b?.lede ?? '')}</p>
      <p><strong>${esc(b?.whyTitle ?? '')}</strong> ${esc(b?.why ?? '')}</p></div>`).join('')}
  </section>` : ''
for (let i = leadPages.length - 1; i >= 0; i--) tocItems.unshift(`<a class="toc-ch" href="#lead-page-${i + 1}">${esc(leadPages[i].title)}</a>`)

const excludedHtml = arr(artifact?.excluded).length ? `
  <section class="excluded"><div class="eyebrow">${T.excluded}</div>
  ${arr(artifact.excluded).map(e => `<p>${esc(e?.name)}：${esc(e?.reason)}</p>`).join('')}
  </section>` : ''


// --- accessible text colors -------------------------------------------------
// WCAG relative luminance of a hex color (0..1).
function lum(hex) {
  const n = parseInt(hex.slice(1), 16)
  const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4) }
  return 0.2126 * f(n >> 16 & 255) + 0.7152 * f(n >> 8 & 255) + 0.0722 * f(n & 255)
}
function contrast(a, b) {
  const la = lum(a), lb = lum(b)
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
}
function hexToHsl(hex) {
  const n = parseInt(hex.slice(1), 16)
  const r = (n >> 16 & 255) / 255, g = (n >> 8 & 255) / 255, b2 = (n & 255) / 255
  const max = Math.max(r, g, b2), min = Math.min(r, g, b2), d = max - min
  let h = 0
  if (d > 0) { h = max === r ? ((g - b2) / d) % 6 : max === g ? (b2 - r) / d + 2 : (r - g) / d + 4; h *= 60; if (h < 0) h += 360 }
  const l = (max + min) / 2
  const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1))
  return { h, s: s * 100, l: l * 100 }
}
function hslToHex(h, s, l) {
  s /= 100; l /= 100
  const k = (n) => (n + h / 30) % 12
  const a = s * Math.min(l, 1 - l)
  const f = (n) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)))
  const to = (v) => Math.round(v * 255).toString(16).padStart(2, '0')
  return '#' + to(f(0)) + to(f(8)) + to(f(4))
}
// Keep hue+saturation, move HSL lightness (binary search) until the color
// reaches contrast >= target against bg. Only moves toward readability:
// too-dark text on dark bg is lightened, too-light text on light bg darkened.
function ensureTextContrast(hex, bg, target = 4.5) {
  if (contrast(hex, bg) >= target) return hex
  const { h, s } = hexToHsl(hex)
  const dark = lum(bg) < 0.35
  let lo = dark ? 0 : 30, hi = dark ? 100 : 70, best = hex
  for (let i = 0; i < 24; i++) {
    const mid = (lo + hi) / 2
    const cand = hslToHex(h, s, mid)
    if (contrast(cand, bg) >= target) { best = cand; if (dark) hi = mid; else lo = mid }
    else { if (dark) lo = mid; else hi = mid }
  }
  return best
}

// --- palettes ----------------------------------------------------------------
// Hue seeds; every text-ish color in a palette is contrast-checked against the
// mode's surface (bg for dark, panel for light) at render time and nudged in
// HSL lightness until it clears CONTRAST_TARGET (WCAG 4.5:1).
const PALETTES = [
  { name: 'pine', marker: '200, 41, 9',
    light: { ink: '#173e38', fg: '#173e38', bg: '#f7f7f0', panel: '#fffef8', soft: '#ecefe5', line: '#dce3db', muted: '#667971', accent: '#b76e3d', warn: '#a8681f', bad: '#b3362c', ok: '#1a7f4b', playerInk: '#173e38' },
    dark:  { ink: '#9fc4ba', fg: '#dce8e2', bg: '#161d1b', panel: '#1e2826', soft: '#24312e', line: '#334541', muted: '#8fa8a0', accent: '#d99a5b', warn: '#d29a52', bad: '#d06055', ok: '#5cbf8a', playerInk: '#9fc4ba', marker: '217, 154, 91' } },
  { name: 'indigo', marker: '200, 41, 9',
    light: { ink: '#065279', fg: '#2b3a47', bg: '#f4f7f9', panel: '#fbfdfe', soft: '#e3edf2', line: '#cfdee5', muted: '#5a7583', accent: '#b76e3d', warn: '#a8681f', bad: '#b3362c', ok: '#1a7f4b', playerInk: '#065279' },
    dark:  { ink: '#9fd0e8', fg: '#d8e6ee', bg: '#121d24', panel: '#1a2830', soft: '#22333d', line: '#31454f', muted: '#8fa9b8', accent: '#d99a5b', warn: '#d29a52', bad: '#d06055', ok: '#5cbf8a', playerInk: '#9fd0e8', marker: '217, 154, 91' } },
  { name: 'umber', marker: '200, 41, 9',
    light: { ink: '#41555d', fg: '#333f45', bg: '#f4f6f7', panel: '#fbfcfd', soft: '#e4eaec', line: '#d2dbde', muted: '#5e6f76', accent: '#b76e3d', warn: '#a8681f', bad: '#b3362c', ok: '#1a7f4b', playerInk: '#41555d' },
    dark:  { ink: '#a7bfca', fg: '#dce6ea', bg: '#141a1d', panel: '#1b2428', soft: '#232f34', line: '#34424a', muted: '#8fa2ab', accent: '#d99a5b', warn: '#d29a52', bad: '#d06055', ok: '#5cbf8a', playerInk: '#a7bfca', marker: '217, 154, 91' } },
  { name: 'chestnut', marker: '200, 41, 9',
    light: { ink: '#60281e', fg: '#45322e', bg: '#faf4f1', panel: '#fffdfb', soft: '#f0e3de', line: '#e0cdc6', muted: '#7d655e', accent: '#2e6e5e', warn: '#a8681f', bad: '#b3362c', ok: '#1a7f4b', playerInk: '#60281e' },
    dark:  { ink: '#d9a08f', fg: '#ecdcd6', bg: '#1e1512', panel: '#291c18', soft: '#332420', line: '#4a3630', muted: '#b09a92', accent: '#5ba58f', warn: '#d29a52', bad: '#d06055', ok: '#5cbf8a', playerInk: '#d9a08f', marker: '217, 154, 91' } },
  { name: 'rouge', marker: '200, 41, 9',
    light: { ink: '#9d2933', fg: '#4a2f33', bg: '#faf3f4', panel: '#fffafb', soft: '#f2e2e4', line: '#e2ccd0', muted: '#82595f', accent: '#2e6e5e', warn: '#a8681f', bad: '#b3362c', ok: '#1a7f4b', playerInk: '#9d2933' },
    dark:  { ink: '#e2a0a8', fg: '#f0dde0', bg: '#1e1315', panel: '#2a1b1e', soft: '#352326', line: '#4b3136', muted: '#b18e94', accent: '#5ba58f', warn: '#d29a52', bad: '#d06055', ok: '#5cbf8a', playerInk: '#e2a0a8', marker: '217, 154, 91' } },
]
const CONTRAST_TARGET = 4.5

function paletteVars(p, mode) {
  const base = mode === 'dark' ? p.dark : p.light
  const surface = mode === 'dark' ? base.bg : base.panel
  const t = (hex) => ensureTextContrast(hex, surface, CONTRAST_TARGET)
  return {
    ink: mode === 'dark' ? t(base.ink) : base.ink,
    fg: t(base.fg), muted: t(base.muted), ok: t(base.ok), warn: t(base.warn), bad: t(base.bad),
    playerInk: mode === 'dark' ? t(base.playerInk) : base.playerInk,
    bg: base.bg, panel: base.panel, soft: base.soft, line: base.line, accent: base.accent,
    marker: mode === 'dark' ? (base.marker ?? '217, 154, 91') : (p.marker ?? '200, 41, 9'),
  }
}
function varsCss(v) {
  return '--ink:' + v.ink + '; --fg:' + v.fg + '; --bg:' + v.bg + '; --panel:' + v.panel + '; --soft:' + v.soft + '; --line:' + v.line + '; --muted:' + v.muted + '; --accent:' + v.accent + '; --warn:' + v.warn + '; --bad:' + v.bad + '; --ok:' + v.ok + '; --player-ink:' + v.playerInk + '; --player-marker-rgb:' + v.marker + ';'
}
function paletteCss() {
  const blocks = [':root, :root[data-theme="pine"] { ' + varsCss(paletteVars(PALETTES[0], 'light')) + ' }']
  PALETTES.forEach((p) => {
    blocks.push(':root[data-theme="' + p.name + '"] { ' + varsCss(paletteVars(p, 'light')) + ' }')
    blocks.push('@media (prefers-color-scheme: dark) { :root[data-theme="' + p.name + '"] { ' + varsCss(paletteVars(p, 'dark')) + ' } }')
  })
  return blocks.join('\n')
}
const paletteCssText = paletteCss()

const html = `<!doctype html>
<html lang="${esc(artifact?.language ?? 'zh-CN')}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(artifact?.meta?.title ?? '')}</title>
<style>
${leadStyles}
${playerCss}
${paletteCssText}
/* Player theme coupling: the player re-declares --sc-ink on its component
   roots, which beats ancestor vars — re-point those roots at doc palette vars
   so the player follows hue × system dark/light with zero per-theme rules. */
.sc-canvas, .sc-fields, .sc-foot, .sc-player {
  --sc-ink: var(--player-ink, #173e38);
  --sc-marker-rgb: var(--player-marker-rgb, 200, 41, 9);
  --sc-line: var(--line, #dce3db);
  --sc-muted: var(--muted, #667971);
}
.sc-canvas { background: var(--bg); }
.sc-region-list button:hover { background: var(--soft); }
.sc-player .sc-head { border-bottom-color: var(--line); }
.sc-player .sc-body > [data-sc="fields"],
.sc-player [data-sc="foot"] { border-color: var(--line); }
@media (prefers-color-scheme: dark) {
  html[data-theme] .sc-steps button.active,
  html[data-theme] .sc-foot button.playing,
  html[data-theme] .sc-play button.playing,
  html[data-theme] .sc-foot button:hover,
  html[data-theme] .sc-play button:hover,
  html[data-theme] .sc-player .sc-head button:hover,
  html[data-theme] .sc-shot-pager button:not(:disabled):hover,
  html[data-theme] .sc-region-list button.active { color: var(--fg); }
  html[data-theme] .sc-region-list button.active b { color: var(--fg); }
}
/* Dark palettes make --ink pale (it doubles as the masthead/player highlight
   surface) — white text on it loses contrast, so inverted states flip to dark
   text instead of white. */
@media (prefers-color-scheme: dark) {
  html[data-theme] { --masthead-fg: var(--bg); }
  header.masthead { color: var(--masthead-fg); }
  html[data-theme] .sc-steps button.active,
  html[data-theme] .sc-foot button.playing,
  html[data-theme] .sc-play button.playing,
  html[data-theme] .sc-foot button:hover,
  html[data-theme] .sc-play button:hover,
  html[data-theme] .sc-player .sc-head button:hover,
  html[data-theme] .sc-shot-pager button:not(:disabled):hover,
  html[data-theme] .sc-region-list button.active,
  html[data-theme] .sc-region-list button.active b,
  html[data-theme] .sc-circle { color: var(--bg); }
}
body { margin: 0; background: var(--bg); color: var(--fg); font: 15px/1.6 "Microsoft YaHei UI","Microsoft YaHei","PingFang SC",sans-serif; }
main { max-width: 1060px; margin: 0 auto; padding: 24px 16px 60px; }
header.masthead { background: var(--ink); color: var(--masthead-fg, #fff); padding: 20px 16px; }
header.masthead h1 { margin: 0 0 4px; font-size: 22px; }
header.masthead .ver { font-size: 12px; opacity: 0.8; }
nav.spine { position: sticky; top: 0; z-index: 5; background: color-mix(in srgb, var(--panel) 93%, transparent); border-bottom: 1px solid var(--line); padding: 8px 16px; display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
nav.spine button { border: none; background: var(--soft); border-radius: 4px; padding: 4px 10px; font-size: 12px; color: inherit; cursor: pointer; }
nav.spine button.active { background: var(--ink); color: #fff; }
nav.spine .spacer { flex: 1; }
.theme-dots { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: var(--muted); }
.theme-dots button { width: 18px; height: 18px; padding: 0; border-radius: 50%; border: 2px solid var(--line); cursor: pointer; }
.theme-dots button[data-set-theme="pine"] { background: linear-gradient(90deg, #173e38 50%, #9fc4ba 50%); }
.theme-dots button[data-set-theme="indigo"] { background: linear-gradient(90deg, #065279 50%, #9fd0e8 50%); }
.theme-dots button[data-set-theme="umber"] { background: linear-gradient(90deg, #41555d 50%, #a7bfca 50%); }
.theme-dots button[data-set-theme="chestnut"] { background: linear-gradient(90deg, #60281e 50%, #d9a08f 50%); }
.theme-dots button[data-set-theme="rouge"] { background: linear-gradient(90deg, #9d2933 50%, #e2a0a8 50%); }
.theme-dots button.on { border-color: var(--accent); box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent) 40%, transparent); }
aside.toc { position: fixed; top: 0; bottom: 0; left: 0; width: 252px; overflow: auto; padding: 14px 12px 30px; border-right: 1px solid var(--line); background: var(--panel); font-size: 13px; z-index: 6; }
aside.toc .toc-title { font-size: 12px; letter-spacing: 2px; color: var(--muted); margin-bottom: 8px; }
aside.toc a { display: block; color: var(--fg); text-decoration: none; padding: 3px 8px; border-radius: 4px; border-left: 2px solid transparent; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
aside.toc a:hover { background: var(--soft); }
aside.toc a.toc-proc { padding-left: 24px; font-size: 12px; color: var(--muted); }
aside.toc a.active { border-left-color: var(--accent); background: var(--soft); font-weight: 600; }
body.toc-off aside.toc { display: none; }
body { padding-left: 277px; }
@media (min-width: 1181px) { body:not(.toc-off) nav.spine { padding-left: 16px; } body:not(.toc-off) header.masthead { padding-left: 24px; } body:not(.toc-off) main { margin-left: 0; margin-right: auto; } }
@media (max-width: 1180px) { body:not(.toc-user) { padding-left: 0; } body:not(.toc-user):not(.toc-on) aside.toc { display: none; } body.toc-on { padding-left: 277px; } }
.eyebrow { font-size: 12px; letter-spacing: 2px; color: var(--muted); }
h2 { font-size: 20px; margin: 6px 0; }
h3 { font-size: 17px; margin: 18px 0 4px; }
h4 { font-size: 14px; margin: 14px 0 4px; color: var(--muted); }
.lede { margin: 4px 0; }
blockquote { margin: 8px 0; padding: 6px 12px; border-left: 3px solid var(--accent); background: var(--panel); }
code { background: var(--soft); padding: 1px 6px; border-radius: 4px; font-size: 12px; }
.roles, .op-desc, .meta-line { font-size: 13px; color: var(--muted); margin: 4px 0; }
.remark { color: var(--warn); }
.no-ui { font-size: 12px; color: var(--warn); }
.empty { color: var(--muted); font-style: italic; }
.sc-missing { color: var(--bad); font-size: 12px; }
table { width: 100%; border-collapse: collapse; font-size: 13px; }
th, td { border: 1px solid var(--line); padding: 5px 8px; text-align: left; vertical-align: top; }
th { background: var(--soft); }
.demo-headline { font-weight: 600; margin: 8px 0 4px; }
.demo-body { display: grid; grid-template-columns: 300px 1fr; border: 1px solid var(--line); border-radius: 10px; overflow: hidden; background: var(--panel); }
.demo-body [data-sc="fields"] { height: 420px; border-right: 1px solid var(--line); }
.demo-body [data-sc="canvas"] { height: 420px; }
[data-sc="foot"] { padding: 10px 4px; }
.player { margin: 10px 0 4px; }
.demo-headline .sc-op::before { content: ""; }
.static-figure { margin: 6px 0 0; font-size: 13px; }
.static-figure summary { cursor: pointer; color: var(--muted); }
.static-svg-wrap { border: 1px solid var(--line); border-radius: 8px; overflow: auto; background: #fff; margin-top: 6px; }
.static-svg-wrap svg { max-width: 100%; height: auto; display: block; }
.excluded p { font-size: 13px; color: var(--warn); margin: 2px 0; }
td.status.st-符合预期 { color: var(--ok, #1a7f4b); font-weight: 600; }
td.status.st-未执行 { color: var(--muted); }
td.status.st-待核实 { color: var(--warn); }
td.status.st-发现问题 { color: var(--bad); font-weight: 600; }
section.chapter, section.process { scroll-margin-top: 56px; }
footer.backtop { text-align:center; padding:20px; color:var(--muted); font-size:12px }
footer.backtop button { border:none; background:var(--soft); border-radius:4px; padding:6px 14px; cursor:pointer; color:inherit }
</style>
</head>
<body>
<header class="masthead"><h1>${esc(artifact?.meta?.title ?? '')}</h1><span class="ver">${esc(artifact?.meta?.version ?? '')}${artifact?.meta?.date ? ' · ' + esc(artifact.meta.date) : ''}</span><span class="ver"> · ${esc(artifact?.course?.systemName ?? '')}</span></header>
<aside class="toc"><div class="toc-title">${T.toc}</div>${tocItems.join('')}</aside>
<nav class="spine">
<button data-toggle-toc>${T.toggleToc}</button>
${spine.join('')}
<span class="spacer"></span>
<span class="theme-dots">${T.theme} <button data-set-hue="pine" title="${T.huePine}"></button><button data-set-hue="indigo" title="${T.hueIndigo}"></button><button data-set-hue="umber" title="${T.hueUmber}"></button><button data-set-hue="chestnut" title="${T.hueChestnut}"></button><button data-set-hue="rouge" title="${T.hueRouge}"></button></span>
</nav>
<main>
${hasLead ? leadHtml : `<section class="chapter" id="scope"><div class="eyebrow">${T.scope}</div><p class="lede">${esc(artifact?.course?.scope ?? '')}</p>${arr(artifact?.course?.accessUrls).map(u => `<p class="meta-line">入口：<code>${esc(u)}</code></p>`).join('')}${artifact?.course?.screenshotNote ? `<p class="meta-line">${esc(artifact.course.screenshotNote)}</p>` : ''}</section>
${overviewHtml}`}
${excludedHtml}
${chaptersHtml}
${tailHtml}
</main>
<footer class="backtop"><button id="toTop">${T.toTop}</button></footer>
<script>
'use strict';
${playerJs}
document.querySelectorAll('[data-player]').forEach(function (holder) {
  var seq = holder.getAttribute('data-player')
  var payloadEl = document.querySelector('script[data-player-payload="' + seq + '"]')
  if (!payloadEl) return
  mountPlayer(holder, JSON.parse(payloadEl.textContent))
})
var buttons = document.querySelectorAll('nav.spine button[data-target]');
buttons.forEach(function (b) {
  b.addEventListener('click', function () {
    var t = document.getElementById(b.getAttribute('data-target'));
    if (t) t.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
});
var tocLinks = document.querySelectorAll('aside.toc a');
tocLinks.forEach(function (a) {
  a.addEventListener('click', function () {
    var t = document.querySelector(a.getAttribute('href'));
    if (t) t.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
});
var obs = new IntersectionObserver(function (es) {
  es.forEach(function (e) {
    if (!e.isIntersecting) return;
    buttons.forEach(function (b) { b.classList.toggle('active', b.getAttribute('data-target') === e.target.id); });
    tocLinks.forEach(function (a) { a.classList.toggle('active', a.getAttribute('href') === '#' + e.target.id); });
  });
}, { rootMargin: '-20% 0px -70% 0px' });
document.querySelectorAll('.chapter, .process, [id^="lead-page-"], [id^="tail-page-"]').forEach(function (el) { obs.observe(el); });
document.getElementById('toTop').addEventListener('click', function () { window.scrollTo({ top: 0, behavior: 'smooth' }); });
// TOC drawer: hidden below 1180px until the user asks for it; remembered.
var body = document.body;
if (localStorage.getItem('walkdoc-toc') === 'on') body.classList.add('toc-on');
document.querySelector('[data-toggle-toc]').addEventListener('click', function () {
  body.classList.toggle('toc-on');
  localStorage.setItem('walkdoc-toc', body.classList.contains('toc-on') ? 'on' : 'off');
});
// Theme = hue; light/dark variant comes purely from prefers-color-scheme
// (CSS media queries) — the browser owns dark-mode, the page only picks a hue.
var HUES = ['pine', 'indigo', 'umber', 'chestnut', 'rouge'];
var huePref = localStorage.getItem('walkdoc-hue') || 'pine';
if (HUES.indexOf(huePref) < 0) huePref = 'pine';
function applyTheme() {
  document.documentElement.setAttribute('data-theme', huePref);
  document.querySelectorAll('.theme-dots button').forEach(function (b) {
    b.classList.toggle('on', b.getAttribute('data-set-hue') === huePref);
  });
  localStorage.setItem('walkdoc-hue', huePref);
}
document.querySelectorAll('.theme-dots button').forEach(function (b) {
  b.addEventListener('click', function () { huePref = b.getAttribute('data-set-hue'); applyTheme(); });
});
applyTheme();
</script>
</body>
</html>
`

mkdirSync(dirname(outPath), { recursive: true })
writeFileSync(outPath, html, 'utf8')
const procCount = arr(artifact?.chapters).reduce((n, c) => n + arr(c?.processes).length, 0)
const demoCount = arr(artifact?.chapters).reduce((n, c) => n + arr(c?.processes).filter(p => p?.demo !== undefined).length, 0)
console.log(`rendered ${outPath} (${arr(artifact?.chapters).length} chapters, ${procCount} processes, ${demoCount} embedded players)`)
