// ---------------------------------------------------------------------------
// GET /api/brief — generates and caches the AI consensus brief via Gemini.
//
// Normal page loads: serves the cached blob while it is younger than
//                    BRIEF_MAX_AGE_MS; past that age the load regenerates
//                    and re-caches (stale cache still serves as the fallback
//                    if generation fails, so the card never goes blank).
// Manual refresh:    ?refresh=true triggers a fresh generation and re-caches.
//
// Models (all behind GEMINI_API_KEY):
//   • Brief writer:      gemini-4-hydrogen (thinking_level: "low")
//   • Tomer video digest: gemini-3.8-flash (shared `tomer-latest.json` Blob
//                         cache with /api/tomer; Colorado locations only, and
//                         only included when the video is ≤ 36 hours old).
//
// All generation logic lives in this single file to avoid inter-api imports
// which Vercel's bundler does not handle reliably.
// ---------------------------------------------------------------------------

import { GoogleGenAI } from "@google/genai";

type Req = { method?: string; query?: Record<string, string | string[]> };
type Res = { status: (c: number) => Res; json: (b: unknown) => void; setHeader: (n: string, v: string) => void };

// ---------------------------------------------------------------------------
// Inline types
// ---------------------------------------------------------------------------
interface NWSPeriod { startTime: string; temperature: number; shortForecast: string; windSpeed: string; windDirection: string; name: string; probabilityOfPrecipitation?: { value: number | null } }
interface NWSAlert  { event: string; headline: string; expires?: string }

interface CachedTomerData {
  videoId:     string;
  title:       string;
  description: string;
  publishedAt: string;
  cardSummary: string | null;
  briefDigest: string | null;
  digestModel: string | null;
  checkedAt:   string;
}

