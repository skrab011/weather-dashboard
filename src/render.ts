// ---------------------------------------------------------------------------
// Personal page (V1) render layer — a thin wrapper over the shared card engine.
//
// This file owns the two page-specific concerns that don't belong in the shared
// renderers: the static shell (header, the fixed two-location tab bar, the
// hourly/7-day toggle) and the renderAll orchestrator that reads V1's state and
// feeds each shared card the data it needs. The pure card renderers themselves
// live in src/shared/cards.ts and are shared with the V2 page.
//
// Entry points:
//   renderShell()  — called once at boot; paints the static UI skeleton
//   renderAll()    — called by the store on every state change; updates cards
// ---------------------------------------------------------------------------

import { LOCATIONS } from "./locations";
import { state, setActiveLocation, setActiveView, setActiveChartVar, setActiveHourlyVar, setActiveTomerView, updateBrief } from "./store";
import { fetchBrief } from "./shared/brief";
import { fetchRadio } from "./shared/radio";
import { initCamsSection, activateCams } from "./cams";
import {
  skeletonCard,
  renderAlerts,
  renderConditions,
  renderAirQuality,
  renderHourly,
  renderForecast,
  renderChart,
  renderBrief,
  renderCAIC,
  renderTomer,
} from "./shared/cards";

// V1-only top-level mode: either viewing a weather location tab or the Cams tab.
// Kept local to V1 so src/shared/ and the V2 (/shared) page remain untouched.
let activeMode: "weather" | "cams" = "weather";

// ---------------------------------------------------------------------------
// renderShell — called once. Writes the static HTML skeleton into #app and
// attaches event listeners for the location/cams tabs and hourly/7-day toggle.
// The tab bar layout is a personal-page concern and lives here, not in the
// shared renderers.
// ---------------------------------------------------------------------------
export function renderShell(): void {
  const app = document.querySelector<HTMLDivElement>("#app")!;
  app.setAttribute("data-mode", activeMode);

  app.innerHTML = `
    <div class="sticky-nav">
      <header class="app-header">
        <span class="app-title">Weather</span>
        <nav class="tab-bar" role="tablist" aria-label="Location and cameras">
          ${LOCATIONS.map((loc, i) => `
            <button
              class="tab${i === 0 ? " tab--active" : ""}"
              role="tab"
              aria-selected="${i === 0}"
              data-loc-index="${i}"
            >${loc.label}</button>
          `).join("")}
          <button
            class="tab"
            role="tab"
            aria-selected="false"
            data-tab="cams"
          >Cams</button>
        </nav>
      </header>

      <div class="view-toggle" role="group" aria-label="Forecast view">
        <button class="toggle-btn toggle-btn--active" data-view="hourly">Hourly</button>
        <button class="toggle-btn" data-view="7day">7-Day</button>
      </div>
    </div>

    <main class="content" data-view="hourly">
      <div id="alerts-region"></div>

      <div class="desktop-top-row">
        <div id="top-left-col">
          <div id="conditions-region">${skeletonCard()}</div>
          <div id="air-quality-region">${skeletonCard()}</div>
        </div>
        <div id="chart-region">${skeletonCard()}</div>
        <div id="brief-region">${skeletonCard()}</div>
      </div>

      <div class="desktop-bottom-row">
        <div id="forecast-col">
          <div id="hourly-region" class="view-hourly">${skeletonCard()}</div>
          <div id="forecast-region" class="view-7day">${skeletonCard()}</div>
        </div>
        <div id="caic-region">${skeletonCard()}</div>
        <div id="tomer-region">${skeletonCard()}</div>
      </div>
    </main>

    <section id="cams-region" class="cams-section" aria-label="Snow Stake Cameras"></section>
  `;

  // Mount static Cams skeleton & lightbox once (no images fetched until tab click)
  initCamsSection();

  // Tab clicks → switch between Home/Frisco weather locations and Cams
  app.querySelectorAll<HTMLButtonElement>(".tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (btn.dataset.tab === "cams") {
        activeMode = "cams";
        renderAll();
        activateCams();
        return;
      }
      activeMode = "weather";
      const idx = parseInt(btn.dataset.locIndex ?? "0", 10) as 0 | 1;
      setActiveLocation(idx);
    });
  });

  // Toggle clicks → switch between hourly and 7-day view
  app.querySelectorAll<HTMLButtonElement>(".toggle-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      setActiveView(btn.dataset.view as "hourly" | "7day");
    });
  });
}

// ---------------------------------------------------------------------------
// renderAll — called by the store subscriber after every state mutation.
// Wires V1's state into the shared card renderers.
// ---------------------------------------------------------------------------
export function renderAll(): void {
  const loc = LOCATIONS[state.activeLocation];
  const weather = state.weather[loc.id];

  // Sync V1 page mode (weather vs. cams)
  const app = document.querySelector<HTMLDivElement>("#app");
  if (app) app.setAttribute("data-mode", activeMode);

  // Sync tab active styling
  document.querySelectorAll<HTMLButtonElement>(".tab").forEach((btn) => {
    const active = btn.dataset.tab === "cams"
      ? activeMode === "cams"
      : activeMode === "weather" && parseInt(btn.dataset.locIndex ?? "-1", 10) === state.activeLocation;
    btn.classList.toggle("tab--active", active);
    btn.setAttribute("aria-selected", String(active));
  });

  // Sync toggle styling and the data-view attribute that drives CSS visibility
  const main = document.querySelector<HTMLElement>(".content");
  if (main) main.setAttribute("data-view", state.activeView);

  document.querySelectorAll<HTMLButtonElement>(".toggle-btn").forEach((btn) => {
    btn.classList.toggle("toggle-btn--active", btn.dataset.view === state.activeView);
  });

  // PurpleAir temperature is shown for the home location only (V1 rule).
  const showPaTemp = loc.id === "home";

  renderAlerts(weather.alerts);
  renderConditions(weather.hourly, weather.gridpoint, weather.sunTimes, weather.airQuality, showPaTemp, weather.currentWind);
  renderAirQuality(weather.airQuality);
  renderHourly(weather.hourly, weather.gridpoint, state.activeHourlyVar, setActiveHourlyVar);
  renderForecast(weather.forecast);
  const nwsElevFt = weather.gridpoint.data?.elevationM != null
    ? Math.round(weather.gridpoint.data.elevationM * 3.28084)
    : null;
  renderChart(weather.hourly, state.caic.pointForecast, nwsElevFt, weather.openMeteo, state.activeChartVar, setActiveChartVar);

  // The brief's manual-refresh button refetches and pushes the result into state.
  // Capture the current brief result so the refresh uses the same value the
  // original render-time closure did.
  const brief = state.brief;
  renderBrief(
    brief,
    async () => {
      const updated = await fetchBrief(brief, true);
      updateBrief(updated);
    },
    "Consensus Brief",
    // Radio button (V1 only) — resolves to the TTS MP3 URL or throws so the
    // button can show its "Unavailable" state.
    async () => {
      const radio = await fetchRadio();
      if (radio.error || !radio.audioUrl) throw new Error(radio.error ?? "No audio returned");
      return radio.audioUrl;
    },
  );

  renderCAIC(state.caic.summary);
  renderTomer(state.tomer, state.activeTomerView, setActiveTomerView);
}
