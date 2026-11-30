/**
 * The Plugins-page pack-market tab: the pack market embedded in place. The
 * site is anonymous-readable (catalog and tarball downloads); account
 * features keep their own Supabase session inside the frame — partitioned
 * storage, so the frame signs in separately from the standalone site.
 *
 * The market URL is deployment state, not a bundle constant: the tab
 * resolves it once per mount from the plugin's own params payload
 * (Config.marketUrl, served by src/http.ts), falling back to the published
 * default. That keeps the published default PRODUCTION (npm users get the
 * production market with zero configuration) while a dev instance points
 * marketUrl at its own market — the one environment knob, no build-time
 * flavors. Styling is Tailwind (styles.css; the market's accent palette with
 * host theme tokens for neutrals — same discipline as ParamsSection).
 */
import { createElement as h, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { fetchParams, fetchSuiteStatus, installMarketPack, installMarketSuite, ApiError } from './api.ts'
import type { UiInstallOutcome } from './api.ts'
import { translate, zh, en } from './locales.ts'

/** The published default (production market). */
export const MARKET_URL = 'https://dm.shrwk.com/'

//#region install bridge
/**
 * One-click install bridge: the embedded market site (a cross-origin page)
 * asks the tab to install, and the tab — which IS same-origin with the
 * plugin's HTTP routes — performs the POST and reports back. Protocol:
 * - site → tab:   `{ source: 'docwright-market', type: 'install-request', id, kind: 'pack'|'suite', name }`
 * - tab → site:   `{ source: 'docwright-market', type: 'install-accepted', id }` (spinner face)
 *                 `{ source: 'docwright-market', type: 'install-result', id, ok, installed?, message? }`
 *
 * Installed-state bridge: the site cannot see the local packs, so each
 * page load asks the tab for what this machine already has — the doc_packs
 * view (every loaded pack, any origin) plus the market suite rows with each
 * member's local (all-origins) and market version:
 * - site → tab:   `{ source: 'docwright-market', type: 'installed-request', id }`
 * - tab → site:   `{ source: 'docwright-market', type: 'installed-state', id, ok,
 *                   packs: [{ name, version }],
 *                   suites: [{ name, version, members: [{ name, localVersion?, marketVersion?, missing }] }] }`
 *   `ok: false` (the suites lane failed, e.g. an unreachable market) or an
 *   OLD tab that never answers — the site falls back to today's behavior:
 *   every card renders its plain install button.
 *
 * Trust model: a request is honored only when `event.origin` equals the
 * configured market origin AND `event.source` is the frame we embedded;
 * replies go back with the market origin as `targetOrigin`, so no other
 * window can read them. The market page is anonymous-readable, so a forged
 * request can at worst install a public pack into the local packsDir behind
 * the host's login + same-origin fence — the same power the params page's
 * own update buttons already have. The installed-state reply carries local
 * names and versions only — nothing secret leaves the plugin routes.
 */
interface InstallRequest {
  id?: unknown
  kind?: unknown
  name?: unknown
}

function isMarketMessage(event: MessageEvent, marketOrigin: string, frame: HTMLIFrameElement | null): event is MessageEvent & { data: InstallRequest & { type: string } } {
  if (event.origin !== marketOrigin) return false
  if (frame === null || event.source !== frame.contentWindow) return false
  const data = event.data as { source?: unknown; type?: unknown } | null
  return typeof data === 'object' && data !== null && data.source === 'docwright-market'
}
//#endregion

export function MarketTab(props: { lang: 'zh' | 'en' }): ReactNode {
  const t = translate(props.lang === 'zh' ? zh : en)
  const [url, setUrl] = useState(MARKET_URL)
  const [bridgeStatus, setBridgeStatus] = useState<string | null>(null)
  const frameRef = useRef<HTMLIFrameElement | null>(null)
  useEffect(() => {
    void fetchParams().then(payload => {
      const configured = normalizeMarketUrl(payload.config.find(e => e.key === 'marketUrl')?.value)
      if (configured !== undefined) setUrl(configured)
    }).catch(() => {})
  }, [])
  const marketOrigin = (() => {
    try { return new URL(url).origin } catch { return '' }
  })()
  useEffect(() => {
    if (marketOrigin === '') return
    const onMessage = (event: MessageEvent): void => {
      if (!isMarketMessage(event, marketOrigin, frameRef.current)) return
      const { type, id, kind, name } = event.data
      const reply = (message: Record<string, unknown>): void => {
        event.source?.postMessage({ source: 'docwright-market', id, ...message }, { targetOrigin: event.origin })
      }
      if (typeof id !== 'string' || id.length === 0) return
      if (type === 'installed-request') {
        // The installed view is the doc_packs view: EVERY loaded pack counts
        // (builtin, packsDir, extraPacksDir, workspace) — a pack the session
        // renders with must not read as "not installed" on the market. Suite
        // rows merge that same all-origins version map into each member
        // (checkSuiteStatus only scans packsDir/workspace), so a builtin-only
        // suite still reads as installed. Version comparison happens
        // site-side; the tab only reports what is where. fetchParams is a
        // local read; a failed suites lane (an unreachable market) degrades
        // the whole reply to ok:false so the site falls back to its plain
        // install buttons rather than a half-truth installed list.
        void Promise.all([fetchParams(), fetchSuiteStatus().catch(() => null)]).then(
          ([params, suites]) => {
            if (suites === null) {
              reply({ type: 'installed-state', ok: false, packs: [], suites: [] })
              return
            }
            const localByName = new Map(params.packs.map(p => [p.name, p.version]))
            reply({
              type: 'installed-state',
              ok: true,
              packs: params.packs.map(p => ({ name: p.name, version: p.version })),
              suites: suites.map(s => ({
                name: s.name,
                version: s.version,
                members: s.members.map(m => {
                  const localVersion = m.localVersion ?? localByName.get(m.name)
                  return {
                    name: m.name,
                    ...(localVersion !== undefined ? { localVersion } : {}),
                    ...(m.marketVersion !== undefined ? { marketVersion: m.marketVersion } : {}),
                    missing: m.missing,
                  }
                }),
              })),
            })
          },
        )
        return
      }
      if (type !== 'install-request') return
      if ((kind !== 'pack' && kind !== 'suite') || typeof name !== 'string' || name.length === 0) {
        reply({ type: 'install-result', ok: false, message: 'malformed install request (need string id, kind "pack"|"suite", non-empty name)' })
        return
      }
      reply({ type: 'install-accepted' })
      setBridgeStatus(t('bridgeInstalling'))
      const install = kind === 'pack' ? installMarketPack(name) : installMarketSuite(name)
      void install.then(
        (installed: readonly UiInstallOutcome[]) => {
          setBridgeStatus(null)
          reply({ type: 'install-result', ok: true, installed })
        },
        (error: unknown) => {
          setBridgeStatus(null)
          reply({ type: 'install-result', ok: false, message: error instanceof ApiError ? error.message : String((error as Error)?.message ?? error) })
        },
      )
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [marketOrigin, t])
  return h('div', { className: 'dw-root flex flex-col gap-2 min-h-[480px] h-[calc(100vh-150px)]' },
    bridgeStatus !== null ? h('div', { className: 'flex-none text-xs text-[var(--color-accent,#2b7fff)]' }, bridgeStatus) : null,
    h('iframe', { key: url, src: url, title: t('marketTitle'),
      className: 'flex-1 w-full border-[0.5px] border-[var(--dsw-alias-border-l4,transparent)] bg-[var(--dsw-alias-bg-layer-1,#fff)]', ref: frameRef }))
}

function normalizeMarketUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^https:\/\//.test(value)) return undefined
  return value.endsWith('/') ? value : `${value}/`
}
