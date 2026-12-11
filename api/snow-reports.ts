// ---------------------------------------------------------------------------
// /api/snow-reports — Fetches 24-hour snowfall totals (inches) for the six
// Colorado resorts shown on the V1 Snow Stake Cameras tab.
//
// Sources (all run in parallel with full failure isolation):
//   - Copper Mountain: official public JSON API (api.coppercolorado.com)
//   - Steamboat & Arapahoe Basin: Alterra MtnPowder JSON feed (mtnpowder.com),
//     with per-resort fallbacks (mtnpowder ?resortId=6 / arapahoebasin.com HTML)
//   - Keystone, Breckenridge, Vail: OnTheSnow structured snow-report payload
//     (Vail Resorts' own pages block cloud-server IPs via WAF/Akamai)
//
// Caching: 30-minute Vercel CDN cache (`s-maxage=1800`), bypassed on `?force=1`.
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
  source: string;
}

const FETCH_HEADERS = {
  "User-Agent": "weather-dashboard/1.0",
  Accept: "application/json,text/html,*/*",
};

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

// ---------------------------------------------------------------------------
// Copper Mountain — official public JSON API
// ---------------------------------------------------------------------------
async function fetchCopperSnow(): Promise<ResortSnowReport> {
  const res = await fetch("https://api.coppercolorado.com/api/v1/dor/drupal/snow-reports", {
    headers: FETCH_HEADERS,
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) throw new Error(`Copper HTTP ${res.status}`);

  const list = (await res.json()) as Array<{
    amount?: number | string;
    computed?: { "24_hour"?: number | string };
  }>;
  const latest = list?.[0];
  const inches = parseWholeInches(latest?.computed?.["24_hour"] ?? latest?.amount);
  return { snow24hIn: inches, source: "copper-api" };
}

// ---------------------------------------------------------------------------
// Steamboat & Arapahoe Basin — Alterra MtnPowder JSON feed + fallbacks
// ---------------------------------------------------------------------------
interface MtnPowderResort {
  Name?: string;
  SnowReport?: {
    MidMountainArea?: { Last24HoursIn?: string | number };
    BaseArea?: { Last24HoursIn?: string | number };
    SummitArea?: { Last24HoursIn?: string | number };
  };
}

function extractMtnPowderInches(resort: MtnPowderResort | undefined): number | null {
  const sr = resort?.SnowReport;
  if (!sr) return null;
  return (
    parseWholeInches(sr.MidMountainArea?.Last24HoursIn) ??
    parseWholeInches(sr.BaseArea?.Last24HoursIn) ??
    parseWholeInches(sr.SummitArea?.Last24HoursIn)
  );
}

async function fetchAlterraSnow(): Promise<{
  steamboat: ResortSnowReport;
  abasin: ResortSnowReport;
}> {
  let steamboatIn: number | null = null;
  let abasinIn: number | null = null;
  let steamboatSrc = "mtnpowder";
  let abasinSrc = "mtnpowder";

  try {
    const res = await fetch("https://mtnpowder.com/feed/", {
      headers: FETCH_HEADERS,
      signal: AbortSignal.timeout(10_000),
    });
    if (res.ok) {
      const json = (await res.json()) as { Resorts?: MtnPowderResort[] };
      const resorts = json.Resorts ?? [];
      steamboatIn = extractMtnPowderInches(resorts.find((r) => r.Name === "Steamboat"));
      abasinIn = extractMtnPowderInches(resorts.find((r) => r.Name === "Arapahoe Basin"));
    }
  } catch {
    /* fall through to per-resort fallbacks below */
  }

  // Fallback for Steamboat: single-resort MtnPowder endpoint
  if (steamboatIn === null) {
    try {
      const res = await fetch("https://mtnpowder.com/feed?resortId=6", {
        headers: FETCH_HEADERS,
        signal: AbortSignal.timeout(8_000),
      });
      if (res.ok) {
        const resort = (await res.json()) as MtnPowderResort;
        steamboatIn = extractMtnPowderInches(resort);
        steamboatSrc = "mtnpowder-id";
      }
    } catch {
      /* non-fatal */
    }
  }

  // Fallback for A-Basin: direct HTML header chip on arapahoebasin.com/snow-report/
  if (abasinIn === null) {
    try {
      const res = await fetch("https://www.arapahoebasin.com/snow-report/", {
        headers: FETCH_HEADERS,
        signal: AbortSignal.timeout(8_000),
      });
      if (res.ok) {
        const html = await res.text();
        const m = html.match(/<b>(\d+(?:\.\d+)?)(?:&quot;|")<\/b>\s*<span>\s*24h snow\s*<\/span>/i);
        if (m) {
          abasinIn = parseWholeInches(m[1]);
          abasinSrc = "abasin-html";
        }
      }
    } catch {
      /* non-fatal */
    }
  }

  return {
    steamboat: { snow24hIn: steamboatIn, source: steamboatSrc },
    abasin: { snow24hIn: abasinIn, source: abasinSrc },
  };
}

// ---------------------------------------------------------------------------
// Keystone, Breckenridge, Vail — OnTheSnow structured snow-report block
// ---------------------------------------------------------------------------
async function fetchOnTheSnow(slug: string): Promise<ResortSnowReport> {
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
  if (!match) return { snow24hIn: null, source: "onthesnow" };

  const raw = match[1].trim();
  if (raw === "null") return { snow24hIn: null, source: "onthesnow" };

  const cm = Number(raw);
  if (!Number.isFinite(cm) || cm < 0) return { snow24hIn: null, source: "onthesnow" };
  return { snow24hIn: Math.round(cm / 2.54), source: "onthesnow" };
}

export default async function handler(req: Req, res: Res): Promise<void> {
  if (req.method && req.method !== "GET") {
    res.status(405).json({ error: "Method not allowed" });
    return;
  }

  const rawForce = req.query?.force;
  const force = rawForce === "1" || rawForce === "true";

  const [copperRes, alterraRes, keystoneRes, breckRes, vailRes] = await Promise.allSettled([
    fetchCopperSnow(),
    fetchAlterraSnow(),
    fetchOnTheSnow("keystone"),
    fetchOnTheSnow("breckenridge"),
    fetchOnTheSnow("vail"),
  ]);

  const empty = (source: string): ResortSnowReport => ({ snow24hIn: null, source });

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
    force ? "no-store" : "public, s-maxage=1800, stale-while-revalidate=600",
  );
  res.status(200).json({
    reports,
    fetchedAt: new Date().toISOString(),
  });
}
