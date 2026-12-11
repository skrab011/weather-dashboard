// ---------------------------------------------------------------------------
// /api/snow-reports — Fetches 24-hour snowfall totals (inches) and resort
// report timestamps for the six Colorado resorts shown on the V1 Cams tab.
//
// Sources (all run in parallel with full failure isolation):
//   - Copper Mountain: official public JSON API (api.coppercolorado.com)
//   - Steamboat & Arapahoe Basin: Alterra MtnPowder JSON feed (mtnpowder.com),
//     using SnowReport.LastUpdate (not the top-level feed tick) with per-resort
//     fallbacks (mtnpowder ?resortId=6 / arapahoebasin.com HTML)
//   - Keystone, Breckenridge, Vail: OnTheSnow structured snow-report payload
//     (Vail Resorts' own pages block cloud-server IPs via WAF/Akamai)
//
// Caching: 15-minute Vercel CDN cache (`s-maxage=900`), bypassed on `?force=1`.
// Self-contained single file — Vercel cannot bundle inter-api imports.
// ---------------------------------------------------------------------------

type Req = { method?: string; query?: Record<string, string | string[]> };
type Res = {
  status: (code: number) => Res;
  json: (body: unknown) => void;
  setHeader: (name: string, value: string) => void;
};

type CamId = "keystone" | "copper" | "breck" | "abasin" | "vail" | "steamboat";

interface ResortSnowReport {
  snow24hIn: number | null;
  reportDate: string | null; // YYYY-MM-DD in America/Denver (Mountain Time)
  updatedAt: string | null;  // ISO-8601 timestamp when available
  isStale: boolean;
  source: string;
}

const FETCH_HEADERS = {
  "User-Agent": "weather-dashboard/1.0",
  Accept: "application/json,text/html,*/*",
};

const MT_DATE_FMT = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Denver",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

function formatMountainDate(d: Date): string | null {
  if (Number.isNaN(d.getTime())) return null;
  return MT_DATE_FMT.format(d); // YYYY-MM-DD
}

function normalizeIsoTimestamp(raw: unknown): { updatedAt: string | null; reportDate: string | null } {
  if (typeof raw !== "string" || !raw.trim()) {
    return { updatedAt: null, reportDate: null };
  }
  // Normalize offsets without colon like "-0700" → "-07:00"
  const normalized = raw.trim().replace(/([+-]\d{2})(\d{2})$/, "$1:$2");
  const d = new Date(normalized);
  const reportDate = formatMountainDate(d);
  if (!reportDate) return { updatedAt: null, reportDate: null };
  return { updatedAt: d.toISOString(), reportDate };
}

