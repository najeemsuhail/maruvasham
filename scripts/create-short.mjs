#!/usr/bin/env node
/**
 * Interactive 9:16 YouTube Shorts / Instagram Reels creator for Lifestories.
 *
 * Supports 3 ways to select clips from the episode MP3 + SRT:
 *   1. Batch from a Shorts .docx/.md/.txt script (e.g. 01_Script/shorts.docx)
 *      with [short: 01 - Title] markers or Word Headings — matches each Short's
 *      text against the episode .srt to find exact start -> end timestamps.
 *   2. Pick a chapter from chapters.json
 *   3. Enter custom start -> end timestamps
 *
 * Usage:
 *   node scripts/create-short.mjs
 *   node scripts/create-short.mjs <EpisodeFolder>
 *   node scripts/create-short.mjs <EpisodeFolder> --doc Episodes/<EP>/01_Script/shorts.docx
 *   node scripts/create-short.mjs <EpisodeFolder> --start 01:15 --end 02:05 --name hook
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

function loadEnv(envPath) {
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, "utf8").split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = val;
  }
}
loadEnv(path.join(rootDir, ".env"));

const argv = process.argv.slice(2);
if (argv.includes("-h") || argv.includes("--help")) {
  console.log(
    "Usage: node scripts/create-short.mjs [EpisodeFolder] [--doc <shorts.docx>] [--media-dir <path>] [--start MM:SS] [--end MM:SS] [--name slug] [--prefix short01_] [--yes] [--no-ken-burns]"
  );
  process.exit(0);
}

const cli = {
  epArg: argv[0] && !argv[0].startsWith("-") ? argv[0] : "",
  doc: "",
  mediaDir: "",
  start: "",
  end: "",
  name: "",
  prefix: "",
  yes: false,
  kenBurns: true,
  fps: 30,
  crf: 18,
};

for (let i = cli.epArg ? 1 : 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--doc" && argv[i + 1]) cli.doc = argv[++i];
  else if (a === "--media-dir" && argv[i + 1]) cli.mediaDir = argv[++i];
  else if (a === "--start" && argv[i + 1]) cli.start = argv[++i];
  else if (a === "--end" && argv[i + 1]) cli.end = argv[++i];
  else if (a === "--name" && argv[i + 1]) cli.name = argv[++i];
  else if (a === "--prefix" && argv[i + 1]) cli.prefix = argv[++i];
  else if (a === "--yes" || a === "-y") cli.yes = true;
  else if (a === "--no-ken-burns") cli.kenBurns = false;
  else if (a === "--fps" && argv[i + 1]) cli.fps = Number(argv[++i]) || 30;
  else if (a === "--crf" && argv[i + 1]) cli.crf = Number(argv[++i]) || 18;
}

const rl = createInterface({ input, output });

async function ask(question, defaultVal = "") {
  const suffix = defaultVal ? ` [${defaultVal}]` : "";
  const ans = (await rl.question(`${question}${suffix}: `)).trim();
  return ans || defaultVal;
}

async function askYesNo(question, defaultYes = true) {
  const hint = defaultYes ? "[Y/n]" : "[y/N]";
  const ans = (await rl.question(`${question} ${hint}: `)).trim().toLowerCase();
  if (!ans) return defaultYes;
  return ans.startsWith("y");
}

function listFiles(dir, regex) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => regex.test(f) && !f.startsWith("~$") && !f.startsWith("."))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" }));
}

function getAudioDuration(filePath) {
  const res = spawnSync(
    "ffprobe",
    ["-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", filePath],
    { encoding: "utf8" },
  );
  if (res.status !== 0) throw new Error(`ffprobe failed on ${filePath}: ${res.stderr}`);
  return Number.parseFloat((res.stdout || "").trim());
}

function parseTimeInput(raw) {
  const s = String(raw || "").trim();
  if (!s) return null;
  if (/^\d+(?:\.\d+)?$/.test(s)) return Number(s);
  const parts = s.split(":").map((p) => Number(p));
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return null;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return null;
}

function formatClock(sec) {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
  return `${String(m).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
}

function sanitizeSlug(str, fallback = "clip") {
  const s = String(str || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return s || fallback;
}

// ---------- Pure-Node .docx reader & Shorts script parser ----------
function readZipEntry(zipBuffer, targetName) {
  let eocdOffset = -1;
  for (let i = zipBuffer.length - 22; i >= Math.max(0, zipBuffer.length - 65557); i--) {
    if (zipBuffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) throw new Error("Invalid .docx (ZIP EOCD not found)");

  const cdCount = zipBuffer.readUInt16LE(eocdOffset + 10);
  let cdOffset = zipBuffer.readUInt32LE(eocdOffset + 16);

  for (let i = 0; i < cdCount; i++) {
    if (zipBuffer.readUInt32LE(cdOffset) !== 0x02014b50) break;
    const compression = zipBuffer.readUInt16LE(cdOffset + 10);
    const compSize = zipBuffer.readUInt32LE(cdOffset + 20);
    const nameLen = zipBuffer.readUInt16LE(cdOffset + 28);
    const extraLen = zipBuffer.readUInt16LE(cdOffset + 30);
    const commentLen = zipBuffer.readUInt16LE(cdOffset + 32);
    const localHeaderOffset = zipBuffer.readUInt32LE(cdOffset + 42);
    const name = zipBuffer.subarray(cdOffset + 46, cdOffset + 46 + nameLen).toString("utf8");

    if (name === targetName) {
      const lhNameLen = zipBuffer.readUInt16LE(localHeaderOffset + 26);
      const lhExtraLen = zipBuffer.readUInt16LE(localHeaderOffset + 28);
      const dataStart = localHeaderOffset + 30 + lhNameLen + lhExtraLen;
      const compData = zipBuffer.subarray(dataStart, dataStart + compSize);
      if (compression === 0) return compData;
      if (compression === 8) return zlib.inflateRawSync(compData);
      throw new Error(`Unsupported ZIP compression method: ${compression}`);
    }
    cdOffset += 46 + nameLen + extraLen + commentLen;
  }
  throw new Error(`Entry ${targetName} not found in .docx`);
}

function decodeXmlEntities(str) {
  return str
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)));
}

function extractHeadingStyleIds(zipBuffer) {
  const ids = new Set();
  let stylesBuf = null;
  try {
    stylesBuf = readZipEntry(zipBuffer, "word/styles.xml");
  } catch {
    return ids;
  }
  const stylesXml = stylesBuf.toString("utf8");
  const styleRegex = /<w:style\b[^>]*w:styleId="([^"]+)"[^>]*>([\s\S]*?)<\/w:style>/g;
  let sm;
  while ((sm = styleRegex.exec(stylesXml)) !== null) {
    const styleId = decodeXmlEntities(sm[1]);
    const nameMatch = /<w:name\s+w:val="([^"]+)"/i.exec(sm[2]);
    const styleName = nameMatch ? decodeXmlEntities(nameMatch[1]) : "";
    if (/^heading\s*\d*$/i.test(styleName) || /^heading\s*\d*$/i.test(styleId)) {
      ids.add(styleId);
    }
  }
  return ids;
}

function extractShortBlocks(filePath) {
  if (/\.docx$/i.test(filePath)) {
    const buf = fs.readFileSync(filePath);
    const headingIds = extractHeadingStyleIds(buf);
    const xml = readZipEntry(buf, "word/document.xml").toString("utf8");
    const blocks = [];
    const pRegex = /<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g;
    const tRegex = /<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g;
    let pm;
    while ((pm = pRegex.exec(xml)) !== null) {
      const inner = pm[1];
      const st = /<w:pStyle\s+w:val="([^"]+)"/i.exec(inner);
      const styleVal = st ? decodeXmlEntities(st[1]) : "";
      const isHeading = /^heading\s*\d*$/i.test(styleVal) || headingIds.has(styleVal);

      let text = "";
      let tm;
      while ((tm = tRegex.exec(inner)) !== null) {
        text += decodeXmlEntities(tm[1]);
      }
      text = text.replace(/\s+/g, " ").trim();
      if (text) blocks.push({ text, isHeading });
    }
    return blocks;
  }
  return fs
    .readFileSync(filePath, "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((line) => {
      const mh = /^(#{1,6})\s+(.+?)\s*#*$/.exec(line);
      return mh ? { text: mh[2].trim(), isHeading: true } : { text: line, isHeading: false };
    });
}

const SHORT_MARKER_RE = /^\[\s*short(?:\s*:\s*|\s+)([^\]]+?)\s*\]$/i;
const PAUSE_RE = /\[\s*pause(?::\s*[\d.]+s?)?\s*\]/gi;

function parseShortHeader(rawLabel, fallbackNum) {
  const clean = rawLabel.trim();
  const numTitle = /^(?:short\s*)?(\d+)\s*[-:|–—.]\s*(.+)$/i.exec(clean);
  if (numTitle) {
    return { number: Number(numTitle[1]), title: numTitle[2].trim() };
  }
  const numOnly = /^(?:short\s*)?(\d+)$/i.exec(clean);
  if (numOnly) {
    return { number: Number(numOnly[1]), title: `Short ${numOnly[1].padStart(2, "0")}` };
  }
  return { number: fallbackNum, title: clean || `Short ${String(fallbackNum).padStart(2, "0")}` };
}

function parseShortsDoc(filePath) {
  const blocks = extractShortBlocks(filePath);
  const shorts = [];
  let cur = null;

  const pushCurrent = () => {
    if (cur && cur.lines.length) {
      const text = cur.lines.join(" ").replace(/\s+/g, " ").trim();
      if (text) {
        shorts.push({
          number: cur.number,
          id: `short${String(cur.number).padStart(2, "0")}`,
          title: cur.title,
          slug: sanitizeSlug(cur.title, `short${String(cur.number).padStart(2, "0")}`),
          text,
        });
      }
    }
    cur = null;
  };

  for (const b of blocks) {
    const markerMatch = SHORT_MARKER_RE.exec(b.text);
    if (markerMatch || b.isHeading) {
      pushCurrent();
      const nextNum = shorts.length + 1;
      const raw = markerMatch ? markerMatch[1] : b.text.replace(SHORT_MARKER_RE, "$1");
      const info = parseShortHeader(raw, nextNum);
      cur = { number: info.number, title: info.title, lines: [] };
      continue;
    }

    const cleaned = b.text.replace(PAUSE_RE, " ").replace(/\s+/g, " ").trim();
    if (!cleaned) continue;
    if (!cur) {
      cur = { number: shorts.length + 1, title: `Short ${String(shorts.length + 1).padStart(2, "0")}`, lines: [] };
    }
    cur.lines.push(cleaned);
  }
  pushCurrent();
  return shorts;
}

// ---------- SRT parsing & excerpt matching ----------
function normalizeWords(str) {
  return String(str || "")
    .toLowerCase()
    .replace(/[\p{P}\p{S}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean);
}

function parseSrtTime(str) {
  const m = /(\d+):(\d+):(\d+)[,.](\d+)/.exec(str.trim());
  if (!m) return 0;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4].padEnd(3, "0").slice(0, 3)) / 1000;
}

function parseSrt(content) {
  const blocks = content.replace(/^\uFEFF/, "").trim().split(/\r?\n\s*\r?\n/);
  const cues = [];
  for (const block of blocks) {
    const lines = block.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const timeIdx = lines.findIndex((l) => l.includes("-->"));
    if (timeIdx === -1) continue;
    const [startStr, endStr] = lines[timeIdx].split("-->");
    const start = parseSrtTime(startStr);
    const end = parseSrtTime(endStr);
    const text = lines.slice(timeIdx + 1).join(" ").replace(/\s+/g, " ").trim();
    if (text && end > start) {
      cues.push({ start, end, text, words: normalizeWords(text) });
    }
  }
  return cues;
}

function multisetOverlap(aWords, bWords) {
  if (!aWords.length || !bWords.length) return 0;
  const counts = new Map();
  for (const w of bWords) counts.set(w, (counts.get(w) || 0) + 1);
  let hits = 0;
  for (const w of aWords) {
    const c = counts.get(w) || 0;
    if (c > 0) {
      hits++;
      counts.set(w, c - 1);
    }
  }
  return hits;
}

function matchExcerptToSrt(excerptText, srtCues) {
  const targetWords = normalizeWords(excerptText);
  if (!targetWords.length || !srtCues.length) return null;

  const anchorLen = Math.min(6, targetWords.length);
  const startAnchor = targetWords.slice(0, anchorLen);
  const endAnchor = targetWords.slice(-anchorLen);

  const startCandidates = [];
  for (let i = 0; i < srtCues.length; i++) {
    const win = i + 1 < srtCues.length ? [...srtCues[i].words, ...srtCues[i + 1].words] : srtCues[i].words;
    const hits = multisetOverlap(startAnchor, win);
    if (hits > 0) {
      const firstWordBonus = srtCues[i].words.includes(startAnchor[0]) ? 0.5 : 0;
      startCandidates.push({ idx: i, score: (hits + firstWordBonus) / anchorLen });
    }
  }
  startCandidates.sort((a, b) => b.score - a.score);
  const topStarts = startCandidates.slice(0, 12);
  if (!topStarts.length) return null;

  let best = null;
  for (const sc of topStarts) {
    const sIdx = sc.idx;
    let accumWords = [];
    for (let eIdx = sIdx; eIdx < Math.min(srtCues.length, sIdx + 80); eIdx++) {
      accumWords = accumWords.concat(srtCues[eIdx].words);
      if (accumWords.length > Math.max(targetWords.length * 2.2, 40) && eIdx > sIdx + 2) break;

      const tailWin =
        eIdx > sIdx ? [...srtCues[eIdx - 1].words, ...srtCues[eIdx].words] : srtCues[eIdx].words;
      const endHits = multisetOverlap(endAnchor, tailWin) / anchorLen;
      const totalHits = multisetOverlap(targetWords, accumWords) / targetWords.length;
      const lenRatio = Math.min(accumWords.length, targetWords.length) / Math.max(accumWords.length, targetWords.length);
      const combined = sc.score * 0.25 + endHits * 0.25 + totalHits * 0.35 + lenRatio * 0.15;

      if (!best || combined > best.score) {
        best = {
          startIdx: sIdx,
          endIdx: eIdx,
          score: combined,
          confidence: Math.round(totalHits * 100),
        };
      }
    }
  }

  if (!best) return null;
  return {
    startSec: srtCues[best.startIdx].start,
    endSec: srtCues[best.endIdx].end,
    confidence: best.confidence,
    firstCueText: srtCues[best.startIdx].text,
    lastCueText: srtCues[best.endIdx].text,
  };
}

// ---------- ElevenLabs fallback for unmatched Shorts ----------
function alignmentToSrtCues(alignment) {
  if (!alignment?.characters?.length) return [];
  const { characters, character_start_times_seconds: starts, character_end_times_seconds: ends } = alignment;
  const words = [];
  let wText = "";
  let wStart = null;
  let wEnd = null;
  let endsSentence = false;

  for (let i = 0; i < characters.length; i++) {
    const ch = characters[i];
    if (/\s/.test(ch)) {
      if (wText) {
        words.push({ text: wText, start: wStart, end: wEnd, breakAfter: endsSentence || ch === "\n" });
        wText = "";
        wStart = null;
        wEnd = null;
        endsSentence = false;
      }
    } else {
      if (wStart === null) wStart = starts[i];
      wEnd = ends[i];
      wText += ch;
      if (/[.?!।]/.test(ch)) endsSentence = true;
    }
  }
  if (wText) words.push({ text: wText, start: wStart, end: wEnd, breakAfter: true });

  const cues = [];
  let group = [];
  for (const w of words) {
    group.push(w);
    const dur = w.end - group[0].start;
    if (group.length >= 8 || dur >= 4.2 || (w.breakAfter && group.length >= 3)) {
      cues.push({
        start: group[0].start,
        end: group[group.length - 1].end,
        text: group.map((x) => x.text).join(" "),
      });
      group = [];
    }
  }
  if (group.length) {
    cues.push({
      start: group[0].start,
      end: group[group.length - 1].end,
      text: group.map((x) => x.text).join(" "),
    });
  }
  return cues;
}

function getElevenLabsConfig() {
  return {
    apiKey: process.env.ELEVENLABS_API_KEY || "",
    voiceId: process.env.ELEVENLABS_VOICE_ID || "",
    modelId: process.env.ELEVENLABS_MODEL_ID || "eleven_v3",
    stability: Number(process.env.ELEVENLABS_STABILITY ?? 0.5),
    similarityBoost: Number(process.env.ELEVENLABS_SIMILARITY_BOOST ?? 0.75),
    style: Number(process.env.ELEVENLABS_STYLE ?? 0.0),
  };
}

function getShortCachePaths(epDir, text, cfg) {
  const cacheDir = path.join(epDir, "02_Audio", "Raw", ".elevenlabs_cache");
  const hash = crypto
    .createHash("sha1")
    .update(
      JSON.stringify({
        text,
        voice: cfg.voiceId,
        model: cfg.modelId,
        s: cfg.stability,
        sb: cfg.similarityBoost,
        st: cfg.style,
      }),
    )
    .digest("hex")
    .slice(0, 12);
  return {
    cacheDir,
    mp3Path: path.join(cacheDir, `chunk_${hash}.mp3`),
    metaPath: path.join(cacheDir, `chunk_${hash}.json`),
  };
}

async function generateShortElevenLabsAudio(epDir, text) {
  const cfg = getElevenLabsConfig();
  const { cacheDir, mp3Path, metaPath } = getShortCachePaths(epDir, text, cfg);

  if (fs.existsSync(mp3Path) && fs.existsSync(metaPath)) {
    console.log(`  Using cached ElevenLabs audio (${text.length} chars, 0 credits)`);
    const alignment = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    return { audioPath: mp3Path, cues: alignmentToSrtCues(alignment), duration: getAudioDuration(mp3Path) };
  }

  if (!cfg.apiKey || !cfg.voiceId) {
    throw new Error("Missing ELEVENLABS_API_KEY or ELEVENLABS_VOICE_ID in .env.");
  }

  console.log(`  Generating via ElevenLabs (${text.length} chars)...`);
  const url = `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(cfg.voiceId)}/with-timestamps?output_format=mp3_44100_128`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "xi-api-key": cfg.apiKey,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      text,
      model_id: cfg.modelId,
      voice_settings: {
        stability: cfg.stability,
        similarity_boost: cfg.similarityBoost,
        style: cfg.style,
        use_speaker_boost: true,
      },
    }),
  });
  if (!res.ok) {
    throw new Error(`ElevenLabs API error (${res.status}): ${await res.text()}`);
  }
  const data = await res.json();
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(mp3Path, Buffer.from(data.audio_base64, "base64"));
  const alignment = data.alignment || data.normalized_alignment || null;
  fs.writeFileSync(metaPath, JSON.stringify(alignment), "utf8");

  return { audioPath: mp3Path, cues: alignmentToSrtCues(alignment), duration: getAudioDuration(mp3Path) };
}

// ---------- ASS subtitles & FFmpeg render ----------
function formatAssTime(sec) {
  const csTotal = Math.max(0, Math.round(sec * 100));
  const h = Math.floor(csTotal / 360000);
  const m = Math.floor((csTotal % 360000) / 6000);
  const s = Math.floor((csTotal % 6000) / 100);
  const cs = csTotal % 100;
  return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(cs).padStart(2, "0")}`;
}

function buildAssSubtitles(cues, startSec, endSec) {
  const clipDur = endSec - startSec;
  const sliced = cues
    .filter((c) => c.end > startSec && c.start < endSec)
    .map((c) => ({
      start: Math.max(0, c.start - startSec),
      end: Math.min(clipDur, c.end - startSec),
      text: c.text.replace(/[{}]/g, ""),
    }))
    .filter((c) => c.end - c.start >= 0.08);

  // Matches HyperFrames captions.html aesthetic:
  // - Dark espresso pill: rgba(24, 13, 8, 0.56) -> BackColour &H70080D18
  // - Unspoken word: rgba(244, 223, 190, 0.44) -> #F4DFBE @ 44% (&HBEF4F4& + \1a&H8F&)
  // - Active spoken word: #F5B841 (warm amber-gold / yellow) -> &H41B8F5&
  // - Spoken word settled: #FAF2E4 (warm cream) -> &HE4F2FA&
  const header = `[Script Info]
ScriptType: v4.00+
PlayResX: 1080
PlayResY: 1920
WrapStyle: 1

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Noto Sans Malayalam,54,&H00FAF2E4,&H0041B8F5,&H00080D18,&H70080D18,1,0,0,0,100,100,0,0,4,14,0,2,80,80,380,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;

  const events = sliced
    .map((c) => {
      const dur = c.end - c.start;
      const words = c.text.split(/\s+/).filter(Boolean);
      if (!words.length) return "";

      const weights = words.map((w) => Math.max(2, w.replace(/[^\p{L}\p{N}]/gu, "").length));
      const totalW = weights.reduce((a, b) => a + b, 0) || words.length;
      const padIn = Math.min(0.06, dur * 0.08);
      const padOut = Math.min(0.1, dur * 0.12);
      const activeSpan = Math.max(0.15, dur - padIn - padOut);

      let t = padIn;
      const taggedWords = words.map((word, idx) => {
        const wDur = (weights[idx] / totalW) * activeSpan;
        const wsMs = Math.max(0, Math.round(t * 1000));
        const weMs = Math.max(wsMs + 60, Math.round((t + wDur) * 1000));
        const litMs = Math.min(wsMs + 70, weMs);
        t += wDur;

        const settle =
          idx < words.length - 1
            ? `\\t(${weMs},${weMs + 90},\\1c&HE4F2FA&\\1a&H00&)`
            : "";
        return `{\\1c&HBEF4F4&\\1a&H8F&\\t(${wsMs},${litMs},\\1c&H41B8F5&\\1a&H00&)${settle}}${word}`;
      });

      return `Dialogue: 0,${formatAssTime(c.start)},${formatAssTime(c.end)},Default,,0,0,0,,${taggedWords.join(" ")}`;
    })
    .filter(Boolean)
    .join("\n");

  return { count: sliced.length, firstMidSec: sliced[0] ? (sliced[0].start + sliced[0].end) / 2 : 0.5, sliced, content: header + events + "\n" };
}

function generatePreviewFrame({ epDir, srtCues, startSec, endSec, imagePaths, previewPngPath }) {
  const clipDur = Number((endSec - startSec).toFixed(2));
  let assPath = "";
  let assInfo = { count: 0, firstMidSec: 0.5, sliced: [] };

  if (srtCues.length) {
    assInfo = buildAssSubtitles(srtCues, startSec, endSec);
    if (assInfo.count > 0) {
      const tempDir = path.join(epDir, "02_Audio", "Raw");
      fs.mkdirSync(tempDir, { recursive: true });
      assPath = path.join(tempDir, `_tmp_prev_${Date.now()}.ass`);
      fs.writeFileSync(assPath, assInfo.content, "utf8");
    }
  }

  const seekSec = Number(Math.min(Math.max(0.2, assInfo.firstMidSec), Math.max(0.2, clipDur - 0.1)).toFixed(2));
  const firstMedia = imagePaths[0];
  const isVideo = /\.(mp4|mov|webm|mkv|gif)$/i.test(firstMedia);
  const ffArgs = isVideo
    ? ["-y", "-stream_loop", "-1", "-i", firstMedia]
    : ["-y", "-loop", "1", "-t", String(seekSec + 0.5), "-i", firstMedia];
  let vf = "scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,setsar=1";
  if (assPath) {
    const escapeFilterPath = (p) => p.replace(/\\/g, "/").replace(/:/g, "\\:").replace(/'/g, "\\'");
    const relAss = escapeFilterPath(path.relative(epDir, assPath));
    const fontsDir = escapeFilterPath(path.relative(epDir, path.join(rootDir, "00_Shared", "Brand_Kit", "Fonts")));
    vf += `,subtitles='${relAss}':fontsdir='${fontsDir}'`;
  }
  ffArgs.push("-vf", vf, "-ss", String(seekSec), "-frames:v", "1", previewPngPath);

  const res = spawnSync("ffmpeg", ffArgs, { cwd: epDir, encoding: "utf8" });
  if (assPath && fs.existsSync(assPath)) fs.unlinkSync(assPath);

  return { ok: res.status === 0, assInfo };
}

function renderShortClip({ epDir, audioPath, srtCues, startSec, endSec, imagePaths, outPath }) {
  const clipDur = Number((endSec - startSec).toFixed(2));
  let assPath = "";
  let assCount = 0;

  if (srtCues.length) {
    const ass = buildAssSubtitles(srtCues, startSec, endSec);
    assCount = ass.count;
    if (assCount > 0) {
      const tempDir = path.join(epDir, "02_Audio", "Raw");
      fs.mkdirSync(tempDir, { recursive: true });
      assPath = path.join(tempDir, `_tmp_short_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.ass`);
      fs.writeFileSync(assPath, ass.content, "utf8");
    }
  }

  console.log(`\n=== Rendering 9:16 Short ===`);
  console.log(`  Window:    ${formatClock(startSec)} -> ${formatClock(endSec)} (${clipDur}s)`);
  console.log(`  Visuals:   ${imagePaths.length} (${imagePaths.map((p) => path.basename(p)).join(", ")})`);
  console.log(`  Captions:  ${assCount} cue(s) burned in`);
  console.log(`  Output:    ${path.relative(rootDir, outPath)}\n`);

  const VIDEO_RE = /\.(mp4|mov|webm|mkv|gif)$/i;
  const ffArgs = ["-y"];
  const perImgDur = clipDur / imagePaths.length;
  for (const mediaFull of imagePaths) {
    if (VIDEO_RE.test(mediaFull)) {
      ffArgs.push("-stream_loop", "-1", "-t", perImgDur.toFixed(3), "-i", mediaFull);
    } else if (cli.kenBurns) {
      ffArgs.push("-i", mediaFull);
    } else {
      ffArgs.push("-loop", "1", "-t", perImgDur.toFixed(3), "-i", mediaFull);
    }
  }

  const audioIdx = imagePaths.length;
  ffArgs.push("-ss", String(startSec), "-t", String(clipDur), "-i", audioPath);

  const filters = [];
  const vLabels = [];
  for (let i = 0; i < imagePaths.length; i++) {
    const frames = Math.max(1, Math.round(perImgDur * cli.fps));
    const outLabel = `v${i}`;
    if (VIDEO_RE.test(imagePaths[i])) {
      filters.push(
        `[${i}:v]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,` +
          `fps=${cli.fps},setsar=1,format=yuv420p,setpts=PTS-STARTPTS[${outLabel}]`,
      );
    } else if (cli.kenBurns) {
      const zoomExpr = i % 2 === 0 ? `1+0.08*on/${frames}` : `1.08-0.08*on/${frames}`;
      filters.push(
        `[${i}:v]scale=1296:2304:force_original_aspect_ratio=increase,crop=1296:2304,` +
          `zoompan=z='${zoomExpr}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${frames}:s=1080x1920:fps=${cli.fps},` +
          `setsar=1,format=yuv420p[${outLabel}]`,
      );
    } else {
      filters.push(
        `[${i}:v]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,` +
          `fps=${cli.fps},setsar=1,format=yuv420p[${outLabel}]`,
      );
    }
    vLabels.push(`[${outLabel}]`);
  }

  let videoOut = "vcat";
  if (imagePaths.length === 1) {
    filters.push(`${vLabels[0]}null[${videoOut}]`);
  } else {
    filters.push(`${vLabels.join("")}concat=n=${imagePaths.length}:v=1:a=0[${videoOut}]`);
  }

  if (assPath) {
    const escapeFilterPath = (p) => p.replace(/\\/g, "/").replace(/:/g, "\\:").replace(/'/g, "\\'");
    const relAss = escapeFilterPath(path.relative(epDir, assPath));
    const fontsDir = escapeFilterPath(path.relative(epDir, path.join(rootDir, "00_Shared", "Brand_Kit", "Fonts")));
    filters.push(`[${videoOut}]subtitles='${relAss}':fontsdir='${fontsDir}'[vsub]`);
    videoOut = "vsub";
  }

  const fadeOutStart = Math.max(0, clipDur - 0.25).toFixed(2);
  filters.push(`[${audioIdx}:a]afade=t=in:st=0:d=0.15,afade=t=out:st=${fadeOutStart}:d=0.25[aout]`);

  ffArgs.push(
    "-filter_complex",
    filters.join(";"),
    "-map",
    `[${videoOut}]`,
    "-map",
    "[aout]",
    "-c:v",
    "libx264",
    "-preset",
    "medium",
    "-crf",
    String(cli.crf),
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-b:a",
    "192k",
    "-ar",
    "44100",
    "-movflags",
    "+faststart",
    "-shortest",
    outPath,
  );

  const res = spawnSync("ffmpeg", ffArgs, { cwd: epDir, stdio: "inherit" });
  if (assPath && fs.existsSync(assPath)) fs.unlinkSync(assPath);

  if (res.status !== 0) {
    throw new Error(`FFmpeg Short render failed for ${path.basename(outPath)}`);
  }
}

const SHORT_MEDIA_RE = /\.(png|jpe?g|webp|mp4|mov|webm|mkv|gif)$/i;

function listSubdirs(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => !f.startsWith(".") && fs.statSync(path.join(dir, f)).isDirectory())
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" }));
}

async function waitForShortImages(shortsImgDir, expectedShortNums = []) {
  fs.mkdirSync(shortsImgDir, { recursive: true });
  if (expectedShortNums.length) {
    const existingFlat = listFiles(shortsImgDir, SHORT_MEDIA_RE);
    const existingDirs = listSubdirs(shortsImgDir);
    if (!existingFlat.length && !existingDirs.length) {
      for (const n of expectedShortNums) {
        fs.mkdirSync(path.join(shortsImgDir, `short${String(n).padStart(2, "0")}`), { recursive: true });
      }
    }
  }

  while (true) {
    const flatItems = listFiles(shortsImgDir, SHORT_MEDIA_RE);
    const subdirs = listSubdirs(shortsImgDir);
    const hasSubdirMedia = subdirs.some((d) => listFiles(path.join(shortsImgDir, d), SHORT_MEDIA_RE).length > 0);
    if (flatItems.length > 0 || hasSubdirMedia) {
      return { flatItems, subdirs };
    }
    console.log(`\n[Waiting for 9:16 visuals] No images or video clips found in:`);
    console.log(`  ${shortsImgDir}`);
    console.log(`Tip: Put visuals in per-Short folders (e.g. short01/, short02/) with any filenames.`);
    await rl.question("Add visuals to 03_Assets/Shorts_9x16/ and press Enter to re-check...");
  }
}

function resolveMediaForShort(shortNum, shortsImgDir, { flatItems, subdirs }) {
  const folderRe = new RegExp(`^(?:short0*${shortNum}|0*${shortNum})(?:$|[_-])`, "i");
  const matchedDir = subdirs.find((d) => folderRe.test(d));
  if (matchedDir) {
    const dirPath = path.join(shortsImgDir, matchedDir);
    const files = listFiles(dirPath, SHORT_MEDIA_RE);
    if (files.length) return files.map((f) => path.join(dirPath, f));
  }

  const pad = String(shortNum).padStart(2, "0");
  const re = new RegExp(`^(?:short0*${shortNum}|0*${shortNum})[_-]`, "i");
  const matched = flatItems.filter((f) => re.test(f));
  if (matched.length) return matched.map((f) => path.join(shortsImgDir, f));
  const exactRe = new RegExp(`^(?:short0*${shortNum}|${pad})\\.`, "i");
  const exact = flatItems.filter((f) => exactRe.test(f));
  const fallback = exact.length ? exact : flatItems;
  return fallback.map((f) => path.join(shortsImgDir, f));
}

async function main() {
  console.log("\n=== Lifestories 9:16 Shorts Creator ===\n");

  // 1. Resolve episode folder
  let epArg = cli.epArg;
  if (!epArg) {
    const epsDir = path.join(rootDir, "Episodes");
    const folders = fs.existsSync(epsDir)
      ? fs.readdirSync(epsDir).filter((f) => fs.statSync(path.join(epsDir, f)).isDirectory() && !f.endsWith("-deleted"))
      : [];
    if (!folders.length) {
      console.error("No active episode folders found in Episodes/.");
      process.exit(1);
    }
    console.log("Available episodes:");
    folders.forEach((f, idx) => console.log(`  ${idx + 1}. ${f}`));
    const pick = await ask("Select episode number or folder name", folders[folders.length - 1]);
    const pickIdx = Number.parseInt(pick, 10);
    epArg = Number.isFinite(pickIdx) && folders[pickIdx - 1] ? folders[pickIdx - 1] : pick;
  }

  const epDir = fs.existsSync(epArg) ? path.resolve(epArg) : path.join(rootDir, "Episodes", epArg);
  if (!fs.existsSync(epDir)) {
    console.error(`Episode folder not found: ${epDir}`);
    process.exit(1);
  }
  const epFolderName = path.basename(epDir);
  const epCode = epFolderName.split("_")[0].toUpperCase();

  // 2. Locate episode audio & SRT
  let audioPath = path.join(epDir, "04_HyperFrames", "assets", "audio", "episode.mp3");
  if (!fs.existsSync(audioPath)) {
    const mixes = listFiles(path.join(epDir, "02_Audio", "Final_Mix"), /\.mp3$/i);
    if (mixes.length) audioPath = path.join(epDir, "02_Audio", "Final_Mix", mixes[0]);
  }
  if (!fs.existsSync(audioPath)) {
    console.error(`No episode audio found in 02_Audio/Final_Mix/ or 04_HyperFrames/assets/audio/episode.mp3.`);
    process.exit(1);
  }
  const totalAudioDur = getAudioDuration(audioPath);

  const subCandidates = [
    ...listFiles(path.join(epDir, "03_Assets", "Subtitles"), /\.srt$/i).map((f) =>
      path.join(epDir, "03_Assets", "Subtitles", f)
    ),
    ...listFiles(path.join(epDir, "04_HyperFrames", "assets", "subtitles"), /\.srt$/i).map((f) =>
      path.join(epDir, "04_HyperFrames", "assets", "subtitles", f)
    ),
  ];
  const srtPath = subCandidates[0] || "";
  const srtCues = srtPath ? parseSrt(fs.readFileSync(srtPath, "utf8")) : [];
  console.log(`Episode: ${epFolderName} (audio: ${formatClock(totalAudioDur)}, SRT cues: ${srtCues.length})`);

  const shortsImgDir = cli.mediaDir
    ? (fs.existsSync(cli.mediaDir) ? path.resolve(cli.mediaDir) : path.resolve(rootDir, cli.mediaDir))
    : path.join(epDir, "03_Assets", "Shorts_9x16");
  const reelsDir = path.join(epDir, "05_Exports", "Reels_9x16");
  fs.mkdirSync(reelsDir, { recursive: true });

  // 3. Determine mode: Batch .docx Shorts script vs Single interactive clip
  const scriptDir = path.join(epDir, "01_Script");
  const detectedShortDocs = listFiles(scriptDir, /short.*\.(docx|txt|md)$/i);
  let shortsDocPath = cli.doc
    ? (fs.existsSync(cli.doc) ? path.resolve(cli.doc) : path.resolve(rootDir, cli.doc))
    : "";

  if (!shortsDocPath && !cli.start && !cli.end && detectedShortDocs.length > 0) {
    const useDoc = await askYesNo(
      `\nFound Shorts script: 01_Script/${detectedShortDocs[0]}. Batch-create Shorts from this doc?`,
      true,
    );
    if (useDoc) {
      shortsDocPath = path.join(scriptDir, detectedShortDocs[0]);
    }
  }

  if (shortsDocPath) {
    if (!fs.existsSync(shortsDocPath)) {
      console.error(`Shorts doc not found: ${shortsDocPath}`);
      process.exit(1);
    }

    const parsedShorts = parseShortsDoc(shortsDocPath);
    if (!parsedShorts.length) {
      console.error(`No Shorts sections found in ${shortsDocPath}. Use [short: 01 - Title] markers or Word Headings.`);
      process.exit(1);
    }

    console.log(`\nChecking ${parsedShorts.length} Short(s) from ${path.basename(shortsDocPath)}:`);
    const jobs = [];
    const cfg = getElevenLabsConfig();
    for (const sh of parsedShorts) {
      const m = srtCues.length ? matchExcerptToSrt(sh.text, srtCues) : null;
      if (m && m.confidence >= 45) {
        const dur = m.endSec - m.startSec;
        const warn = dur > 60 ? " [>60s!]" : "";
        console.log(
          `  ${sh.number}. ${sh.id} [${sh.title}]  ${formatClock(m.startSec)} -> ${formatClock(m.endSec)} (${dur.toFixed(1)}s, ${m.confidence}% match)${warn}`
        );
        console.log(`     "${m.firstCueText.slice(0, 50)}" ... "${m.lastCueText.slice(-50)}"`);
        jobs.push({ ...sh, startSec: m.startSec, endSec: m.endSec, jobAudioPath: audioPath, jobCues: srtCues });
        continue;
      }

      const reason = !srtCues.length
        ? "No episode .srt found"
        : !m
          ? "No SRT match found"
          : `Low SRT match (${m.confidence}%)`;
      const { mp3Path, metaPath } = getShortCachePaths(epDir, sh.text, cfg);
      const isCached = fs.existsSync(mp3Path) && fs.existsSync(metaPath);
      const creditHint = isCached ? "cached - 0 credits" : `${sh.text.length} chars`;
      console.log(`  ${sh.number}. ${sh.id} [${sh.title}] -> ${reason} (${creditHint})`);

      const genOk = cli.yes
        ? isCached
        : await askYesNo(`     Generate audio for ${sh.id} via ElevenLabs (${creditHint})?`, false);
      if (genOk) {
        const gen = await generateShortElevenLabsAudio(epDir, sh.text);
        jobs.push({
          ...sh,
          startSec: 0,
          endSec: gen.duration,
          jobAudioPath: gen.audioPath,
          jobCues: gen.cues,
          generated: true,
        });
      }
    }

    if (!jobs.length) {
      console.error("\nNo Shorts selected or matched for rendering.");
      process.exit(1);
    }

    const mediaInventory = await waitForShortImages(
      shortsImgDir,
      jobs.map((j) => j.number),
    );

    const previewPaths = [];
    console.log("\n--- Pre-Render Preview ---");
    for (const job of jobs) {
      const imgs = resolveMediaForShort(job.number, shortsImgDir, mediaInventory);
      const numStr = String(job.number).padStart(2, "0");
      const outPath = path.join(reelsDir, `${epCode}_Short${numStr}_${job.slug}_9x16.mp4`);
      const previewPng = path.join(reelsDir, `_preview_Short${numStr}_${job.slug}.png`);
      const prev = generatePreviewFrame({
        epDir,
        srtCues: job.jobCues,
        startSec: job.startSec,
        endSec: job.endSec,
        imagePaths: imgs,
        previewPngPath: previewPng,
      });
      if (prev.ok) previewPaths.push(previewPng);
      const srcTag = job.generated ? "ElevenLabs" : "Episode MP3";
      console.log(
        `  ${job.id} [${srcTag}]: ${formatClock(job.startSec)} -> ${formatClock(job.endSec)} (${(job.endSec - job.startSec).toFixed(1)}s) | ${imgs.length} visual(s) | ${prev.assInfo.count} caption(s)`
      );
      if (prev.ok) console.log(`    Preview frame: ${path.relative(rootDir, previewPng)}`);
      console.log(`    Target MP4:    ${path.relative(rootDir, outPath)}`);
    }

    if (!cli.yes) {
      const proceed = await askYesNo(`\nProceed to render ${jobs.length} Short(s)?`, true);
      if (!proceed) {
        rl.close();
        return;
      }
    }
    rl.close();

    for (const job of jobs) {
      const imgs = resolveMediaForShort(job.number, shortsImgDir, mediaInventory);
      const numStr = String(job.number).padStart(2, "0");
      const outPath = path.join(reelsDir, `${epCode}_Short${numStr}_${job.slug}_9x16.mp4`);
      renderShortClip({
        epDir,
        audioPath: job.jobAudioPath,
        srtCues: job.jobCues,
        startSec: job.startSec,
        endSec: job.endSec,
        imagePaths: imgs,
        outPath,
      });
      console.log(`Exported: ${path.relative(rootDir, outPath)}`);
    }
    for (const p of previewPaths) {
      if (fs.existsSync(p)) fs.unlinkSync(p);
    }
    console.log(`\nAll ${jobs.length} Short(s) rendered to Episodes/${epFolderName}/05_Exports/Reels_9x16/`);
    return;
  }

  // ---------- Single Short interactive / CLI mode ----------
  const chaptersPath = [
    path.join(epDir, "03_Assets", "chapters.json"),
    path.join(epDir, "04_HyperFrames", "assets", "chapters.json"),
  ].find((p) => fs.existsSync(p));

  let startSec = parseTimeInput(cli.start);
  let endSec = parseTimeInput(cli.end);
  let defaultSlug = cli.name || "";

  if (startSec === null || endSec === null) {
    let chapters = [];
    if (chaptersPath) {
      try {
        chapters = JSON.parse(fs.readFileSync(chaptersPath, "utf8"))?.chapters || [];
      } catch {
        chapters = [];
      }
    }

    if (chapters.length) {
      console.log("\nChapters from chapters.json:");
      chapters.forEach((ch, idx) => {
        console.log(`  ${idx + 1}. ${ch.timestamp} (${Number(ch.duration).toFixed(1)}s) — ${ch.title}`);
      });
      const chChoice = await ask("Pick a chapter number, or press Enter for custom timestamps", "");
      const chIdx = Number.parseInt(chChoice, 10);
      if (Number.isFinite(chIdx) && chapters[chIdx - 1]) {
        const picked = chapters[chIdx - 1];
        startSec = Number(picked.start);
        endSec = Math.min(Number(picked.end), startSec + 58);
        if (!defaultSlug) {
          defaultSlug = sanitizeSlug(picked.title || picked.id, `ch${String(chIdx).padStart(2, "0")}`);
        }
        console.log(`Selected ${picked.id}: ${formatClock(startSec)} -> ${formatClock(endSec)} (${(endSec - startSec).toFixed(1)}s)`);
      }
    }

    const startRaw = await ask("Start timestamp (MM:SS or seconds)", startSec !== null ? formatClock(startSec) : "00:00");
    startSec = parseTimeInput(startRaw);
    const defaultEndStr =
      endSec !== null
        ? formatClock(endSec)
        : formatClock(Math.min(totalAudioDur, (startSec ?? 0) + 55));
    const endRaw = await ask("End timestamp (MM:SS or seconds)", defaultEndStr);
    endSec = parseTimeInput(endRaw);
  }

  if (startSec === null || endSec === null || endSec <= startSec || startSec >= totalAudioDur) {
    console.error(`Invalid timestamp range (${startSec}s -> ${endSec}s) for audio duration ${totalAudioDur.toFixed(1)}s.`);
    process.exit(1);
  }
  endSec = Math.min(endSec, totalAudioDur);

  const mediaInventory = await waitForShortImages(shortsImgDir);
  const nonEmptyDirs = mediaInventory.subdirs.filter(
    (d) => listFiles(path.join(shortsImgDir, d), SHORT_MEDIA_RE).length > 0,
  );

  let imagePaths = [];
  if (cli.prefix) {
    const dirMatch = nonEmptyDirs.find((d) => d.toLowerCase() === cli.prefix.replace(/[_-]$/, "").toLowerCase());
    if (dirMatch) {
      const dp = path.join(shortsImgDir, dirMatch);
      imagePaths = listFiles(dp, SHORT_MEDIA_RE).map((f) => path.join(dp, f));
    } else {
      const filtered = mediaInventory.flatItems.filter((f) =>
        f.toLowerCase().startsWith(cli.prefix.toLowerCase()),
      );
      imagePaths = (filtered.length ? filtered : mediaInventory.flatItems).map((f) =>
        path.join(shortsImgDir, f),
      );
    }
  } else if (nonEmptyDirs.length > 0) {
    if (nonEmptyDirs.length === 1 && mediaInventory.flatItems.length === 0) {
      const dp = path.join(shortsImgDir, nonEmptyDirs[0]);
      imagePaths = listFiles(dp, SHORT_MEDIA_RE).map((f) => path.join(dp, f));
    } else {
      console.log("\nAvailable Short visual folders:");
      nonEmptyDirs.forEach((d, idx) => {
        const cnt = listFiles(path.join(shortsImgDir, d), SHORT_MEDIA_RE).length;
        console.log(`  ${idx + 1}. ${d}/ (${cnt} file${cnt === 1 ? "" : "s"})`);
      });
      const pick = await ask("Pick folder number or name", nonEmptyDirs[0]);
      const pickIdx = Number.parseInt(pick, 10);
      const chosenDir = Number.isFinite(pickIdx) && nonEmptyDirs[pickIdx - 1] ? nonEmptyDirs[pickIdx - 1] : pick;
      const dp = path.join(shortsImgDir, chosenDir);
      if (fs.existsSync(dp)) {
        imagePaths = listFiles(dp, SHORT_MEDIA_RE).map((f) => path.join(dp, f));
      }
    }
  }

  if (!imagePaths.length) {
    let selectedImgs = mediaInventory.flatItems;
    const prefixes = [...new Set(selectedImgs.map((f) => (/^(short\d+[_-])/i.exec(f) || [])[1]).filter(Boolean))];
    if (prefixes.length > 1) {
      console.log(`\nFound multiple Short image sets: ${prefixes.join(", ")}`);
      const pChoice = await ask("Filter by prefix (or Enter to use all images)", prefixes[0]);
      if (pChoice) {
        const filtered = selectedImgs.filter((f) => f.toLowerCase().startsWith(pChoice.toLowerCase()));
        if (filtered.length) selectedImgs = filtered;
      }
    }
    imagePaths = selectedImgs.map((f) => path.join(shortsImgDir, f));
  }

  const existingReels = listFiles(reelsDir, /\.mp4$/i);
  const nextShortNum = String(existingReels.length + 1).padStart(2, "0");
  const slugInput = cli.name || (await ask("Short slug / title for filename", defaultSlug || "clip"));
  const cleanSlug = sanitizeSlug(slugInput, "clip");
  const outPath = path.join(reelsDir, `${epCode}_Short${nextShortNum}_${cleanSlug}_9x16.mp4`);

  const previewPng = path.join(reelsDir, `_preview_Short${nextShortNum}_${cleanSlug}.png`);
  const prev = generatePreviewFrame({
    epDir,
    srtCues,
    startSec,
    endSec,
    imagePaths,
    previewPngPath: previewPng,
  });

  console.log("\n--- Pre-Render Preview ---");
  console.log(`  Window:        ${formatClock(startSec)} -> ${formatClock(endSec)} (${(endSec - startSec).toFixed(1)}s)`);
  console.log(`  Visuals:       ${imagePaths.map((p) => path.relative(shortsImgDir, p)).join(", ")}`);
  console.log(`  Captions:      ${prev.assInfo.count} cue(s)`);
  if (prev.assInfo.sliced.length) {
    console.log(`  First cue:     "${prev.assInfo.sliced[0].text}"`);
  }
  if (prev.ok) {
    console.log(`  Preview frame: ${path.relative(rootDir, previewPng)}`);
  }
  console.log(`  Target MP4:    ${path.relative(rootDir, outPath)}`);

  if (!cli.yes) {
    const proceed = await askYesNo("\nProceed to render final 9:16 MP4?", true);
    if (!proceed) {
      rl.close();
      return;
    }
  }
  rl.close();

  renderShortClip({
    epDir,
    audioPath,
    srtCues,
    startSec,
    endSec,
    imagePaths,
    outPath,
  });
  if (fs.existsSync(previewPng)) fs.unlinkSync(previewPng);

  console.log(`\nDone! Exported 9:16 Short:\n  ${path.relative(rootDir, outPath)}`);
}

main().catch((err) => {
  rl.close();
  console.error("\nError:", err.message || err);
  process.exit(1);
});
