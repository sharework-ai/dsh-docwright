// Headless selftest for the interactive player prototype: loads the exported
// player HTML in chromium, clicks through the interactions, and asserts the
// DOM state after each action. Run with:
//   PLAYWRIGHT_NODE_MODULES=<dir with playwright> node selftest-player.mjs <player.html>
import { join } from 'node:path'

const nodeModules = process.env.PLAYWRIGHT_NODE_MODULES ?? '/home/sharework/.npm/_npx/db89d7302a373f10/node_modules'
const { chromium } = await import('file://' + join(nodeModules, 'playwright', 'index.mjs'))

const file = process.argv[2]
if (!file) {
  console.error('usage: node selftest-player.mjs <player.html>')
  process.exit(2)
}

const browser = await chromium.launch()
const page = await browser.newPage({ viewport: { width: 1200, height: 800 } })
const errors = []
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message))
page.on('console', (m) => {
  if (m.type() === 'error') errors.push('console: ' + m.text())
})

await page.goto('file://' + file)
await page.waitForSelector('.sc-canvas')

const fails = []
const check = (name, cond) => {
  if (!cond) fails.push(name)
}

// mounted
check('step bar rendered', (await page.locator('.sc-steps button').count()) >= 2)
check('step pos rendered', ((await page.locator('[data-sc="step-pos"]').textContent()) ?? '').includes('第 1 步'))
check('region list rendered', (await page.locator('.sc-region-list button').count()) >= 1)
check('no markers before selection', (await page.locator('.sc-region-box').count()) === 0 && (await page.locator('.sc-circle').count()) === 0)
check('cue removed from canvas', (await page.locator('.sc-cue').count()) === 0)
check('components mounted via placeholders', (await page.locator('[data-sc="fields"] .sc-region-list').count()) === 1 && (await page.locator('[data-sc="foot"] .sc-steps').count()) === 1)
check('operation placeholder filled', ((await page.locator('[data-sc="operation"]').textContent()) ?? '').length > 0)
check('chapter placeholder present', (await page.locator('[data-sc="chapter"]').count()) >= 1)

// region focus via field list click
await page.locator('.sc-region-list button').first().click()
await page.waitForTimeout(600)
const transform = await page.locator('.sc-layer').getAttribute('style')
check('zoom transform applied', (transform ?? '').includes('scale'))
check('region box visible while presented', await page.locator('.sc-region-box').isVisible())
check('numbered circle visible while presented', await page.locator('.sc-circle').isVisible())
check('field desc shown', ((await page.locator('.sc-region-desc').textContent()) ?? '').length > 0)

// back to fullpage clears markers
await page.locator('.demo').focus()
await page.keyboard.press('ArrowUp')
await page.waitForTimeout(600)
check('back to fullpage state', ((await page.locator('.sc-region-desc').textContent()) ?? '').length === 0)
check('markers cleared on fullpage', (await page.locator('.sc-region-box').count()) === 0 && (await page.locator('.sc-circle').count()) === 0)

// step bar navigation
await page.locator('.sc-steps button').nth(1).click()
await page.waitForTimeout(300)
check('step pos updated', ((await page.locator('[data-sc="step-pos"]').textContent()) ?? '').includes('第 2 步'))
check('step-title placeholder filled', ((await page.locator('[data-sc="step-title"]').textContent()) ?? '').length > 0)

// original image dialog
await page.locator('[data-sc="original"]').click()
await page.waitForSelector('.sc-dialog-layer')
check('dialog image rendered', await page.locator('.sc-dialog img').isVisible())
await page.locator('[data-dlg="close"]').click()
check('dialog closed', (await page.locator('.sc-dialog-layer').count()) === 0)

// play-all starts from the first step's first field and advances into step 2
await page.locator('.sc-steps button').nth(1).click()
await page.waitForTimeout(300)
await page.locator('[data-act="play-all"]').click()
await page.waitForTimeout(600)
check('play-all jumped back to step 1', ((await page.locator('[data-sc="step-pos"]').textContent()) ?? '').includes('第 1 步'))
await page.waitForTimeout(2 * (1200 + 2600 + 600) + 1500)
check('play-all reached step 2', ((await page.locator('[data-sc="step-pos"]').textContent()) ?? '').includes('第 2 步'))
const waitAll = 2 * (1200 + 2600 + 600) + 3000
await page.waitForTimeout(waitAll)
check('play-all stops by itself', (await page.locator('.sc-play button.playing').count()) === 0)

// autoplay segment: full segment runs and finishes paused
await page.locator('[data-act="play-segment"]').click()
await page.waitForTimeout(400)
check('segment playing state', await page.locator('.sc-play button.playing, .sc-play button:has-text("暂停")').first().isVisible())
const waitMs = 2 * (1200 + 2600 + 600) + 3000
await page.waitForTimeout(waitMs)
check('segment stops by itself', (await page.locator('.sc-play button.playing').count()) === 0)

await browser.close()

if (errors.length > 0) {
  console.error('JS errors:\n' + errors.join('\n'))
}
if (fails.length > 0) {
  console.error('FAILED checks: ' + fails.join(', '))
  process.exit(1)
}
console.log(errors.length === 0 ? 'selftest OK: all checks passed, no JS errors' : `selftest OK with ${errors.length} JS error(s)`)
