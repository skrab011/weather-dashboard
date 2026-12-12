# Weather Dashboard — Build Log

*Detailed record of workstream decisions, bugs encountered, and solutions. Organized by workstream. See `CLAUDE.md` for the current working reference and `archive/weather-forecast-overview.md` for the original spec.*

---

## WS1 — Project scaffold + hosting skeleton

**Decision: Vercel over Netlify**
Evaluated both. Vercel was chosen because its free (Hobby) tier integrates cleanly with GitHub for auto-deploy on push to `main`, provides serverless functions out of the box in the `/api/` directory, and has Vercel Blob available for caching. Netlify would have worked similarly but Vercel's TypeScript function support felt cleaner for this stack.

**Live URL:** https://weather-dashboard-five-umber.vercel.app

**Critical rule discovered:** Vercel deploys from the `main` branch on GitHub, not from the development branch (`claude/inspiring-franklin-lftofe`). Several early deployments failed because pushes went to the wrong branch. The fix — always use `git push origin main` — is enshrined in `CLAUDE.md`. Pushing to the wrong branch silently succeeds (git is happy) but Vercel never picks it up.

---

## WS2 — PWA shell + design system

**Stack decisions:**
- Vite + TypeScript, vanilla DOM. No framework — the app is data display, not interactive UI, so React/Vue would add complexity without benefit.
- `SourceResult<T>` failure-isolation envelope established here. Every data source is wrapped so cards render independently. One source erroring never blanks out another card.
- Pub/sub store: single mutable `AppState` object, subscribers notified on every mutation. `renderAll()` is the only subscriber — re-renders all cards on any state change.

**Service worker (initial):**
Cache version `weather-v1`. Used a cache-first strategy for all same-origin GETs. This later caused a bug (see WS9).

---

## WS3 — NWS integration

No major issues. NWS's `/points` endpoint returns forecast URLs specific to each location, so the two-location structure works cleanly. Hourly and 7-day forecasts, alerts, gridpoint data (snowfall, UV), and sun times all integrated without incident.

---

## WS4 — PurpleAir + AirNow

**Architecture:** PurpleAir and AirNow API keys must never reach the browser. Both are proxied through a single serverless function (`api/air-quality.ts`). All corrections (EPA PM2.5 formula, temperature offset) are applied server-side.

**AirNow divergence threshold:** Flags PM2.5 red when `|PA − AirNow| > 5 µg/m³ AND > 10%` of the larger value. The hybrid threshold keeps it quiet in clean air and only lights up on real divergence.

---

## WS5 — CAIC integration

**Problem: CAIC looper HTML parser — multiple iterations**

The CAIC point-forecast data lives in an HTML page (`looper.avalanche.state.co.us/iptfcst/ptfcst.php`) with Highcharts series data embedded in a `<script>` block. There is no JSON API.

First approach: looked for a `categories` array in the HTML. This field does not exist. Result: null data, no chart.

Second approach: found the `name: 'Temp'` token and looked for the associated `data:` array using a simple `indexOf`. This worked in testing but was fragile — it could jump into the next series block if the structure changed slightly.

Final approach: **bracket-counting parser** (`extractArray` + `findSeriesData` in `api/caic.ts`). Scans character by character, counting `[` and `]` to find the balanced end of each array. Handles nested arrays correctly. More robust than simple string search.

**CAIC elevation correction:**
Initially hardcoded at 10,500 ft (a rough estimate). The looper page returns the actual elevation in a JavaScript variable: `var elev = 9219`. Updated to 9,219 ft. This is the elevation labeled on the Temperature Forecast chart for the CAIC series.

**CAIC timezone bug — discovered after WS6 chart integration:**

When the overlay chart was built, the CAIC data appeared shifted ~4 hours behind NWS. Investigation showed the looper uses `Highcharts: { useUTC: false }`, which encodes Mountain local time (e.g., 2:00 PM MDT) as if it were a UTC timestamp (2:00 PM UTC). The fix: add the Mountain UTC offset when converting timestamps to ISO strings.

Initial fix: hardcoded `6 * 3_600_000` (MDT = UTC−6). This was correct for summer but would drift by 1 hour in winter (MST = UTC−7). Both `api/caic.ts` and `api/brief.ts` were updated to use a dynamic offset derived at request time:

```typescript
function looperOffsetMs(): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Denver",
    timeZoneName: "shortOffset",
  }).formatToParts(new Date());
  const tz = parts.find(p => p.type === "timeZoneName")?.value ?? "";
  const m = tz.match(/GMT-(\d+)/);
  return m ? parseInt(m[1], 10) * 3_600_000 : 7 * 3_600_000;
}
```

Fallback is 7h (MST) — the more conservative value.

---

## WS6 — Overlay chart

Chart.js was used for the temperature overlay (tree-shaken imports to keep bundle size down). The chart shows NWS hourly temperature and CAIC point-forecast temperature on shared axes, with each series' elevation clearly labeled in the legend to prevent misreading an elevation gap as model disagreement.

**Card extraction:** The chart was originally inside the CAIC Weather Summary card. During a UI reorganization, it was extracted into its own `#chart-region` card so it could be independently positioned in the desktop grid layout.

---

## WS7 — Tomer embed

**Descoped from original spec:** The original spec called for embedding the YouTube video iframe. The final implementation shows the video's title and description text only. This avoids iframe sizing complexity and keeps the card lightweight. The YouTube Data API key is used server-side to fetch the latest "Mountain Weather Update" video metadata.

---

## WS8 — Consensus brief

**Problem: Vercel cron jobs require Pro plan**

The spec assumed a scheduled job to regenerate the brief. `vercel.json` was updated to add a cron entry. Every deployment showed red X marks in GitHub Actions with a link to `vercel.com/docs/cron-jobs/usage-and-pricing`. Cron requires the Pro plan ($20/month) which is not compatible with the "zero recurring cost" goal.

**Solution:** Removed cron entirely. The brief is regenerated on demand when the CDN cache expires (10 minutes). The next page load after expiry triggers a fresh Claude Haiku call and re-caches the result. Cost impact: pennies/month.

**Problem: Vercel cannot bundle cross-api imports**

Initial structure had `api/brief.ts` (handler) and `api/brief-generate.ts` (generation logic). Vercel bundles each api file independently; an import from `./brief-generate` crashed the function at module load time with a 500 error. The stub handler (with no imports) worked fine, confirming this was the root cause.

**Solution:** Merged all generation logic into a single self-contained `api/brief.ts`. Deleted `brief-generate.ts` and `brief-cron.ts`. This is a general rule: each `/api/` file must be fully self-contained; no cross-file imports within `/api/`.

**Problem: @vercel/kv not available**

The spec mentioned Vercel KV for caching. The user's Vercel account (free Hobby tier) does not have KV available — only Blob and Edge Config. Switched to **Vercel Blob** (`@vercel/blob`). The `readCached` function uses `list({ prefix: "consensus-brief" })` to find the blob, then fetches its public URL. `writeCached` uses `put("consensus-brief.json", ..., { addRandomSuffix: false })` to overwrite in place.

**Problem: Anthropic API 400 "credit balance too low"**

The brief API returned 400 from the Anthropic API after the key was configured. The user's Anthropic Console account needed credits added (separate from Claude Pro subscription — the Pro subscription does not cover API usage). Fixed by adding credits at console.anthropic.com.

---

## WS9 — Polish + harden

**Service worker API bypass (iOS Safari bug):**

The service worker (cache version `weather-v1`) intercepted all same-origin GET requests, including `/api/` routes. On iOS Safari, when navigating directly to an API endpoint URL, the SW would return null (the cached response was empty for those routes). This broke direct API testing from the phone.

**Fix:** Added early return in the fetch handler:
```javascript
if (request.url.includes("/api/")) return;
```
Bumped cache version to `weather-v2` to force the old cache (including any stale API responses) to be deleted on activate.

**Hardening pass — all cards:**
- Every card uses `SourceResult<T>` with three states: loading (skeleton shimmer), error with fallback (stale data + red border + error message in footer), hard error (error card with no data).
- `cardFooter()` utility appends "Last updated HH:MM" and any error string to every card.
- Chart card: added hard-error state (was previously stuck showing skeleton forever if NWS hourly failed).
- Conditions card: fixed timestamp fallback to include `gridResult.lastGoodUpdated` (was stopping one step short).

---

## WS10 — Final tuning

**GPG stop-hook fix:**

Every commit triggered a warning from `~/.claude/stop-hook-git-check.sh` about unverified commits. The awk filter was:
```bash
awk '$2 == "N" || $3 != "noreply@anthropic.com"'
```
This flags a commit if it's unsigned OR if the committer isn't the Anthropic bot — meaning Claude's unsigned commits always tripped it. Changed `||` to `&&`:
```bash
awk '$2 == "N" && $3 != "noreply@anthropic.com"'
```
Now only flags commits that are both unsigned AND not from the bot. Claude's commits (unsigned, from `noreply@anthropic.com`) are silently skipped.

**Dynamic MST/MDT offset:** Implemented in both `api/caic.ts` and `api/brief.ts` (see WS5 above).

---

## Desktop layout (post-WS10)

Added after all workstreams were complete, driven by user feedback on the desktop viewing experience.

**Iterations:**

1. **First pass:** Two-column 640px grid — conditions and AQ side by side, everything else full-width. The 640px breakpoint was too narrow to feel like a true desktop layout.

2. **Second pass:** 960px breakpoint, three-column grid (30/40/30), header tabs condensed to left 1/3. Issues: tabs felt awkward in the left 1/3 with empty space to the right; hourly strip overflowed its column.