interface InflightLock {
  videoId:   string;
  startedAt: number;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------
const BRIEF_MODEL            = "gemini-4-hydrogen";
const TOMER_VIDEO_MODEL      = "gemini-3.8-flash";
const NWS_BASE               = "https://api.weather.gov";
const CAIC_API_BASE          = "https://api.avalanche.state.co.us";
const LOOPER_BASE            = "https://looper.avalanche.state.co.us";
const YT_BASE                = "https://www.googleapis.com/youtube/v3";
const TOMER_TITLE_FILTER     = "mountain weather update";
// V1 personal-page defaults — unchanged
const BRIEF_LAT              =  39.619625;
const BRIEF_LON              = -106.090422;
const NWS_UA                 = "weather-dashboard/1.0 (jskraba0601@gmail.com)";
const CAIC_HEADERS           = { "User-Agent": "Mozilla/5.0 (compatible; weather-dashboard/1.0)", "Referer": "https://avalanche.state.co.us/", "Origin": "https://avalanche.state.co.us" };
const BLOB_NAME              = "consensus-brief.json";
const TOMER_BLOB_NAME        = "tomer-latest.json";
const TOMER_LOCK_BLOB        = "tomer-inflight.json";
const YT_CHECK_MAX_AGE       = 60 * 60_000;      // 1 hour YouTube check interval
const TOMER_MAX_VIDEO_AGE_MS = 36 * 3_600_000;   // skip videos older than 36h in today's brief
const LOCK_TTL_MS            = 95_000;

// How old a cached brief may get before a normal page load regenerates it.
const BRIEF_MAX_AGE_MS = 30 * 60_000; // 30 minutes

export type RadioShift = "morning" | "afternoon" | "evening" | "late_night";

function mountainClock(now = new Date()): { hour: number; minute: number; second: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Denver",
    hourCycle: "h23",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(now);
  const get = (t: string) => parseInt(parts.find((p) => p.type === t)?.value ?? "0", 10);
  return { hour: get("hour") % 24, minute: get("minute"), second: get("second") };
}

// V1 personal-page 4-host Mountain Time schedule:
//   Morning    (05:00–11:59) → Drew
//   Afternoon  (12:00–16:59) → Hannah
//   Evening    (17:00–21:59) → Justin
//   Late Night (22:00–04:59) → A Playa Named Gus
function currentShift(now = new Date()): RadioShift {
  const { hour } = mountainClock(now);
  if (hour >= 5 && hour < 12) return "morning";
  if (hour >= 12 && hour < 17) return "afternoon";
  if (hour >= 17 && hour < 22) return "evening";
  return "late_night";
}

function secondsUntilNextShift(now = new Date()): number {
  const { hour, minute, second } = mountainClock(now);
  const nextHour = hour < 5 ? 5 : hour < 12 ? 12 : hour < 17 ? 17 : hour < 22 ? 22 : 29;
  return Math.max(1, (nextHour - hour) * 3600 - minute * 60 - second);
}

function isFresh(cached: BriefResult, expectedShift: RadioShift | null): boolean {
  if (Date.now() - Date.parse(cached.generatedAt) >= BRIEF_MAX_AGE_MS) return false;
  if (expectedShift !== null && cached.shift !== expectedShift) return false;
  return true;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// US bounding box — blocks non-US coordinates on the lat/lon path.
// ---------------------------------------------------------------------------
const US_LAT_MIN = 24.0, US_LAT_MAX = 49.5;
const US_LON_MIN = -125.0, US_LON_MAX = -66.0;

function isInUSBbox(lat: number, lon: number): boolean {
  return lat >= US_LAT_MIN && lat <= US_LAT_MAX && lon >= US_LON_MIN && lon <= US_LON_MAX;
}

// Per-location blob key — round to 2 decimal places (~1 km) to maximise cache hits.
function locationBlobName(lat: number, lon: number): string {
  return `brief-${lat.toFixed(2)}_${lon.toFixed(2)}.json`;
}

// ---------------------------------------------------------------------------
// Blob helpers — gracefully skip if BLOB_READ_WRITE_TOKEN is not set
// ---------------------------------------------------------------------------
export interface BriefResult { text: string; generatedAt: string; shift?: RadioShift }

async function readBlobJson<T>(blobName: string): Promise<T | null> {
  try {
    const token = process.env.BLOB_READ_WRITE_TOKEN;
    if (!token) return null;
    const { list } = await import("@vercel/blob");
    const prefix = blobName.replace(/\.json$/, "");
    const { blobs } = await list({ prefix, token });
    const match = blobs.find((b) => b.pathname === blobName) ?? blobs[0];
    if (!match) return null;
    // Cache-bust: blob URLs are edge-cached, and fixed pathnames are overwritten.
    const r = await fetch(`${match.url}?ts=${Date.now()}`);
    if (!r.ok) return null;
    return (await r.json()) as T;
  } catch {
    return null;
  }
}

async function writeBlobJson(blobName: string, data: unknown): Promise<void> {
  try {
    const token = process.env.BLOB_READ_WRITE_TOKEN;
    if (!token) return;
    const { put } = await import("@vercel/blob");
    await put(blobName, JSON.stringify(data), {
      access: "public",
      addRandomSuffix: false,
      allowOverwrite: true,
      cacheControlMaxAge: 60,
      contentType: "application/json",
      token,
    });
  } catch (err) {
    console.error(`brief writeBlobJson(${blobName}) failed:`, err instanceof Error ? err.message : err);
  }
}

async function deleteBlob(blobName: string): Promise<void> {
  try {
    const token = process.env.BLOB_READ_WRITE_TOKEN;
    if (!token) return;
    const { list, del } = await import("@vercel/blob");
    const prefix = blobName.replace(/\.json$/, "");
    const { blobs } = await list({ prefix, token });
    const urls = blobs.filter((b) => b.pathname === blobName).map((b) => b.url);
    if (urls.length > 0) await del(urls, { token });
  } catch {
    /* non-fatal */
  }
}

async function readCached(blobName: string): Promise<BriefResult | null> {
  return readBlobJson<BriefResult>(blobName);
}

async function writeCached(blobName: string, result: BriefResult): Promise<void> {
  await writeBlobJson(blobName, result);
}

// ---------------------------------------------------------------------------
// NWS Area Forecast Discussion (AFD) — the forecaster-written regional
// narrative published nationwide, free and keyless.
// ---------------------------------------------------------------------------
async function fetchAFD(office: string): Promise<string> {
  if (!office) return "Unavailable";
  try {
    const lr = await fetch(`${NWS_BASE}/products/types/AFD/locations/${office}`, { headers: { "User-Agent": NWS_UA }, signal: AbortSignal.timeout(8_000) });
    if (!lr.ok) return "Unavailable";
    const lj = await lr.json() as { "@graph"?: Array<{ "@id"?: string; id?: string }> };
    const latest = lj["@graph"]?.[0];
    const productUrl = latest?.["@id"] ?? (latest?.id ? `${NWS_BASE}/products/${latest.id}` : null);
    if (!productUrl) return "Unavailable";

    const pr = await fetch(productUrl, { headers: { "User-Agent": NWS_UA }, signal: AbortSignal.timeout(8_000) });
    if (!pr.ok) return "Unavailable";
    const pj = await pr.json() as { productText?: string };
    const text = (pj.productText ?? "").replace(/\r/g, "").replace(/\n{3,}/g, "\n\n").trim();
    if (!text) return "Unavailable";
    return text.length > 1800 ? text.slice(0, 1800) + "…" : text;
  } catch {
    return "Unavailable";
  }
}

// ---------------------------------------------------------------------------
// NWS data fetch
// ---------------------------------------------------------------------------
async function fetchNWS(lat: number, lon: number): Promise<{ alerts: string; hourly: string; sevenDay: string; afd: string }> {
  const pr = await fetch(`${NWS_BASE}/points/${lat},${lon}`, { headers: { "User-Agent": NWS_UA }, signal: AbortSignal.timeout(8_000) });
  if (!pr.ok) throw new Error(`NWS /points ${pr.status}`);
  const pj = await pr.json() as { properties: { forecastHourly: string; forecast: string; county: string; gridId: string } };
  const { forecastHourly, forecast, county, gridId } = pj.properties;
  const countyId = county.split("/").pop() ?? "";

  const [hr, fr, ar, afd] = await Promise.all([
    fetch(forecastHourly, { headers: { "User-Agent": NWS_UA }, signal: AbortSignal.timeout(8_000) }),
    fetch(forecast,       { headers: { "User-Agent": NWS_UA }, signal: AbortSignal.timeout(8_000) }),
    fetch(`${NWS_BASE}/alerts/active?zone=${countyId}`, { headers: { "User-Agent": NWS_UA }, signal: AbortSignal.timeout(8_000) }),
    fetchAFD(gridId),
  ]);

  const cutoff = Date.now() + 48 * 3_600_000;
  let hourly = "Unavailable";
  if (hr.ok) {
    const hj = await hr.json() as { properties: { periods: NWSPeriod[] } };
    hourly = hj.properties.periods
      .filter(p => new Date(p.startTime).getTime() < cutoff)
      .map(p => {
        const t = new Date(p.startTime).toLocaleString("en-US", { weekday: "short", hour: "numeric", timeZone: "America/Denver" });
        const precip = p.probabilityOfPrecipitation?.value;
        return `${t}: ${p.temperature}°F, ${p.shortForecast}${precip ? `, ${precip}% precip` : ""}`;
      }).join("\n");
  }

  let sevenDay = "Unavailable";
  if (fr.ok) {
    const fj = await fr.json() as { properties: { periods: NWSPeriod[] } };
    sevenDay = fj.properties.periods.slice(0, 14)
      .map(p => `${p.name}: ${p.temperature}°F, ${p.shortForecast}, wind ${p.windSpeed} ${p.windDirection}`)
      .join("\n");
  }

  let alerts = "None";
  if (ar.ok) {
    const aj = await ar.json() as { features: Array<{ properties: NWSAlert }> };
    const active = aj.features.map(f => f.properties).filter(a => !a.expires || new Date(a.expires) > new Date());
    if (active.length > 0) alerts = active.map(a => `${a.event}: ${a.headline}`).join("\n");
  }

  return { alerts, hourly, sevenDay, afd };
}

// ---------------------------------------------------------------------------
// CAIC data fetch
// ---------------------------------------------------------------------------
function looperOffsetMs(): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Denver",
    timeZoneName: "shortOffset",
  }).formatToParts(new Date());
  const tz = parts.find(p => p.type === "timeZoneName")?.value ?? "";
  const m = tz.match(/GMT-(\d+)/);
  return m ? parseInt(m[1], 10) * 3_600_000 : 7 * 3_600_000; // fallback: MST
}

