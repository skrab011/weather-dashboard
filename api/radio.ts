// ---------------------------------------------------------------------------
// GET /api/radio — text-to-speech "radio announcer" reading of the cached brief.
//
// Reads the cached brief JSON from Vercel Blob (never accepts text from the
// client — this endpoint is public, and accepting arbitrary text would turn
// it into a free TTS service on the owner's Gemini API bill). A time-of-day
// greeting is prepended to the spoken text, and the WAV audio returned by
// Gemini 3.8 Flash TTS is cached in Blob keyed to a SHA-256 hash of the model
// ID + voice ID + full spoken text, so audio never goes out of sync with the
// brief, the greeting, the model, or the configured voice.
//
// Voice selection:
//   Reads `GEMINI_TTS_VOICE` from environment variables if set (accepts either
//   a custom Google AI Studio Voice Design ID like `voice_...` or any prebuilt
//   Gemini 3.8 TTS voice name), falling back to `DEFAULT_TTS_VOICE` ("Charon").
//
// All logic lives in this single file to avoid inter-api imports which
// Vercel's bundler does not handle reliably.
// ---------------------------------------------------------------------------

import { createHash } from "node:crypto";
import { GoogleGenAI } from "@google/genai";

type Req = { method?: string; query?: Record<string, string | string[]> };
type Res = { status: (c: number) => Res; json: (b: unknown) => void; setHeader: (n: string, v: string) => void };

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------
const TTS_MODEL         = "gemini-3.8-flash-tts";
const DEFAULT_TTS_VOICE = "Charon";
const PREBUILT_STYLE    = "warm, friendly, personable morning radio weather announcer with relaxed conversational pacing";
// Cost guard — briefs run ~450–800 chars, so this should never bite unless
// something upstream breaks.
const TTS_INPUT_CAP     = 1500;
const BRIEF_BLOB        = "consensus-brief.json";

function activeVoiceId(): string {
  return process.env.GEMINI_TTS_VOICE?.trim() || DEFAULT_TTS_VOICE;
}

// ---------------------------------------------------------------------------
// US bounding box — blocks non-US coordinates on the lat/lon path.
// ---------------------------------------------------------------------------
const US_LAT_MIN = 24.0, US_LAT_MAX = 49.5;
const US_LON_MIN = -125.0, US_LON_MAX = -66.0;

function isInUSBbox(lat: number, lon: number): boolean {
  return lat >= US_LAT_MIN && lat <= US_LAT_MAX && lon >= US_LON_MIN && lon <= US_LON_MAX;
}

function briefBlobName(lat: number, lon: number): string {
  return `brief-${lat.toFixed(2)}_${lon.toFixed(2)}.json`;
}

function radioPrefix(hasCoords: boolean, lat: number, lon: number): string {
  return hasCoords ? `radio-${lat.toFixed(2)}_${lon.toFixed(2)}-` : "radio-home-";
}

// ---------------------------------------------------------------------------
// Time-of-day greeting, prepended to the spoken text (Colorado time).
// ---------------------------------------------------------------------------
function timeGreeting(): string {
  const hourStr = new Intl.DateTimeFormat("en-US", { timeZone: "America/Denver", hour: "numeric", hour12: false }).format(new Date());
  const hour = parseInt(hourStr, 10);
  if (hour >= 4 && hour < 12) return "Good morning";
  if (hour >= 12 && hour < 17) return "Good afternoon";
  return "Good evening";
}

// ---------------------------------------------------------------------------
// Blob helpers
// ---------------------------------------------------------------------------
interface BriefResult { text: string; generatedAt: string }

async function readCachedBrief(blobName: string): Promise<BriefResult | null> {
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
    const j = await r.json() as BriefResult;
    return j.text ? j : null;
  } catch { return null; }
}