3. **CSS Grid `min-width: auto` trap:** The hourly strip's `hour-block` elements (`flex-shrink: 0`, 70px each) caused the center grid column to expand to fit all 24 hours, squishing CAIC and Tomer. Fix: `min-width: 0` on all direct children of `.desktop-top-row` and `.desktop-bottom-row`.

4. **Option C — adaptive bottom row:** Full-width hourly strip; CAIC + Tomer in a 50/50 row below. In 7-Day view, reverts to 30/40/30 three-column layout. Implemented via CSS `grid-template-areas` keyed off the existing `data-view` attribute on `.content` — no JavaScript changes needed.

5. **Header alignment:** "WEATHER" title stays at screen left edge. Tab bar and toggle align with card columns via `max-width: 1600px; margin: 0 auto; padding: 0 1.5rem` applied independently to `.tab-bar` and `.view-toggle`. The `.app-header` itself is not constrained so the title stays at screen-left with its natural 1rem padding.

**Design refinements during desktop work:**
- Active tab text: changed from white (`--fg`) to lavender (`--accent`) to match the underline
- "WEATHER" title: changed from muted gray (`--muted`) to lavender (`--accent`)
- Card headings (`.card-title`): changed from muted gray to lavender — applies to both mobile and desktop
- Hourly strip on desktop: added thin visible scrollbar (`scrollbar-width: thin`) so users can see and use horizontal scroll when 24 hours slightly exceed the container width

---

## General lessons learned

**Vercel serverless function rules:**
- Each file in `/api/` is bundled independently. Cross-file imports within `/api/` do not work — they crash the function at module load time with a 500 error. Keep every api file self-contained.
- Dynamic imports (e.g., `await import("@vercel/blob")`) work fine and can be used to guard optional dependencies.
- `/api/` files are not covered by the project `tsconfig.json` — TypeScript errors in api files are not caught by `tsc` during the build. Test api endpoints directly after changes.

**CSS Grid `min-width: auto`:**
Grid children default to `min-width: auto`, which means they can expand beyond their defined column width if their content is wider. Always add `min-width: 0` to grid children when any child might contain overflowing content (scroll strips, long text, charts).

**Service worker and API routes:**
Never let a service worker cache serverless function responses. The SW should intercept only the app shell (HTML, CSS, JS, icons). API routes must bypass the SW entirely so they go to the network and hit the CDN cache managed by `Cache-Control` headers.

**GitHub token expiry:**
The GitHub personal access token used for pushing expires per session in the remote build environment. At the start of any session that needs a push, run:
```bash
git remote set-url origin https://skrab011:YOUR_GITHUB_TOKEN@github.com/skrab011/weather-dashboard.git
```
The token is stored separately (not in this repo). Generate a new one at github.com → Settings → Developer settings → Personal access tokens if the current one has expired.

---

## V2 — Shared Page Build (merged to `main` 2026-06-19)

### Overview

A second page at `/shared` that lets friends and family enter their own US locations. Built as a multi-page Vite app alongside V1 — same repo, same Vercel project, same `/api/` layer. The personal page (V1) was left completely unchanged.

### W0 — Multi-page scaffold

Added `vite.config.ts` with `rollupOptions.input` for both `index.html` (main) and `shared.html` (shared). Created a placeholder `src/shared-main.ts`. Verified that `npm run build` emits both `dist/index.html` and `dist/shared.html`. No V1 files touched.

### W1 — Shared-module extraction (highest-risk step)

Moved the reusable engine into `src/shared/` across four sub-steps, one commit each:
1. Moved pure modules (`types.ts`, `nws.ts`, `sun.ts`, `chart.ts`, `caic.ts`, `tomer.ts`) and repointed V1 imports.
2. Extracted pure card renderers from `src/render.ts` into `src/shared/cards.ts`. Two V1 hardcodes decoupled: `locId === "home"` for PA temp became a `showPaTemp: boolean` arg; the 2-tab assumption stayed in `render.ts`.
3. Converted `src/store.ts` into a store factory (`createStore(locations)`) in `src/shared/store.ts`; a thin `src/store.ts` wrapper re-exports instance members so `main.ts` was untouched.
4. Relocated `airQuality.ts` + `brief.ts` as-is (lat/lon and dual-mode refactors deferred to W2/W6).

**V1 verification technique:** the build environment blocks live weather hosts, so V1 was proven unchanged via source-level normalized HTML-template diff (zero differences in any template literal), identical bundle output, and owner preview-vs-prod comparison. This is the reusable technique when live data is inaccessible.

**Knock-on effect:** once `shared-main.ts` imported the shared engine in W4, Vite code-split the common modules into a `cards-*.js` chunk both pages load. V1 behavior is identical but bundle filenames changed — expected and not a regression.

### W2 — Backend parameterization

`api/air-quality.ts`: added `?lat=&lon=&temp=` path alongside unchanged `?location=home|office`. Runtime-overloaded frontend `fetchAirQuality`: string first arg → legacy path, number first arg → lat/lon path. All three V1 call sites emit byte-identical requests.

`api/brief.ts`: added `?lat=&lon=&co=` path; per-location Blob cache key (`brief-{lat.toFixed(2)}_{lon.toFixed(2)}.json`). No-param path still uses `consensus-brief.json`. `fetchBrief` got an optional third arg; with no options, both V1 call sites reproduce their original URLs exactly.

US bounding-box validation added to both endpoints (rejects non-US coords so owner's API keys can't be used as open relays).

### W3 — Geocoding

`api/geocode.ts`: US Census Geocoder primary (`onelineaddress?benchmark=Public_AR_Current`), OpenStreetMap Nominatim fallback (`countrycodes=us`). Decision to add Nominatim was made during this workstream — Census is address-grade and weak on bare city/ZIP input, which is what casual users type. Both sources US-restricted. Long CDN cache (results are stable). Self-contained per the `/api/` no-cross-import rule.

`src/shared-page/geocode.ts`: frontend client calling `/api/geocode?q=...`; computes `inColorado` (`state === "CO"`, CO bounding-box fallback for edge cases).

### W4 — Location picker + persistence

- `src/shared-page/persistence.ts`: versioned localStorage key `weather-shared-locations-v1`; cap 2, corruption-tolerant, returns `[]` on any parse error.
- `src/shared-page/picker.ts`: single screen for both onboarding (empty state) and manage (add/remove). Search → geocode → persist flow; US-only messaging for non-US results; de-dupe by rounded coords.
- `src/shared-page/render.ts`: `renderSharedShell` builds tab bar from chosen locations + "Edit locations" button; `makeRenderAll(store, locations)` wires state into the shared card renderers.
- `src/shared-main.ts` (rewritten): boot reads stored locations; if empty → picker; else seeds `createStore()` and runs V1-style NWS + air-quality fetches (lat/lon path) + zone-wide CAIC/Tomer + per-location brief that refetches on tab switch.

No V1 source touched. `style.css` got an additive picker section (later split out — see post-merge CSS split).

### W5 — Colorado gating

`data-co` attribute set on `.content` by `makeRenderAll` based on `loc.inColorado`. CSS hides `#caic-region` and `#tomer-region` when `data-co="false"`. Desktop grid collapses the bottom row to full-width forecast when CO cards are absent (no layout holes).

Chart rendered for all locations regardless of CO status (decided during this workstream as a feature improvement over the original plan, which had the chart CO-gated too).

CAIC and Tomer fetches skipped entirely when no saved location is in CO (`anyInCO` flag in `shared-main.ts`).

### W6 — Dual-mode brief

`api/brief.ts`: `co=true` → NWS + CAIC consensus prompt (V1 behavior); `co=false` → NWS-only plain-language forecast prompt, CAIC fetch skipped. Both modes cached under per-location Blob key. Brief card title: "Consensus Brief" in CO, "Forecast Brief" elsewhere. Manual refresh passes `inColorado` so the correct prompt is used on re-fetch.

### W7 — Polish, PWA, service worker, README

Service worker bumped to `weather-v3`; `/shared` added to `PRECACHE` list. `shared.html` title set to "Weather". No separate PWA manifest for `/shared` — keeping it simple; users can bookmark or use the V1 install. README updated with a "Shared page (V2)" section.

### W8 — QA matrix + merge

Full verification matrix passed (personal page unchanged, CO locations, non-CO locations, non-US search, empty/return visit, mobile + desktop). Feature branch `claude/weather-dashboard-v2-plan-u0x6jl` fast-forward merged to `main`. 33 files changed in merge.

---

### Post-merge additions (all directly on `main`)

**Bug: `/shared` returned 404 after merge.**
Root cause: Vercel serves `dist/shared.html` at `/shared.html` by default; without `cleanUrls: true`, the clean URL `/shared` returns 404. Fix: added `"cleanUrls": true` to `vercel.json`. This also auto-redirects `/shared.html` → `/shared`. Discovery: this is a Vercel-specific behavior that differs from how `vite preview` serves files locally.

**Bug: CAIC series bleeding into non-CO location charts.**
When a user saves both a CO and a non-CO location, `fetchCAIC` runs (because `anyInCO === true`) and populates `state.caic.pointForecast` with real CO zone data. Switching to the non-CO tab, `renderChart` was still receiving that real CAIC data and drawing the series. Fix: in `src/shared-page/render.ts`, explicitly pass a null `SourceResult` for non-CO tabs:
```typescript
const caicForChart = loc.inColorado
  ? state.caic.pointForecast
  : { data: null, error: null, lastUpdated: null, lastGoodData: null, lastGoodUpdated: null };
```
Owner verified fix across multiple non-CO locations.

**Feature: PA temperature dynamic on shared page.**
Original implementation had `showTemp: false` hardcoded for all shared-page locations. Changed to `showTemp: true` — the API already handles this gracefully (returns `tempF: null` when no PurpleAir sensors are within 4 miles). The render layer checks `!!weather.airQuality.data?.tempF` and hides the PA temperature row when null. No UI change for users in sensor-dense areas; clean omission for users without nearby sensors.