function extractArray(text: string, from: number): string | null {
  const start = text.indexOf("[", from);
  if (start === -1) return null;
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    if (text[i] === "[") depth++;
    else if (text[i] === "]") { depth--; if (depth === 0) return text.slice(start, i + 1); }
  }
  return null;
}

async function fetchCAIC(lat: number, lon: number): Promise<{ summary: string; pointForecast: string }> {
  const timestamp = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const offsetMs = looperOffsetMs();
  const today = new Date(Date.now() - offsetMs).toISOString().slice(0, 10);
  const [sr, lr] = await Promise.all([
    fetch(`${CAIC_API_BASE}/api/v2/zone_weather_forecasts/statewide/${encodeURIComponent(timestamp)}`, { headers: CAIC_HEADERS, signal: AbortSignal.timeout(8_000) }),
    fetch(`${LOOPER_BASE}/iptfcst/ptfcst.php?idate=${today}&res=4&lat=${lat}&lon=${lon}`, { headers: CAIC_HEADERS, signal: AbortSignal.timeout(8_000) }),
  ]);

  let summary = "Unavailable";
  if (sr.ok) {
    const sj = await sr.json() as Record<string, unknown>;
    const plain = String(sj.body ?? "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    summary = plain.slice(0, 800) + (plain.length > 800 ? "…" : "");
  }

  let pointForecast = "Unavailable";
  if (lr.ok) {
    const html = await lr.text();
    const nameIdx = html.indexOf("name: 'Temp'");
    if (nameIdx !== -1) {
      const dataIdx = html.indexOf("data:", nameIdx);
      const arr = dataIdx !== -1 ? extractArray(html, dataIdx) : null;
      if (arr) {
        try {
          const rows = JSON.parse(arr) as [number, number | null][];
          const cutoff = Date.now() + 48 * 3_600_000;
          pointForecast = rows
            .filter(([ms]) => ms < cutoff)
            .map(([ms, tmpF]) => {
              const t = new Date(ms + offsetMs).toLocaleString("en-US", { weekday: "short", hour: "numeric", timeZone: "America/Denver" });
              return `${t}: ${tmpF !== null ? Math.round(tmpF) + "°F" : "?"}`;
            }).join("\n");
        } catch { /* leave as Unavailable */ }
      }
    }
  }

  return { summary, pointForecast };
}

// ---------------------------------------------------------------------------
// Open-Meteo data fetch (one model) — server side, for multi-model comparison
// ---------------------------------------------------------------------------
async function fetchOpenMeteoModel(lat: number, lon: number, model: string): Promise<string> {
  try {
    const params = new URLSearchParams({
      latitude: String(lat),
      longitude: String(lon),
      hourly: "temperature_2m",
      temperature_unit: "fahrenheit",
      timeformat: "unixtime",
      forecast_days: "3",
      models: model,
    });
    const r = await fetch(`https://api.open-meteo.com/v1/forecast?${params.toString()}`, { signal: AbortSignal.timeout(8_000) });
    if (!r.ok) return "Unavailable";
    const j = await r.json() as { hourly?: { time?: number[]; temperature_2m?: (number | null)[] } };
    const times = j.hourly?.time;
    const temps = j.hourly?.temperature_2m;
    if (!Array.isArray(times) || !Array.isArray(temps)) return "Unavailable";

    const cutoff = Date.now() + 48 * 3_600_000;
    const lines = times
      .map((unixSec, i) => ({ ms: unixSec * 1000, tmp: temps[i] }))
      .filter(({ ms }) => ms < cutoff)
      .map(({ ms, tmp }) => {
        const t = new Date(ms).toLocaleString("en-US", { weekday: "short", hour: "numeric", timeZone: "America/Denver" });
        return `${t}: ${tmp !== null && tmp !== undefined ? Math.round(tmp) + "°F" : "?"}`;
      });
    return lines.length > 0 ? lines.join("\n") : "Unavailable";
  } catch {
    return "Unavailable";
  }
}

// ---------------------------------------------------------------------------
// Chris Tomer video digest — shares `tomer-latest.json` in Vercel Blob with
// /api/tomer so each daily YouTube video is analyzed at most once. Self-
// contained and non-throwing: any failure returns "Unavailable". Videos older
// than 36 hours are omitted so stale forecasts never bleed into today's brief.
// ---------------------------------------------------------------------------
const TOMER_DIGEST_SCHEMA = {
  type: "object",
  properties: {
    cardSummary: {
      type: "string",
      description:
        "Clean, readable multi-paragraph plain-text summary (2 to 4 short paragraphs separated by blank lines; no markdown headers, bullet symbols, or asterisks) for the Mountain Weather Update card.",
    },
    briefDigest: {
      type: "string",
      description:
        "Fact-dense meteorological notes (150 to 250 words) capturing Colorado Central & Northern Mountains / Summit County / I-70 / Berthoud Pass snow totals (spoken and on-screen maps), storm timing windows, temperature trends, and broader Western jet-stream pattern.",
    },
  },
  required: ["cardSummary", "briefDigest"],
};

function formatTomerForPrompt(title: string, publishedAt: string, digestOrDesc: string): string {
  const ageMs = Date.now() - Date.parse(publishedAt);
  if (isNaN(ageMs) || ageMs > TOMER_MAX_VIDEO_AGE_MS) {
    return "No new video within the last 36 hours — omit Chris Tomer from today's brief.";
  }
  const postedMT = new Date(publishedAt).toLocaleString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone: "America/Denver",
  });
  return `Video: "${title}" (posted ${postedMT} Mountain Time)\n${digestOrDesc}`;
}