// ---------------------------------------------------------------------------
// Gemini 3.8 Flash TTS — unary call returns complete WAV (audio/wav) bytes
// ---------------------------------------------------------------------------
async function generateSpeech(text: string, voiceId: string): Promise<Buffer> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error("GEMINI_API_KEY is not set");

  // Gemini 3.8 TTS requires the v1beta endpoint surface.
  const ai = new GoogleGenAI({ apiKey, httpOptions: { apiVersion: "v1beta" } });

  // Custom Voice Design personas (`voice_...`) already carry their baseline
  // delivery and pacing, so leave style empty; prebuilt voices get radio-host
  // styling via speech_metadata.
  const isCustomVoice = voiceId.startsWith("voice_") || voiceId.startsWith("voicekey_");

  const interaction = await ai.interactions.create({
    model: TTS_MODEL,
    input: [
      {
        type: "user_input",
        content: [
          {
            type: "text",
            text: text.slice(0, TTS_INPUT_CAP),
            ...(isCustomVoice
              ? {}
              : {
                  annotations: [
                    {
                      type: "speech_metadata",
                      style: PREBUILT_STYLE,
                    },
                  ],
                }),
          },
        ],
      },
    ],
    response_format: { type: "audio" },
    generation_config: {
      speech_config: [{ voice: voiceId }],
    },
    store: false,
  });

  const audioData = interaction.output_audio?.data;
  if (!audioData) {
    throw new Error(`Gemini TTS returned no audio (status: ${interaction.status})`);
  }
  return Buffer.from(audioData, "base64");
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------
export default async function handler(req: Req, res: Res): Promise<void> {
  res.setHeader("Cache-Control", "no-store");

  const latParam = req.query?.lat ? parseFloat(String(req.query.lat)) : null;
  const lonParam = req.query?.lon ? parseFloat(String(req.query.lon)) : null;
  const hasCoords = latParam !== null && lonParam !== null && !isNaN(latParam) && !isNaN(lonParam);

  if (hasCoords && !isInUSBbox(latParam!, lonParam!)) {
    res.status(400).json({ error: "Coordinates must be valid numbers within the US bounding box" });
    return;
  }

  const briefBlob = hasCoords ? briefBlobName(latParam!, lonParam!) : BRIEF_BLOB;
  const prefix    = radioPrefix(hasCoords, latParam ?? 0, lonParam ?? 0);

  try {
    const token = process.env.BLOB_READ_WRITE_TOKEN;
    if (!token) throw new Error("BLOB_READ_WRITE_TOKEN is not set");

    const brief = await readCachedBrief(briefBlob);
    if (!brief) {
      res.status(200).json({ audioUrl: null, generatedAt: null, error: "No cached brief to read — load the brief card first" });
      return;
    }

    const voiceId = activeVoiceId();
    const speech  = `${timeGreeting()}! ${brief.text}`;
    // Fold model ID + voice ID + spoken text into the hash so provider/model
    // migrations and GEMINI_TTS_VOICE changes regenerate automatically.
    const hash = createHash("sha256").update(`${TTS_MODEL}|${voiceId}|${speech}`).digest("hex").slice(0, 16);
    const audioName = `${prefix}${hash}.wav`;

    const { list, put, del } = await import("@vercel/blob");

    const { blobs } = await list({ prefix, token });
    const existing = blobs.find(b => b.pathname === audioName);
    if (existing) {
      res.status(200).json({ audioUrl: existing.url, generatedAt: existing.uploadedAt, error: null });
      return;
    }

    const wav = await generateSpeech(speech, voiceId);
    const saved = await put(audioName, wav, {
      access: "public",
      addRandomSuffix: false,
      allowOverwrite: true,
      contentType: "audio/wav",
      token,
    });

    // Prune stale audio files (including any old ElevenLabs .mp3 clips).
    const stale = blobs.filter(b => b.pathname !== audioName).map(b => b.url);
    if (stale.length > 0) await del(stale, { token }).catch(() => { /* non-fatal */ });

    res.status(200).json({ audioUrl: saved.url, generatedAt: new Date().toISOString(), error: null });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(200).json({ audioUrl: null, generatedAt: null, error: msg });
  }
}
