# Weather Dashboard — Project Context

## Working rules
- **The owner is new to coding.** Explain things in plain language, avoid unexplained jargon, and define technical terms the first time they appear. When the owner needs to do something manually (run a command, click something in a browser or dashboard, copy a value, etc.), give **explicit, numbered, step-by-step directions** — exact commands to paste, exactly where to click, and what a correct result looks like. Never assume prior knowledge of git, the terminal, Vercel, or browser dev tools.
- Do not implement fixes, improvements, or build work unless explicitly directed to by the user. Diagnose, explain, and ask first.
- Always provide full URLs for the user to copy and paste (e.g. https://weather-dashboard-five-umber.vercel.app/api/caic, not just /api/caic).
- **Git push target:** Vercel deploys from the `main` branch on GitHub. Always push with `git push origin main` (not `git push origin main:claude/inspiring-franklin-lftofe`).
- The user works from either an **iPhone** or a **Windows desktop**. Tailor all browser instructions accordingly:
  - **iPhone (Safari):** No DevTools available. Can visit URLs directly and paste back what the browser shows. Cannot inspect network requests. For anything requiring network inspection, defer to a Windows desktop session.
  - **Windows desktop (Chrome):** Full DevTools available. Network tab: F12 → Network → filter Fetch/XHR → reload page. Use Chrome-specific instructions (not Mac/Safari instructions).
- **GitHub token** expires per session. At the start of each session that needs a push, run:
  `git remote set-url origin https://skrab011:TOKEN@github.com/skrab011/weather-dashboard.git`

---

Personal weather-consolidation PWA for two Colorado locations. All workstreams complete and deployed. See `build-log.md` for a full record of decisions, problems, and solutions.

## Live app

**https://weather-dashboard-five-umber.vercel.app**

- Hosted on Vercel free (Hobby) tier
- Deploys automatically from `main` branch on push
- GitHub repo: `skrab011/weather-dashboard`

## Goal

A clean, dark-mode-first, installable PWA (iOS "Add to Home Screen") that consolidates trusted weather sources into one uncluttered view for:

- **Home** — 42 Lacy Dr, Silverthorne, CO — lat `39.619625`, lon `-106.090422`
- **Office** — 409 E Main St, Frisco, CO — lat `39.576179`, lon `-106.09718`

Priority order for tradeoffs:
1. Clean, uncluttered UI, dark-mode optimized, web + mobile.
2. Minimal/free *recurring* cost (hosting/server). Build-time tooling (Claude Pro) is a non-issue.
3. Low maintenance / bulletproof — minimize ongoing tinkering.

---

## Architecture (as built)

- **Frontend:** Vite + TypeScript, vanilla DOM (no framework), PWA manifest + service worker
- **Backend:** Vercel serverless functions in `/api/` — one file per endpoint, each self-contained (Vercel cannot bundle cross-file imports within `/api/`)
- **Hosting:** Vercel free (Hobby) tier — static frontend + serverless functions
- **Caching:** Vercel Blob (`@vercel/blob`) for the consensus brief JSON. CDN `s-maxage` headers on all `/api/` responses
- **Scheduling:** No cron (requires Vercel Pro). Consensus brief is served from the Blob cache while it is under **30 minutes old** (`BRIEF_MAX_AGE_MS` in `api/brief.ts`); the first page load after that age triggers a fresh AI call and re-caches. Worst-case staleness ≈ 40 min (30-min blob age + 10-min CDN `s-maxage`). The age check was added 2026-07-17 — before that, the cached blob was served unconditionally and the brief only updated on manual ↻ Refresh (see build-log "Brief auto-refresh fix")
- **Service worker:** Cache version `weather-v4`. Precaches `/`, `/shared`, `/manifest.json`, `/manifest-shared.json`, `/icons/icon-192.png`. Skips all `/api/` routes so serverless functions are never intercepted. Page navigations (the HTML itself) are fetched **network-first** with the cache as offline fallback (added 2026-07-18 — the old serve-cache-first strategy caused a blank page on the first load/refresh after every deployment, because the stale HTML referenced hashed JS bundles Vercel had already deleted; see build-log "Service worker blank-page fix"). Static assets keep stale-while-revalidate. All cache writes are wrapped in `event.waitUntil()` so the browser can't terminate the SW before the write lands. Both `src/main.ts` (V1) and `src/shared-main.ts` (V2) register the SW and listen for `updatefound` — when a new SW activates after a Vercel deployment, the page auto-reloads so users always get fresh content without a manual refresh. A `hadController` guard ensures this only fires on updates, not on a user's very first visit.
- **Failure isolation:** Every data source is wrapped in `SourceResult<T>`. Cards render independently; one source failing never affects others. CAIC is the most fragile — last-good data is preserved and shown with a stale timestamp

## Data sources & rules

| Source | What we pull | Rules |
|---|---|---|
| **NWS** (api.weather.gov) | Hourly + 7-day forecast, both locations; active alerts (winter storm, red flag/fire, air quality) | Free, no key. The backbone — must be rock solid. |
| **CAIC** | Weather Summary write-up (year-round) + numerical point-forecast data (Highcharts JSON feed) | Write-up always shows "Issued by / day, date, time" for freshness. No Avalanche Forecast panel. Undocumented feed — wrap in failure isolation. Point-forecast elevation: **9,219 ft** (derived from live looper data). |
| **Chris Tomer (YouTube)** | Latest "Mountain Weather Update" video metadata + Gemini multimodal video digest | Filter to videos with "Mountain Weather Update" in title. Gemini (`gemini-3.8-flash`) watches each new video once (audio + on-screen maps), caching both a card summary (`Summary` / `Description` pill toggle on V1 and CO tabs on V2) and a detailed meteorological digest (`tomer-latest.json` in Vercel Blob) fed into the Colorado Consensus Brief when ≤ 36 hours old. Falls back to raw YouTube description if Gemini is unavailable. |
| **PurpleAir** | Hyperlocal temp (home only) + PM2.5 (both locations) + humidity (any location with sensors) | 4-mile averaging radius. Temp uses published correction offset, shown side-by-side with NWS temp. PM2.5 is EPA-smoke-corrected. Humidity (Now card, added 2026-07-11) uses the published +4% enclosure-drying offset (display only — the EPA PM2.5 correction still uses raw RH); falls back to NWS hourly `relativeHumidity` when no sensors are nearby. |
| **AirNow** (EPA) | Official PM2.5 monitor reading | Cross-check vs. PurpleAir. Flag PM2.5 red when sources differ by **>10% AND >5 µg/m³**. |

### Overlay chart + consensus brief
- Chart: NWS + CAIC + ECMWF + GFS (Open-Meteo) on shared axes with a shaded model-disagreement band and a Temp/Wind/Precip/Snow variable toggle. Temp & wind draw all sources; precip & snow draw amounts (inches) from CAIC + ECMWF + GFS only (NWS gives precip probability, not amount). ECMWF cyan, GFS green. Elevation labeled per series in temp mode. NWS elevation: ~9,035 ft; CAIC elevation: 9,219 ft; ECMWF elevation from the live Open-Meteo grid cell. (ECMWF line + band + toggle added 2026-06-22 — Tracks A/B/C.)
- Consensus brief: Gemini 4 Hydrogen (`gemini-4-hydrogen`, `thinking_level: "low"`, `max_output_tokens` 2048; migrated from Claude Haiku 5.5 on 2026-12-08 — see build-log "Gemini backend consolidation") ingests NWS + CAIC + the latest NWS Area Forecast Discussion (AFD) + Chris Tomer's Gemini video digest (Colorado locations only, when ≤ 36 hours old) + ECMWF and GFS (Open-Meteo) hourly temps, returning a 5–7 sentence radio-announcer plain-prose forecast that may naturally credit Chris Tomer on occasion. On V1, the brief is written in the active Mountain Time radio host's personality (rolling over automatically at `5 AM`, `12 PM`, `5 PM`, and `10 PM` MT); `/shared` keeps the neutral announcer voice. Cached in Vercel Blob. Manual refresh button on the card.

## API keys (all provisioned)

All keys live in Vercel environment variables (runtime) and in `.env` (local dev — not committed to git).

| Key | Used in |
|---|---|
| `PURPLEAIR_API_KEY` | `api/air-quality.ts` |
| `AIRNOW_API_KEY` | `api/air-quality.ts` |
| `YOUTUBE_API_KEY` | `api/tomer.ts`, `api/brief.ts`, `api/steamboat-cam.ts` |
| `GEMINI_API_KEY` | `api/tomer.ts`, `api/brief.ts`, `api/radio.ts` (covered by Google AI Pro monthly API credits) |
| `BLOB_READ_WRITE_TOKEN` | `api/tomer.ts`, `api/brief.ts`, `api/radio.ts`, `api/steamboat-cam.ts` (Vercel Blob cache) |

(`ANTHROPIC_API_KEY` and `ELEVENLABS_API_KEY` are no longer referenced by code on the Gemini-consolidated build — keep in Vercel for one week post-merge as a rollback parachute, then delete.)

## Design system

- **Font:** system-ui, -apple-system, "Segoe UI", sans-serif (San Francisco on iPhone/Mac, Segoe UI on Windows — no web font loaded)
- **Color scheme:** dark-mode first
  - Page background: `#0b0d11`
  - Card background: `#13161d`
  - Accent / lavender: `#b39ddb` — used for WEATHER title, active tab text + underline, card headings, wind arrows, PM2.5 sparkline bars
  - Danger: `#ef4444` | Warn: `#f59e0b`
- **Border radius:** 12px cards, 8px smaller elements

## Desktop layout (960px+ breakpoint)

**Top row (30% / 40% / 30%):**
- Left: Now (conditions) + Air Quality stacked
- Center: Temperature Forecast chart
- Right: Consensus Brief

**Bottom row — adaptive per view:**
- *Hourly view:* Hourly strip spans full width; CAIC Weather Summary + Mountain Weather Update share a 50/50 row below
- *7-Day view:* CAIC (30%) | 7-Day forecast (40%) | Mountain Weather Update (30%)

Alert banners always span full width above the top row.

Header ("WEATHER" title + location tabs) and Hourly/7-Day toggle scroll with the page on desktop (not sticky). All constrained to `max-width: 1600px` to align with the card columns, except the "WEATHER" title which stays at the screen's left edge.

**Mobile (< 960px):** single-column stack, cards in this order: Alerts → Now → Air Quality → Hourly/7-Day → Temperature Forecast → Consensus Brief → CAIC Weather Summary → Mountain Weather Update.

## CAIC timezone note

The CAIC looper (`looper.avalanche.state.co.us`) encodes Mountain local time as if it were UTC in its Highcharts timestamps (`useUTC: false`). Both `api/caic.ts` and `api/brief.ts` apply a dynamic offset using `Intl.DateTimeFormat` with `America/Denver` to get the correct MDT (6h) or MST (7h) offset at request time. This handles the November clock-change automatically.

## Workstream status — all complete

1. ✅ Project scaffold + hosting skeleton
2. ✅ PWA shell + design system
3. ✅ NWS integration (hourly, 7-day, alerts, snowfall, UV, sun times, wind)
4. ✅ PurpleAir + AirNow (proxy, 4-mile averaging, EPA correction, AirNow cross-check, 24-hr trend)
5. ✅ CAIC integration (Weather Summary + point-forecast, failure isolation)
6. ✅ Overlay chart (NWS + CAIC, elevation labels, Chart.js)
7. ✅ Tomer embed (latest Mountain Weather Update description)
8. ✅ Consensus brief (Claude Haiku, Vercel Blob cache, manual refresh)
9. ✅ Polish + harden (SW API bypass, SourceResult isolation, last-updated stamps, error/skeleton states)
10. ✅ Final tuning (dynamic MST/MDT offset, GPG stop-hook fix, desktop layout)

## Known fragility points (in priority order)

1. **CAIC looper HTML parser** — highest risk. If the looper changes the Highcharts series name from `'Temp'` or restructures the script block, the bracket-counting parser silently returns null. The app falls back to last-good data gracefully, but data goes stale. Monitor `https://weather-dashboard-five-umber.vercel.app/api/caic` — if `pointForecastError` is non-null for more than a day, the feed changed and `api/caic.ts` needs updating.
2. **NWS API outages** — occasional multi-hour incidents. App falls back to last-good data automatically.
3. **Vercel Blob token expiry** — if `BLOB_READ_WRITE_TOKEN` lapses, brief still generates but isn't cached; every page load after CDN expiry triggers a fresh AI call (cost impact). Check Vercel dashboard if brief card feels slow on every load.
4. **YouTube API quota** — 10,000 units/day free quota. Ample for personal use (especially with the 60-minute `tomer-latest.json` Blob check window); only a concern if the key is ever leaked.
5. **Gemini API key / credits (`GEMINI_API_KEY`)** — powers Tomer video digestion, the Consensus Brief, and the 🎙 Radio button. If `GEMINI_API_KEY` lapses or Cloud Billing credits run out, `/api/tomer` falls back to Chris Tomer's raw YouTube description, `/api/brief` serves the last cached brief from Blob, and `/api/radio` shows "Unavailable". Check credit status at https://aistudio.google.com (left sidebar → **Claim monthly credits** / billing project). Note that custom Voice Design personas (`voice_...` in `api/radio.ts`) expire only after 12 months of zero activity — playing each shift host at least once per year resets its 1-year timer.

## V2 — Shared page (complete and deployed)

A **second, separate page** (`shared.html` → `/shared`) for friends/family to enter their own US locations. Live at `https://weather-dashboard-five-umber.vercel.app/shared`. Planning docs (build complete — all four now in `archive/`):

- `archive/v2-overview.md` — what V2 is, architecture (two pages / one shared engine), locked decisions.
- `archive/v2-instructions.md` — working rules for the V2 build (V1 regression rule, git workflow, constraints).
- `archive/v2-plan.md` — step-by-step workstreams (W0–W8), all complete.
- `archive/v2-prompts.md` — copy-paste build prompts used during the build.

**Locked decisions (owner Q&A 2026-06-18):**
1. Same repo, **same Vercel project** — multi-page Vite build (`index.html` + `shared.html`), one `/api/` layer, one set of env vars.
2. Sharing scale: a few friends/family → per-location caching is sufficient, **no hard location cap** needed.
3. Consensus Brief: **on-demand, cached per location**; dual-mode — "Consensus Brief" (NWS+CAIC) in CO, "Forecast Brief" (NWS-only) elsewhere.
4. **US-only** — NWS is US-only; the picker restricts to US locations.
5. **Geocoder** — US Census Geocoder primary, **OpenStreetMap Nominatim fallback**. Census is address-grade but weak on bare city/ZIP queries (what casual users type); Nominatim (free, no key) covers that gap. Both US-restricted.

**As-built key decisions (post-merge):**
- Feature branch `claude/weather-dashboard-v2-plan-u0x6jl` merged to `main` on 2026-06-19 after owner verified V1 unchanged. `/shared` required `"cleanUrls": true` in `vercel.json` — without it, Vercel serves `dist/shared.html` only at `/shared.html`, not the clean `/shared` URL.
- **PA temperature on shared page:** dynamically shown when PurpleAir sensors exist within 4 miles (`showTemp: true` → API returns `tempF: null` when no sensors → UI hides the row). V1 continues to show PA temp for home only.
- **Overlay chart universal:** shown for ALL locations on the shared page. Outside CO, only the NWS series is drawn; CAIC data is explicitly replaced with a null `SourceResult` to prevent bleed from a CO-tab into a non-CO tab. Elevation label shown in chart legend only when ≥ 5,000 ft (label omitted below threshold — elevation matters less at low altitude). NWS elevation now read from the live gridpoint API (`properties.elevation` in meters) rather than a hardcoded table — this applies to both V1 and V2.
- **Colorado gating on shared page:** CAIC Weather Summary and Tomer video are hidden (empty, no skeleton) when the active location is outside CO. Chart and all NWS cards always shown. `data-co` attribute on `.content` drives CSS visibility. CAIC/Tomer fetches are skipped entirely when no saved location is in CO.
- **CSS split:** V2-specific styles (picker UI, CO-gating overrides) moved to `src/shared-page/style.css`, imported only by `src/shared-main.ts`. V1's `style.css` is ~2.9 kB leaner.
- **Service worker:** `weather-v4`; precaches `/`, `/shared`, `/manifest.json`, `/manifest-shared.json`, `/icons/icon-192.png`. `shared-main.ts` registers the SW and has the same `updatefound` auto-reload listener as V1 (see Architecture above). V2 has its own PWA manifest (`public/manifest-shared.json`, `scope: /shared`) and full iOS meta tags in `shared.html` — V2 is independently installable as a PWA on Android and iOS home screens.
- **Per-location brief cache keys:** `brief-{lat.toFixed(2)}_{lon.toFixed(2)}.json` in Vercel Blob.

**Build progress — all workstreams complete and merged to `main`:**
- ✅ **W0** — multi-page scaffold (`vite.config.ts`, `shared.html`, `src/shared-main.ts` placeholder).
- ✅ **W1** — shared-module extraction (`src/shared/`); V1 verified byte-for-byte unchanged via source-level diff.
- ✅ **W2** — backend parameterization (`api/air-quality.ts` + `api/brief.ts` accept `?lat=&lon=`; V1 paths unchanged).
- ✅ **W3** — geocoding (`api/geocode.ts` Census+Nominatim, US-only; `src/shared-page/geocode.ts`).
- ✅ **W4** — location picker + persistence (`src/shared-page/persistence.ts`, `picker.ts`, `render.ts`, boot in `shared-main.ts`).
- ✅ **W5** — Colorado gating (CAIC/Tomer hidden outside CO; chart shown for all locations).
- ✅ **W6** — dual-mode brief ("Consensus Brief" in CO, "Forecast Brief" elsewhere; per-location Blob cache).
- ✅ **W7** — polish: service worker `weather-v3`, README updated, `shared.html` title. (Note: original W7 omitted a PWA manifest for V2; `manifest-shared.json` was added post-merge — see post-merge additions below.)
- ✅ **W8** — QA matrix passed; merged to `main` 2026-06-19.
- **Post-merge additions (all on `main`):** PA temp dynamic per sensor availability, overlay chart universal with elevation threshold, CAIC bleed fix, CSS split to `src/shared-page/style.css`, V1 7-day desktop layout fix (`align-items: start`).
- **Sticky nav (both V1 and V2, 2026-06-19):** Header and Hourly/7-Day toggle wrapped in a `.sticky-nav` container so both stay pinned to the top on mobile as the user scrolls through the weather cards. On desktop (960px+) `.sticky-nav` reverts to `position: static` so everything scrolls with the page.
- **V2 PWA manifest added (2026-06-20):** W7 had deliberately omitted a separate manifest for V2 to "keep it simple," but this meant Android Chrome showed only "Add Shortcut" instead of a proper PWA install prompt for V2. Fixed by creating `public/manifest-shared.json` (name "Weather – Shared", `scope: /shared`, V2 color tokens) and wiring it into `shared.html` via `<link rel="manifest">`. Full iOS meta tags (`apple-mobile-web-app-capable`, `apple-mobile-web-app-status-bar-style`, `apple-mobile-web-app-title`, `apple-touch-icon`) were also added to `shared.html` — they had been completely absent. `manifest-shared.json` added to the SW `PRECACHE` list in `public/sw.js`.
- **Icon purpose fix (2026-06-20):** Both `manifest.json` and `manifest-shared.json` originally had `"purpose": "any maskable"` on all icons. iOS 16.4+ treats a maskable icon as an adaptive icon (applies safe-zone cropping and tinting), which caused the lavender W to render as a lighter, washed-out icon after reinstall. Fixed by changing all icon entries to `"purpose": "any"` in both manifests. iOS then falls back to the explicit `<link rel="apple-touch-icon">` HTML tag, which renders the icon as-is without adaptive processing. Existing installs display the old icon until the user removes and re-adds; new installs get the correct rendering immediately.
- **Geocoder label improvements (2026-06-20):** Two label sources cleaned up in `api/geocode.ts`:
  - *Nominatim (city/ZIP queries):* Previously used `display_name` verbatim, which Nominatim formats as "City, County, State, Country" — cluttered for display. Replaced with a structured address build: reads `city` / `town` / `village` / `municipality` / `suburb` / `neighbourhood` / `county` from Nominatim's structured `address` object and combines with the 2-letter state code → "City, ST". Falls back to `display_name` only when neither place nor state is available.
  - *Census Geocoder (street addresses):* Returns all-caps matched address with a trailing ZIP code (e.g. "42 LACY DR, SILVERTHORNE, CO, 80498"). Added `titleCaseAddress()` helper: strips trailing ZIP (handles both comma-before-ZIP and space-before-ZIP formats, plus any leftover trailing comma), lower-cases then title-cases each word, then restores the 2-letter state abbreviation to full uppercase using a `\b[A-Za-z]{2}$` regex. Result: "42 Lacy Dr, Silverthorne, CO". Note: the ZIP strip regex needed two passes — first strip matched Census's actual comma-before-ZIP format ("CO, 80498" → strip ", 80498" → "CO"), then a second `.replace(/,\s*$/, "")` clears any leftover trailing comma in edge cases.
  - Labels are stored in `localStorage` at search time; previously saved locations keep their old label until the user re-searches or removes and re-adds.
- **V2 color palette (2026-06-19):** At a family member's request, V2's background was lightened. V2 now uses its own color palette defined in `src/shared-page/style.css` — a neutral dark gray bg (`#292929`) with neutral-cool surface tokens, distinct from V1's near-black blue-tinted palette. V1 colors are unchanged. V2 tokens: `--bg: #292929`, `--surface: #34363b`, `--surface-raised: #3d4047`, `--border: #46494f`, `--accent-dim: #3a2a62`. `--muted` is also overridden to `#8a95a8` (from V1's `#6b7280`) — the lighter surface dropped the original value to ~2:1 contrast, making small text like hourly times and card timestamps unreadable.