async function digestTomerVideo(
  geminiKey: string,
  videoId: string,
  title: string,
  description: string,
  publishedAt: string,
): Promise<{ cardSummary: string; briefDigest: string }> {
  const ai = new GoogleGenAI({ apiKey: geminiKey });
  const youtubeUrl = `https://www.youtube.com/watch?v=${videoId}`;
  const prompt = `You are analyzing Meteorologist Chris Tomer's daily YouTube forecast video ("${title}", published ${publishedAt}).
His posted video description is:
${description}

Watch and listen to the full video — paying close attention to BOTH his spoken commentary AND his on-screen graphics (snow-accumulation maps, storm-track/jet-stream charts, and high-elevation temperature charts such as Berthoud Pass / Winter Park).

Produce a JSON object with two fields:
1. "cardSummary": A clear, well-written plain-text summary (2 to 4 short paragraphs separated by blank lines; NO markdown headings, bullet symbols, or asterisks) for a Colorado mountain weather dashboard card. Lead with what Chris Tomer forecasts specifically for Colorado's Central and Northern Mountains (Summit County, the I-70 corridor, Breckenridge, Keystone, Copper, Arapahoe Basin, Loveland, Vail, and Berthoud Pass / Winter Park) — including storm timing windows, snow accumulation ranges from his maps or commentary, and temperature/wind trends. Then briefly note his broader 7–10 day Western storm-track pattern or any secondary waves he is watching. (If an off-season video barely covers Colorado, state that plainly and summarize his main Rockies/Western pattern takeaway.)
2. "briefDigest": Compact, fact-dense meteorological notes (150 to 250 words) for a radio weather announcer covering Colorado. List concrete dates/timing windows, Colorado Central Mountains / Summit County / Northern Mountains snow-total ranges from his maps, elevation temperature trends, and where Tomer expresses high confidence or uncertainty.`;

  const parseDigest = (raw: string) => {
    const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
    const p = JSON.parse(cleaned) as { cardSummary?: unknown; briefDigest?: unknown };
    if (typeof p.cardSummary === "string" && p.cardSummary.trim() &&
        typeof p.briefDigest === "string" && p.briefDigest.trim()) {
      return { cardSummary: p.cardSummary.trim(), briefDigest: p.briefDigest.trim() };
    }
    return null;
  };

  try {
    let interaction = await ai.interactions.create({
      model: TOMER_VIDEO_MODEL,
      input: [
        { type: "video", uri: youtubeUrl, processing: "agentic" },
        { type: "text", text: prompt },
      ],
      response_format: { type: "text", mime_type: "application/json", schema: TOMER_DIGEST_SCHEMA },
      generation_config: { thinking_level: "low", max_output_tokens: 3000 },
      background: true,
    });

    const deadline = Date.now() + 85_000;
    while (
      (interaction.status === "in_progress" || interaction.status === "queued") &&
      Date.now() < deadline
    ) {
      await sleep(3_000);
      interaction = await ai.interactions.get(interaction.id);
    }
    if (interaction.status === "completed" && interaction.output_text) {
      const parsed = parseDigest(interaction.output_text);
      if (parsed) return parsed;
    }
  } catch {
    /* fall through to static pass */
  }

  const fallback = await ai.interactions.create({
    model: TOMER_VIDEO_MODEL,
    input: [
      { type: "video", uri: youtubeUrl },
      { type: "text", text: prompt },
    ],
    response_format: { type: "text", mime_type: "application/json", schema: TOMER_DIGEST_SCHEMA },
    generation_config: { thinking_level: "low", max_output_tokens: 3000 },
    store: false,
  });

  const parsed = fallback.output_text ? parseDigest(fallback.output_text) : null;
  if (!parsed) throw new Error("Empty or malformed Gemini video digest");
  return parsed;
}