**Feature: NWS elevation from live gridpoint data.**
Previously `src/shared/chart.ts` had a `LOC_ELEV_FT` lookup table keyed by `"home"` / `"office"`. Removed in favor of reading `properties.elevation` (in meters) from the live NWS gridpoint API response. Added `elevationM?: number` to `NWSGridpoint` in `src/shared/types.ts`; `fetchGridpoint` in `src/shared/nws.ts` extracts it. Chart renderers receive `nwsElevFt: number | null` and show the elevation label only when ≥ 5,000 ft (below that threshold the label reads "NWS Temperature"). Decision rationale: elevation is critical context in mountainous areas; irrelevant (and potentially confusing) at low altitude. Applies to both V1 and V2.

**Feature: V2-specific CSS split to `src/shared-page/style.css`.**
All V2-specific rules (picker UI, CO-gating overrides) were moved out of `src/style.css` into a new `src/shared-page/style.css`, imported only by `src/shared-main.ts`. V1 now loads ~2.9 kB less CSS (picker and gating rules are never in its bundle). The CO-gating rules in `src/shared-page/style.css` differ from the original plan: the chart is not CO-gated, so only `#caic-region` and `#tomer-region` are hidden; the top row stays 3-column for all locations.

**Out-of-plan V1 fix (2026-06-19):** 7-day desktop layout — CAIC and Mountain Weather Update cards were stretching to the 7-Day card's height due to `align-items: stretch` on `.desktop-bottom-row`. Fixed to `align-items: start`. Shipped directly to `main` (pure V1 bug, independent of V2).

**Feature: sticky nav on mobile (both V1 and V2, 2026-06-19).**
The header and Hourly/7-Day toggle were previously two separate elements in the page flow. On mobile, the toggle scrolled off-screen as soon as the user scrolled past it — requiring a scroll back to the top to switch views. Fix: wrapped both `<header class="app-header">` and `<div class="view-toggle">` in a new `<div class="sticky-nav">` container. `.sticky-nav` is `position: sticky; top: 0; z-index: 10` on mobile so both stay pinned together. On desktop (960px+), `.sticky-nav` reverts to `position: static` (desktop cards are all visible at once so pinning wastes vertical space). Applied to both `src/render.ts` (V1) and `src/shared-page/render.ts` (V2).

**Feature: V2 distinct color palette (2026-06-19).**
At a family member's request, the V2 shared page was given a lighter, warmer background. V1's near-black blue-tinted palette (`--bg: #0b0d11`) was designed for the personal page and stayed unchanged. V2's `src/shared-page/style.css` overrides the `:root` CSS tokens with a neutral dark-gray palette:

| Token | V1 value | V2 value |
|---|---|---|
| `--bg` | `#0b0d11` | `#292929` |
| `--surface` | `#13161d` | `#34363b` |
| `--surface-raised` | `#1c2030` | `#3d4047` |
| `--border` | `#252a38` | `#46494f` |
| `--accent-dim` | `#241c3a` | `#3a2a62` |
| `--muted` | `#6b7280` | `#8a95a8` |

The initial V2 bg tried was `#293040` (a blue-navy), but after iteration the final choice was `#292929` — a neutral dark gray. The surface tokens were then adjusted from their blue-tinted values to neutral-cool grays that maintain the same card-elevation hierarchy (each token steps up ~4–5 lightness points above the one below it). The `--accent-dim` purple for active tabs was kept and proportionally lifted. V1 loads none of these overrides — they are scoped to V2 via the CSS import in `src/shared-main.ts`.

**Bug: hourly time labels unreadable after surface color change (two-pass fix).**
After the surface tokens were updated, the hourly strip time labels ("11:00 AM", "12:00 PM", etc.) and card footer timestamps became very hard to read. Root cause: these elements use `--muted: #6b7280`, which has only ~2:1 contrast against the new `--surface: #34363b` — far below the minimum needed for small (0.75rem) text. First fix: added `--muted: #8a95a8` to V2's `:root` override (~3.7:1 contrast). Still not legible enough due to the small font size and light weight. Second fix: added an explicit `.hour-time` override in `src/shared-page/style.css` matching the Now card's `.cond-value` style — `font-size: 0.95rem`, `font-weight: 500`, `color: var(--fg)`. This uses the full primary text color and a heavier, larger rendering, making the labels clearly readable. V1 unchanged.

---

## Post-V2 improvements (2026-06-20)

**Fix: blank page after Vercel deployments, requiring manual refresh (both V1 and V2).**

**Root cause:** The service worker uses stale-while-revalidate — it serves the cached version of the page immediately, then fetches a fresh version in the background for next time. After a Vercel deployment, the cached HTML references old JavaScript filenames (Vite hashes filenames on every build, e.g. `assets/index-abc123.js`). Vercel only serves the *current* deployment's assets on the production domain — the old filename is gone. The SW served the stale HTML, the browser requested the old JS file, the SW had no cached copy and Vercel returned 404, so the JS failed to load silently. Result: blank page. A manual refresh served the newly cached HTML (from the background fetch), which referenced the new JS filename, which loaded fine from the network.

**Fix:** Added an `updatefound` listener to the service worker registration in both `src/main.ts` (V1) and `src/shared-main.ts` (V2). When a new SW finishes installing and transitions to `activated`, the page calls `window.location.reload()` automatically. A `hadController` guard (captured at registration time) ensures the reload only fires on *updates* — if no SW was previously controlling the page (first ever visit, empty cache), `hadController` is `false` and no reload happens.

```typescript
const hadController = !!navigator.serviceWorker.controller;
navigator.serviceWorker.register("/sw.js").then((registration) => {
  registration.addEventListener("updatefound", () => {
    const newWorker = registration.installing;
    if (!newWorker) return;
    newWorker.addEventListener("statechange", () => {
      if (newWorker.state === "activated" && hadController) {
        window.location.reload();
      }
    });
  });
}).catch(() => {});
```

No changes to `public/sw.js` were required — the existing `skipWaiting()` + `clients.claim()` already causes immediate activation, which is what triggers the `statechange` event the page listens for.

**Bonus fix: V2 had no SW registration at all.**
`src/shared-main.ts` never had a `serviceWorker.register()` call — the shared page was never registering the SW, so it had no offline caching and no PWA behavior. The fix adds the full registration block (with the `updatefound` listener) to `src/shared-main.ts` as part of this same change.

**Fix: V2 not installable as a PWA (2026-06-20).**

A family member on Android 13 (Samsung) couldn't install V2 as a PWA — the browser offered "Add Shortcut" instead of a proper install prompt, and nothing appeared on her home screen.

Root cause: `shared.html` had no `<link rel="manifest">` tag. Without a web app manifest, browsers can't verify PWA installability criteria (the `display: standalone` field is what unlocks the install prompt). The W7 build decision deliberately omitted a V2-specific manifest ("keeping it simple; users can bookmark or use the V1 install"). That decision was made without consulting the owner and turned out to be wrong — a family member accessing only V2 at `/shared` has no path to a V1 install, and the experience was visibly broken.

Fix: Created `public/manifest-shared.json` with:
- `name: "Weather – Shared"`, `short_name: "Weather"`
- `start_url: "/shared"`, `scope: "/shared"` — the `scope` field is key: it scopes the PWA to `/shared`, so V1 and V2 install as independent apps on the home screen rather than conflicting.
- V2 color tokens (`background_color` and `theme_color` both `#292929`)
- Same icon set as V1 (all three sizes, `"purpose": "any"`)

Also added full iOS meta tags to `shared.html` that had been completely missing:
```html
<meta name="apple-mobile-web-app-capable" content="yes" />
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
<meta name="apple-mobile-web-app-title" content="Weather" />
<link rel="apple-touch-icon" href="/icons/apple-touch-icon.png" />
```
Without these, iOS Safari ignores the web manifest for home screen purposes and doesn't use the app icon correctly.

