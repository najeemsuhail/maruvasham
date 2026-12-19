#!/usr/bin/env node
/**
 * Generate podcast voiceover MP3 + synced SRT subtitles from a .docx (or .txt/.md) script
 * using either ElevenLabs or a self-hosted open-source Cloud GPU worker (IndicF5 on Modal/RunPod).
 *
 * Setup:
 *   1. Copy .env.example to .env in the workspace root
 *   2. For ElevenLabs: fill in ELEVENLABS_API_KEY and ELEVENLABS_VOICE_ID
 *   3. For Cloud GPU (IndicF5): fill in CLOUD_TTS_URL (and optional CLOUD_TTS_API_KEY, CLOUD_TTS_REF_AUDIO, CLOUD_TTS_REF_TEXT)
 *
 * Usage:
 *   node scripts/generate-audio.mjs <EpisodeFolder> [options]
 *
 * Examples:
 *   node scripts/generate-audio.mjs EP02_quiet-strength --dry-run
 *   node scripts/generate-audio.mjs EP02_quiet-strength --provider indicf5 --dry-run
 *   node scripts/generate-audio.mjs EP02_quiet-strength --provider indicf5 --limit-chunks 1
 *   node scripts/generate-audio.mjs EP02_quiet-strength --script path/to/script.docx --pause-sec 1.8
 *
 * Options:
 *   --provider <name>     TTS provider: elevenlabs | indicf5 (default: TTS_PROVIDER in .env or elevenlabs)
 *   --script <path>       Override script path (default: first .docx/.txt/.md in 01_Script/)
 *   --lang <code>         Language / secondary suffix (e.g. HI, EN) — outputs <EP>_<LANG>.mp3/.srt without overwriting HyperFrames primary audio
 *   --voice <id>          Override ELEVENLABS_VOICE_ID (elevenlabs)
 *   --model <id>          Override ELEVENLABS_MODEL_ID (elevenlabs, default: eleven_v3)
 *   --cloud-url <url>     Override CLOUD_TTS_URL (indicf5)
 *   --ref-audio <path>    Override CLOUD_TTS_REF_AUDIO reference clip path (indicf5)
 *   --ref-text <text>     Override CLOUD_TTS_REF_TEXT reference transcript (indicf5)
 *   --pause-sec <num>     Silence duration in seconds for [pause] markers (default: 1.6)
 *   --max-chars <num>     Max characters per TTS request (default: 900 elevenlabs, 220 indicf5)
 *   --limit-chunks <num>  Generate only the first N speech chunks as a cheap voice/GPU test
 *   --chapters-only       Build chapters.json & YouTube timestamps from cached chunks without calling TTS or FFmpeg stitch
 *   --speak-headings      Also speak heading text (by default headings act as silent chapter markers)
 *   --no-normalize        Skip -14 LUFS loudness normalization
 *   --no-cache            Ignore cached chunks and regenerate all chunks
 *   --reuse-text-cache    Also reuse cached chunks matching exact text even if voice/model settings changed
 *   --dry-run             Parse script and show chunk/character/chapter stats without calling TTS APIs
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

// ---------- Load .env ----------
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

// ---------- Parse CLI args ----------
const argv = process.argv.slice(2);
if (!argv.length || argv.includes("-h") || argv.includes("--help")) {
  console.log("Usage: node scripts/generate-audio.mjs <EpisodeFolder> [options]");
  console.log("Example: node scripts/generate-audio.mjs EP02_my-episode --dry-run");
  process.exit(0);
}

const epArg = argv[0];
const opts = {
  provider: (process.env.TTS_PROVIDER || "elevenlabs").trim().toLowerCase(),
  script: null,
  lang: "",
  voice: process.env.ELEVENLABS_VOICE_ID || "",
  model: process.env.ELEVENLABS_MODEL_ID || "eleven_v3",
  stability: Number(process.env.ELEVENLABS_STABILITY ?? 0.5),
  similarityBoost: Number(process.env.ELEVENLABS_SIMILARITY_BOOST ?? 0.75),
  style: Number(process.env.ELEVENLABS_STYLE ?? 0.0),
  cloudUrl: process.env.CLOUD_TTS_URL || "",
  cloudApiKey: process.env.CLOUD_TTS_API_KEY || "",
  refAudio: process.env.CLOUD_TTS_REF_AUDIO || "",
  refText: process.env.CLOUD_TTS_REF_TEXT || "",
  refTextFile: "",
  pauseSec: 1.6,
  maxChars: null,
  limitChunks: null,
  chaptersOnly: false,
  speakHeadings: false,
  normalize: true,
  useCache: true,
  reuseTextCache: false,
  dryRun: false,
};

for (let i = 1; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--provider" && argv[i + 1]) opts.provider = argv[++i].trim().toLowerCase();
  else if (a === "--script" && argv[i + 1]) opts.script = argv[++i];
  else if (a === "--lang" && argv[i + 1]) opts.lang = argv[++i].toUpperCase().replace(/[^A-Z0-9_-]/g, "");
  else if (a === "--voice" && argv[i + 1]) opts.voice = argv[++i];
  else if (a === "--model" && argv[i + 1]) opts.model = argv[++i];
  else if (a === "--cloud-url" && argv[i + 1]) opts.cloudUrl = argv[++i];
  else if (a === "--ref-audio" && argv[i + 1]) opts.refAudio = argv[++i];
  else if (a === "--ref-text" && argv[i + 1]) opts.refText = argv[++i];
  else if (a === "--ref-text-file" && argv[i + 1]) opts.refTextFile = argv[++i];
  else if (a === "--pause-sec" && argv[i + 1]) opts.pauseSec = Number(argv[++i]);
  else if (a === "--max-chars" && argv[i + 1]) opts.maxChars = Number(argv[++i]);
  else if (a === "--limit-chunks" && argv[i + 1]) opts.limitChunks = Math.max(1, Number(argv[++i]));
  else if (a === "--chapters-only") opts.chaptersOnly = true;
  else if (a === "--speak-headings") opts.speakHeadings = true;
  else if (a === "--no-normalize") opts.normalize = false;
  else if (a === "--no-cache") opts.useCache = false;
  else if (a === "--reuse-text-cache") opts.reuseTextCache = true;
  else if (a === "--dry-run") opts.dryRun = true;
}

if (!["elevenlabs", "indicf5"].includes(opts.provider)) {
  console.error(`Unsupported --provider "${opts.provider}". Use "elevenlabs" or "indicf5".`);
  process.exit(1);
}

if (opts.maxChars === null || !Number.isFinite(opts.maxChars) || opts.maxChars <= 0) {
  opts.maxChars = opts.provider === "indicf5" ? 220 : 900;
}

const apiKey = process.env.ELEVENLABS_API_KEY || "";

// Resolve episode directory
const epDir = fs.existsSync(epArg)
  ? path.resolve(epArg)
  : path.join(rootDir, "Episodes", epArg);

if (!fs.existsSync(epDir)) {
  console.error(`Episode folder not found: ${epDir}`);
  process.exit(1);
}
const epFolderName = path.basename(epDir);

// Resolve script file
let scriptPath = opts.script ? path.resolve(opts.script) : null;
if (!scriptPath) {
  const scriptDir = path.join(epDir, "01_Script");
  const allScripts = fs.existsSync(scriptDir)
    ? fs.readdirSync(scriptDir).filter((f) => /\.(docx|txt|md)$/i.test(f) && !f.startsWith("~$"))
    : [];
  const mainScripts = allScripts.filter((f) => !/(short|broll|visual|prompt)/i.test(f));
  const files = mainScripts.length ? mainScripts : allScripts;
  if (!files.length) {
    console.error(`No .docx/.txt/.md script found in ${scriptDir}`);
    process.exit(1);
  }
  scriptPath = path.join(scriptDir, files[0]);
}

if (!fs.existsSync(scriptPath)) {
  console.error(`Script file not found: ${scriptPath}`);
  process.exit(1);
}

// ---------- Pure-Node .docx reader ----------
function readZipEntry(zipBuffer, targetName) {
  // Find End of Central Directory (EOCD)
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

function tryReadZipEntry(zipBuffer, targetName) {
  try {
    return readZipEntry(zipBuffer, targetName);
  } catch {
    return null;
  }
}

function extractHeadingStyleIds(zipBuffer) {
  const ids = new Set();
  const stylesBuf = tryReadZipEntry(zipBuffer, "word/styles.xml");
  if (!stylesBuf) return ids;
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

function parseHeadingLevel(styleVal, headingStyleIds) {
  if (!styleVal) return 0;
  const direct = /^heading\s*(\d+)?$/i.exec(styleVal.trim());
  if (direct) return direct[1] ? Number(direct[1]) : 1;
  if (headingStyleIds.has(styleVal)) {
    const numMatch = /(\d+)/.exec(styleVal);
    return numMatch ? Number(numMatch[1]) : 1;
  }
  return 0;
}

function extractBlocks(filePath) {
  if (/\.docx$/i.test(filePath)) {
    const buf = fs.readFileSync(filePath);
    const headingStyleIds = extractHeadingStyleIds(buf);
    const xml = readZipEntry(buf, "word/document.xml").toString("utf8");
    const blocks = [];
    const pRegex = /<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g;
    const tRegex = /<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g;
    let pm;
    while ((pm = pRegex.exec(xml)) !== null) {
      const inner = pm[1];
      const pStyleMatch = /<w:pStyle\s+w:val="([^"]+)"/i.exec(inner);
      const styleVal = pStyleMatch ? decodeXmlEntities(pStyleMatch[1]) : "";
      const headingLevel = parseHeadingLevel(styleVal, headingStyleIds);

      let text = "";
      let tm;
      while ((tm = tRegex.exec(inner)) !== null) {
        text += decodeXmlEntities(tm[1]);
      }
      text = text.replace(/\s+/g, " ").trim();
      if (text) {
        blocks.push({
          text,
          isHeading: headingLevel > 0,
          headingLevel,
        });
      }
    }
    return blocks;
  }
  return fs
    .readFileSync(filePath, "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((line) => {
      const mdHeading = /^(#{1,6})\s+(.+?)\s*#*$/.exec(line);
      if (mdHeading) {
        return { text: mdHeading[2].trim(), isHeading: true, headingLevel: mdHeading[1].length };
      }
      return { text: line, isHeading: false, headingLevel: 0 };
    });
}

// ---------- Split script into speech chunks, pauses & chapter markers ----------
const PAUSE_MARKER_RE = /^\[\s*pause(?::\s*([\d.]+)s?)?\s*\]$/i;
const CHAPTER_MARKER_RE = /^\[\s*(?:chapter(?:\s*:\s*|\s+)|ch\s*:\s*)([^\]]+?)\s*\]$/i;
const TOKEN_SPLIT_RE = /(\[\s*pause(?::\s*[\d.]+s?)?\s*\]|\[\s*(?:chapter(?:\s*:\s*|\s+)|ch\s*:\s*)[^\]]+?\s*\])/gi;

function parseChapterInfo(rawLabel, source, rawMarker) {
  const clean = rawLabel.trim();
  const numAndTitle = /^(?:ch(?:apter)?\s*)?(\d+)\s*[-:|–—.]\s*(.+)$/i.exec(clean);
  if (numAndTitle) {
    return {
      number: Number(numAndTitle[1]),
      title: numAndTitle[2].trim(),
      marker: rawMarker,
      source,
    };
  }
  const numOnly = /^(?:ch(?:apter)?\s*)?(\d+)$/i.exec(clean);
  if (numOnly) {
    return {
      number: Number(numOnly[1]),
      title: "",
      marker: rawMarker,
      source,
    };
  }
  return {
    number: null,
    title: clean,
    marker: rawMarker,
    source,
  };
}

function splitByRegexAndMax(text, maxChars, splitRegex) {
  const parts = text.split(splitRegex).map((s) => s.trim()).filter(Boolean);
  const out = [];
  let cur = "";
  for (const part of parts) {
    if (cur && cur.length + 1 + part.length > maxChars) {
      out.push(cur);
      cur = part;
    } else {
      cur = cur ? `${cur} ${part}` : part;
    }
  }
  if (cur) out.push(cur);
  return out;
}

function splitOversizedText(text, maxChars) {
  if (text.length <= maxChars) return [text];
  // First split at sentence boundaries, then clause punctuation, then whitespace
  const sentenceChunks = splitByRegexAndMax(text, maxChars, /(?<=[.?!।])\s+/);
  const refined = [];
  for (const chunk of sentenceChunks) {
    if (chunk.length <= maxChars) {
      refined.push(chunk);
      continue;
    }
    const clauseChunks = splitByRegexAndMax(chunk, maxChars, /(?<=[,;:])\s+/);
    for (const sub of clauseChunks) {
      if (sub.length <= maxChars) refined.push(sub);
      else refined.push(...splitByRegexAndMax(sub, maxChars, /\s+/));
    }
  }
  return refined;
}

function buildSequence(blocks, defaultPauseSec, maxChars, { speakHeadings = false } = {}) {
  // Returns array of:
  //   { type: 'speech', text, markers: [{ marker, charOffset }] }
  //   { type: 'pause', seconds }
  //   { type: 'chapter', marker }
  const items = [];
  let buffer = [];

  const flushBuffer = () => {
    if (!buffer.length) return;
    let cur = "";
    let curMarkers = [];
    let pendingMarkers = [];

    for (const entry of buffer) {
      if (entry.kind === "chapter") {
        pendingMarkers.push(entry.marker);
        continue;
      }
      const sep = entry.joinWith || "\n";
      const pieces = splitOversizedText(entry.text, maxChars);
      for (let pi = 0; pi < pieces.length; pi++) {
        const piece = pieces[pi];
        const pieceSep = pi === 0 ? sep : "\n";
        if (cur && cur.length + pieceSep.length + piece.length > maxChars) {
          items.push({ type: "speech", text: cur, markers: curMarkers });
          cur = piece;
          curMarkers = [];
          if (pendingMarkers.length) {
            for (const m of pendingMarkers) {
              curMarkers.push({ marker: m, charOffset: 0 });
            }
            pendingMarkers = [];
          }
        } else {
          const startOffset = cur ? cur.length + pieceSep.length : 0;
          cur = cur ? `${cur}${pieceSep}${piece}` : piece;
          if (pendingMarkers.length) {
            for (const m of pendingMarkers) {
              curMarkers.push({ marker: m, charOffset: startOffset });
            }
            pendingMarkers = [];
          }
        }
      }
    }

    if (cur) {
      items.push({ type: "speech", text: cur, markers: curMarkers });
    }
    for (const m of pendingMarkers) {
      items.push({ type: "chapter", marker: m });
    }
    buffer = [];
  };

  for (const block of blocks) {
    const para = typeof block === "string" ? block : block.text;
    const isHeading = typeof block === "object" && block.isHeading;

    if (isHeading) {
      const chInline = CHAPTER_MARKER_RE.exec(para);
      const marker = chInline
        ? parseChapterInfo(chInline[1], "marker", para)
        : parseChapterInfo(para, `heading${block.headingLevel || 1}`, para);
      buffer.push({ kind: "chapter", marker });
      if (speakHeadings && !chInline) {
        buffer.push({ kind: "text", text: para, joinWith: "\n" });
      }
      continue;
    }

    // Standalone [pause] or [pause:2.5s]
    const pauseMatch = PAUSE_MARKER_RE.exec(para);
    if (pauseMatch) {
      flushBuffer();
      const sec = pauseMatch[1] ? Number(pauseMatch[1]) : defaultPauseSec;
      items.push({ type: "pause", seconds: sec });
      continue;
    }

    // Standalone [chapter: ...]
    const chapterMatch = CHAPTER_MARKER_RE.exec(para);
    if (chapterMatch) {
      buffer.push({ kind: "chapter", marker: parseChapterInfo(chapterMatch[1], "marker", para) });
      continue;
    }

    // Inline [pause] and/or [chapter: ...] inside a paragraph
    TOKEN_SPLIT_RE.lastIndex = 0;
    if (TOKEN_SPLIT_RE.test(para)) {
      TOKEN_SPLIT_RE.lastIndex = 0;
      const parts = para.split(TOKEN_SPLIT_RE);
      let hadTextInPara = false;
      for (const part of parts) {
        const trimmed = part.trim();
        if (!trimmed) continue;
        const pm = PAUSE_MARKER_RE.exec(trimmed);
        if (pm) {
          flushBuffer();
          items.push({ type: "pause", seconds: pm[1] ? Number(pm[1]) : defaultPauseSec });
          hadTextInPara = false;
          continue;
        }
        const cm = CHAPTER_MARKER_RE.exec(trimmed);
        if (cm) {
          buffer.push({ kind: "chapter", marker: parseChapterInfo(cm[1], "marker", trimmed) });
          continue;
        }
        buffer.push({ kind: "text", text: trimmed, joinWith: hadTextInPara ? " " : "\n" });
        hadTextInPara = true;
      }
    } else {
      buffer.push({ kind: "text", text: para, joinWith: "\n" });
    }
  }
  flushBuffer();
  return items;
}

// ---------- SRT helpers ----------
function formatSrtTime(sec) {
  const msTotal = Math.max(0, Math.round(sec * 1000));
  const h = Math.floor(msTotal / 3600000);
  const m = Math.floor((msTotal % 3600000) / 60000);
  const s = Math.floor((msTotal % 60000) / 1000);
  const ms = msTotal % 1000;
  return (
    String(h).padStart(2, "0") +
    ":" +
    String(m).padStart(2, "0") +
    ":" +
    String(s).padStart(2, "0") +
    "," +
    String(ms).padStart(3, "0")
  );
}

function alignmentToCues(alignment, timeOffset) {
  if (!alignment?.characters?.length) return [];
  const { characters, character_start_times_seconds: starts, character_end_times_seconds: ends } = alignment;

  // Group characters into words
  const words = [];
  let wText = "";
  let wStart = null;
  let wEnd = null;
  let endsSentence = false;

  for (let i = 0; i < characters.length; i++) {
    const ch = characters[i];
    if (/\s/.test(ch)) {
      if (wText) {
        words.push({ text: wText, start: wStart + timeOffset, end: wEnd + timeOffset, breakAfter: endsSentence || ch === "\n" });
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
  if (wText) {
    words.push({ text: wText, start: wStart + timeOffset, end: wEnd + timeOffset, breakAfter: true });
  }

  // Group words into readable subtitle cues (max 8 words or ~4.5s or sentence boundary)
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

// ---------- Chapter alignment & YouTube timestamp helpers ----------
function getAlignmentTimeAtOffset(alignment, text, charOffset, chunkDuration) {
  if (!alignment?.characters?.length || !alignment?.character_start_times_seconds?.length) {
    if (!text.length) return 0;
    return (Math.max(0, Math.min(charOffset, text.length)) / text.length) * chunkDuration;
  }

  const chars = alignment.characters;
  const starts = alignment.character_start_times_seconds;
  const clampedOffset = Math.max(0, Math.min(charOffset, text.length));

  if (clampedOffset === 0) {
    for (let i = 0; i < chars.length; i++) {
      if (!/\s/.test(chars[i]) && Number.isFinite(starts[i])) return starts[i];
    }
    return Number.isFinite(starts[0]) ? starts[0] : 0;
  }

  if (chars.length === text.length) {
    for (let i = clampedOffset; i < chars.length; i++) {
      if (!/\s/.test(chars[i]) && Number.isFinite(starts[i])) return starts[i];
    }
    if (clampedOffset < starts.length && Number.isFinite(starts[clampedOffset])) {
      return starts[clampedOffset];
    }
    return chunkDuration;
  }

  // Word-index alignment (handles IndicF5 CTC forced aligner or normalized_alignment)
  const prefixText = text.slice(0, clampedOffset);
  const wordsBefore = prefixText.trim() ? prefixText.trim().split(/\s+/).length : 0;
  const totalWordsInText = text.trim() ? text.trim().split(/\s+/).length : 0;

  const alignWords = [];
  let inWord = false;
  for (let i = 0; i < chars.length; i++) {
    const isWs = /\s/.test(chars[i]);
    if (!isWs && !inWord) {
      alignWords.push(starts[i]);
      inWord = true;
    } else if (isWs) {
      inWord = false;
    }
  }

  if (alignWords.length > 0 && alignWords.length === totalWordsInText) {
    const idx = Math.min(wordsBefore, alignWords.length - 1);
    if (Number.isFinite(alignWords[idx])) return alignWords[idx];
  }

  const approxIdx = Math.min(
    chars.length - 1,
    Math.max(0, Math.round((clampedOffset / Math.max(1, text.length)) * chars.length)),
  );
  for (let i = approxIdx; i < chars.length; i++) {
    if (!/\s/.test(chars[i]) && Number.isFinite(starts[i])) return starts[i];
  }
  return Number.isFinite(starts[approxIdx])
    ? starts[approxIdx]
    : (clampedOffset / Math.max(1, text.length)) * chunkDuration;
}

function formatYouTubeTime(sec, includeHours = false) {
  const totalSec = Math.max(0, Math.floor(sec));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (includeHours || h > 0) {
    return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function inferTitleFromChapterImage(episodeDir, chapterNum) {
  const dirs = [
    path.join(episodeDir, "04_HyperFrames", "assets", "chapters"),
    path.join(episodeDir, "03_Assets", "Chapters_Visuals"),
    path.join(episodeDir, "03_Assets", "Chapters_PNG"),
  ];
  const pad = String(chapterNum).padStart(2, "0");
  const matchRe = new RegExp(`^(?:ch)?0*${chapterNum}[-_](.+)\\.(png|jpe?g|webp)$`, "i");
  for (const d of dirs) {
    if (!fs.existsSync(d)) continue;
    const files = fs.readdirSync(d).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    for (const f of files) {
      const m = matchRe.exec(f);
      if (m) {
        return m[1]
          .replace(/[-_]+/g, " ")
          .replace(/\b\w/g, (c) => c.toUpperCase())
          .trim();
      }
    }
  }
  return `Chapter ${pad}`;
}

function finalizeChapters(rawChapters, totalDuration, episodeDir) {
  if (!rawChapters.length) return [];

  // Filter out trailing markers with negligible remaining audio
  const filtered = rawChapters.filter((ch) => ch.start < totalDuration - 0.05);
  if (!filtered.length) return [];

  // Collapse zero-duration consecutive markers (keep the latest/most specific at that timestamp)
  const deduped = [];
  for (const ch of filtered) {
    if (deduped.length && Math.abs(ch.start - deduped[deduped.length - 1].start) < 0.05) {
      deduped[deduped.length - 1] = ch;
    } else {
      deduped.push(ch);
    }
  }

  // Ensure Chapter 1 always starts at 00:00 (required by YouTube and HyperFrames timeline)
  if (deduped[0].start > 0.5) {
    deduped.unshift({
      number: 1,
      title: "",
      marker: "(implicit ch01)",
      source: "implicit",
      start: 0,
    });
  } else {
    deduped[0].start = 0;
  }

  const useHours = totalDuration >= 3600;
  const totalRounded = Number(totalDuration.toFixed(2));

  const out = [];
  let autoNum = 1;
  for (let i = 0; i < deduped.length; i++) {
    const cur = deduped[i];
    const num = Number.isFinite(cur.number) && cur.number > 0 ? cur.number : autoNum;
    autoNum = Math.max(autoNum + 1, num + 1);
    const id = `ch${String(num).padStart(2, "0")}`;
    const start = i === 0 ? 0 : Number(cur.start.toFixed(2));
    const end = i < deduped.length - 1 ? Number(deduped[i + 1].start.toFixed(2)) : totalRounded;
    const duration = Number(Math.max(0.01, end - start).toFixed(2));
    const title = cur.title || inferTitleFromChapterImage(episodeDir, num);
    out.push({
      id,
      number: num,
      title,
      marker: cur.marker,
      source: cur.source,
      start,
      end,
      duration,
      timestamp: formatYouTubeTime(start, useHours),
    });
  }
  return out;
}

// ---------- FFmpeg helpers ----------
function getAudioDuration(filePath) {
  const res = spawnSync(
    "ffprobe",
    ["-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", filePath],
    { encoding: "utf8" },
  );
  if (res.status !== 0) throw new Error(`ffprobe failed on ${filePath}: ${res.stderr}`);
  return Number(res.stdout.trim());
}

function makeSilenceMp3(seconds, outPath) {
  const res = spawnSync(
    "ffmpeg",
    [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "anullsrc=r=44100:cl=mono",
      "-t",
      String(seconds),
      "-c:a",
      "libmp3lame",
      "-b:a",
      "128k",
      outPath,
    ],
    { encoding: "utf8" },
  );
  if (res.status !== 0) throw new Error(`ffmpeg silence generation failed: ${res.stderr}`);
}

// ---------- TTS providers (with automatic retry) ----------
async function fetchJsonWithRetry(url, fetchOptions, providerLabel, maxRetries = 3) {
  let lastErr;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const res = await fetch(url, fetchOptions);
      if (res.ok) return await res.json();
      const errText = await res.text();
      const retryable = res.status === 429 || res.status >= 500;
      lastErr = new Error(`${providerLabel} API error (${res.status}): ${errText}`);
      if (!retryable || attempt === maxRetries) throw lastErr;
      const waitMs = 2000 * attempt;
      console.warn(`  Retryable status ${res.status} (attempt ${attempt}/${maxRetries}), waiting ${waitMs}ms...`);
      await new Promise((r) => setTimeout(r, waitMs));
    } catch (err) {
      lastErr = err;
      const nonRetryableHttp = new RegExp(`${providerLabel} API error \\(4(?!29)`).test(err.message || "");
      if (attempt === maxRetries || nonRetryableHttp) throw err;
      const waitMs = 2000 * attempt;
      console.warn(`  Transient error (${err.message}), retrying ${attempt}/${maxRetries} in ${waitMs}ms...`);
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
  throw lastErr;
}

async function synthesizeElevenLabsChunk(text, voiceId, modelId) {
  const url = `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}/with-timestamps?output_format=mp3_44100_128`;
  const body = {
    text,
    model_id: modelId,
    voice_settings: {
      stability: opts.stability,
      similarity_boost: opts.similarityBoost,
      style: opts.style,
      use_speaker_boost: true,
    },
  };
  return fetchJsonWithRetry(
    url,
    {
      method: "POST",
      headers: {
        "xi-api-key": apiKey,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(body),
    },
    "ElevenLabs",
  );
}

function resolveCloudSynthesizeUrl(rawUrl) {
  const u = new URL(rawUrl.trim());
  const isRunPodServerless = u.hostname === "api.runpod.ai";
  if (!isRunPodServerless && (u.pathname === "/" || u.pathname === "")) {
    u.pathname = "/synthesize";
  }
  return { endpoint: u.toString(), isRunPodServerless };
}

async function synthesizeCloudChunk(text, refPayload) {
  const { endpoint, isRunPodServerless } = resolveCloudSynthesizeUrl(opts.cloudUrl);
  const payload = {
    text,
    language: opts.lang || "ML",
    ...(refPayload.refAudioBase64
      ? { ref_audio_base64: refPayload.refAudioBase64, ref_audio_ext: refPayload.refAudioExt }
      : {}),
    ...(opts.refText ? { ref_text: opts.refText } : {}),
  };

  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  if (opts.cloudApiKey) {
    headers.Authorization = `Bearer ${opts.cloudApiKey}`;
  }

  const data = await fetchJsonWithRetry(
    endpoint,
    {
      method: "POST",
      headers,
      body: JSON.stringify(isRunPodServerless ? { input: payload } : payload),
    },
    "CloudTTS",
    4,
  );

  if (isRunPodServerless) {
    if (data.status === "FAILED") {
      throw new Error(`RunPod Serverless job failed: ${JSON.stringify(data.error || data)}`);
    }
    if (!data.output) {
      throw new Error(`RunPod Serverless did not return 'output' synchronously (status=${data.status}). Use /runsync.`);
    }
    return data.output;
  }
  return data;
}

function writeChapterOutputs({ chapters, epDir, epFolderName, scriptPath, finalDur, isSample }) {
  if (!chapters.length) return null;

  const langSuffix = opts.lang ? `_${opts.lang}` : "";
  const assetsDir = path.join(epDir, "03_Assets");
  const hfAssetsDir = path.join(epDir, "04_HyperFrames", "assets");
  fs.mkdirSync(assetsDir, { recursive: true });
  fs.mkdirSync(hfAssetsDir, { recursive: true });

  const youtubeChapters = chapters.map((c) => `${c.timestamp} ${c.title}`).join("\n");
  const payload = {
    episode: epFolderName,
    script: path.relative(epDir, scriptPath).replace(/\\/g, "/"),
    provider: opts.provider,
    language: opts.lang || "ML",
    totalDuration: Number(finalDur.toFixed(2)),
    generatedAt: new Date().toISOString(),
    chapters,
    youtubeChapters,
  };
  const jsonBody = JSON.stringify(payload, null, 2) + "\n";

  const outJson = isSample
    ? path.join(epDir, "02_Audio", "Raw", `${epFolderName}${langSuffix}_sample_${opts.limitChunks}chunks.chapters.json`)
    : path.join(assetsDir, `chapters${langSuffix}.json`);
  const hfJson = path.join(hfAssetsDir, "chapters.json");
  const outYtTxt = isSample
    ? path.join(epDir, "02_Audio", "Raw", `${epFolderName}${langSuffix}_sample_${opts.limitChunks}chunks.youtube_chapters.txt`)
    : path.join(assetsDir, `youtube_chapters${langSuffix}.txt`);

  fs.writeFileSync(outJson, jsonBody, "utf8");
  fs.writeFileSync(outYtTxt, youtubeChapters + "\n", "utf8");
  if (!isSample && !opts.lang) {
    fs.writeFileSync(hfJson, jsonBody, "utf8");
  }

  return { outJson, hfJson: !isSample && !opts.lang ? hfJson : null, outYtTxt, youtubeChapters };
}

// ---------- Main ----------
async function main() {
  const blocks = extractBlocks(scriptPath);
  let sequence = buildSequence(blocks, opts.pauseSec, opts.maxChars, {
    speakHeadings: opts.speakHeadings,
  });

  if (opts.limitChunks) {
    const trimmed = [];
    let seenSpeech = 0;
    for (const item of sequence) {
      if (item.type === "speech") {
        if (seenSpeech >= opts.limitChunks) break;
        seenSpeech++;
      } else if (seenSpeech >= opts.limitChunks) {
        break;
      }
      trimmed.push(item);
    }
    sequence = trimmed;
  }

  const speechChunks = sequence.filter((x) => x.type === "speech");
  const pauseChunks = sequence.filter((x) => x.type === "pause");
  const totalChars = speechChunks.reduce((sum, x) => sum + x.text.length, 0);
  const totalPauseSec = pauseChunks.reduce((sum, x) => sum + x.seconds, 0);

  const detectedMarkers = [];
  for (const item of sequence) {
    if (item.type === "chapter") detectedMarkers.push(item.marker);
    else if (item.type === "speech" && item.markers?.length) {
      for (const m of item.markers) detectedMarkers.push(m.marker);
    }
  }

  const cacheFolderName = opts.provider === "elevenlabs" ? ".elevenlabs_cache" : ".indicf5_cache";
  const cacheDir = path.join(epDir, "02_Audio", "Raw", cacheFolderName);
  const refPayload = { refAudioBase64: null, refAudioExt: ".wav", refHash: "server-default" };
  if (opts.provider !== "elevenlabs" && opts.refAudio) {
    const resolvedRef = fs.existsSync(opts.refAudio)
      ? path.resolve(opts.refAudio)
      : path.resolve(rootDir, opts.refAudio);
    if (fs.existsSync(resolvedRef)) {
      const refBuf = fs.readFileSync(resolvedRef);
      refPayload.refAudioBase64 = refBuf.toString("base64");
      refPayload.refAudioExt = path.extname(resolvedRef) || ".wav";
      refPayload.refHash = crypto.createHash("sha1").update(refBuf).digest("hex").slice(0, 12);

      if (!opts.refText) {
        const textFileCandidate = opts.refTextFile
          ? (fs.existsSync(opts.refTextFile) ? path.resolve(opts.refTextFile) : path.resolve(rootDir, opts.refTextFile))
          : resolvedRef.replace(/\.[^.]+$/, ".txt");
        if (fs.existsSync(textFileCandidate)) {
          opts.refText = fs.readFileSync(textFileCandidate, "utf8").trim();
        }
      }
    }
  }

  const getChunkHash = (text) => {
    const cacheKeyObj =
      opts.provider === "elevenlabs"
        ? { text, voice: opts.voice, model: opts.model, s: opts.stability, sb: opts.similarityBoost, st: opts.style }
        : { provider: "indicf5", text, lang: opts.lang || "ML", refHash: refPayload.refHash, refText: opts.refText };
    return crypto.createHash("sha1").update(JSON.stringify(cacheKeyObj)).digest("hex").slice(0, 12);
  };

  const textCacheIndex = new Map();
  if (opts.useCache && opts.reuseTextCache && fs.existsSync(cacheDir)) {
    for (const file of fs.readdirSync(cacheDir)) {
      if (!file.startsWith("chunk_") || !file.endsWith(".json")) continue;
      const base = file.slice(0, -5);
      const mp3File = path.join(cacheDir, `${base}.mp3`);
      const jsonFile = path.join(cacheDir, file);
      if (!fs.existsSync(mp3File)) continue;
      try {
        const alignment = JSON.parse(fs.readFileSync(jsonFile, "utf8"));
        const cachedText = (alignment?.characters || []).join("");
        if (cachedText && !textCacheIndex.has(cachedText)) {
          textCacheIndex.set(cachedText, { mp3Path: mp3File, metaPath: jsonFile });
        }
      } catch {
        // Ignore malformed cache entries
      }
    }
  }

  const resolveCachedChunk = (text) => {
    if (!opts.useCache) return null;
    const h = getChunkHash(text);
    const exactMp3 = path.join(cacheDir, `chunk_${h}.mp3`);
    const exactMeta = path.join(cacheDir, `chunk_${h}.json`);
    if (fs.existsSync(exactMp3) && fs.existsSync(exactMeta)) {
      return { mp3Path: exactMp3, metaPath: exactMeta, kind: "exact" };
    }
    if (opts.reuseTextCache && textCacheIndex.has(text)) {
      return { ...textCacheIndex.get(text), kind: "text" };
    }
    return null;
  };

  let cachedCount = 0;
  let uncachedChars = 0;
  if (opts.useCache && fs.existsSync(cacheDir)) {
    for (const c of speechChunks) {
      if (resolveCachedChunk(c.text)) cachedCount++;
      else uncachedChars += c.text.length;
    }
  } else {
    uncachedChars = totalChars;
  }

  console.log(`Episode:      ${epFolderName}`);
  console.log(`Provider:     ${opts.provider}`);
  console.log(`Script:       ${path.relative(rootDir, scriptPath)}`);
  console.log(`Paragraphs:   ${blocks.length}`);
  console.log(`Speech chunks:${speechChunks.length} (${totalChars.toLocaleString()} characters total, max ${opts.maxChars}/chunk)`);
  console.log(`Cache hits:   ${cachedCount}/${speechChunks.length} cached (${uncachedChars.toLocaleString()} chars to generate)`);
  console.log(`Pauses:       ${pauseChunks.length} (${totalPauseSec.toFixed(1)}s total silence)`);
  console.log(`Chapters:     ${detectedMarkers.length} marker(s)/heading(s) detected`);
  if (opts.provider === "elevenlabs") {
    console.log(`Model:        ${opts.model}`);
    console.log(`Voice ID:     ${opts.voice || "(not set)"}`);
  } else {
    console.log(`Cloud URL:    ${opts.cloudUrl || "(not set)"}`);
    console.log(`Ref Audio:    ${opts.refAudio || "(server default)"}`);
  }

  if (opts.dryRun) {
    if (detectedMarkers.length) {
      console.log(`\n--- Detected chapters (${detectedMarkers.length}) ---`);
      detectedMarkers.forEach((m, idx) => {
        const numTag = m.number ? `#${String(m.number).padStart(2, "0")}` : `#${String(idx + 1).padStart(2, "0")}*`;
        console.log(`  ${numTag} [${m.source}] ${m.title || m.marker}`);
      });
    }
    console.log("\n--- Dry-run preview (first 3 chunks) ---");
    speechChunks.slice(0, 3).forEach((c, idx) => {
      const preview = c.text.replace(/\n/g, " / ");
      console.log(`[Chunk ${idx + 1}] (${c.text.length} chars): ${preview.slice(0, 120)}${preview.length > 120 ? "..." : ""}`);
    });
    console.log("\nDry run complete. No API or cloud GPU calls were made.");
    return;
  }

  if (opts.chaptersOnly) {
    if (cachedCount < speechChunks.length) {
      console.error(
        `\nCannot run --chapters-only: ${speechChunks.length - cachedCount} of ${speechChunks.length} speech chunk(s) are not cached in ${path.relative(rootDir, cacheDir)}.`
      );
      process.exit(1);
    }
    if (!detectedMarkers.length) {
      console.log("\nNo [chapter: ...] markers or headings found in script — nothing to write.");
      return;
    }

    const rawChapters = [];
    let cursorSec = 0;
    for (const item of sequence) {
      if (item.type === "pause") {
        const silPath = path.join(cacheDir, `silence_${item.seconds.toFixed(2)}s.mp3`);
        cursorSec += fs.existsSync(silPath) ? getAudioDuration(silPath) : item.seconds;
        continue;
      }
      if (item.type === "chapter") {
        rawChapters.push({ ...item.marker, start: cursorSec });
        continue;
      }
      const cachedHit = resolveCachedChunk(item.text);
      const alignment = JSON.parse(fs.readFileSync(cachedHit.metaPath, "utf8"));
      const chunkDur = getAudioDuration(cachedHit.mp3Path);
      if (item.markers?.length) {
        for (const m of item.markers) {
          const offsetSec = getAlignmentTimeAtOffset(alignment, item.text, m.charOffset, chunkDur);
          rawChapters.push({ ...m.marker, start: cursorSec + offsetSec });
        }
      }
      cursorSec += chunkDur;
    }

    const isSample = Boolean(opts.limitChunks);
    const langSuffix = opts.lang ? `_${opts.lang}` : "";
    const existingMp3 = isSample
      ? path.join(epDir, "02_Audio", "Raw", `${epFolderName}${langSuffix}_sample_${opts.limitChunks}chunks.mp3`)
      : path.join(epDir, "02_Audio", "Final_Mix", `${epFolderName}${langSuffix}.mp3`);
    const finalDur = fs.existsSync(existingMp3) ? getAudioDuration(existingMp3) : cursorSec;
    const chapters = finalizeChapters(rawChapters, finalDur, epDir);
    const chOut = writeChapterOutputs({ chapters, epDir, epFolderName, scriptPath, finalDur, isSample });

    console.log(`\nChapters generated from cached alignments (--chapters-only):`);
    console.log(`  Chapters JSON:    ${path.relative(rootDir, chOut.outJson)} (${chapters.length} chapters)`);
    if (chOut.hfJson) console.log(`  Chapters (HF):    ${path.relative(rootDir, chOut.hfJson)}`);
    console.log(`  YouTube Chapters: ${path.relative(rootDir, chOut.outYtTxt)}`);
    console.log("\n--- YouTube Chapters (copy to video description) ---");
    console.log(chOut.youtubeChapters);
    return;
  }

  if (opts.provider === "elevenlabs") {
    if (!apiKey) {
      console.error("\nMissing ELEVENLABS_API_KEY. Copy .env.example to .env and add your key.");
      process.exit(1);
    }
    if (!opts.voice) {
      console.error("\nMissing ELEVENLABS_VOICE_ID. Add it to .env or pass --voice <id>.");
      process.exit(1);
    }
  } else {
    if (!opts.cloudUrl) {
      console.error("\nMissing CLOUD_TTS_URL. Deploy scripts/cloud-tts/modal_app.py (or RunPod) and set CLOUD_TTS_URL in .env or --cloud-url.");
      process.exit(1);
    }
    if (opts.refAudio && !refPayload.refAudioBase64) {
      const resolvedRef = fs.existsSync(opts.refAudio) ? path.resolve(opts.refAudio) : path.resolve(rootDir, opts.refAudio);
      console.error(`\nReference audio file not found: ${resolvedRef}`);
      process.exit(1);
    }
  }

  fs.mkdirSync(cacheDir, { recursive: true });

  const concatEntries = [];
  const allCues = [];
  const rawChapters = [];
  let cursorSec = 0;
  let speechIdx = 0;

  for (let i = 0; i < sequence.length; i++) {
    const item = sequence[i];
    if (item.type === "pause") {
      const silPath = path.join(cacheDir, `silence_${item.seconds.toFixed(2)}s.mp3`);
      if (!fs.existsSync(silPath)) makeSilenceMp3(item.seconds, silPath);
      const actualDur = getAudioDuration(silPath);
      concatEntries.push(silPath);
      cursorSec += actualDur;
      continue;
    }

    if (item.type === "chapter") {
      rawChapters.push({ ...item.marker, start: cursorSec });
      continue;
    }

    speechIdx++;
    const hash = getChunkHash(item.text);
    const cachedHit = resolveCachedChunk(item.text);

    let mp3Path = path.join(cacheDir, `chunk_${hash}.mp3`);
    const metaPath = path.join(cacheDir, `chunk_${hash}.json`);

    let alignment = null;
    if (cachedHit) {
      mp3Path = cachedHit.mp3Path;
      const tag = cachedHit.kind === "text" ? "text-matched cached chunk" : "cached chunk";
      console.log(`[${speechIdx}/${speechChunks.length}] Using ${tag} (${item.text.length} chars)`);
      alignment = JSON.parse(fs.readFileSync(cachedHit.metaPath, "utf8"));
    } else {
      const label = opts.provider === "elevenlabs" ? "ElevenLabs" : "IndicF5 Cloud GPU";
      console.log(`[${speechIdx}/${speechChunks.length}] Generating via ${label} (${item.text.length} chars)...`);
      const data =
        opts.provider === "elevenlabs"
          ? await synthesizeElevenLabsChunk(item.text, opts.voice, opts.model)
          : await synthesizeCloudChunk(item.text, refPayload);
      fs.writeFileSync(mp3Path, Buffer.from(data.audio_base64, "base64"));
      alignment = data.alignment || data.normalized_alignment || null;
      fs.writeFileSync(metaPath, JSON.stringify(alignment), "utf8");
    }

    const chunkDur = getAudioDuration(mp3Path);
    if (item.markers?.length) {
      for (const m of item.markers) {
        const offsetSec = getAlignmentTimeAtOffset(alignment, item.text, m.charOffset, chunkDur);
        rawChapters.push({ ...m.marker, start: cursorSec + offsetSec });
      }
    }
    allCues.push(...alignmentToCues(alignment, cursorSec));
    concatEntries.push(mp3Path);
    cursorSec += chunkDur;
  }

  // Stitch chunks via FFmpeg concat demuxer
  const listPath = path.join(cacheDir, "concat.txt");
  const listBody = concatEntries.map((p) => `file '${p.replace(/\\/g, "/").replace(/'/g, "'\\''")}'`).join("\n");
  fs.writeFileSync(listPath, listBody, "utf8");

  const finalMixDir = path.join(epDir, "02_Audio", "Final_Mix");
  const hfAudioDir = path.join(epDir, "04_HyperFrames", "assets", "audio");
  const subDir = path.join(epDir, "03_Assets", "Subtitles");
  const hfSubDir = path.join(epDir, "04_HyperFrames", "assets", "subtitles");
  [finalMixDir, hfAudioDir, subDir, hfSubDir].forEach((d) => fs.mkdirSync(d, { recursive: true }));

  const isSample = Boolean(opts.limitChunks);
  const langSuffix = opts.lang ? `_${opts.lang}` : "";
  const outMp3 = isSample
    ? path.join(epDir, "02_Audio", "Raw", `${epFolderName}${langSuffix}_sample_${opts.limitChunks}chunks.mp3`)
    : path.join(finalMixDir, `${epFolderName}${langSuffix}.mp3`);
  const hfMp3 = path.join(hfAudioDir, "episode.mp3");

  console.log(`\nStitching ${concatEntries.length} segments${opts.normalize ? " + normalizing to -14 LUFS" : ""}...`);
  const ffArgs = ["-y", "-f", "concat", "-safe", "0", "-i", listPath];
  if (opts.normalize) {
    ffArgs.push("-af", "loudnorm=I=-14:TP=-1.0:LRA=11");
  }
  ffArgs.push("-c:a", "libmp3lame", "-b:a", "192k", "-ar", "44100", outMp3);

  const ffRes = spawnSync("ffmpeg", ffArgs, { encoding: "utf8" });
  if (ffRes.status !== 0) {
    console.error("FFmpeg stitch failed:", ffRes.stderr);
    process.exit(1);
  }
  if (!isSample && !opts.lang) {
    fs.copyFileSync(outMp3, hfMp3);
  }

  // Write SRT subtitles
  const srtBody = allCues
    .map((c, idx) => `${idx + 1}\n${formatSrtTime(c.start)} --> ${formatSrtTime(c.end)}\n${c.text}\n`)
    .join("\n");

  const outSrt = isSample
    ? path.join(epDir, "02_Audio", "Raw", `${epFolderName}${langSuffix}_sample_${opts.limitChunks}chunks.srt`)
    : path.join(subDir, `${epFolderName}${langSuffix}.srt`);
  const hfSrt = path.join(hfSubDir, `${epFolderName}${langSuffix}.srt`);
  fs.writeFileSync(outSrt, srtBody, "utf8");
  if (!isSample && !opts.lang) {
    fs.writeFileSync(hfSrt, srtBody, "utf8");
  }

  const finalDur = getAudioDuration(outMp3);
  const chapters = finalizeChapters(rawChapters, finalDur, epDir);
  const chOut = writeChapterOutputs({ chapters, epDir, epFolderName, scriptPath, finalDur, isSample });

  console.log(`\nDone!`);
  if (isSample) {
    console.log(`  Sample Audio: ${path.relative(rootDir, outMp3)} (${finalDur.toFixed(1)}s)`);
    console.log(`  Sample SRT:   ${path.relative(rootDir, outSrt)} (${allCues.length} cues)`);
    if (chOut) console.log(`  Sample Chaps: ${path.relative(rootDir, chOut.outJson)} (${chapters.length} chapters)`);
    console.log(`  (Cached chunks will be reused for 0 extra credits when you run the full episode.)`);
  } else if (opts.lang) {
    console.log(`  YouTube Audio (${opts.lang}): ${path.relative(rootDir, outMp3)} (${finalDur.toFixed(1)}s)`);
    console.log(`  YouTube SRT   (${opts.lang}): ${path.relative(rootDir, outSrt)} (${allCues.length} cues)`);
    if (chOut) {
      console.log(`  Chapters JSON (${opts.lang}): ${path.relative(rootDir, chOut.outJson)} (${chapters.length} chapters)`);
      console.log(`  YouTube Chaps (${opts.lang}): ${path.relative(rootDir, chOut.outYtTxt)}`);
    }
  } else {
    console.log(`  Audio (Final Mix):   ${path.relative(rootDir, outMp3)} (${finalDur.toFixed(1)}s)`);
    console.log(`  Audio (HyperFrames): ${path.relative(rootDir, hfMp3)}`);
    console.log(`  Subtitles (SRT):     ${path.relative(rootDir, outSrt)} (${allCues.length} cues)`);
    console.log(`  Subtitles (HF):      ${path.relative(rootDir, hfSrt)}`);
    if (chOut) {
      console.log(`  Chapters JSON:       ${path.relative(rootDir, chOut.outJson)} (${chapters.length} chapters)`);
      console.log(`  Chapters (HF):       ${path.relative(rootDir, chOut.hfJson)}`);
      console.log(`  YouTube Chapters:    ${path.relative(rootDir, chOut.outYtTxt)}`);
    } else {
      console.log(`  Chapters:            (no [chapter: ...] markers or headings in script)`);
    }
    if (chOut) {
      console.log("\n--- YouTube Chapters (copy to video description) ---");
      console.log(chOut.youtubeChapters);
    }
    console.log(`\nNext step: cd Episodes/${epFolderName}/04_HyperFrames && npm run dev`);
  }
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