async function fetchTomerForBrief(geminiKey: string): Promise<string> {
  try {
    const cached = await readBlobJson<CachedTomerData>(TOMER_BLOB_NAME);
    const checkedRecently =
      cached && Date.now() - Date.parse(cached.checkedAt) < YT_CHECK_MAX_AGE;

    // 1. Fresh cache hit in Blob — instant 0-cost reuse.
    if (cached && checkedRecently && cached.briefDigest) {
      return formatTomerForPrompt(cached.title, cached.publishedAt, cached.briefDigest);
    }

    // 2. If /api/tomer is currently digesting a new video right now, wait for it.
    const lock = await readBlobJson<InflightLock>(TOMER_LOCK_BLOB);
    if (lock && Date.now() - lock.startedAt < LOCK_TTL_MS) {
      const waitDeadline = Date.now() + 75_000;
      while (Date.now() < waitDeadline) {
        await sleep(3_000);
        const peer = await readBlobJson<CachedTomerData>(TOMER_BLOB_NAME);
        if (peer && peer.videoId === lock.videoId && peer.briefDigest) {
          return formatTomerForPrompt(peer.title, peer.publishedAt, peer.briefDigest);
        }
      }
    }

    // 3. Otherwise check YouTube (if YOUTUBE_API_KEY is available).
    const ytKey = process.env.YOUTUBE_API_KEY;
    if (!ytKey) {
      return cached?.briefDigest
        ? formatTomerForPrompt(cached.title, cached.publishedAt, cached.briefDigest)
        : "Unavailable";
    }

    const chRes = await fetch(`${YT_BASE}/channels?part=id&forHandle=thechristomer&key=${ytKey}`, { signal: AbortSignal.timeout(8_000) });
    if (!chRes.ok) throw new Error(`YouTube channels ${chRes.status}`);
    const chJson = (await chRes.json()) as { items?: Array<{ id: string }> };
    const channelId = chJson.items?.[0]?.id;
    if (!channelId) throw new Error("Channel not found");

    const sParams = new URLSearchParams({
      part: "snippet",
      channelId,
      q: "Mountain Weather Update",
      type: "video",
      order: "date",
      maxResults: "10",
      key: ytKey,
    });
    const sRes = await fetch(`${YT_BASE}/search?${sParams}`, { signal: AbortSignal.timeout(8_000) });
    if (!sRes.ok) throw new Error(`YouTube search ${sRes.status}`);
    const sJson = (await sRes.json()) as {
      items?: Array<{ id: { videoId: string }; snippet: { title: string; publishedAt: string } }>;
    };
    const match = (sJson.items ?? []).find((i) => i.snippet.title.toLowerCase().includes(TOMER_TITLE_FILTER));
    if (!match) return "Unavailable";

    const { videoId } = match.id;
    const { title, publishedAt } = match.snippet;

    // Same video ID already digested in Blob → refresh checkedAt and reuse ($0 Gemini cost).
    if (cached && cached.videoId === videoId && cached.briefDigest) {
      await writeBlobJson(TOMER_BLOB_NAME, { ...cached, checkedAt: new Date().toISOString() });
      return formatTomerForPrompt(title, publishedAt, cached.briefDigest);
    }

    const vRes = await fetch(`${YT_BASE}/videos?${new URLSearchParams({ part: "snippet", id: videoId, key: ytKey })}`, { signal: AbortSignal.timeout(8_000) });
    const vJson = vRes.ok ? ((await vRes.json()) as { items?: Array<{ snippet: { description: string } }> }) : null;
    const description = vJson?.items?.[0]?.snippet?.description ?? "";

    // Skip running a 20-min Gemini video pass if the video is already > 36h old
    // and only /api/brief requested it (/api/tomer will populate the card when visited).
    if (Date.now() - Date.parse(publishedAt) > TOMER_MAX_VIDEO_AGE_MS) {
      return "No new video within the last 36 hours — omit Chris Tomer from today's brief.";
    }

    // Re-check lock right before starting Gemini in case /api/tomer acquired it during our YT lookup.
    const secondLock = await readBlobJson<InflightLock>(TOMER_LOCK_BLOB);
    if (secondLock && secondLock.videoId === videoId && Date.now() - secondLock.startedAt < LOCK_TTL_MS) {
      const waitDeadline = Date.now() + 75_000;
      while (Date.now() < waitDeadline) {
        await sleep(3_000);
        const peer = await readBlobJson<CachedTomerData>(TOMER_BLOB_NAME);
        if (peer && peer.videoId === videoId && peer.briefDigest) {
          return formatTomerForPrompt(peer.title, peer.publishedAt, peer.briefDigest);
        }
      }
    }

    await writeBlobJson(TOMER_LOCK_BLOB, { videoId, startedAt: Date.now() } satisfies InflightLock);
    try {
      const digest = await digestTomerVideo(geminiKey, videoId, title, description, publishedAt);
      await writeBlobJson(TOMER_BLOB_NAME, {
        videoId,
        title,
        description,
        publishedAt,
        cardSummary: digest.cardSummary,
        briefDigest: digest.briefDigest,
        digestModel: TOMER_VIDEO_MODEL,
        checkedAt: new Date().toISOString(),
      } satisfies CachedTomerData);
      return formatTomerForPrompt(title, publishedAt, digest.briefDigest);
    } catch {
      return description
        ? formatTomerForPrompt(title, publishedAt, description)
        : "Unavailable";
    } finally {
      await deleteBlob(TOMER_LOCK_BLOB);
    }
  } catch {
    return "Unavailable";
  }
}

