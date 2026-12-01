// Screenshot the player states for human review: fullpage, region focus, dialog.
import { join } from 'node:path'

const nodeModules = process.env.PLAYWRIGHT_NODE_MODULES ?? '/home/sharework/.npm/_npx/db89d7302a373f10/node_modules'
const { chromium } = await import('file://' + join(nodeModules, 'playwright', 'index.mjs'))

const file = process.argv[2]
const outPrefix = process.argv[3]
if (!file || !outPrefix) {
  console.error('usage: node shot-player.mjs <player.html> <out-prefix>')
  process.exit(2)
}

const browser = await chromium.launch()
const page = await browser.newPage({ viewport: { width: 1200, height: 800 } })
await page.goto('file://' + file)
await page.waitForSelector('.sc-canvas')
await page.waitForTimeout(500)
await page.screenshot({ path: outPrefix + '-fullpage.png' })

await page.locator('.sc-region-list button').first().click()
await page.waitForTimeout(600)
await page.screenshot({ path: outPrefix + '-focus.png' })

await page.locator('[data-sc="original"]').click()
await page.waitForSelector('.sc-dialog-layer')
await page.waitForTimeout(400)
await page.screenshot({ path: outPrefix + '-dialog.png' })

await browser.close()
console.log('wrote ' + outPrefix + '-fullpage.png, -focus.png, -dialog.png')
