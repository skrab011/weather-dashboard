// ---------------------------------------------------------------------------
// Snow Stake Cameras tab (V1 personal page only).
//
// Design goals:
//   1. Lazy-loaded: zero image or API requests happen at boot. Cameras only
//      start loading the first time the user opens the "Cams" tab.
//   2. Failure-isolated: each resort card loads independently and tries any
//      configured backup URL before showing a per-card Retry + Official link.
//   3. Auto-healing Steamboat YouTube stream: starts immediately with the
//      verified video ID, and checks /api/steamboat-cam so if Steamboat ever
//      restarts their YouTube Live broadcast, the card updates automatically.
//   4. Tap-to-zoom lightbox: crisp full-screen image viewer for reading tiny
//      snow stake ruler markings on iPhone or desktop.
// ---------------------------------------------------------------------------

import "./cams.css";

interface SnowStakeCam {
  id: string;
  resort: string;
  subtitle: string;
  snapshotUrls: string[];
  officialUrl: string;
  isSteamboatYouTube?: boolean;
}

interface SteamboatCamResponse {
  videoId: string;
  title?: string;
  thumbnailUrl: string;
  fallbackThumbnailUrl: string;
  watchUrl: string;
}

interface ResortSnowData {
  snow24hIn: number | null;
  reportDate?: string | null;
  updatedAt?: string | null;
  isStale?: boolean;
  source?: string;
}

interface SnowReportsResponse {
  reports?: Record<string, ResortSnowData>;
  fetchedAt?: string;
}

const STEAMBOAT_DEFAULT_VIDEO_ID = "lKc9xwndUK4";
const AUTO_REFRESH_STALE_MS = 5 * 60_000; // auto-refresh when revisiting tab after 5 min

const SNOW_STAKE_CAMS: SnowStakeCam[] = [
  {
    id: "keystone",
    resort: "Keystone",
    subtitle: "North Peak · 11,237 ft",
    snapshotUrls: ["https://cache.snow.com/Mtncams/KeySnowStake.jpg"],
    officialUrl: "https://www.keystoneresort.com/the-mountain/mountain-conditions/mountain-cams.aspx",
  },
  {
    id: "copper",
    resort: "Copper Mountain",
    subtitle: "Snow Stake Cam",
    snapshotUrls: [
      "https://manage.hdrelay.com/snapshot/fb469125-f1f3-459f-aeb4-98cb674e395f",
      "https://watch.hdrelay.io/api/public/poster/cam_copper_mountain___snow_stake_1791911251460",
    ],
    officialUrl: "https://www.coppercolorado.com/the-mountain/webcams/",
  },
  {
    id: "breck",
    resort: "Breckenridge",
    subtitle: "Peak 8 · 11,237 ft",
    snapshotUrls: ["https://cache.snow.com/Mtncams/BreckSnowStake.jpg"],
    officialUrl: "https://www.breckenridge.com/the-mountain/mountain-conditions/mountain-cams.aspx",
  },
  {
    id: "abasin",
    resort: "Arapahoe Basin",
    subtitle: "Snow Stake · 11,500 ft",
    snapshotUrls: [
      "https://watch.hdrelay.io/api/public/poster/cam_arapahoe_basin_snow_stake_camera_1790623452872",
    ],
    officialUrl: "https://www.arapahoebasin.com/mountain-cams/",
  },
  {
    id: "vail",
    resort: "Vail",
    subtitle: "Summit Snow Stake",
    snapshotUrls: [
      "https://player.brownrice.com/snapshot/vailsnowsummit",
      "https://live9.brownrice.com/cam-images/vailsnowsummit.jpg",
    ],
    officialUrl: "https://www.vail.com/the-mountain/mountain-conditions/mountain-cams.aspx",
  },
  {
    id: "steamboat",
    resort: "Steamboat",
    subtitle: "Mid-Mountain Snow Stake",
    snapshotUrls: [
      `https://i.ytimg.com/vi/${STEAMBOAT_DEFAULT_VIDEO_ID}/maxresdefault_live.jpg`,
      `https://i.ytimg.com/vi/${STEAMBOAT_DEFAULT_VIDEO_ID}/hqdefault_live.jpg`,
    ],
    officialUrl: `https://www.youtube.com/watch?v=${STEAMBOAT_DEFAULT_VIDEO_ID}`,
    isSteamboatYouTube: true,
  },
];