## Forecast comparison upgrade (complete 2026-06-22)

A multi-step epic to make the forecast comparison chart + AI brief more useful on both V1 and V2. Full plan, sequencing, per-step session prompts, and the rollout/test strategy live in `archive/forecast-upgrade-plan.md`. Tracks and order: **D** (AFD → brief) → **A** (Open-Meteo / ECMWF model series on the chart — the keystone) → **B** (disagreement-highlight band) → **C** (Temp/Wind/… variable toggle).

- **Rollout rule:** the chart is shared code (`src/shared/chart.ts` / `cards.ts`), so every change is built in the shared engine, made additive with V1-preserving defaults, proven on V1 first (always in CO = richest test), confirmed on V2, then merged to `main` per verified step. Test on a Vercel **preview** deploy off branch `claude/epic-wright-jx6ho7` before merging to `main`.
- **New free, keyless data sources introduced by this epic:** NWS AFD (`api.weather.gov/products`) and Open-Meteo (`api.open-meteo.com`, ECMWF/GFS/etc.). Both are CORS-friendly and follow the NWS direct-from-browser pattern (no serverless proxy); the brief's AFD call is server-side inside `api/brief.ts`.
- ✅ **D1 done (merged to `main` 2026-06-22):** AFD folded into both brief prompts. See `build-log.md` → "Forecast comparison upgrade".
- ✅ **Track A (A1–A3) done (merged to `main` 2026-06-22):** ECMWF (Open-Meteo) drawn as a third line on the comparison chart (cyan), per location, alongside NWS + CAIC. New `src/shared/openmeteo.ts`; `openMeteo` field on `LocationWeather`. Non-CO V2 locations now show NWS + ECMWF. Wind/precip/snow are fetched but not yet drawn (await Track C). See `build-log.md`.
- ✅ **Track B (B1) done (merged to `main` 2026-06-22):** shaded model-disagreement band behind the chart lines (per-hour min/max spread, drawn when ≥2 series present). Hidden helper datasets via `"__"`-prefixed labels + legend/tooltip filters; required registering Chart.js `Filler`. Band fill opacity 0.22. See `build-log.md`.
- ✅ **Track B (B2) done (merged to `main` 2026-06-22):** the AI brief now also ingests ECMWF (server-side `fetchOpenMeteo` in `api/brief.ts`, fetched for every location) and compares NWS / CAIC / ECMWF (CO) or NWS / ECMWF (non-CO) in plain prose. By design it doesn't name sources robotically. See `build-log.md`.
- ✅ **Track C (C1) done (merged to `main` 2026-06-22):** Temp/Wind variable toggle on the chart (`activeChartVar` state; `renderOverlayChart` variable-aware; NWS wind parsed from its string, CAIC/ECMWF numeric). See `build-log.md`.
- ✅ **Track C (C2) done (merged to `main` 2026-06-22):** Precip/Snow added to the toggle as amounts (inches) from CAIC + ECMWF only (NWS omitted — it gives precip probability, not amount); zero-anchored axis, straight segments. **Watch-item:** CAIC confirmed inches; Open-Meteo precip/snow units to be verified live (snow may arrive in cm — see `build-log.md`).
- ✅ **Track A (A4) done (merged to `main` 2026-06-22):** GFS (American model) added alongside ECMWF — Open-Meteo layer now returns `OpenMeteoForecast[]`; chart draws one line per model (ECMWF cyan, GFS green); band spans all lines; GFS also folded into the brief. See `build-log.md`.
- 🏁 **Epic COMPLETE** — D + A (incl. GFS) + B + C all live on V1 and V2.