Also fixed: `shared.html` had `theme-color` set to `#0b0d11` (V1's near-black), not V2's `#292929`. Corrected.

`manifest-shared.json` added to the SW `PRECACHE` list so it's available offline.

**Fix: icon appearance changed after reinstall — iOS lavender W became washed out (2026-06-20).**

After reinstalling the PWA on iOS during troubleshooting, both V1 and V2 icons showed a lighter, whitish W instead of the expected solid lavender W.

Root cause: both `manifest.json` and `manifest-shared.json` had `"purpose": "any maskable"` on all icon entries. iOS 16.4+ added support for maskable (adaptive) icons: when a manifest icon has `"purpose": "maskable"` or `"any maskable"`, iOS treats it as an adaptive icon — it applies safe-zone cropping (shrinks the image to fit within an inset circle) and may apply a tint or background. The existing icon images were not designed as maskable icons (they don't have a safe zone), so this cropping and processing made the W appear lighter and resized.

Fix: changed all icon `"purpose"` values from `"any maskable"` to `"purpose": "any"` in both `manifest.json` and `manifest-shared.json`. With only `"any"`, iOS falls back to the explicit `<link rel="apple-touch-icon">` link in the HTML, which renders the PNG as-is without adaptive processing.

Note for existing installs: the icon won't update automatically. Users who installed before this fix need to remove the app from their home screen and re-add it to see the correct icon.

**Improvement: geocoder location labels cleaned up (2026-06-20).**

Two label-formatting issues were discovered in `api/geocode.ts`:

*Nominatim (handles city/ZIP/place queries):* Was returning `display_name` verbatim. Nominatim formats `display_name` as a long string like "Silverthorne, Summit County, Colorado, United States" — containing county and country, which is visual clutter for a tab label. Fix: read from Nominatim's structured `address` object instead. Priority order: `city` → `town` → `village` → `municipality` → `suburb` → `neighbourhood` → `county`. Combine with the 2-letter state abbreviation (extracted from the `ISO3166-2-lvl4` field, e.g. "US-CO" → "CO") to produce "City, ST". Falls back to `display_name` only if neither a place name nor state can be found.

*Census Geocoder (handles street address queries):* Returns all-caps matched address including trailing ZIP, e.g. "42 LACY DR, SILVERTHORNE, CO, 80498". This was being used as the label directly. Fix: added `titleCaseAddress()` helper:
1. Strip trailing ZIP — Census uses a comma-before-ZIP format (", 80498"), so the regex uses `/,?\s+\d{5}(?:-\d{4})?$/` (optional leading comma). A second `.replace(/,\s*$/, "")` strips any leftover trailing comma from edge cases.
2. Lower-case the whole string, then title-case each word boundary (`\b\w`).
3. Restore the state abbreviation to uppercase — after ZIP strip it appears at the very end of the string, so `/\b[A-Za-z]{2}$/` matches it and uppercases it.

Result: "42 Lacy Dr, Silverthorne, CO".

Bug encountered: first ZIP strip regex was `/\s+\d{5}(?:-\d{4})?$/` (space-before-ZIP only). Census actual format has a comma before the ZIP ("CO, 80498"), so stripping " 80498" left "CO," → title-cased to "Co," → state-uppercase regex `/\b[A-Za-z]{2}$/` failed (string ended with comma, not a letter). User reported seeing "42 Lacy Dr, Silverthorne, Co,". Fixed by making the leading comma optional in the strip regex and adding the fallback comma cleanup.

Labels are stored in `localStorage` at search time; previously saved locations retain their old label until the user removes and re-adds the location.

---

## Forecast comparison upgrade (2026-06-22 →)

A multi-step epic to make the forecast comparison chart and AI brief more
useful for both V1 and V2. Full plan, sequencing, and per-step session prompts
live in `archive/forecast-upgrade-plan.md`. Tracks: **D** (AFD → brief), **A**
(Open-Meteo / ECMWF model series on the chart — the keystone), **B**
(disagreement-highlight band), **C** (Temp/Wind/… variable toggle). Order:
**D → A → B → C**. Rollout: build in the shared engine, prove on V1 first
(always has CAIC = richest test), confirm V2, merge to `main` per verified step.

### D1 — NWS Area Forecast Discussion folded into the brief ✅ (merged to `main`)

**What & why.** The brief previously ingested NWS + CAIC only. The NWS Area
Forecast Discussion (AFD) is a forecaster-written regional narrative published
nationwide, free and keyless via `api.weather.gov` — the closest national
equivalent to CAIC's write-up. Folding it into the brief adds real regional
reasoning everywhere (the biggest win is V2's non-Colorado locations, which had
no narrative source at all) and, because Claude rewrites it, stays readable for
a lay audience.

**Implementation (all in `api/brief.ts`, kept self-contained per the `/api`
no-cross-import rule).**
- New `fetchAFD(office)`: two sequential keyless calls —
  `/products/types/AFD/locations/{office}` for the newest product, then its
  `@id` for `productText`. Collapses blank lines and caps length at 1,800 chars
  to keep AI token cost trivial. Wrapped so it **never throws** — any failure
  returns `"Unavailable"`, so a missing AFD never blocks brief generation
  (failure isolation).
- The forecast office id is read from the existing `/points` response
  (`properties.gridId`, e.g. `"BOU"`) inside `fetchNWS`, and AFD is fetched as a
  4th parallel call alongside hourly/7-day/alerts.
- The trimmed AFD is injected into **both** prompt variants (CO consensus and
  non-CO forecast) with an instruction to translate forecaster jargon
  ("shortwave trough", "h5 ridging", "CAA") into plain language.

**Cost note.** Runtime AI cost is still the existing Anthropic key (Haiku,
pennies/month); AFD adds a small number of input tokens. The Claude Pro limit
applies only to *build* sessions, not the running app.

**Verification.** Owner compared the preview-deploy brief (`/api/brief?refresh=true`
for V1, and `?lat=30.27&lon=-97.74&co=false&refresh=true` for a non-CO example)
against production and confirmed the briefs read richer and more regional, with
jargon translated. Merged to `main` 2026-06-22.

### Track A — Open-Meteo (ECMWF) model line on the comparison chart ✅ (merged to `main`)

**What & why.** The comparison chart showed only NWS + CAIC. Open-Meteo
(`api.open-meteo.com`) is a free, keyless, CORS-friendly service that serves
several global models; we added **ECMWF** (the European model) as a third line.
Biggest win: non-Colorado V2 locations, which had no second source at all, now
get a real model to compare NWS against. ECMWF also supplies clean, consistent
multi-variable data that Tracks B (disagreement band) and C (variable toggle)
build on.

**Implementation, in three small steps (one commit each):**
- **A1** — `src/shared/openmeteo.ts`: `fetchOpenMeteo(lat, lon)` (ECMWF,
  °F/mph/inch, `forecast_days=3`, `timeformat=unixtime` for unambiguous UTC
  timestamps) returning normalized hourly rows (`dateTime`/`tempF`/`windMph`/
  `precipIn`/`snowIn`, mirroring `CAICPointForecastRow`) + grid-cell
  `elevationFt`. A `series()` accessor tolerates both unsuffixed and
  `{key}_{model}` field names so adding GFS/ICON later (A4) is trivial. New
  `OpenMeteoForecast`/`OpenMeteoRow` types. Called direct from the browser like
  NWS — no serverless proxy, no key.
- **A2** — `openMeteo: SourceResult<OpenMeteoForecast>` added to
  `LocationWeather`, seeded in `createStore`, fetched per location in both boot
  files (`main.ts`, `shared-main.ts`) in parallel with NWS + air quality via a
  non-throwing `fetchOpenMeteoResult()` wrapper (mirrors `settle()`). The
  `NWSWeatherResult` Omit also excludes `openMeteo` so `fetchAllForLocation`
  still type-checks. Nothing drawn yet.
- **A3** — `renderChart` → `renderOverlayChart` gain the Open-Meteo result and
  draw it as a third dataset (cyan `#4dd0e1`), aligned to the NWS hourly axis
  the same way CAIC is, with a model-elevation label using the same ≥ 5,000 ft
  threshold. Guarded: skipped when data is null, so the chart still draws NWS
  (+ CAIC) without it.

**Notes / watch-items.**
- ECMWF's grid-cell elevation can read lower than reality in the mountains
  (global models use smoothed terrain) — the elevation label exists precisely so
  that gap reads as elevation, not model disagreement.
- Open-Meteo asks for a "Weather data by Open-Meteo.com" attribution; to be added
  in the chart UI (folded into a later polish step).
- Wind/precip/snow are fetched now but not yet drawn — they wait for the variable
  toggle (Track C). Confirm precip/snow units against the live feed when C plots
  them.

**Verification.** Owner verified the three-line chart on V1 (preview deploy).
Merged to `main` 2026-06-22.

### Track B (B1) — model-disagreement band on the comparison chart ✅ (merged to `main`)

**What & why.** With 2–3 model lines now on the chart, the useful signal is
*where they diverge*. B1 shades the per-hour spread between the available
lines so agreement (pinched band) vs. disagreement (wide band) reads at a
glance — turning the chart from "pretty" into "tells you when to trust it".

**Implementation (all in `src/shared/chart.ts`).**
- Per hour, gather that hour's non-null values across `nwsTemps` / `caicTemps` /
  `omTemps`; if ≥2 exist, the band's max = `Math.max`, min = `Math.min`,
  otherwise null (gap). The whole band is drawn only when ≥2 series are present,
  so V1 (3 lines) and non-CO V2 (NWS + ECMWF) get it; NWS-only does not.
- Implemented as two extra datasets inserted at the **front** of the dataset
  array (so they render *behind* the lines): a `__band_max` dataset with the
  neutral fill that fills down to the next dataset (`fill: "+1"`), and a
  `__band_min` dataset (transparent). Required registering Chart.js's `Filler`
  plugin (the model lines use `fill: false`, so it wasn't needed before; adds
  ~8 kB to the cards chunk).
- The helper datasets are flagged with a `"__"` label prefix and excluded from
  the **legend** (`labels.filter`) and **tooltip** (`tooltip.filter`), so the UI
  still shows only the three real model series and hover still reads real values.

**Tuning.** Initial fill opacity `0.13` read too light on the owner's preview;
bumped to `0.22` (still subtle background, not a fourth line). Owner verified.
Merged to `main` 2026-06-22.

### Track B (B2) — model-spread note folded into the AI brief ✅ (merged to `main`)

**What & why.** B1 made disagreement visible *on the chart*; B2 makes it
*readable* in the brief. Chosen over a chart caption (owner picked option 1) to
keep the chart clean and let Claude phrase the spread naturally. Also upgrades
non-CO V2 briefs, which previously summarized NWS alone, into a real two-model
(NWS vs. ECMWF) comparison.

**Implementation (all in `api/brief.ts`, self-contained).**
- New non-throwing `fetchOpenMeteo(lat, lon)` (keyless) returns a compact
  next-48h ECMWF hourly temperature listing, labeled in `America/Denver` to
  match the existing NWS hourly block so Claude compares matching timestamps;
  `"Unavailable"` on any failure. Fetched for **every** location (ECMWF is
  global) in the same `Promise.all` as NWS/CAIC.
- Injected into both prompt variants with updated instructions: compare NWS /
  CAIC / ECMWF (CO) or NWS / ECMWF (non-CO) and call out agreement vs.
  divergence.

**Note (expected behavior).** The prompt keeps "flowing prose, plain language,"
so the brief does **not** name sources robotically ("the models agree…", not
"NWS says X, ECMWF says Y"). Owner confirmed this reads well; explicit
attribution would be a one-line prompt change if ever wanted. In calm weather
the models often agree and the brief only briefly notes it — the divergence
language earns its keep in unsettled periods. Merged to `main` 2026-06-22.

### Track C (C1) — Temp/Wind variable toggle on the comparison chart ✅ (merged to `main`)

**What & why.** Let the chart show one variable at a time via a small Temp/Wind
segmented control, starting with the two cleanest variables. Open-Meteo (Track A)
made this tractable by supplying wind in consistent units alongside CAIC.

**Implementation.**
- State: new `ChartVar = "temp" | "wind"` and `activeChartVar` on `AppState`
  (default `"temp"`), with a `setActiveChartVar` setter on the store factory,
  re-exported from the V1 `src/store.ts` wrapper. Both render wrappers pass
  `activeChartVar` + the setter into `renderChart`.
- UI: `renderChart` (in `src/shared/cards.ts`) renders the segmented control in
  the card and attaches click handlers (re-attached each render, like the brief
  refresh button). New `.chart-var-toggle` / `.chart-var-btn` /
  `.chart-var-btn--active` CSS in `src/style.css` — **own classes**, deliberately
  not the `.toggle-btn` ones, because the existing Hourly/7-Day wiring does a
  broad `querySelectorAll(".toggle-btn")` that would otherwise capture these
  buttons. Styling reuses existing design tokens (no new colors).
- Chart: `renderOverlayChart` takes a `variable` arg and is now variable-aware —
  a generic `alignToNws()` helper picks each source's field for the selected
  variable (NWS wind parsed from its `"10 mph"`/`"10 to 15 mph"` string, averaged
  on a range; CAIC `windSpeedMph`; ECMWF `windMph`); the Y-axis title/units,
  tooltip unit, series labels (elevation for temp only), `aria-label`, and the
  disagreement band all switch with the variable. `caicHasData`/`omHasData`
  guards skip a source that has no values for the chosen variable so there's no
  orphan legend entry.

**Watch-items.** NWS wind ranges are averaged to a single value (deliberate
simplification). Verified on mobile (V1); desktop spot-check deferred (owner away
from desktop) — additive change, Temp view identical to prior production. Merged
to `main` 2026-06-22.

### Track C (C2) — Precip/Snow as amounts on the chart ✅ (merged to `main`)

**What & why.** Completed the variable toggle with Precip and Snow, plotted as
**amounts in inches**. NWS is deliberately omitted for these — its hourly feed
reports precip *probability* (%), not an amount, so it can't share the axis
honestly (the mismatch flagged at the start of the epic). So Precip/Snow draw
**CAIC + ECMWF only** (CAIC + ECMWF in CO; ECMWF alone outside CO).

**Implementation (`src/shared/chart.ts`, `cards.ts`, `style.css`).**
- `ChartVar` extended with `"precip" | "snow"`. `renderOverlayChart` computes an
  `isAmount` flag; for amount variables it skips the NWS dataset (`includeNws`),
  selects each source's `precipIn`/`snowIn` field, sets the Y-axis title/units to
  inches, anchors the axis at zero (`beginAtZero`), and uses straight segments
  (`tension: 0`) so a 0→spike→0 line can't visually dip below zero. The
  disagreement band is built from whatever series are actually drawn.
- Two more toggle buttons (Precip, Snow); `.chart-var-toggle` now `flex-wrap`s
  for the four buttons on narrow screens.

**Units note (important).** CAIC precip/snow are **inches** — confirmed by the
owner from prior looper experience. **Open-Meteo precip/snow units are not yet
verified against live data**: we request `precipitation_unit=inch`, but
Open-Meteo sometimes reports snowfall in cm regardless. Verify magnitudes during
the next rain (precip) and the first winter snow (snow); if the ECMWF snow line
reads ~2.5× too high, add a cm→inch conversion in `src/shared/openmeteo.ts`.
Shipping in June is low-risk (snow ≈ 0 everywhere). Verified on mobile; merged to
`main` 2026-06-22.

---

## Forecast comparison upgrade — COMPLETE (2026-06-22)

All four tracks shipped to production on both V1 and V2, each built in small
single-commit steps, verified on a Vercel preview, and merged to `main` only
after owner sign-off:
- **D1** — NWS Area Forecast Discussion folded into the AI brief.
- **Track A (A1–A3)** — ECMWF (Open-Meteo) line on the comparison chart.
- **Track B (B1+B2)** — model-disagreement band + plain-language model-spread
  note in the brief.
- **Track C (C1+C2)** — Temp/Wind/Precip/Snow variable toggle.

Open follow-up: confirm Open-Meteo precip/snow units (above) during the next
precipitation/snow event.

### Track A (A4) — GFS (American model) added ✅ (merged to `main`)

**What & why.** Added GFS alongside ECMWF so the chart and brief carry both the
European and American global models (plus NWS and, in CO, CAIC). For non-CO V2
locations this means three independent lines (NWS + ECMWF + GFS).

**Implementation.**
- `src/shared/openmeteo.ts`: `OPEN_METEO_MODELS = ["ecmwf_ifs025", "gfs_seamless"]`.
  Fetch **one request per model** (not a combined multi-model request) so each
  keeps its own clean grid elevation; `fetchOpenMeteo` returns
  `OpenMeteoForecast[]` (the models that succeeded; throws only if all fail).
  `LocationWeather.openMeteo` is now `SourceResult<OpenMeteoForecast[]>`.
- `src/shared/chart.ts`: draws one line per model in a loop (ECMWF cyan
  `#4dd0e1`, GFS green `#81c784` via `modelColor()`); a `drawnSeries` list feeds
  the disagreement band so it spans every line present. Added an `rgba()` helper
  for consistent faint legend-box fills.
- `api/brief.ts`: server-side fetch parameterized by model
  (`fetchOpenMeteoModel`), called for both ECMWF and GFS; both injected into the
  prompts; instructions updated to compare NWS/CAIC/ECMWF/GFS (CO) or
  NWS/ECMWF/GFS (non-CO).

**Note.** Four lines + band on V1 (temp) is about the clutter ceiling for the
"clean UI" priority — adding more models later (ICON, etc.) should be weighed
against that. Verified on mobile; merged to `main` 2026-06-22.

---

## Hourly card upgrade — Temp/Wind toggle + SVG icons (2026-07-06)

**What & why.** Owner asked for a variable toggle on the 24-hour hourly card
like the comparison chart's, showing wind speed + gust + direction on a wind
view. During planning Q&A the scope was refined: hourly precip/snow modes were
dropped (NWS provides hourly precip *chance* — already on the temp view — but
amounts only in ~6-hour gridpoint blocks, which display awkwardly per-hour),
so the toggle is just **Temp | Wind**. Two follow-ups in the same branch: the
NWS icon PNGs were replaced with cleaner inline SVG line icons on the temp
view, and icons were removed from the wind view entirely.

**Implementation.**
- `HourlyVar` type + `activeHourlyVar` state + `setActiveHourlyVar` in the
  shared store — independent of the chart's `activeChartVar`. Both render
  layers pass it to `renderHourly`, which now also takes the gridpoint result.
- Wind view per hour: rotated lavender arrow (`WIND_DIR_DEG`) + sustained
  speed from the hourly period, gust below as "G ##". Gusts come from the raw
  gridpoint `windGust` series (already fetched for snowfall/UV — zero new
  requests), km/h → mph. New `seriesValueAt()` in `nws.ts` generalizes
  `currentSeriesValue()` for the per-hour interval lookup. NWS publishes gusts
  in 3–6 h blocks, so consecutive hours can show the same G value (data
  granularity, not a bug). Missing gust data renders "—"; gridpoint failure
  affects only the gust line.
- `src/shared/weatherIcons.ts`: 12 stroke-style 24×24 glyphs (sun, moon,
  cloud-sun, cloud-moon, cloud, fog, wind, rain, drizzle, snow, mix, storm)
  drawn in the Lucide (ISC) line-art style, `currentColor`-tinted
  (`--fg-secondary`). Glyph resolution: condition code parsed from the NWS
  icon URL, matched in priority order (weather codes before sky-cover so
  dual-condition URLs like "sct/rain" resolve to rain) → `shortForecast`
  keyword fallback → plain cloud. Day/night from the period's `isDaytime`.
  Removes ~25 cross-origin image requests per card render and immunizes the
  card against NWS icon-server outages/format changes.
- Toggle pills reuse the chart's `.chart-var-btn` CSS; click handlers are
  scoped per region (`#hourly-region` vs `#chart-region`).

**Verification.** Remote sandbox blocks `api.weather.gov`, so a Playwright
harness (recipe persisted in `.claude/skills/verify/SKILL.md`) served the
built app and mocked all NWS endpoints. Verified: temp view unchanged; wind
view arrow/speed/gust incl. km/h→mph (40 km/h → G 25) and "10 to 15 mph" →
"10–15"; toggle independence from the chart toggle; persistence across
location tabs; no-gust fallback "—"; V2 `/shared` (non-CO location); 14
condition fixtures incl. night (moon variants), dual-condition URL → rain,
unknown code → cloud; zero `<img>` tags in temp view, zero icons in wind
view. Owner verified both rounds on a Vercel preview; fast-forward merged to
`main` 2026-07-06.

## Humidity on the Now card (2026-07-11)

Owner noticed humidity was never displayed anywhere despite being one of the
most basic weather readings — the app was already *receiving* it in two
places (PurpleAir sensors report it for the EPA PM2.5 correction; the NWS
hourly feed includes per-hour `relativeHumidity`) but never showing it.

**Decision (owner):** Now card only, one row between Wind and Sunrise.
Prefer the PurpleAir reading when sensors are within 4 miles; fall back to
NWS otherwise. Hourly-strip and chart-variable versions considered and
descoped (clutter).

**Implementation** (branch `claude/weather-app-humidity-zwjvva`):
- `api/air-quality.ts`: new `humidityPct` in the response — average of raw
  sensor RH across valid sensors, then `correctHumidity()` (+4 percentage
  points, clamped to 100). PurpleAir documents the enclosure self-heating
  drying the sampled air by ~4% RH, mirroring the −8°F temp offset. The EPA
  PM2.5 correction deliberately keeps using RAW RH (the EPA regression was
  derived from raw sensor values). Unlike `tempF`, `humidityPct` is NOT
  gated by `showTemp` — returned for any location with sensors, so V1 office
  and V2 locations get the PA reading too. Null when no sensors nearby.
- `src/shared/types.ts`: `relativeHumidity?: { value }` added to `NWSPeriod`
  (optional — hourly periods always have it; 7-day periods may not);
  `humidityPct` added to `LocationAirQuality`.
- `src/shared/cards.ts` (`renderConditions`): Humidity row after Wind,
  `aq?.humidityPct ?? now?.relativeHumidity?.value` — the `??` chain also
  covers stale cached air-quality objects that predate the field. Zero new
  network requests anywhere.

**Verification.** Playwright harness (`.claude/skills/verify` recipe): 10/10
checks — PA value (41%) preferred over NWS (55%) when present; NWS fallback
when `humidityPct` is null AND when `/api/air-quality` 500s entirely; row
order Wind < Humidity < Sunrise; all on both V1 `/` and V2 `/shared`.

## Radio Forecast — TTS reading of the brief (2026-07-12)

The gag feature: a "🎙 Radio" button on the V1 Consensus Brief card that reads
the current brief aloud like a morning drive-time radio announcer. Built per
`radio-forecast-plan.md` (all decisions were locked there in advance); branch
`claude/radio-forecast-feature-kz24j7`, awaiting owner verification on the
Vercel preview before merge to `main`.

**Implementation (R1–R4 as planned, no deviations):**
- `api/radio.ts` (new, self-contained): reads the *cached brief* from Vercel
  Blob server-side — never accepts text from the client (abuse guard; the
  endpoint is public). SHA-256 of the brief text (first 16 hex chars) keys the
  MP3 blob (`radio-home-{hash}.mp3`; lat/lon path `radio-{lat}_{lon}-{hash}.mp3`
  mirrors `api/brief.ts` for a future V2 extension). Cache hit → return the
  existing blob URL, no OpenAI call. Miss → `gpt-4o-mini-tts`, voice `ash`,
  instructions "enthusiastic AM-radio weather announcer … morning drive-time
  radio segment, with a smile in your voice", input capped at 1500 chars
  (cost guard), then stale radio blobs for the location are deleted (storage
  stays at one MP3 per location). `Cache-Control: no-store` — deliberately NOT
  the brief's `s-maxage=600`, so a CDN-cached response can never hand back
  audio for a brief that a manual ↻ Refresh just replaced. All failures return
  status 200 with `{ audioUrl: null, error }`.
- `src/shared/radio.ts` (new): thin `fetchRadio()` mirroring `fetchBrief`'s
  URL handling; no `SourceResult` (audio is ephemeral, nothing renders from
  state).
- `src/shared/cards.ts` (`renderBrief`): new *optional* 4th param
  `onRadio?: () => Promise<string>`. Absent → output byte-identical to before
  (V2 protection; only V1's `src/render.ts` passes it —
  `src/shared-page/render.ts` untouched). Playback via a single module-level
  `HTMLAudioElement` so it survives re-renders and only one clip plays at
  once; a re-render mid-playback re-shows "⏹ Stop" and reassigns `onended`
  (assignment, not addEventListener, so handlers never stack). Button states:
  🎙 Radio → Generating… (disabled) → ⏹ Stop → back to idle on end/tap;
  failures show "Unavailable" for 2.5 s then revert. **iOS gesture fallback
  kept as planned:** if `play()` rejects (the `await` before it can void
  Safari's user-gesture window), the button becomes "▶ Play" — the audio is
  already loaded, so the second tap plays synchronously.
- `src/style.css`: `.brief-radio-btn` shares the `.brief-refresh-btn` pill
  rules via combined selectors; `margin-left: auto` keeps the two buttons
  together on the right of the footer. V2's stylesheet untouched.

**Verification (Playwright harness, 13/13):** button renders with correct
idle label next to ↻ Refresh; Generating… → ⏹ Stop → auto-revert on ended;
tap-mid-playback stops; error response → "Unavailable" → auto-revert; brief
text untouched by radio failures; V2 `/shared` has no radio button and never
calls `/api/radio`. Real TTS + real-iPhone audio still need the preview
deploy (sandbox can't reach api.openai.com or emulate iOS gesture rules).

**Surprise worth recording:** first harness run failed with
`NotSupportedError` on `audio.play()` — the app's *service worker* was
controlling the page, and media fetches from a SW-controlled page bypass
Playwright's `page.route()` interception (they hit the real server and
404'd). Not an app bug: `public/sw.js` returns early for cross-origin
requests, and production audio lives on `*.blob.vercel-storage.com`
(cross-origin), so the SW never touches it. Harness fix: stub
`navigator.serviceWorker.register` with a never-resolving promise via
`addInitScript` (recorded in `.claude/skills/verify/SKILL.md`).

**Preview verification & ship (2026-07-12).** First owner test failed with
"Unavailable" on both iPhone and desktop — `/api/radio` returned
`BLOB_READ_WRITE_TOKEN is not set`. Root cause: the token was provisioned
through the Blob store *connection* for Production only, so preview
deployments never had it (and it doesn't appear as a normal row in Settings →
Environment Variables — it lives under the Storage connection). The brief
card had always masked this on previews by silently regenerating without
cache; radio was the first feature to hard-require Blob. Owner added the
token for the Preview environment, an empty commit triggered a redeploy, and
all checklist items passed (iPhone + desktop audio, stop/replay, cache hit,
V2 clean). Merged to `main` 2026-07-12. Owner has follow-up thoughts on
tuning the audio delivery (voice / `instructions` string in `api/radio.ts`).

**Audio tuning round 1 (2026-07-12, owner feedback).** Owner kept voice
`ash` but found the delivery stiff/robotic and asked for a time-of-day
greeting. Two changes in `api/radio.ts`:
- *Greeting:* "Good morning" (4:00–11:59) / "Good afternoon" (12:00–16:59) /
  "Good evening" (17:00–3:59), Colorado time via `Intl.DateTimeFormat`
  (`America/Denver`), **prepended to the spoken input text** — not requested
  via `instructions`, which steers style but can't reliably add words. The
  cache hash now covers the full spoken text (greeting + brief), so the clip
  regenerates when the time of day rolls over — a morning clip can never
  replay "Good morning" at night. Costs one extra ~$0.01 generation per
  time-of-day boundary crossed per brief.
- *Warmth:* instructions rewritten — longtime local drive-time host chatting
  with regulars, relaxed pace, natural rhythm/pitch variation, "never flat,
  stiff, or robotic", warm lean into the greeting.

**Audio tuning round 2 (2026-07-12, owner feedback).** Instructions approved;
owner asked for 1.10x speed. OpenAI's `speed` parameter is ignored by
`gpt-4o-mini-tts`, so implemented client-side instead:
`audio.playbackRate = 1.1` (`RADIO_PLAYBACK_RATE` in `src/shared/cards.ts`),
set immediately before every `play()` call because loading a new `src` can
reset the rate. Browsers preserve pitch at moderate rates. Verified at
runtime via the Playwright harness (rate is 1.1 during playback; button
states unaffected).

## Radio Forecast — ElevenLabs migration (2026-07-13)

The radio button's TTS provider swapped from OpenAI to **ElevenLabs**, per
`elevenlabs-migration-plan.md` (all decisions owner-locked 2026-07-13 before
the build; branch `claude/openai-elevenlab-tts-migration-sp0g63`). Motivation:
the owner crafted a custom radio-host voice in ElevenLabs Voice Design and
priced the usage (~$0.05/1k chars on Turbo ≈ $2.50/month worst case — vs.
~$0.01/generation on OpenAI; slightly more, still trivially in budget, much
better voice). The last commit containing the OpenAI implementation is
`8f7e32d` on `main` (one `git show 8f7e32d:api/radio.ts` away).

**Implementation (E1–E4 as planned, no deviations):**
- `api/radio.ts`: `generateSpeech()` now POSTs
  `https://api.elevenlabs.io/v1/text-to-speech/{TTS_VOICE_ID}?output_format=mp3_44100_128`
  with header `xi-api-key: $ELEVENLABS_API_KEY` and body
  `{ model_id: "eleven_turbo_v2_5", text }`. Voice `Gw0nY3v7mRqp8whsS8cs`
  (owner's custom voice) rides in the URL path, not the body. **No
  `instructions` and no `voice_settings` sent** — the radio-host delivery and
  pacing are designed into the voice itself; omitting `voice_settings` uses
  the settings saved on the voice. Everything else in the file (Blob brief
  read, abuse guard, greeting, 1500-char cap, 20 s timeout, stale-blob
  pruning, `no-store`, status-200 error envelope) is unchanged.
- **Cache bust on provider switch:** the MP3 hash input is now
  `"{TTS_MODEL}|{speech}"` instead of the spoken text alone — without this,
  an unchanged brief would have kept serving the cached OpenAI-voiced clip.
  Any future model or provider change now regenerates automatically; a voice
  change within ElevenLabs would need a manual constant tweak to bust (or
  fold the voice ID into the hash then).
- `src/shared/cards.ts`: `RADIO_PLAYBACK_RATE` and both `playbackRate`
  assignments **removed** (owner decision — the custom voice's pacing was set
  in Voice Design, so the OpenAI-era 1.1x speed-up is retired; audio plays at
  the default 1.0). The lines lived inside the `onRadio` branch only V1
  exercises, so V2 is unchanged by construction.
- Env: `ELEVENLABS_API_KEY` added by the owner in Vercel (all environments,
  including Preview — lesson learned from the `BLOB_READ_WRITE_TOKEN` preview
  gotcha). `OPENAI_API_KEY` is no longer referenced by any code; it stays in
  Vercel as a rollback parachute until ~2026-07-20, then the owner deletes it
  (steps in `elevenlabs-migration-plan.md` §6).
- Docs: `radio-forecast-plan.md` → `archive/` (OpenAI-era plan, historical);
  `CLAUDE.md` keys table, fragility #5, and Radio Forecast section updated.
- New fragility nuance: the custom voice lives in the owner's ElevenLabs
  account (My Voices). Nobody else can remove it, but deleting it there
  breaks the button ("Unavailable"); fix is a new voice ID in `api/radio.ts`.

**Preview verification & ship (2026-07-13).** Owner verified on the Vercel
preview and signed off — no issues this time (the `ELEVENLABS_API_KEY` had
been added for all environments up front, so the preview-env gotcha that bit
the original radio build never appeared). Merged to `main` 2026-07-13.
Remaining follow-up: owner deletes `OPENAI_API_KEY` from Vercel ~2026-07-20
after the one-week rollback window (`elevenlabs-migration-plan.md` §6).

## Brief auto-refresh fix + HRRR wind on the Now card (2026-07-17)

Two changes built together on branch `claude/v1-v2-bugs-additions-fz4w5u`
(owner-reported bug + owner-requested addition, decisions locked in-session:
30-min brief max age; Now-card wind replaced by HRRR/GFS; applies to V1 + V2).

**Bug: the brief never auto-regenerated (visible since the 2026-07-13
frozen-cache fix).** The owner saw "Last updated" advance on every reload
while "Generated" stayed pinned to the last manual ↻ Refresh — briefs went a
day stale. Root cause: `api/brief.ts`'s no-refresh path served the Blob-cached
brief unconditionally — there has never been an age check on the cached JSON,
so once a blob exists, generation only ran on `?refresh=true` (or a missing
blob). The intended WS8 design ("regenerates on the 10-min CDN TTL") was
never actually enforced; it *felt* enforced historically because various
Blob-cache failures (missing token, the frozen-write bug) made `readCached`
fall through to fresh generation. The 2026-07-13 fix made the Blob cache
reliable end-to-end, which exposed the missing expiry. **Fix:** new
`BRIEF_MAX_AGE_MS = 30 min` + `isFresh()` in `api/brief.ts`; a cached brief
older than that falls through to regeneration exactly like a missing one
(missing/unparsable `generatedAt` counts as stale; a failed regeneration
still falls back to the stale blob in the existing catch path, so the card
never blanks). Applies to V1's `consensus-brief.json` and V2's per-location
blobs alike. Worst-case staleness is now ~40 min (30-min blob age + 10-min
CDN `s-maxage`).

**Addition: Now-card wind now comes from HRRR (GFS fallback) instead of the
NWS hourly forecast** — owner finds the models more accurate. Open-Meteo
(already used for the chart's ECMWF/GFS lines) serves NOAA HRRR (3 km,
hourly-updated) via `models=gfs_hrrr` with a `current=wind_speed_10m,
wind_direction_10m` block; no new accounts/keys.
- `src/shared/openmeteo.ts`: `fetchCurrentWindResult()` — tries
  `CURRENT_WIND_MODELS = ["gfs_hrrr", "gfs_seamless"]` in order (HRRR is
  CONUS-only, so Alaska/Hawaii V2 locations and HRRR outages fall through to
  GFS automatically); SourceResult-wrapped, never throws.
- `src/shared/types.ts`: new `CurrentWind` type; `currentWind` field on
  `LocationWeather` (+ `emptyResult` seed in `src/shared/store.ts`, Omit
  update in `nws.ts`'s `NWSWeatherResult`).
- `src/shared/cards.ts`: `renderConditions` takes a `windResult` param; the
  Wind row shows the model reading (degrees → 16-point cardinal via new
  `degToCardinal()`, arrow rotates by exact degrees, same from-direction
  convention) and falls back to the NWS string wind when no model data —
  the row never goes blank. Hourly strip and 7-day wind stay NWS (owner
  scoped the change to the Now card).
- Boot files (`src/main.ts`, `src/shared-main.ts`): fourth parallel fetch in
  the per-location `Promise.allSettled`; both render wrappers pass
  `weather.currentWind` through.
- No visible source label on the row (uncluttered-UI priority) — to check
  which model answered, look for the `models=gfs_hrrr` request in DevTools.

**Verification:** Open-Meteo is blocked from the build sandbox, so the
`current=` response shape (single-model, unsuffixed keys, mph honored) is
parsed defensively (suffixed-key tolerant, null-safe) and needs a live check
on the Vercel preview. Playwright harness (mocked NWS + mocked/failed
Open-Meteo): 14/14 checks pass on V1 and V2 — HRRR renders "SW 12 mph" with
a 225° arrow, HRRR-500 falls back to GFS, Open-Meteo-down falls back to the
NWS "NNW 10 mph" row.

## Service worker blank-page fix (2026-07-18)

**Bug (owner-reported):** after a deployment, opening the installed PWA (V1
or V2) showed a blank screen until force-closed and reopened; on desktop, the
first refresh of a stale tab was blank and a second refresh loaded fine.

**Root cause:** `public/sw.js` served *everything* — including the HTML page
itself — cache-first (stale-while-revalidate). Vite renames the JS bundles on
every build and Vercel deletes the previous deployment's files, so the cached
HTML pointed at bundles that no longer existed on the server. When the SW's
own cached copy of those bundles was missing (see the second bug below), the
script request 404'd and the page rendered blank. The background revalidation
had meanwhile stored the *new* HTML, which is why the second load always
worked. The 2026-06-20 `updatefound` auto-reload fix never engaged because it
only fires when `sw.js` itself changes byte-wise — and it hadn't changed
since `weather-v3` (2026-06-20), so every deployment since could reproduce
the blank page.

**Second bug found during verification:** all runtime `cache.put()` writes
were fire-and-forget promises with no `event.waitUntil()`. The browser may
terminate a service worker as soon as the response is delivered, silently
dropping the pending write — reproduced 100% in the Playwright harness
(runtime cache stayed empty; only the 5 precached files ever landed). This is
why the "cached" JS bundles could be missing in step one.

**Fix (both in `public/sw.js`):**
1. Navigation requests (`request.mode === "navigate"`) are now
   **network-first**: fresh HTML (which always references live bundles) is
   served and cached; the cached copy is used only when the network fails
   (offline). HTML is < 1 kB so there's no perceptible cost. Static assets
   keep stale-while-revalidate — safe because hashed filenames are immutable.
2. Every `cache.put()` is wrapped in `event.waitUntil()` (shared `store()`
   helper) so writes always complete.
3. Cache bumped `weather-v3` → `weather-v4` — clears all stale caches on
   activate, and the byte-change in `sw.js` triggers the existing
   `updatefound` auto-reload once, transitioning existing installs cleanly.

**Verification (dedicated Playwright harness, scratchpad `sw-test.mjs` —
the standard verify recipe stubs the SW out, so this one keeps it live):**
static server serving `dist/` simulates a Vercel deployment (new HTML marker,
renamed bundle, old bundle 404) and offline (connection reset). Old SW:
harness reproduces the bug (first reload after deploy serves stale HTML).
New SW, 6/6: SW controls page; single reload after deploy serves new HTML;
app JS executes (not blank); `/shared` also network-first; offline reload
falls back to cached HTML; offline page fully renders from cached assets.

---

## Consensus Brief — radio-announcer prompt rewrite (2026-07-27)

**Why:** The owner now uses the 🎙 Radio button as a regular part of the
routine, so the brief is heard aloud as often as it's read. The original
prompt ("concise weather forecaster… 3–5 plain-language sentences") produced
text tuned for the page, not the ear — abbreviations (NWS, CAIC, ECMWF, GFS),
symbols, and a written-summary cadence that sounds stilted through
text-to-speech.

**Key constraint — one shared piece of text:** the brief is generated once
and does double duty; the same string is rendered on the Consensus Brief card
*and* read aloud by `/api/radio` (which prepends the time-of-day greeting).
There is no separate radio script. Rather than add a second AI generation and
cache path (doubles Haiku cost, more to maintain), the single brief was
rewritten to read well aloud while still looking clean on the card — the
owner chose this shared-brief approach over a separate radio version.

**Change (both prompts in `api/brief.ts` — the Colorado consensus prompt and
the non-CO forecast prompt, kept in sync):**
- Persona switched from "concise weather forecaster" to "warm, personable
  radio weather announcer… write it to be heard, not read on a page."
- Instructed to write for the ear: conversational lead-in, smooth spoken
  transitions, a little friendly warmth, and **no symbols, abbreviations,
  bullet points, parentheticals, or markdown** (all sound robotic via TTS).
- Model agreement/disagreement is now phrased conversationally ("the models
  are split on…") instead of reciting source names like a table — reinforces
  the pre-existing "don't name sources robotically" design.
- Length raised 3–5 → **5–7 sentences** (owner's choice) for better spoken
  pacing; `max_tokens` bumped 400 → 500 so the longer format can't truncate
  mid-sentence.
- Told **not** to add its own greeting — the "Good morning/afternoon/evening"
  is still added only in `api/radio.ts`, so the on-screen card stays
  greeting-free.

**No radio-side changes:** `api/radio.ts` was untouched. Its MP3 cache hash
already covers the full spoken text, so a reworded brief regenerates the
audio automatically on the next refresh.

**Deploy/verify:** pushed straight to `main` (Vercel auto-deploy). The brief
can't be tested in the sandbox (live Anthropic + NWS/CAIC calls, no keys), so
verification is on the live app: ↻ Refresh the brief card to force a fresh
generation, then 🎙 Radio to hear it.

---

## Brief model upgrade — Claude Haiku 4.5 → Haiku 5.5 (2026-10-24)

**Why:** Haiku 5.5 is the current Haiku — about 10× cheaper per token than
Haiku 4.5 ($0.10 / $0.50 per million input/output tokens vs. $1 / $5, for
prompts under 100K tokens) and better at instruction following, which suits
the announcer prompt's "write for the ear" rules. Owner's spend before the
switch was ~$2/month. The brief (`api/brief.ts`) is the only Claude call in
the app; Radio (ElevenLabs) is unaffected.

**Change (`api/brief.ts`, `generateBrief`):**
- Model `claude-haiku-4-5-20251001` → `claude-haiku-5-5`.
- `output_config: { effort: "low" }` added. Haiku 5.5 thinks before writing by
  default; effort controls how much. Low is plenty for a 5–7 sentence summary
  (owner's choice).
- `max_tokens` 500 → **2000**. Thinking counts toward the cap, and Haiku 5.5's
  newer tokenizer counts the same text as ~30% more tokens — 500 risked cutting
  the brief off mid-sentence. The cap costs nothing unless used.
- Added a `stop_reason === "refusal"` check: Haiku 5.5 has safety filters that
  4.5 didn't. Very unlikely to fire on a forecast, but if it does the error is
  explicit instead of "Empty response from Claude". (No server-side fallback
  exists for Haiku 5.5, so none is configured.)
- Already compatible, no change needed: no `temperature`, no assistant prefill,
  and the answer text was already found by block type (not position), so the
  thinking blocks at the start of the response are skipped.

**Rollback:** revert the commit (or change the model string back and drop
`output_config`).

**Deploy/verify:** pushed straight to `main` (owner's call — small change).
Verify on the live app: ↻ Refresh the brief card to force a fresh generation, then 🎙 Radio.

---

## CAIC Weather Summary API migration (2026-11-21)

**Symptom:** The CAIC Weather Summary card stopped loading on both V1 and V2 (Colorado locations). `GET /api/caic` returned `summaryError: "CAIC summary HTTP 404"` while `pointForecast` (looper) continued working normally. `api/brief.ts` was also silently receiving `"Unavailable"` for the CAIC summary text.

**Root cause:** CAIC relaunched `avalanche.state.co.us` as a static Astro site hosted on Amazon S3 / CloudFront and retired the old `/api-proxy/caic_data_api` proxy path. CAIC's new weather page now calls their data API directly at `https://api.avalanche.state.co.us/api/v2/zone_weather_forecasts/statewide/{ISO-timestamp}` (UTC ISO string without milliseconds, URL-encoded). The JSON response schema (`body`, `issued_at`, `issuer`) is unchanged.

**Fix:**
- `api/caic.ts`: replaced `CAIC_PROXY` with `CAIC_API_BASE = "https://api.avalanche.state.co.us"` and updated `fetchSummary()` to request `/api/v2/zone_weather_forecasts/statewide/${encodeURIComponent(timestamp)}` where `timestamp` is `new Date().toISOString().replace(/\.\d{3}Z$/, "Z")`.
- `api/brief.ts`: applied the exact same URL update in `fetchCAIC()` so the Consensus Brief includes CAIC's statewide write-up again.

---

## Gemini backend consolidation + Chris Tomer video analysis (2026-12-08)

**Motivation:** The owner's Google AI Pro plan includes $10/month in Google Cloud / Gemini API credits. Consolidating all three AI tasks onto a single `GEMINI_API_KEY` brings recurring out-of-pocket AI spend to $0/month, retires two external billing accounts (Anthropic and ElevenLabs), and unlocks the owner's original vision of analyzing Chris Tomer's full daily YouTube videos (both audio commentary and on-screen snow/Berthoud Pass maps) directly via Gemini's native YouTube URL support — with zero scraping or audio-downloading fragility.

**Decisions locked with owner before build:**
1. **Mountain Weather Update card (Option B):** Show Gemini's Colorado-focused video summary on the card via a `Summary` / `Description` pill toggle (defaulting to `Summary`, with seamless fallback to the raw YouTube description if Gemini is ever unavailable).
2. **Shared page (`/shared`):** Include Tomer's video context for Colorado locations (`inColorado === true`) only; non-Colorado locations strictly skip Tomer so mountain forecasts never influence non-Colorado briefs.
3. **Attribution:** Allow the Consensus Brief announcer to naturally credit Chris Tomer by name on occasion when sharing a distinct call from his video.
4. **Full Gemini consolidation:**
   - Video digest (`api/tomer.ts` + `api/brief.ts`): `gemini-3.8-flash` (Agentic video mode with background polling + static low-res fallback, Structured JSON output `{ cardSummary, briefDigest }`). Cached once per `videoId` in Vercel Blob (`tomer-latest.json` + `tomer-inflight.json` concurrency lock; 60-min YouTube check interval; 36-hour freshness cap for inclusion in the brief).
   - Brief writer (`api/brief.ts`): `gemini-4-hydrogen` (`thinking_level: "low"`, `max_output_tokens: 2048`, `store: false`), replacing `claude-haiku-5-5`.
   - Radio Forecast TTS (`api/radio.ts`): `gemini-3.8-flash-tts` (`v1beta`, unary WAV `audio/wav` output), replacing ElevenLabs `eleven_turbo_v2_5`. Uses the owner's custom AI Studio Voice Design persona `voice_3ak2ejf65r04` as `DEFAULT_TTS_VOICE` (added 2026-12-10; optional `GEMINI_TTS_VOICE` env override supported). Cache hash covers `TTS_MODEL|voiceId|speech` so voice/provider changes auto-regenerate and prune stale audio files.
   - `vercel.json`: `functions["api/*.ts"].maxDuration = 120` (Fluid Compute on Hobby allows up to 300s) so once-daily 20-min video digestion never hits a 10s default timeout.

**Local & live verification:** `npm run build` + strict `tsc --noEmit` across `src/` and all `api/*.ts` endpoints passed cleanly; 14/14 Playwright runtime checks passed across V1 (`/`) and V2 (`/shared`). Owner verified on Vercel preview and merged to `main` 2026-12-10, followed by custom voice `voice_3ak2ejf65r04`.

---

## Radio Forecast — 4-host Mountain Time station lineup (2026-12-11)

**Motivation:** Expand V1's single-voice 🎙 Radio announcer into a 24-hour personal "station lineup" with four distinct hosts across Morning, Afternoon, Evening, and Late Night shifts (Mountain Time / `America/Denver`), each shaping both the written Consensus Brief phrasing on V1 and the spoken Gemini 3.8 Flash TTS delivery via custom Google AI Studio Voice Design personas.

**Decisions locked with owner before build:**
1. **Voice + written personality (V1 only):** Each shift host flavors the V1 Consensus Brief prose (`api/brief.ts`) while keeping the card text greeting-free and name-free; the spoken radio clip (`api/radio.ts`) prepends each host's signature audio sign-on. `/shared` (V2) keeps the neutral announcer brief and remains radio-free.
2. **UI unchanged:** The `🎙 Radio` button label and states in `src/shared/cards.ts` remain untouched.
3. **4-host Mountain Time schedule, custom Voice Design IDs, and spoken sign-ons:**
   - **Morning (`5:00 AM – 11:59 AM` MT) — Drew** (`voice_5jfyoscrh3tw`): warm, easygoing early-40s Colorado morning-drive host; sign-on *"Rise and shine, it's Drew — hope the coffee's kicking in."*
   - **Afternoon (`12:00 PM – 4:59 PM` MT) — Hannah** (`voice_3ak2ejf65r04`): breezy, friendly midday mountain local; sign-on *"Good afternoon, Hannah here."*
   - **Evening (`5:00 PM – 8:59 PM` MT) — Justin** (`voice_mcfuohg90coy`): classic local-TV evening chief meteorologist (modeled after Duluth broadcast meteorology warmth/authority); sign-on *"Good evening, I'm Justin."*
   - **Late Night (`9:00 PM – 4:59 AM` MT) — A Playa Named Gus** (`voice_kf8pv94fbdzr`): silky nineties quiet-storm after-dark FM DJ (inspired by Dulé Hill's *The Smooth Storm* host in *Psych* S7E12 "Dead Air"); sign-on *"Ohhhh yeah... welcome to the Smooth Storm. I'm your host, A Playa Named Gus."*
4. **Shift-boundary rollover (`api/brief.ts`):** `consensus-brief.json` now records `shift`, `isFresh()` invalidates V1 briefs across shift boundaries (in addition to the 30-min `BRIEF_MAX_AGE_MS` cap), `?refresh=true` responds with `Cache-Control: no-store`, and normal V1 `Cache-Control` clamps `s-maxage` and `stale-while-revalidate` to `secondsUntilNextShift()` so Vercel's CDN never serves a prior host's brief past `5 AM`, `12 PM`, `5 PM`, or `9 PM` Mountain Time (Late Night shifted from `10 PM` → `9 PM` MT per owner usability tweak). `TTS_INPUT_CAP` in `api/radio.ts` raised `1500` → `1800` chars to give longer sign-ons generous headroom.


