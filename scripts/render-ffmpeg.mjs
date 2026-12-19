#!/usr/bin/env node
/**
 * Render the final 16:9 YouTube MP4 directly using FFmpeg (no Chromium/HyperFrames render needed).
 * Reads chapter timings & options from 04_HyperFrames/index.html if present,
 * or falls back to assets/chapters/ + episode.mp3.
 *
 * Usage:
 *   node scripts/render-ffmpeg.mjs <EpisodeFolder> [options]
 *
 * Examples:
 *   node scripts/render-ffmpeg.mjs EP06_quiet-strength
 *   node scripts/render-ffmpeg.mjs EP06_quiet-strength --captions --ambient
 *   node scripts/render-ffmpeg.mjs EP06_quiet-strength --no-ken-burns
 *
 * Options:
 *   --captions       Burn in SRT subtitles from 03_Assets/Subtitles/ or 04_HyperFrames/assets/subtitles/
 *   --no-captions    Do not burn in subtitles (even if wired in index.html)
 *   --ambient        Mix ambient background pad (04_HyperFrames/assets/audio/ambient-pad.mp3 or shared pad)
 *   --no-ambient     Do not mix ambient background pad
 *   --no-ken-burns   Disable zoompan motion (faster static-image encode)
 *   --fps <num>      Output frame rate (default: 30)
 *   --crf <num>      x264 quality (lower = higher quality, default: 18)
 *   --preset <name>  x264 preset (default: medium)
 *   --from-index     Prefer index.html chapter durations even if chapters.json is newer
 *   -o, --out <path> Custom output MP4 path
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

const argv = process.argv.slice(2);
if (!argv.length || argv.includes("-h") || argv.includes("--help")) {
  console.log("Usage: node scripts/render-ffmpeg.mjs <EpisodeFolder> [options]");
  console.log("Options: --captions | --no-captions | --ambient | --no-ambient | --no-ken-burns | --fps 30 | --crf 18 | -o <out.mp4>");
  process.exit(0);
}

const epArg = argv[0];
const opts = {
  captions: null,
  ambient: null,
  kenBurns: true,
  fps: 30,
  crf: 18,
  preset: "medium",
  fromIndex: false,
  out: null,
};

for (let i = 1; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--captions") opts.captions = true;
  else if (a === "--no-captions") opts.captions = false;
  else if (a === "--ambient") opts.ambient = true;
  else if (a === "--no-ambient") opts.ambient = false;
  else if (a === "--no-ken-burns") opts.kenBurns = false;
  else if (a === "--from-index") opts.fromIndex = true;
  else if (a === "--fps" && argv[i + 1]) opts.fps = Number(argv[++i]) || 30;
  else if (a === "--crf" && argv[i + 1]) opts.crf = Number(argv[++i]) || 18;
  else if (a === "--preset" && argv[i + 1]) opts.preset = argv[++i];
  else if ((a === "-o" || a === "--out") && argv[i + 1]) opts.out = argv[++i];
}

const epDir = fs.existsSync(epArg)
  ? path.resolve(epArg)
  : path.join(rootDir, "Episodes", epArg);

if (!fs.existsSync(epDir)) {
  console.error(`Episode folder not found: ${epDir}`);
  process.exit(1);
}
const epFolderName = path.basename(epDir);
const hfDir = path.join(epDir, "04_HyperFrames");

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
    [
      "-v",
      "error",
      "-show_entries",
      "format=duration",
      "-of",
      "default=noprint_wrappers=1:nokey=1",
      filePath,
    ],
    { encoding: "utf8" }
  );
  if (res.status !== 0) {
    throw new Error(`ffprobe failed for ${filePath}: ${res.stderr}`);
  }
  return Number.parseFloat((res.stdout || "").trim());
}

// 1. Locate voiceover audio
let audioPath = path.join(hfDir, "assets", "audio", "episode.mp3");
if (!fs.existsSync(audioPath)) {
  const mixes = listFiles(path.join(epDir, "02_Audio", "Final_Mix"), /\.mp3$/i);
  if (mixes.length) audioPath = path.join(epDir, "02_Audio", "Final_Mix", mixes[0]);
}
if (!fs.existsSync(audioPath)) {
  console.error(`No audio found in 04_HyperFrames/assets/audio/episode.mp3 or 02_Audio/Final_Mix/`);
  process.exit(1);
}

const exactDuration = getAudioDuration(audioPath);
const totalDuration = Math.ceil(exactDuration);

// 2. Parse chapters & options from chapters.json and/or index.html
const indexHtmlPath = path.join(hfDir, "index.html");
const chaptersJsonPath = [
  path.join(hfDir, "assets", "chapters.json"),
  path.join(epDir, "03_Assets", "chapters.json"),
].find((p) => fs.existsSync(p));

let chapters = [];
let chapterSource = "equal-split";
let indexHasAmbient = false;
let indexHasCaptions = false;

if (fs.existsSync(indexHtmlPath)) {
  const indexHtml = fs.readFileSync(indexHtmlPath, "utf8");
  indexHasAmbient = /id="pad-/.test(indexHtml);
  indexHasCaptions = /id="captions"/.test(indexHtml);

  const chRegex = /<div\b[^>]*id="(ch\d+)"[^>]*data-composition-src="([^"]+)"[^>]*data-start="([^"]+)"[^>]*data-duration="([^"]+)"/g;
  let match;
  while ((match = chRegex.exec(indexHtml)) !== null) {
    const [, id, compSrc, , durStr] = match;
    const compPath = path.join(hfDir, compSrc);
    let imgPath = "";
    if (fs.existsSync(compPath)) {
      const compHtml = fs.readFileSync(compPath, "utf8");
      const imgMatch = /<img\b[^>]*src="([^"]+)"/.exec(compHtml);
      if (imgMatch) {
        imgPath = path.join(hfDir, imgMatch[1]);
      }
    }
    if (imgPath && fs.existsSync(imgPath)) {
      chapters.push({ id, imgPath, duration: Number(durStr) });
    }
  }
  if (chapters.length) chapterSource = "index.html";
}

// Prefer chapters.json when present & (newer than index.html or index.html is unwired/single-chapter)
if (chaptersJsonPath && !opts.fromIndex) {
  const jsonNewer =
    !fs.existsSync(indexHtmlPath) ||
    chapters.length <= 1 ||
    fs.statSync(chaptersJsonPath).mtimeMs >= fs.statSync(indexHtmlPath).mtimeMs;
  if (jsonNewer) {
    try {
      const chData = JSON.parse(fs.readFileSync(chaptersJsonPath, "utf8"));
      const rawChaps = chData?.chapters || [];
      if (rawChaps.length) {
        const imgRegex = /\.(png|jpe?g|webp)$/i;
        let chDir = path.join(epDir, "03_Assets", "Chapters_Visuals");
        let files = listFiles(chDir, imgRegex);
        if (!files.length) {
          chDir = path.join(epDir, "03_Assets", "Chapters_PNG");
          files = listFiles(chDir, imgRegex);
        }
        if (!files.length) {
          chDir = path.join(hfDir, "assets", "chapters");
          files = listFiles(chDir, imgRegex);
        }
        if (files.length) {
          chapters = rawChaps.map((ch, idx) => {
            const num = Number(ch.number) || idx + 1;
            const numRe = new RegExp(`^(?:ch)?0*${num}(?:[-_.]|$)`, "i");
            const matchedFile = files.find((f) => numRe.test(f)) || files[idx % files.length];
            const dur =
              idx === rawChaps.length - 1
                ? Number(Math.max(0.5, exactDuration - Number(ch.start)).toFixed(2))
                : Number(ch.duration);
            return {
              id: ch.id || `ch${String(idx + 1).padStart(2, "0")}`,
              imgPath: path.join(chDir, matchedFile),
              duration: dur,
            };
          });
          chapterSource = path.basename(chaptersJsonPath);
        }
      }
    } catch {
      // Fall back to index.html / equal split
    }
  }
}

// Fallback to chapter images folder
if (!chapters.length) {
  const imgRegex = /\.(png|jpe?g|webp)$/i;
  let chDir = path.join(epDir, "03_Assets", "Chapters_Visuals");
  let files = listFiles(chDir, imgRegex);
  if (!files.length) {
    chDir = path.join(epDir, "03_Assets", "Chapters_PNG");
    files = listFiles(chDir, imgRegex);
  }
  if (!files.length) {
    chDir = path.join(hfDir, "assets", "chapters");
    files = listFiles(chDir, imgRegex);
  }
  if (!files.length) {
    console.error("No chapter images found in 03_Assets/Chapters_Visuals/, 03_Assets/Chapters_PNG/, or 04_HyperFrames/assets/chapters/.");
    process.exit(1);
  }
  const baseDur = Math.floor(totalDuration / files.length);
  const rem = totalDuration - baseDur * files.length;
  chapters = files.map((f, idx) => ({
    id: `ch${String(idx + 1).padStart(2, "0")}`,
    imgPath: path.join(chDir, f),
    duration: idx === files.length - 1 ? baseDur + rem : baseDur,
  }));
}

const useAmbient = opts.ambient !== null ? opts.ambient : indexHasAmbient;
const useCaptions = opts.captions !== null ? opts.captions : indexHasCaptions;

// Ambient pad path
let ambientPath = path.join(hfDir, "assets", "audio", "ambient-pad.mp3");
if (!fs.existsSync(ambientPath)) {
  ambientPath = path.join(rootDir, "00_Shared", "Audio_Library", "Music_Ambient", "warm_reflective_pad.mp3");
}
const hasAmbient = useAmbient && fs.existsSync(ambientPath);

// SRT path
let srtPath = "";
if (useCaptions) {
  const hfSrts = listFiles(path.join(hfDir, "assets", "subtitles"), /\.srt$/i);
  const assetSrts = listFiles(path.join(epDir, "03_Assets", "Subtitles"), /\.srt$/i);
  if (hfSrts.length) srtPath = path.join(hfDir, "assets", "subtitles", hfSrts[0]);
  else if (assetSrts.length) srtPath = path.join(epDir, "03_Assets", "Subtitles", assetSrts[0]);
}
const hasCaptions = Boolean(useCaptions && srtPath && fs.existsSync(srtPath));

// Output path
const outDir = path.join(epDir, "05_Exports", "YouTube_16x9");
fs.mkdirSync(outDir, { recursive: true });
const outPath = opts.out
  ? path.resolve(opts.out)
  : path.join(outDir, `${epFolderName}_ffmpeg.mp4`);

console.log(`\n=== FFmpeg Direct Render: ${epFolderName} ===`);
console.log(`  Audio:      ${path.relative(rootDir, audioPath)} (${exactDuration.toFixed(2)}s)`);
console.log(`  Chapters:   ${chapters.length} [${chapterSource}] (${chapters.map((c) => `${c.id}:${c.duration}s`).join(", ")})`);
console.log(`  Ken Burns:  ${opts.kenBurns ? "on" : "off"}`);
console.log(`  Ambient:    ${hasAmbient ? path.relative(rootDir, ambientPath) : "off"}`);
console.log(`  Captions:   ${hasCaptions ? path.relative(rootDir, srtPath) : "off"}`);
console.log(`  Output:     ${path.relative(rootDir, outPath)}\n`);

// 3. Build FFmpeg arguments (run with cwd = epDir so relative SRT paths avoid Windows C:\ escaping issues)
const ffArgs = ["-y"];

for (const ch of chapters) {
  if (opts.kenBurns) {
    ffArgs.push("-i", ch.imgPath);
  } else {
    ffArgs.push("-loop", "1", "-t", String(ch.duration), "-i", ch.imgPath);
  }
}

const voiceIdx = chapters.length;
ffArgs.push("-i", audioPath);

let ambientIdx = -1;
if (hasAmbient) {
  ambientIdx = voiceIdx + 1;
  ffArgs.push("-stream_loop", "-1", "-i", ambientPath);
}

const filters = [];
const vLabels = [];

for (let i = 0; i < chapters.length; i++) {
  const ch = chapters[i];
  const frames = Math.max(1, Math.round(ch.duration * opts.fps));
  const outLabel = `v${i}`;
  if (opts.kenBurns) {
    const zoomExpr =
      i % 2 === 0
        ? `1+0.08*on/${frames}`
        : `1.08-0.08*on/${frames}`;
    filters.push(
      `[${i}:v]scale=2304:1296:force_original_aspect_ratio=increase,crop=2304:1296,` +
        `zoompan=z='${zoomExpr}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${frames}:s=1920x1080:fps=${opts.fps},` +
        `setsar=1,format=yuv420p[${outLabel}]`
    );
  } else {
    filters.push(
      `[${i}:v]scale=1920:1080:force_original_aspect_ratio=increase,crop=1920:1080,` +
        `fps=${opts.fps},setsar=1,format=yuv420p[${outLabel}]`
    );
  }
  vLabels.push(`[${outLabel}]`);
}

let videoOut = "vcat";
if (chapters.length === 1) {
  filters.push(`${vLabels[0]}null[${videoOut}]`);
} else {
  filters.push(`${vLabels.join("")}concat=n=${chapters.length}:v=1:a=0[${videoOut}]`);
}

if (hasCaptions) {
  const relSrt = path.relative(epDir, srtPath).replace(/\\/g, "/");
  const escapedSrt = relSrt.replace(/'/g, "\\'");
  filters.push(
    `[${videoOut}]subtitles='${escapedSrt}':force_style='FontName=Noto Sans Malayalam,FontSize=20,PrimaryColour=&H00E4F2FA,BackColour=&H8810182B,BorderStyle=4,Outline=0,Shadow=0,MarginV=48'[vsub]`
  );
  videoOut = "vsub";
}

let audioOut = `${voiceIdx}:a`;
if (hasAmbient) {
  filters.push(
    `[${ambientIdx}:a]atrim=0:${exactDuration.toFixed(2)},asetpts=PTS-STARTPTS,volume=0.24[amb]`
  );
  filters.push(
    `[${voiceIdx}:a][amb]amix=inputs=2:duration=first:dropout_transition=2:normalize=0[aout]`
  );
  audioOut = "[aout]";
} else {
  audioOut = `${voiceIdx}:a`;
}

ffArgs.push(
  "-filter_complex",
  filters.join(";"),
  "-map",
  `[${videoOut}]`,
  "-map",
  audioOut,
  "-c:v",
  "libx264",
  "-preset",
  opts.preset,
  "-crf",
  String(opts.crf),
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
  outPath
);

const res = spawnSync("ffmpeg", ffArgs, { cwd: epDir, stdio: "inherit" });
if (res.status !== 0) {
  console.error("\nFFmpeg render failed.");
  process.exit(res.status ?? 1);
}

console.log(`\nDone! Exported MP4:\n  ${path.relative(rootDir, outPath)}`);