function parseWholeInches(val: unknown): number | null {
  if (typeof val === "number" && Number.isFinite(val) && val >= 0) {
    return Math.round(val);
  }
  if (typeof val === "string") {
    const cleaned = val.trim().replace(/["'in\s]+$/i, "");
    if (!cleaned || cleaned === "--") return null;
    const n = Number(cleaned);
    if (Number.isFinite(n) && n >= 0) return Math.round(n);
  }
  return null;
}

function makeReport(
  snow24hIn: number | null,
  reportDate: string | null,
  updatedAt: string | null,
  source: string,
  todayMt: string,
): ResortSnowReport {
  return {
    snow24hIn,
    reportDate,
    updatedAt,
    isStale: Boolean(reportDate && reportDate < todayMt),
    source,
  };
}

// ---------------------------------------------------------------------------
// Copper Mountain — official public JSON API
// ---------------------------------------------------------------------------
async function fetchCopperSnow(todayMt: string): Promise<ResortSnowReport> {
  const res = await fetch("https://api.coppercolorado.com/api/v1/dor/drupal/snow-reports", {
    headers: FETCH_HEADERS,
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) throw new Error(`Copper HTTP ${res.status}`);

  const list = (await res.json()) as Array<{
    amount?: number | string;
    date?: string;
    updated?: number;
    computed?: { "24_hour"?: number | string };
  }>;
  const latest = list?.[0];
  const inches = parseWholeInches(latest?.computed?.["24_hour"] ?? latest?.amount);

  // `date` is Colorado local time ("YYYY-MM-DD HH:MM:SS"); `updated` is epoch seconds.
  const localDateMatch = typeof latest?.date === "string"
    ? latest.date.match(/^(\d{4}-\d{2}-\d{2})/)
    : null;
  let updatedAt: string | null = null;
  let reportDate: string | null = localDateMatch?.[1] ?? null;

  if (typeof latest?.updated === "number" && Number.isFinite(latest.updated)) {
    const d = new Date(latest.updated * 1000);
    if (!Number.isNaN(d.getTime())) {
      updatedAt = d.toISOString();
      if (!reportDate) reportDate = formatMountainDate(d);
    }
  }

  return makeReport(inches, reportDate, updatedAt, "copper-api", todayMt);
}

// ---------------------------------------------------------------------------
// Steamboat & Arapahoe Basin — Alterra MtnPowder JSON feed + fallbacks
// ---------------------------------------------------------------------------
interface MtnPowderResort {
  Name?: string;
  SnowReport?: {
    LastUpdate?: string;
    MidMountainArea?: { Last24HoursIn?: string | number };
    BaseArea?: { Last24HoursIn?: string | number };
    SummitArea?: { Last24HoursIn?: string | number };
  };
}

function extractMtnPowder(
  resort: MtnPowderResort | undefined,
  source: string,
  todayMt: string,
): ResortSnowReport {
  const sr = resort?.SnowReport;
  if (!sr) return makeReport(null, null, null, source, todayMt);
  const inches =
    parseWholeInches(sr.MidMountainArea?.Last24HoursIn) ??
    parseWholeInches(sr.BaseArea?.Last24HoursIn) ??
    parseWholeInches(sr.SummitArea?.Last24HoursIn);
  const { updatedAt, reportDate } = normalizeIsoTimestamp(sr.LastUpdate);
  return makeReport(inches, reportDate, updatedAt, source, todayMt);
}

async function fetchAlterraSnow(todayMt: string): Promise<{
  steamboat: ResortSnowReport;
  abasin: ResortSnowReport;
}> {
  let steamboat = makeReport(null, null, null, "mtnpowder", todayMt);
  let abasin = makeReport(null, null, null, "mtnpowder", todayMt);

  try {
    const res = await fetch("https://mtnpowder.com/feed/", {
      headers: FETCH_HEADERS,
      signal: AbortSignal.timeout(10_000),
    });
    if (res.ok) {
      const json = (await res.json()) as { Resorts?: MtnPowderResort[] };
      const resorts = json.Resorts ?? [];
      steamboat = extractMtnPowder(
        resorts.find((r) => r.Name === "Steamboat"),
        "mtnpowder",
        todayMt,
      );
      abasin = extractMtnPowder(
        resorts.find((r) => r.Name === "Arapahoe Basin"),
        "mtnpowder",
        todayMt,
      );
    }
  } catch {
    /* fall through to per-resort fallbacks below */
  }

  // Fallback for Steamboat: single-resort MtnPowder endpoint
  if (steamboat.snow24hIn === null) {
    try {
      const res = await fetch("https://mtnpowder.com/feed?resortId=6", {
        headers: FETCH_HEADERS,
        signal: AbortSignal.timeout(8_000),
      });
      if (res.ok) {
        const resort = (await res.json()) as MtnPowderResort;
        steamboat = extractMtnPowder(resort, "mtnpowder-id", todayMt);
      }
    } catch {
      /* non-fatal */
    }
  }

  // Fallback for A-Basin: direct HTML header chip on arapahoebasin.com/snow-report/
  if (abasin.snow24hIn === null) {
    try {
      const res = await fetch("https://www.arapahoebasin.com/snow-report/", {
        headers: FETCH_HEADERS,
        signal: AbortSignal.timeout(8_000),
      });
      if (res.ok) {
        const html = await res.text();
        const m = html.match(/<b>(\d+(?:\.\d+)?)(?:&quot;|")<\/b>\s*<span>\s*24h snow\s*<\/span>/i);
        if (m) {
          abasin = makeReport(parseWholeInches(m[1]), null, null, "abasin-html", todayMt);
        }
      }
    } catch {
      /* non-fatal */
    }
  }

  return { steamboat, abasin };
}

// ---------------------------------------------------------------------------
// Keystone, Breckenridge, Vail — OnTheSnow structured snow-report block
// ---------------------------------------------------------------------------
async function fetchOnTheSnow(slug: string, todayMt: string): Promise<ResortSnowReport> {
  const res = await fetch(`https://www.onthesnow.com/colorado/${slug}/skireport`, {
    headers: FETCH_HEADERS,
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) throw new Error(`OnTheSnow ${slug} HTTP ${res.status}`);

  const html = await res.text();

  // First snow metrics object in the Next.js RSC payload always belongs to the
  // page's primary resort (subsequent matches are nearby resorts).
  const match = html.match(
    /\\?"base\\?":[^,]+,\\?"middle\\?":[^,]+,\\?"summit\\?":[^,]+,\\?"last24\\?":([^,}\]]+),\\?"last48\\?":/,
  );

  // First `updatedAt` ISO timestamp belongs to the primary resort's report.
  const updatedMatch = html.match(/\\?"updatedAt\\?":\\?"([^"\\]+)\\?"/);
  const { updatedAt, reportDate } = normalizeIsoTimestamp(updatedMatch?.[1]);

  if (!match) return makeReport(null, reportDate, updatedAt, "onthesnow", todayMt);

  const raw = match[1].trim();
  if (raw === "null") return makeReport(null, reportDate, updatedAt, "onthesnow", todayMt);

  const cm = Number(raw);
  if (!Number.isFinite(cm) || cm < 0) {
    return makeReport(null, reportDate, updatedAt, "onthesnow", todayMt);
  }
  return makeReport(Math.round(cm / 2.54), reportDate, updatedAt, "onthesnow", todayMt);
}

export default async function handler(req: Req, res: Res): Promise<void> {
  if (req.method && req.method !== "GET") {
    res.status(405).json({ error: "Method not allowed" });
    return;
  }

  const rawForce = req.query?.force;
  const force = rawForce === "1" || rawForce === "true";
  const todayMt = formatMountainDate(new Date()) ?? "";

  const [copperRes, alterraRes, keystoneRes, breckRes, vailRes] = await Promise.allSettled([
    fetchCopperSnow(todayMt),
    fetchAlterraSnow(todayMt),
    fetchOnTheSnow("keystone", todayMt),
    fetchOnTheSnow("breckenridge", todayMt),
    fetchOnTheSnow("vail", todayMt),
  ]);

  const empty = (source: string): ResortSnowReport => makeReport(null, null, null, source, todayMt);

  const reports: Record<CamId, ResortSnowReport> = {
    keystone: keystoneRes.status === "fulfilled" ? keystoneRes.value : empty("onthesnow"),
    copper: copperRes.status === "fulfilled" ? copperRes.value : empty("copper-api"),
    breck: breckRes.status === "fulfilled" ? breckRes.value : empty("onthesnow"),
    abasin: alterraRes.status === "fulfilled" ? alterraRes.value.abasin : empty("mtnpowder"),
    vail: vailRes.status === "fulfilled" ? vailRes.value : empty("onthesnow"),
    steamboat: alterraRes.status === "fulfilled" ? alterraRes.value.steamboat : empty("mtnpowder"),
  };

  res.setHeader(
    "Cache-Control",
    force ? "no-store" : "public, s-maxage=900, stale-while-revalidate=300",
  );
  res.status(200).json({
    reports,
    todayMountain: todayMt,
    fetchedAt: new Date().toISOString(),
  });
}