let initialized = false;
let hasLoadedOnce = false;
let lastRefreshedAt = 0;
let steamboatResolved = false;
let steamboatForcedRetryUsed = false;
let activeLightboxCamId: string | null = null;

// Track which fallback URL index each card is currently trying
const attemptIndex = new Map<string, number>();

// Latest fetched 24-hour snowfall metadata per resort id
const snowReportByCam = new Map<string, ResortSnowData>();

function todayMountainDate(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Denver",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function formatReportTooltip(report: ResortSnowData, isStale: boolean): string {
  const prefix = isStale ? "Not updated today — last report " : "Reported ";
  if (report.updatedAt) {
    const d = new Date(report.updatedAt);
    if (!Number.isNaN(d.getTime())) {
      const formatted = d.toLocaleString("en-US", {
        timeZone: "America/Denver",
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      });
      return `${prefix}${formatted} MT`;
    }
  }
  if (report.reportDate) return `${prefix}${report.reportDate}`;
  return "";
}

function appendCacheBust(url: string, ts: number): string {
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}t=${ts}`;
}

function formatClockTime(ts: number): string {
  return new Date(ts).toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
  });
}

function getCam(id: string): SnowStakeCam | undefined {
  return SNOW_STAKE_CAMS.find((c) => c.id === id);
}

function setUpdatedLabel(ts: number): void {
  const el = document.getElementById("cams-updated");
  if (el) el.textContent = `Updated ${formatClockTime(ts)}`;
}

// Updates a single snow-report readout (card header or lightbox header).
// Re-evaluates Mountain Time date client-side so midnight rollovers immediately
// flag prior-day reports red even if served from a short CDN cache.
function applySnowPill(el: HTMLElement | null, report: ResortSnowData | undefined): void {
  if (!el) return;
  const inches = report?.snow24hIn;
  if (inches == null) {
    el.hidden = true;
    el.textContent = "";
    el.title = "";
    el.classList.remove("cam-snow-pill--fresh", "cam-snow-pill--stale");
    return;
  }

  const todayMt = todayMountainDate();
  const isStale = Boolean(
    report?.reportDate ? report.reportDate < todayMt : report?.isStale,
  );

  el.textContent = `${inches}"`;
  el.classList.toggle("cam-snow-pill--stale", isStale);
  el.classList.toggle("cam-snow-pill--fresh", !isStale && inches > 0);
  el.title = report ? formatReportTooltip(report, isStale) : "";
  el.hidden = false;
}