## Hourly card upgrade (2026-07-06, live on `main`)

Two changes to the hourly strip, shared code so V1 and V2 both got them (branch `claude/weather-dashboard-forecast-toggles-l51148`, verified on a Vercel preview, then merged to `main`):

- **Temp/Wind toggle:** two pill buttons (same styling as the chart's variable toggle, `.chart-var-btn` classes reused) under the "Hourly" title. Temp mode = the original card (condition icon + temperature + precip chance). Wind mode = rotated direction arrow + sustained speed with the gust ("G ##", mph) beneath — no condition icon in wind mode by design. State is `activeHourlyVar` in the shared store, fully independent of the chart's `activeChartVar`. Owner explicitly descoped Precip/Snow hourly modes: NWS gives hourly precip *chance* (already shown in temp mode) but amounts only in ~6-hour gridpoint blocks, awkward on an hourly strip.
- **Gust data source:** the raw gridpoint feed's `windGust` time-series (km/h → mph), added to the existing `fetchGridpoint` call — zero new network requests. New `seriesValueAt()` helper in `src/shared/nws.ts` looks up the interval containing each hour. Gusts often span 3–6 h blocks, so consecutive hours legitimately show the same "G" value. A gridpoint failure only blanks the gust line ("—").
- **Inline SVG condition icons:** the NWS icon PNGs were replaced with self-drawn line-art SVGs (`src/shared/weatherIcons.ts`, 12 Lucide-style glyphs incl. day/night variants, tinted `--fg-secondary` via `currentColor`). Glyph resolution: NWS icon-URL condition code (weather outranks sky cover on dual-condition URLs) → `shortForecast` keyword fallback → plain cloud. No cross-origin image requests anymore; an NWS icon-format change degrades to a cloud glyph, never a broken card. `NWSPeriod.icon` is still fetched/typed but no longer rendered anywhere.
- **Verification harness:** `.claude/skills/verify/SKILL.md` records how to drive the built app locally with Playwright + mocked NWS responses (remote sandboxes block `api.weather.gov`).

## Now-card wind from HRRR/GFS (2026-07-17)

The **Wind row on the Now card** (V1 and V2) shows current wind from **NOAA HRRR** (3 km rapid-refresh model, updated hourly) instead of the NWS hourly forecast — owner finds the models more accurate. Served by Open-Meteo (already used for the chart), `current=wind_speed_10m,wind_direction_10m` with `models=gfs_hrrr`; **GFS (`gfs_seamless`) is the automatic fallback** (HRRR covers the lower 48 only), and the **NWS hourly wind is the final fallback** if all Open-Meteo calls fail — the row never goes blank and looks identical in every case (no source label, uncluttered-UI priority). Fetch: `fetchCurrentWindResult()` in `src/shared/openmeteo.ts`; state: `currentWind: SourceResult<CurrentWind>` on `LocationWeather`; render: `renderConditions`'s `windResult` param (degrees → 16-point cardinal via `degToCardinal()` in `src/shared/cards.ts`). Hourly strip and 7-day wind columns still use NWS — owner scoped the model wind to the Now card only. To see which source answered, check DevTools → Network for the `models=gfs_hrrr` request.

## Radio Forecast (live on `main`, 2026-07-12; migrated to Gemini TTS 2026-12-08; 4-host lineup 2026-12-11)

A **"🎙 Radio" button on the V1 Consensus Brief card** that reads the current brief aloud via **Gemini 3.8 Flash TTS** (`gemini-3.8-flash-tts`, ~1–2¢ per 45-second clip, covered by Google AI Pro monthly API credits). Originally built 2026-07-12 on OpenAI (`gpt-4o-mini-tts`), migrated to ElevenLabs 2026-07-13 (`elevenlabs-migration-plan.md`), consolidated onto Gemini 3.8 Flash TTS on 2026-12-08, and expanded into a **4-host Mountain Time (`America/Denver`) station lineup** on 2026-12-11 using four custom Google AI Studio Voice Design personas:
- **Morning (`5:00 AM – 11:59 AM` MT) — Drew** (`voice_5jfyoscrh3tw`): warm, easygoing early-40s Colorado morning-drive host; audio sign-on *"Rise and shine, it's Drew — hope the coffee's kicking in."*
- **Afternoon (`12:00 PM – 4:59 PM` MT) — Hannah** (`voice_3ak2ejf65r04`): breezy, friendly midday mountain local; audio sign-on *"Good afternoon, Hannah here."*
- **Evening (`5:00 PM – 9:59 PM` MT) — Justin** (`voice_mcfuohg90coy`): classic local-TV evening chief meteorologist with neighborly heartland warmth; audio sign-on *"Good evening, I'm Justin."*
- **Late Night (`10:00 PM – 4:59 AM` MT) — A Playa Named Gus** (`voice_kf8pv94fbdzr`): silky nineties quiet-storm after-dark FM DJ (*"The Smooth Storm"*); audio sign-on *"Ohhhh yeah... welcome to the Smooth Storm. I'm your host, A Playa Named Gus."*

On V1, `api/brief.ts` also writes the greeting-free card text in the active shift host's personality and stores `shift` on `consensus-brief.json`, clamping CDN `s-maxage` / `stale-while-revalidate` to the upcoming shift boundary so the card text and spoken voice roll over cleanly at `5 AM`, `12 PM`, `5 PM`, and `10 PM` Mountain Time. Each host's spoken sign-on is prepended audio-only in `api/radio.ts`, and the WAV cache hash covers `TTS_MODEL|voiceId|speech`. `/shared` (V2) keeps the neutral announcer brief and has no radio button.

**Deployment gotcha discovered during verification:** `BLOB_READ_WRITE_TOKEN` was originally provisioned via the Blob store connection for **Production only** — preview deploys couldn't see it, which hard-fails `/api/radio` (the brief card masks this because it regenerates without cache). Owner added the token for Preview in the Vercel dashboard on 2026-07-12. If a future preview shows the radio button as "Unavailable", check `https://<preview-url>/api/radio` for the error message first.

As-built shape: generation is **on-click only**; `api/radio.ts` reads the *cached brief from Blob* server-side (never accepts text from the client — abuse guard); WAV audio files (`audio/wav`) are cached in Vercel Blob keyed to a SHA-256 hash of `TTS_MODEL|voiceId|speech` (`radio-home-{hash}.wav`), stale ones deleted, `Cache-Control: no-store` on the endpoint; frontend fetch layer `src/shared/radio.ts`; button added via an optional `onRadio` param on `renderBrief` that only V1's `src/render.ts` passes — **V2 untouched, verified no radio button and no `/api/radio` calls on `/shared`**. Button states: 🎙 Radio → Generating… → ⏹ Stop → idle; failure shows "Unavailable" briefly and never affects the brief text; if iOS voids the tap gesture during the fetch, the button falls back to "▶ Play" for a synchronous second tap.

## Snow Stake Cameras tab (V1 only, 2026-12-10)

A third **`Cams`** tab in the V1 header bar (`Home | Frisco | Cams`) showing a responsive snapshot grid of six Colorado snow stake cameras: **Keystone** (`cache.snow.com`), **Copper Mountain** (`manage.hdrelay.com` with `watch.hdrelay.io` fallback), **Breckenridge** (`cache.snow.com`), **Arapahoe Basin** (`watch.hdrelay.io`), **Vail** (`player.brownrice.com/snapshot` with `live9.brownrice.com` fallback), and **Steamboat Mid-Mountain** (YouTube Live `maxresdefault_live.jpg`).

- **V1-only:** Lives in `src/cams.ts`, `src/cams.css`, and `src/render.ts` (`activeMode` state); `src/shared/` and V2 (`/shared`) are untouched.
- **Lazy-loaded & isolated:** Zero camera requests fire at boot — snapshots load only when `Cams` is tapped (and auto-refresh if > 5 minutes old on revisit). Each card handles its own fallbacks and errors independently without affecting other cards. Includes a `↻ Refresh` button, per-card `↗ Live` links to each resort's official cam, and a tap-to-zoom fullscreen lightbox (`#cam-lightbox`).
- **Steamboat auto-healing (`/api/steamboat-cam`):** Self-contained serverless endpoint (`api/steamboat-cam.ts`) checks if the cached Steamboat Mid-Mountain YouTube Live video ID is still live (1 quota unit, cached 6 hours in `steamboat-cam.json` Blob) and automatically discovers the new stream on `@SteamboatResort` (`UCckNylOqeMamgtEpna8Osuw`) if Steamboat restarts the broadcast.
- **24-hour snowfall readout (`/api/snow-reports`):** Self-contained serverless endpoint (`api/snow-reports.ts`, 15-min CDN `s-maxage=900`, bypassed on `?force=1`) fetches 24h snowfall in inches plus Mountain-Time (`America/Denver`) report date/timestamp across Copper (`api.coppercolorado.com`), Steamboat & A-Basin (`mtnpowder.com/feed/` `SnowReport.LastUpdate`, with per-resort fallbacks), and Keystone/Breckenridge/Vail (`onthesnow.com`, since Vail Resorts blocks cloud-server IPs via WAF/Akamai). Rendered as plain, larger inline `X"` text next to each resort title: lavender when updated today and `> 0"`, muted gray when updated today and `0"`, and red (`--danger`) when still from a prior Colorado calendar day (re-evaluated client-side too so midnight rollovers turn red immediately). Hidden silently if any source fails.

## Notes
- `build-log.md` — detailed record of workstream decisions, bugs encountered, and solutions.
- `elevenlabs-migration-plan.md` — plan for the OpenAI → ElevenLabs TTS migration (built 2026-07-13 — see "Radio Forecast" section above).
- `archive/` — completed planning and spec docs, kept for history (original V1 spec + earliest planning doc, the four V2 build docs, the forecast-comparison epic plan, the 2026-07-06 design-feedback bundle, and the OpenAI-era Radio Forecast plan). See `archive/README.md` for what each file was. If an archived doc contradicts this file, this file wins. Notable: `archive/weather-forecast-overview.md` is the original locked V1 spec (source of truth over `archive/weather-pwa-planning.md` where they differ).