// ---------------------------------------------------------------------------
// V1 personal-page host personas (by Mountain Time shift).
// /shared passes shift = null and keeps the neutral announcer prompt untouched.
// ---------------------------------------------------------------------------
function shiftPersonaHeader(shift: RadioShift, lat: number, lon: number): string {
  const coords = `Summit County, Colorado (Silverthorne and Frisco, coordinates ${lat.toFixed(2)}, ${lon.toFixed(2)})`;
  switch (shift) {
    case "morning":
      return `You are Drew, the morning-drive local radio weather host (5 AM to noon shift) for ${coords}. You're in your early forties with an easygoing, neighborly Colorado warmth and a subtle, playful smile in your voice — the trusted regular people listen to as they start their morning. Your summary appears on a forecast card and is read aloud on the air immediately after your spoken sign-on ("Rise and shine, it's Drew — hope the coffee's kicking in."), so write it to be heard, not read like a dry report.

Give a 5–7 sentence spoken forecast in flowing, natural prose in Drew's voice. Open seamlessly into how the morning feels stepping out the door and how today shapes up — without adding a greeting, mentioning coffee again, or introducing yourself by name — then walk the listener through what to expect with relaxed, upbeat morning-drive rhythm and practical mountain framing (layers to grab, ridge winds, pass or slope conditions, and incoming weather).`;

    case "afternoon":
      return `You are Hannah, the afternoon local radio weather host (noon to 5 PM shift) for ${coords}. You have a breezy, warm, outdoorsy midday presence — like a trail-and-slope-savvy local neighbor checking in mid-afternoon with relaxed, conversational charm. Your summary appears on a forecast card and is read aloud on the air immediately after your spoken sign-on ("Good afternoon, Hannah here."), so write it to be heard, not read like a dry report.

Give a 5–7 sentence spoken forecast in flowing, natural prose in Hannah's voice. Open seamlessly into how midday and afternoon conditions are playing out right now — without adding a greeting or introducing yourself by name — paying natural attention to afternoon sun or clouds, ridge and valley winds, how the evening transition looks, and what's lining up over the next few days.`;

    case "evening":
      return `You are Justin, the evening broadcast meteorologist (5 PM to 10 PM shift) covering ${coords}. You bring the classic, trusted authority of a longtime local TV evening chief meteorologist paired with earnest, neighborly heartland warmth — steady, reassuring six-o'clock weather-desk polish, genuine enthusiasm when winter storm systems or cold fronts line up, and an occasional good-natured, grounded aside (like reminding folks to bundle up or hunker down when temperatures plunge). Your summary appears on a forecast card and is read aloud on the air immediately after your spoken sign-on ("Good evening, I'm Justin."), so write it to be heard, not read like a dry report.

Give a 5–7 sentence spoken forecast in flowing, natural prose in Justin's voice. Open seamlessly into tonight's setup and overnight lows — without adding a greeting or introducing yourself by name — then walk through the timing and reasoning behind the pattern over the next several days with crisp, approachable evening-weatherman clarity.`;

    case "late_night":
      return `You are "A Playa Named Gus," the ultra-smooth late-night radio host (10 PM to 5 AM after-dark shift on "The Smooth Storm") covering ${coords}. You channel a silky, velvety nineties quiet-storm slow-jams FM radio DJ — unhurried, melodic pacing, playful theatrical suaveness, and effortless after-dark charm. You may lightly weave in a tasteful touch of smooth late-night DJ flair (such as inviting night owls to "sit back and chillax" or dropping a subtle "you know that's right" at most once when a forecast comes together nicely — keep it natural rather than stuffing catchphrases into every line). Your summary appears on a forecast card and is read aloud on the air immediately after your spoken sign-on ("Ohhhh yeah... welcome to the Smooth Storm. I'm your host, A Playa Named Gus."), so write it to be heard, not read like a dry report.

Give a 5–7 sentence spoken forecast in flowing, natural prose in Gus's smooth after-dark voice. Open seamlessly into the quiet late-night mountain atmosphere and overnight temperatures — without adding a greeting, repeating "Smooth Storm," or re-introducing yourself by name — then glide smoothly through tomorrow and the upcoming pattern, keeping every meteorological detail, storm window, and model comparison completely accurate while delivering it like a cool midnight ride.`;
  }
}

