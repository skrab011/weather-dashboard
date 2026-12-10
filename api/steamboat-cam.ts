// ---------------------------------------------------------------------------
// /api/steamboat-cam — Resolves the active YouTube Live video ID for
// Steamboat's "Mid-Mountain Snow Stake Cam".
//
// Why this exists:
//   Steamboat streams its Mid-Mountain Snow Stake on YouTube Live
//   (@SteamboatResort, channel UCckNylOqeMamgtEpna8Osuw). YouTube live stream
//   video IDs stay stable for weeks/months, but change whenever the resort
//   restarts the broadcast. This endpoint checks whether the cached video ID
//   is still live (1 YouTube quota unit) and only runs a channel live search
//   if the stream restarted, caching the result in Vercel Blob.
//
// Failure isolation:
//   If YOUTUBE_API_KEY is missing, quota is exhausted, or YouTube errors,
//   this endpoint still returns HTTP 200 with the last cached video ID (or the
//   verified fallback ID) so the Steamboat card never breaks.
//
// Self-contained single file — Vercel cannot bundle inter-api imports.
// ---------------------------------------------------------------------------

type Req = { method?: string; query?: Record<string, string | string[]> };
type Res = {
  status: (code: number) => Res;
  json: (body: unknown) => void;
  setHeader: (name: string, value: string) => void;
};

const YT_BASE = "https://www.googleapis.com/youtube/v3";
const STEAMBOAT_CHANNEL_ID = "UCckNylOqeMamgtEpna8Osuw";
const DEFAULT_VIDEO_ID = "lKc9xwndUK4";
const DEFAULT_TITLE = "Mid-Mountain Snow Stake Cam";
const BLOB_NAME = "steamboat-cam.json";
const CHECK_MAX_AGE_MS = 6 * 60 * 60_000; // re-verify at most every 6 hours unless forced

interface CachedCam {
  videoId: string;
  title: string;
  checkedAt: string;
}

async function readBlobJson<T>(blobName: string): Promise<T | null> {
  try {
    const token = process.env.BLOB_READ_WRITE_TOKEN;
    if (!token) return null;
    const { list } = await import("@vercel/blob");
    const prefix = blobName.replace(/\.json$/, "");
    const { blobs } = await list({ prefix, token });
    const match = blobs.find((b) => b.pathname === blobName) ?? blobs[0];
    if (!match) return null;
    const r = await fetch(`${match.url}?ts=${Date.now()}`, {
      signal: AbortSignal.timeout(5_000),
    });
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
    console.error("steamboat-cam writeBlobJson failed:", err instanceof Error ? err.message : err);
  }
}

