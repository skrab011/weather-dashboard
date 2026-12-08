// ---------------------------------------------------------------------------
// /api/tomer — Chris Tomer YouTube lookup + Gemini video forecast digest.
//
// Finds Chris Tomer's latest "Mountain Weather Update" video via YouTube Data
// API v3 and (once per new video ID) analyzes the full YouTube video (spoken
// commentary + on-screen snow/temperature maps) with Gemini, caching both the
// YouTube metadata and Gemini's Colorado-focused digest in Vercel Blob
// (`tomer-latest.json`).
//
// Caching layers:
//   1. Vercel CDN (`s-maxage=3600` when summary is present, `120` otherwise).
//   2. Vercel Blob (`tomer-latest.json`):
//      • `checkedAt` < 60 min old → skips the YouTube API check entirely.
//      • Same `videoId` after 60 min → updates `checkedAt` without re-running
//        Gemini ($0 Gemini cost; each daily video is watched only once).
//      • `tomer-inflight.json` coordinates with `/api/brief` so simultaneous
//        cold-morning requests never trigger duplicate Gemini video runs.
//
// Failure isolation: if `GEMINI_API_KEY` is unset or Gemini fails, the endpoint
// still returns HTTP 200 with `title`, `description`, and `summary: null` so
// the Mountain Weather Update card gracefully displays his posted description.
//
// All logic lives in this single file to avoid inter-api imports which
// Vercel's bundler does not handle reliably.
// ---------------------------------------------------------------------------

import { GoogleGenAI } from "@google/genai";

type Req = { method?: string; query?: Record<string, string | string[]> };
type Res = {
  status: (code: number) => Res;
  json: (body: unknown) => void;
  setHeader: (name: string, value: string) => void;
};

const YT_BASE            = "https://www.googleapis.com/youtube/v3";
const TITLE_FILTER       = "mountain weather update";
const TOMER_BLOB_NAME    = "tomer-latest.json";
const TOMER_LOCK_BLOB    = "tomer-inflight.json";
const YT_CHECK_MAX_AGE   = 60 * 60_000; // re-check YouTube at most once per hour
const LOCK_TTL_MS        = 95_000;      // max expected duration of a video digest
const TOMER_VIDEO_MODEL  = "gemini-3.8-flash";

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

const TOMER_DIGEST_SCHEMA = {
  type: "object",
  properties: {
    cardSummary: {
      type: "string",
      description:
        "Clean, readable multi-paragraph plain-text summary (2 to 4 short paragraphs separated by blank lines; no markdown headers, bullet symbols, or asterisks) for the Mountain Weather Update card on a Colorado mountain weather dashboard.",
    },
    briefDigest: {
      type: "string",
      description:
        "Fact-dense meteorological notes (150 to 250 words) capturing Colorado Central & Northern Mountains / Summit County / I-70 / Berthoud Pass snow totals (spoken and on-screen maps), storm timing windows, temperature trends, and broader Western jet-stream pattern for the Consensus Brief writer.",
    },
  },
  required: ["cardSummary", "briefDigest"],
};