// Fetches 24-hour snowfall totals for all 6 resorts and populates their readouts.
// Failures are silent per resort so camera cards always render cleanly.
async function fetchSnowReports(force = false): Promise<void> {
  try {
    const res = await fetch(force ? "/api/snow-reports?force=1" : "/api/snow-reports", {
      signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) return;

    const data = (await res.json()) as SnowReportsResponse;
    if (!data.reports) return;

    for (const cam of SNOW_STAKE_CAMS) {
      const report = data.reports[cam.id];
      if (report) snowReportByCam.set(cam.id, report);
      const pill = document.querySelector<HTMLElement>(`.cam-snow-pill[data-cam-snow="${cam.id}"]`);
      applySnowPill(pill, report);
    }

    if (activeLightboxCamId) {
      applySnowPill(
        document.getElementById("cam-lightbox-snow"),
        snowReportByCam.get(activeLightboxCamId),
      );
    }
  } catch {
    /* non-fatal — cards simply stay without snow totals */
  }
}

// Loads a single camera card from its current attempt index with a cache-buster.
function loadCamCard(camId: string, ts: number, resetAttempt = true): void {
  const cam = getCam(camId);
  if (!cam) return;

  const frame = document.querySelector<HTMLElement>(`.cam-frame[data-cam-id="${camId}"]`);
  const img = frame?.querySelector<HTMLImageElement>(".cam-img");
  if (!frame || !img) return;

  if (resetAttempt) attemptIndex.set(camId, 0);
  const idx = attemptIndex.get(camId) ?? 0;
  const baseUrl = cam.snapshotUrls[idx];
  if (!baseUrl) {
    frame.classList.remove("cam-frame--loaded");
    frame.classList.add("cam-frame--errored");
    return;
  }

  frame.classList.remove("cam-frame--loaded", "cam-frame--errored");
  img.src = appendCacheBust(baseUrl, ts);
}

// Updates the Steamboat cam URLs if /api/steamboat-cam returns a newer live video ID.
async function syncSteamboatCam(force = false): Promise<boolean> {
  try {
    const res = await fetch(force ? "/api/steamboat-cam?force=1" : "/api/steamboat-cam", {
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) return false;

    const data = (await res.json()) as SteamboatCamResponse;
    if (!data.videoId || !data.thumbnailUrl) return false;

    const cam = getCam("steamboat");
    if (!cam) return false;

    const changed = cam.snapshotUrls[0] !== data.thumbnailUrl;
    cam.snapshotUrls = [data.thumbnailUrl, data.fallbackThumbnailUrl].filter(Boolean);
    if (data.watchUrl) {
      cam.officialUrl = data.watchUrl;
      const link = document.querySelector<HTMLAnchorElement>(`.cam-official-link[data-cam-id="steamboat"]`);
      if (link) link.href = data.watchUrl;
      if (activeLightboxCamId === "steamboat") {
        const lbLink = document.getElementById("cam-lightbox-link") as HTMLAnchorElement | null;
        if (lbLink) lbLink.href = data.watchUrl;
      }
    }
    steamboatResolved = true;
    return changed;
  } catch {
    return false;
  }
}

function openLightbox(camId: string): void {
  const cam = getCam(camId);
  const modal = document.getElementById("cam-lightbox");
  const cardImg = document.querySelector<HTMLImageElement>(`.cam-frame[data-cam-id="${camId}"] .cam-img`);
  const lbImg = document.getElementById("cam-lightbox-img") as HTMLImageElement | null;
  const lbTitle = document.getElementById("cam-lightbox-title");
  const lbSub = document.getElementById("cam-lightbox-sub");
  const lbLink = document.getElementById("cam-lightbox-link") as HTMLAnchorElement | null;

  if (!cam || !modal || !lbImg || !cardImg?.src) return;

  activeLightboxCamId = camId;
  if (lbTitle) lbTitle.textContent = cam.resort;
  if (lbSub) lbSub.textContent = cam.subtitle;
  if (lbLink) lbLink.href = cam.officialUrl;
  applySnowPill(document.getElementById("cam-lightbox-snow"), snowReportByCam.get(camId));

  lbImg.referrerPolicy = "no-referrer";
  lbImg.alt = `${cam.resort} snow stake camera`;
  lbImg.src = cardImg.src;

  modal.classList.add("cam-lightbox--open");
  modal.setAttribute("aria-hidden", "false");
  document.body.style.overflow = "hidden";
}

function closeLightbox(): void {
  const modal = document.getElementById("cam-lightbox");
  if (!modal) return;
  activeLightboxCamId = null;
  modal.classList.remove("cam-lightbox--open");
  modal.setAttribute("aria-hidden", "true");
  document.body.style.overflow = "";
}

// ---------------------------------------------------------------------------
// initCamsSection — mounts the static Cameras DOM skeleton and lightbox once.
// Does NOT set any <img src> yet so opening the weather page stays fast.
// ---------------------------------------------------------------------------
export function initCamsSection(): void {
  if (initialized) return;
  const region = document.getElementById("cams-region");
  if (!region) return;
  initialized = true;

  region.innerHTML = `
    <div class="cams-toolbar">
      <div class="cams-toolbar-left">
        <span class="cams-heading">Snow Stake Cams</span>
        <span id="cams-updated" class="cams-updated"></span>
      </div>
      <button id="cams-refresh-btn" class="cams-refresh-btn" type="button">↻ Refresh</button>
    </div>

    <div class="cams-grid">
      ${SNOW_STAKE_CAMS.map((cam) => `
        <article class="cam-card" data-cam-id="${cam.id}">
          <header class="cam-card-header">
            <div class="cam-card-meta">
              <div class="cam-title-row">
                <span class="cam-resort">${cam.resort}</span>
                <span class="cam-snow-pill" data-cam-snow="${cam.id}" hidden></span>
              </div>
              <span class="cam-subtitle">${cam.subtitle}</span>
            </div>
            <a
              class="cam-official-link"
              data-cam-id="${cam.id}"
              href="${cam.officialUrl}"
              target="_blank"
              rel="noopener noreferrer"
              aria-label="Open ${cam.resort} official cam"
            >↗ Live</a>
          </header>

          <div
            class="cam-frame"
            data-cam-id="${cam.id}"
            role="button"
            tabindex="0"
            aria-label="Enlarge ${cam.resort} snow stake snapshot"
          >
            <div class="cam-skeleton" aria-hidden="true"></div>
            <img
              class="cam-img"
              alt="${cam.resort} snow stake camera"
              referrerpolicy="no-referrer"
              decoding="async"
            />
            <span class="cam-zoom-hint" aria-hidden="true">Tap to zoom</span>
            <div class="cam-error">
              <span class="cam-error-text">Snapshot unavailable</span>
              <div class="cam-error-actions">
                <button class="cam-retry-btn" type="button" data-retry-cam="${cam.id}">Retry</button>
                <a
                  class="cam-official-link"
                  href="${cam.officialUrl}"
                  target="_blank"
                  rel="noopener noreferrer"
                >Official cam ↗</a>
              </div>
            </div>
          </div>
        </article>
      `).join("")}
    </div>
  `;

  // Mount fullscreen lightbox once on document.body
  if (!document.getElementById("cam-lightbox")) {
    const lightbox = document.createElement("div");
    lightbox.id = "cam-lightbox";
    lightbox.className = "cam-lightbox";
    lightbox.setAttribute("role", "dialog");
    lightbox.setAttribute("aria-modal", "true");
    lightbox.setAttribute("aria-hidden", "true");
    lightbox.innerHTML = `
      <div class="cam-lightbox-bar">
        <div class="cam-lightbox-title-wrap">
          <div class="cam-title-row">
            <div id="cam-lightbox-title" class="cam-lightbox-title"></div>
            <span id="cam-lightbox-snow" class="cam-snow-pill" hidden></span>
          </div>
          <div id="cam-lightbox-sub" class="cam-lightbox-sub"></div>
        </div>
        <div class="cam-lightbox-actions">
          <button id="cam-lightbox-refresh" class="cams-refresh-btn" type="button">↻ Refresh</button>
          <a
            id="cam-lightbox-link"
            class="cam-official-link"
            href="#"
            target="_blank"
            rel="noopener noreferrer"
          >↗ Live</a>
          <button id="cam-lightbox-close" class="cam-lightbox-close" type="button" aria-label="Close">✕</button>
        </div>
      </div>
      <div class="cam-lightbox-stage">
        <img id="cam-lightbox-img" class="cam-lightbox-img" alt="" referrerpolicy="no-referrer" />
      </div>
    `;
    document.body.appendChild(lightbox);

    document.getElementById("cam-lightbox-close")?.addEventListener("click", closeLightbox);
    document.getElementById("cam-lightbox-refresh")?.addEventListener("click", () => {
      if (!activeLightboxCamId) return;
      const ts = Date.now();
      loadCamCard(activeLightboxCamId, ts, true);
      const cam = getCam(activeLightboxCamId);
      const lbImg = document.getElementById("cam-lightbox-img") as HTMLImageElement | null;
      if (cam?.snapshotUrls[0] && lbImg) {
        lbImg.src = appendCacheBust(cam.snapshotUrls[0], ts);
      }
      setUpdatedLabel(ts);
    });

    // Click backdrop (outside image/bar) to close
    lightbox.addEventListener("click", (e) => {
      if (e.target === lightbox || (e.target as HTMLElement).classList.contains("cam-lightbox-stage")) {
        closeLightbox();
      }
    });

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && activeLightboxCamId) closeLightbox();
    });
  }

  // Wire per-card image load/error handlers and tap-to-zoom
  for (const cam of SNOW_STAKE_CAMS) {
    const frame = region.querySelector<HTMLElement>(`.cam-frame[data-cam-id="${cam.id}"]`);
    const img = frame?.querySelector<HTMLImageElement>(".cam-img");
    if (!frame || !img) continue;

    img.addEventListener("load", () => {
      // YouTube returns a 120×90 grey placeholder when a live thumbnail ID is dead.
      if (cam.isSteamboatYouTube && img.naturalWidth <= 120 && img.naturalHeight <= 90) {
        img.dispatchEvent(new Event("error"));
        return;
      }
      frame.classList.remove("cam-frame--errored");
      frame.classList.add("cam-frame--loaded");
      if (activeLightboxCamId === cam.id) {
        const lbImg = document.getElementById("cam-lightbox-img") as HTMLImageElement | null;
        if (lbImg) lbImg.src = img.src;
      }
    });

    img.addEventListener("error", async () => {
      const nextIdx = (attemptIndex.get(cam.id) ?? 0) + 1;
      if (nextIdx < cam.snapshotUrls.length) {
        attemptIndex.set(cam.id, nextIdx);
        loadCamCard(cam.id, Date.now(), false);
        return;
      }

      // If Steamboat's stream ID rotated, force one fresh lookup before erroring
      if (cam.isSteamboatYouTube && !steamboatForcedRetryUsed) {
        steamboatForcedRetryUsed = true;
        const changed = await syncSteamboatCam(true);
        if (changed) {
          loadCamCard(cam.id, Date.now(), true);
          return;
        }
      }

      frame.classList.remove("cam-frame--loaded");
      frame.classList.add("cam-frame--errored");
    });

    frame.addEventListener("click", (e) => {
      const target = e.target as HTMLElement;
      if (target.closest("button") || target.closest("a")) return;
      if (!frame.classList.contains("cam-frame--loaded")) return;
      openLightbox(cam.id);
    });

    frame.addEventListener("keydown", (e) => {
      if ((e.key === "Enter" || e.key === " ") && frame.classList.contains("cam-frame--loaded")) {
        e.preventDefault();
        openLightbox(cam.id);
      }
    });
  }

  // Per-card Retry buttons
  region.querySelectorAll<HTMLButtonElement>(".cam-retry-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const camId = btn.dataset.retryCam;
      if (!camId) return;
      if (camId === "steamboat") {
        steamboatForcedRetryUsed = false;
        await syncSteamboatCam(true);
      }
      loadCamCard(camId, Date.now(), true);
    });
  });

  // Global Refresh button — forces fresh snow totals too
  document.getElementById("cams-refresh-btn")?.addEventListener("click", () => {
    refreshCams(true);
  });
}