// 1-unit quota check: is this YouTube video ID currently live?
async function checkVideoLive(
  apiKey: string,
  videoId: string,
): Promise<{ isLive: boolean; title: string | null }> {
  const params = new URLSearchParams({
    part: "snippet,liveStreamingDetails",
    id: videoId,
    key: apiKey,
  });
  const res = await fetch(`${YT_BASE}/videos?${params}`, {
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) throw new Error(`YouTube videos HTTP ${res.status}`);

  const json = (await res.json()) as {
    items?: Array<{
      snippet?: { title?: string; liveBroadcastContent?: string };
      liveStreamingDetails?: { actualStartTime?: string; actualEndTime?: string };
    }>;
  };
  const item = json.items?.[0];
  if (!item) return { isLive: false, title: null };

  const broadcastState = item.snippet?.liveBroadcastContent;
  const details = item.liveStreamingDetails;
  const isLive =
    broadcastState === "live" ||
    Boolean(details?.actualStartTime && !details?.actualEndTime);

  return { isLive, title: item.snippet?.title ?? null };
}

// Fallback search (100 units, only called when the cached live stream ends).
async function findMidMountainLiveStream(
  apiKey: string,
): Promise<{ videoId: string; title: string } | null> {
  const params = new URLSearchParams({
    part: "snippet",
    channelId: STEAMBOAT_CHANNEL_ID,
    eventType: "live",
    type: "video",
    maxResults: "15",
    key: apiKey,
  });
  const res = await fetch(`${YT_BASE}/search?${params}`, {
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) throw new Error(`YouTube search HTTP ${res.status}`);

  const json = (await res.json()) as {
    items?: Array<{
      id?: { videoId?: string };
      snippet?: { title?: string };
    }>;
  };
  const items = json.items ?? [];

  const exact = items.find((it) => {
    const t = (it.snippet?.title ?? "").toLowerCase();
    return t.includes("mid-mountain") && t.includes("snow stake");
  });
  const loose = exact ?? items.find((it) => {
    const t = (it.snippet?.title ?? "").toLowerCase();
    return t.includes("mid") && t.includes("stake");
  });

  if (!loose?.id?.videoId) return null;
  return {
    videoId: loose.id.videoId,
    title: loose.snippet?.title ?? DEFAULT_TITLE,
  };
}

function buildPayload(cam: CachedCam, source: "cache" | "youtube" | "fallback") {
  return {
    videoId: cam.videoId,
    title: cam.title,
    thumbnailUrl: `https://i.ytimg.com/vi/${cam.videoId}/maxresdefault_live.jpg`,
    fallbackThumbnailUrl: `https://i.ytimg.com/vi/${cam.videoId}/hqdefault_live.jpg`,
    watchUrl: `https://www.youtube.com/watch?v=${cam.videoId}`,
    checkedAt: cam.checkedAt,
    source,
  };
}

export default async function handler(req: Req, res: Res): Promise<void> {
  if (req.method && req.method !== "GET") {
    res.status(405).json({ error: "Method not allowed" });
    return;
  }

  const rawForce = req.query?.force;
  const force = rawForce === "1" || rawForce === "true";

  const cached = await readBlobJson<CachedCam>(BLOB_NAME);
  const now = Date.now();
  const cachedAgeMs = cached?.checkedAt
    ? now - new Date(cached.checkedAt).getTime()
    : Infinity;

  if (!force && cached?.videoId && cachedAgeMs < CHECK_MAX_AGE_MS) {
    res.setHeader("Cache-Control", "public, s-maxage=900, stale-while-revalidate=300");
    res.status(200).json(buildPayload(cached, "cache"));
    return;
  }

  const apiKey = process.env.YOUTUBE_API_KEY;
  const currentId = cached?.videoId ?? DEFAULT_VIDEO_ID;
  const currentTitle = cached?.title ?? DEFAULT_TITLE;

  if (!apiKey) {
    res.setHeader("Cache-Control", "public, s-maxage=300");
    res.status(200).json(
      buildPayload(
        { videoId: currentId, title: currentTitle, checkedAt: cached?.checkedAt ?? new Date(now).toISOString() },
        "fallback",
      ),
    );
    return;
  }

  try {
    const liveCheck = await checkVideoLive(apiKey, currentId);
    let resolved: CachedCam;

    if (liveCheck.isLive) {
      resolved = {
        videoId: currentId,
        title: liveCheck.title ?? currentTitle,
        checkedAt: new Date(now).toISOString(),
      };
    } else {
      const found = await findMidMountainLiveStream(apiKey);
      resolved = found
        ? { videoId: found.videoId, title: found.title, checkedAt: new Date(now).toISOString() }
        : { videoId: currentId, title: currentTitle, checkedAt: new Date(now).toISOString() };
    }

    await writeBlobJson(BLOB_NAME, resolved);
    res.setHeader(
      "Cache-Control",
      force ? "no-store" : "public, s-maxage=900, stale-while-revalidate=300",
    );
    res.status(200).json(buildPayload(resolved, "youtube"));
  } catch (err) {
    console.error("steamboat-cam lookup failed:", err instanceof Error ? err.message : err);
    res.setHeader("Cache-Control", "public, s-maxage=120");
    res.status(200).json(
      buildPayload(
        { videoId: currentId, title: currentTitle, checkedAt: cached?.checkedAt ?? new Date(now).toISOString() },
        "fallback",
      ),
    );
  }
}