// ---------------------------------------------------------------------------
// Vercel Blob helpers — gracefully no-op when BLOB_READ_WRITE_TOKEN is unset
// ---------------------------------------------------------------------------
async function readBlobJson<T>(blobName: string): Promise<T | null> {
  try {
    const token = process.env.BLOB_READ_WRITE_TOKEN;
    if (!token) return null;
    const { list } = await import("@vercel/blob");
    const prefix = blobName.replace(/\.json$/, "");
    const { blobs } = await list({ prefix, token });
    const match = blobs.find((b) => b.pathname === blobName) ?? blobs[0];
    if (!match) return null;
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
    console.error(`tomer writeBlobJson(${blobName}) failed:`, err instanceof Error ? err.message : err);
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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// YouTube Data API v3 lookup
// ---------------------------------------------------------------------------
async function fetchChannelId(apiKey: string): Promise<string> {
  const url = `${YT_BASE}/channels?part=id&forHandle=thechristomer&key=${apiKey}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(8_000) });
  if (!res.ok) throw new Error(`YouTube channels HTTP ${res.status}`);

  const json = (await res.json()) as { items?: Array<{ id: string }> };
  const id = json.items?.[0]?.id;
  if (!id) throw new Error("YouTube channel not found for handle @thechristomer");
  return id;
}

async function fetchLatestVideoMeta(
  apiKey: string,
  channelId: string,
): Promise<{ videoId: string; title: string; publishedAt: string }> {
  const params = new URLSearchParams({
    part: "snippet",
    channelId,
    q: "Mountain Weather Update",
    type: "video",
    order: "date",
    maxResults: "10",
    key: apiKey,
  });
  const res = await fetch(`${YT_BASE}/search?${params}`, {
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) throw new Error(`YouTube search HTTP ${res.status}`);

  const json = (await res.json()) as {
    items?: Array<{
      id: { videoId: string };
      snippet: { title: string; publishedAt: string };
    }>;
  };

  const match = (json.items ?? []).find((item) =>
    item.snippet.title.toLowerCase().includes(TITLE_FILTER),
  );
  if (!match) throw new Error("No recent 'Mountain Weather Update' video found");

  return {
    videoId:     match.id.videoId,
    title:       match.snippet.title,
    publishedAt: match.snippet.publishedAt,
  };
}

async function fetchDescription(apiKey: string, videoId: string): Promise<string> {
  const params = new URLSearchParams({ part: "snippet", id: videoId, key: apiKey });
  const res = await fetch(`${YT_BASE}/videos?${params}`, {
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) throw new Error(`YouTube videos HTTP ${res.status}`);

  const json = (await res.json()) as {
    items?: Array<{ snippet: { description: string } }>;
  };

  const description = json.items?.[0]?.snippet?.description ?? "";
  if (!description) throw new Error("Video description is empty");
  return description;
}

// ---------------------------------------------------------------------------
// Gemini video analysis — watches the YouTube video once per videoId
// ---------------------------------------------------------------------------
function buildTomerPrompt(title: string, publishedAt: string, description: string): string {
  return `You are analyzing Meteorologist Chris Tomer's daily YouTube forecast video ("${title}", published ${publishedAt}).
His posted video description is:
${description}

Watch and listen to the full video — paying close attention to BOTH his spoken commentary AND his on-screen graphics (snow-accumulation maps, storm-track/jet-stream charts, and high-elevation temperature charts such as Berthoud Pass / Winter Park).

Produce a JSON object with two fields:
1. "cardSummary": A clear, well-written plain-text summary (2 to 4 short paragraphs separated by blank lines; NO markdown headings, bullet symbols, or asterisks) for a Colorado mountain weather dashboard card. Lead with what Chris Tomer forecasts specifically for Colorado's Central and Northern Mountains (Summit County, the I-70 corridor, Breckenridge, Keystone, Copper, Arapahoe Basin, Loveland, Vail, and Berthoud Pass / Winter Park) — including storm timing windows, snow accumulation ranges from his maps or commentary, and temperature/wind trends. Then briefly note his broader 7–10 day Western storm-track pattern or any secondary waves he is watching. (If an off-season video barely covers Colorado, state that plainly and summarize his main Rockies/Western pattern takeaway.)
2. "briefDigest": Compact, fact-dense meteorological notes (150 to 250 words) for a radio weather announcer covering Colorado. List concrete dates/timing windows, Colorado Central Mountains / Summit County / Northern Mountains snow-total ranges from his maps, elevation temperature trends, and where Tomer expresses high confidence or uncertainty.`;
}

function parseDigestJson(raw: string): { cardSummary: string; briefDigest: string } | null {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  const parsed = JSON.parse(cleaned) as { cardSummary?: unknown; briefDigest?: unknown };
  if (typeof parsed.cardSummary === "string" && parsed.cardSummary.trim() &&
      typeof parsed.briefDigest === "string" && parsed.briefDigest.trim()) {
    return {
      cardSummary: parsed.cardSummary.trim(),
      briefDigest: parsed.briefDigest.trim(),
    };
  }
  return null;
}

async function digestVideoWithGemini(
  geminiKey: string,
  videoId: string,
  title: string,
  description: string,
  publishedAt: string,
): Promise<{ cardSummary: string; briefDigest: string }> {
  const ai = new GoogleGenAI({ apiKey: geminiKey });
  const youtubeUrl = `https://www.youtube.com/watch?v=${videoId}`;
  const prompt = buildTomerPrompt(title, publishedAt, description);

  // Attempt 1: Agentic video mode with background polling — dynamically scans
  // the 20-min timeline + zooms into map frames (up to 88% fewer video tokens)
  // and avoids 60s HTTP idle socket timeouts.
  try {
    let interaction = await ai.interactions.create({
      model: TOMER_VIDEO_MODEL,
      input: [
        { type: "video", uri: youtubeUrl, processing: "agentic" },
        { type: "text", text: prompt },
      ],
      response_format: {
        type: "text",
        mime_type: "application/json",
        schema: TOMER_DIGEST_SCHEMA,
      },
      generation_config: {
        thinking_level: "low",
        max_output_tokens: 3000,
      },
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
      const parsed = parseDigestJson(interaction.output_text);
      if (parsed) return parsed;
    }
  } catch (err) {
    // Fall through to standard static low-res processing if YouTube preview
    // URIs reject agentic/background parameters.
    console.warn("tomer agentic video pass fell back to static:", err instanceof Error ? err.message : err);
  }

  // Attempt 2: Standard static low-res YouTube URL pass (~100 tokens/sec).
  const fallback = await ai.interactions.create({
    model: TOMER_VIDEO_MODEL,
    input: [
      { type: "video", uri: youtubeUrl },
      { type: "text", text: prompt },
    ],
    response_format: {
      type: "text",
      mime_type: "application/json",
      schema: TOMER_DIGEST_SCHEMA,
    },
    generation_config: {
      thinking_level: "low",
      max_output_tokens: 3000,
    },
    store: false,
  });

  if (!fallback.output_text) {
    throw new Error(`Empty video digest from Gemini (status: ${fallback.status})`);
  }
  const parsed = parseDigestJson(fallback.output_text);
  if (!parsed) throw new Error("Malformed JSON in Gemini video digest");
  return parsed;
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------
export default async function handler(req: Req, res: Res): Promise<void> {
  const ytKey = process.env.YOUTUBE_API_KEY;
  if (!ytKey) {
    res.setHeader("Cache-Control", "no-store");
    res.status(200).json({
      title: null,
      description: null,
      summary: null,
      publishedAt: null,
      error: "YOUTUBE_API_KEY not configured",
      fetchedAt: new Date().toISOString(),
    });
    return;
  }

  const geminiKey    = process.env.GEMINI_API_KEY;
  const wantsRefresh = req.query?.["refresh"] === "true";

  try {
    const cached = await readBlobJson<CachedTomerData>(TOMER_BLOB_NAME);
    const checkedRecently =
      cached && Date.now() - Date.parse(cached.checkedAt) < YT_CHECK_MAX_AGE;
    const hasUsableSummary = !geminiKey || !!cached?.cardSummary;

    // Fast path: checked YouTube within the past hour and already digested.
    if (!wantsRefresh && cached && checkedRecently && hasUsableSummary) {
      res.setHeader(
        "Cache-Control",
        cached.cardSummary
          ? "public, s-maxage=3600, stale-while-revalidate=7200"
          : "public, s-maxage=120, stale-while-revalidate=300",
      );
      res.status(200).json({
        title:       cached.title,
        description: cached.description,
        summary:     cached.cardSummary,
        publishedAt: cached.publishedAt,
        error:       null,
        fetchedAt:   new Date().toISOString(),
      });
      return;
    }

    // Check YouTube for the latest "Mountain Weather Update" video.
    let videoId: string;
    let title: string;
    let publishedAt: string;
    let description: string;

    try {
      const channelId = await fetchChannelId(ytKey);
      const latest    = await fetchLatestVideoMeta(ytKey, channelId);
      videoId         = latest.videoId;
      title           = latest.title;
      publishedAt     = latest.publishedAt;
      description     = await fetchDescription(ytKey, videoId);
    } catch (ytErr) {
      // If YouTube fails transiently, serve our last cached Blob record if any.
      if (cached) {
        res.setHeader("Cache-Control", "public, s-maxage=120, stale-while-revalidate=300");
        res.status(200).json({
          title:       cached.title,
          description: cached.description,
          summary:     cached.cardSummary,
          publishedAt: cached.publishedAt,
          error:       null,
          fetchedAt:   new Date().toISOString(),
        });
        return;
      }
      throw ytErr;
    }

    // Same video ID already digested earlier today → update checkedAt, $0 Gemini cost.
    if (!wantsRefresh && cached && cached.videoId === videoId && cached.cardSummary && cached.briefDigest) {
      const updated: CachedTomerData = {
        ...cached,
        title,
        description,
        publishedAt,
        checkedAt: new Date().toISOString(),
      };
      await writeBlobJson(TOMER_BLOB_NAME, updated);
      res.setHeader("Cache-Control", "public, s-maxage=3600, stale-while-revalidate=7200");
      res.status(200).json({
        title,
        description,
        summary:     cached.cardSummary,
        publishedAt,
        error:       null,
        fetchedAt:   new Date().toISOString(),
      });
      return;
    }

    // New video ID (or missing digest) — run Gemini once if GEMINI_API_KEY is set.
    let cardSummary: string | null = null;
    let briefDigest: string | null = null;
    let digestModel: string | null = null;

    if (geminiKey) {
      const lock = await readBlobJson<InflightLock>(TOMER_LOCK_BLOB);
      if (!wantsRefresh && lock && lock.videoId === videoId && Date.now() - lock.startedAt < LOCK_TTL_MS) {
        // Another instance (e.g. /api/brief) just started digesting this video; wait for it.
        const waitDeadline = Date.now() + 80_000;
        while (Date.now() < waitDeadline) {
          await sleep(3_000);
          const peer = await readBlobJson<CachedTomerData>(TOMER_BLOB_NAME);
          if (peer && peer.videoId === videoId && peer.cardSummary) {
            cardSummary = peer.cardSummary;
            briefDigest = peer.briefDigest;
            digestModel = peer.digestModel;
            break;
          }
        }
      }

      if (!cardSummary) {
        await writeBlobJson(TOMER_LOCK_BLOB, { videoId, startedAt: Date.now() } satisfies InflightLock);
        try {
          const digest = await digestVideoWithGemini(geminiKey, videoId, title, description, publishedAt);
          cardSummary = digest.cardSummary;
          briefDigest = digest.briefDigest;
          digestModel = TOMER_VIDEO_MODEL;
        } catch (gemErr) {
          // Non-fatal: card falls back to description text cleanly.
          console.error("tomer Gemini video digest failed:", gemErr instanceof Error ? gemErr.message : gemErr);
        } finally {
          await deleteBlob(TOMER_LOCK_BLOB);
        }
      }
    }

    const record: CachedTomerData = {
      videoId,
      title,
      description,
      publishedAt,
      cardSummary,
      briefDigest,
      digestModel,
      checkedAt: new Date().toISOString(),
    };
    await writeBlobJson(TOMER_BLOB_NAME, record);

    res.setHeader(
      "Cache-Control",
      cardSummary
        ? "public, s-maxage=3600, stale-while-revalidate=7200"
        : "public, s-maxage=120, stale-while-revalidate=300",
    );
    res.status(200).json({
      title,
      description,
      summary: cardSummary,
      publishedAt,
      error: null,
      fetchedAt: new Date().toISOString(),
    });
  } catch (err) {
    res.setHeader("Cache-Control", "no-store");
    res.status(200).json({
      title: null,
      description: null,
      summary: null,
      publishedAt: null,
      error: err instanceof Error ? err.message : String(err),
      fetchedAt: new Date().toISOString(),
    });
  }
}