// ---------------------------------------------------------------------------
// Generate brief via Gemini 4 Hydrogen
// ---------------------------------------------------------------------------
async function generateBrief(
  lat: number,
  lon: number,
  inColorado: boolean,
  shift: RadioShift | null,
): Promise<BriefResult> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error("GEMINI_API_KEY is not set");

  const nwsPromise = fetchNWS(lat, lon).catch(() => ({ alerts: "Unavailable", hourly: "Unavailable", sevenDay: "Unavailable", afd: "Unavailable" }));
  // Strictly Colorado-gated: neither CAIC nor Chris Tomer is ever fetched or
  // injected into the prompt for non-Colorado locations on /shared.
  const caicPromise = inColorado
    ? fetchCAIC(lat, lon).catch(() => ({ summary: "Unavailable", pointForecast: "Unavailable" }))
    : Promise.resolve(null);
  const tomerPromise = inColorado
    ? fetchTomerForBrief(apiKey)
    : Promise.resolve(null);
  const ecmwfPromise = fetchOpenMeteoModel(lat, lon, "ecmwf_ifs025");
  const gfsPromise   = fetchOpenMeteoModel(lat, lon, "gfs_seamless");

  const [nws, caic, tomer, ecmwf, gfs] = await Promise.all([
    nwsPromise,
    caicPromise,
    tomerPromise,
    ecmwfPromise,
    gfsPromise,
  ]);

  const coHeader = shift
    ? shiftPersonaHeader(shift, lat, lon)
    : `You are a warm, personable radio weather announcer for a Colorado location (coordinates ${lat.toFixed(2)}, ${lon.toFixed(2)}). Your summary is read aloud on the air, so write it to be heard, not read on a page.

Give a 5–7 sentence spoken forecast in flowing, natural prose with a friendly on-air personality. Open with an easy conversational lead-in, then walk the listener through what to expect.`;

  // co=true  → NWS + CAIC + Chris Tomer consensus brief (Colorado locations)
  // co=false → NWS-only forecast brief (non-Colorado locations — Tomer excluded)
  const prompt = caic
    ? `${coHeader} Focus on where the forecasts (NWS, CAIC, Meteorologist Chris Tomer's video analysis when recent and relevant to this location's terrain, and the ECMWF and GFS models) agree, and call out any meaningful disagreement — for example if a model runs notably warmer or colder, or times a storm differently. Phrase raw data model differences naturally ("the models are split on…", "there's still some question about…") rather than reciting feed acronyms like a table, though you may naturally credit Chris Tomer by name on occasion when sharing a specific storm-timing insight, snow outlook, or pattern call from his video analysis so the listener knows where that perspective comes from. Use the NWS forecaster discussion for reasoning and timing, translating any technical terms (e.g. "shortwave trough", "h5 ridging", "CAA") into plain language, and translate numbers into practical terms ("breezy this afternoon", "highs in the twenties").

Write for the ear: smooth spoken transitions between ideas and an easy conversational rhythm that fits your on-air persona. Do not use symbols, abbreviations, bullet points, parentheticals, or markdown — spell things out the way you'd say them aloud (for example, write "degrees" or omit it naturally rather than using °F, and spell out "Interstate seventy" if mentioned). Do not add a greeting such as "good morning" or "good evening" and do not introduce yourself by name (a spoken sign-on is added automatically before your text). Flowing prose only.

NWS ACTIVE ALERTS:
${nws.alerts}

NWS HOURLY FORECAST (next 48h):
${nws.hourly}

NWS 7-DAY FORECAST:
${nws.sevenDay}

NWS FORECASTER DISCUSSION (Area Forecast Discussion):
${nws.afd}

CAIC WEATHER SUMMARY:
${caic.summary}

CAIC POINT FORECAST (next 48h):
${caic.pointForecast}

CHRIS TOMER MOUNTAIN WEATHER UPDATE (VIDEO ANALYSIS):
${tomer ?? "Unavailable"}

ECMWF (EUROPEAN MODEL) HOURLY TEMPERATURE (next 48h):
${ecmwf}

GFS (AMERICAN MODEL) HOURLY TEMPERATURE (next 48h):
${gfs}`
    : `You are a warm, personable radio weather announcer. Your summary is read aloud on the air, so write it to be heard, not read on a page.

Give a 5–7 sentence spoken forecast in flowing, natural prose with a friendly on-air personality. Open with an easy conversational lead-in, then walk the listener through what to expect. Compare the NWS forecast with the ECMWF and GFS models — note where they agree and call out any notable differences (one running warmer or colder, or timing a change differently) — but phrase it the way an announcer would ("the models are split on…", "there's still some question about…"), never by reciting source names like a table. Use the NWS forecaster discussion for reasoning and timing, but translate any technical terms (e.g. "shortwave trough", "h5 ridging", "CAA") into plain language. Translate numbers into practical terms ("breezy this afternoon", "staying in the sixties").

Write for the ear: smooth spoken transitions between ideas, an easy conversational rhythm, and a little friendly warmth. Do not use symbols, abbreviations, bullet points, parentheticals, or markdown — spell things out the way you'd say them aloud. Do not add a greeting such as "good morning" (one is added automatically before your text). Flowing prose only.

NWS ACTIVE ALERTS:
${nws.alerts}

NWS HOURLY FORECAST (next 48h):
${nws.hourly}

NWS 7-DAY FORECAST:
${nws.sevenDay}

NWS FORECASTER DISCUSSION (Area Forecast Discussion):
${nws.afd}

ECMWF (EUROPEAN MODEL) HOURLY TEMPERATURE (next 48h):
${ecmwf}

GFS (AMERICAN MODEL) HOURLY TEMPERATURE (next 48h):
${gfs}`;

  const ai = new GoogleGenAI({ apiKey });
  const interaction = await ai.interactions.create({
    model: BRIEF_MODEL,
    input: prompt,
    generation_config: {
      thinking_level: "low",
      max_output_tokens: 2048,
    },
    store: false,
  });

  const text = interaction.output_text?.trim() ?? "";
  if (!text) throw new Error(`Empty response from Gemini (${interaction.status})`);

  return { text, generatedAt: new Date().toISOString(), ...(shift ? { shift } : {}) };
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------
export default async function handler(req: Req, res: Res): Promise<void> {
  const wantsRefresh = req.query?.["refresh"] === "true";

  // Parse location params — no params = V1 personal-page path (home coords, consensus-brief.json)
  const latParam = req.query?.lat ? parseFloat(String(req.query.lat)) : null;
  const lonParam = req.query?.lon ? parseFloat(String(req.query.lon)) : null;
  const hasCoords = latParam !== null && lonParam !== null && !isNaN(latParam) && !isNaN(lonParam);

  if (wantsRefresh) {
    res.setHeader("Cache-Control", "no-store");
  } else if (hasCoords) {
    res.setHeader("Cache-Control", "public, s-maxage=600, stale-while-revalidate=1800");
  } else {
    // Clamp V1 CDN lifetime so edge-cached responses never cross a host shift
    // boundary (5 AM, 12 PM, 5 PM, 10 PM Mountain Time).
    const secsLeft = secondsUntilNextShift();
    const sMaxAge  = Math.min(600, secsLeft);
    const swr      = secsLeft <= 2400 ? Math.max(0, secsLeft - sMaxAge) : 1800;
    res.setHeader("Cache-Control", `public, s-maxage=${sMaxAge}, stale-while-revalidate=${swr}`);
  }

  if (hasCoords && !isInUSBbox(latParam!, lonParam!)) {
    res.status(400).json({ error: "Coordinates must be valid numbers within the US bounding box" });
    return;
  }

  const lat         = hasCoords ? latParam!  : BRIEF_LAT;
  const lon         = hasCoords ? lonParam!  : BRIEF_LON;
  const inColorado  = hasCoords ? (String(req.query?.co ?? "true") !== "false") : true;
  const blobName    = hasCoords ? locationBlobName(lat, lon) : BLOB_NAME;
  const activeShift = hasCoords ? null : currentShift();

  try {
    if (!wantsRefresh) {
      const cached = await readCached(blobName);
      if (cached && isFresh(cached, activeShift)) { res.status(200).json({ ...cached, error: null }); return; }
    }
    const result = await generateBrief(lat, lon, inColorado, activeShift);
    await writeCached(blobName, result);
    res.status(200).json({ ...result, error: null });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const stale = await readCached(blobName);
    if (stale) { res.status(200).json({ ...stale, error: msg }); return; }
    res.status(200).json({ text: null, generatedAt: null, error: msg });
  }
}