// ---------------------------------------------------------------------------
// refreshCams — reloads all 6 snow stake snapshots and 24-hour snow totals.
// ---------------------------------------------------------------------------
export function refreshCams(force = false): void {
  const ts = Date.now();
  lastRefreshedAt = ts;
  hasLoadedOnce = true;
  steamboatForcedRetryUsed = false;

  setUpdatedLabel(ts);

  for (const cam of SNOW_STAKE_CAMS) {
    loadCamCard(cam.id, ts, true);
  }

  // Populate 24-hour snowfall pills in parallel (silent fallback if any source fails)
  fetchSnowReports(force);

  // Check Steamboat's live stream ID once in the background; if it changed,
  // swap in the new live thumbnail seamlessly.
  if (!steamboatResolved) {
    syncSteamboatCam(false).then((changed) => {
      if (changed) loadCamCard("steamboat", Date.now(), true);
    });
  }
}

// ---------------------------------------------------------------------------
// activateCams — called whenever the user switches to the "Cams" tab.
// Loads all cameras on first visit, and auto-refreshes if > 5 min old.
// ---------------------------------------------------------------------------
export function activateCams(): void {
  initCamsSection();
  const isStale = Date.now() - lastRefreshedAt > AUTO_REFRESH_STALE_MS;
  if (!hasLoadedOnce || isStale) {
    refreshCams();
  }
}
