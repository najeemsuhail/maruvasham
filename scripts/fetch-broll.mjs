#!/usr/bin/env node
/**
 * Fetch free, royalty-free B-roll videos (.mp4), images (.jpg), and GIFs (.gif)
 * from Wikimedia Commons (no API key needed!), Pixabay, or Pexels using a prompts doc
 * (01_Script/broll_prompts.docx/.txt/.md) or interactive prompts.
 *
 * Prompt doc line format:
 *   01: video: indian classroom students
 *   ch02: image: vintage books warm sunlight
 *   03: gif: glowing lightbulb idea
 *   short01: video: stressed student exam
 *   short02: image: sunrise over misty hills
 *
 * Usage:
 *   node scripts/fetch-broll.mjs <EpisodeFolder>
 *   node scripts/fetch-broll.mjs <EpisodeFolder> --provider pixabay
 *   node scripts/fetch-broll.mjs <EpisodeFolder> --doc Episodes/<EP>/01_Script/broll_prompts.txt
 *   node scripts/fetch-broll.mjs <EpisodeFolder> --dry-run
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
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
if (!argv.length || argv.includes("-h") || argv.includes("--help")) {
  console.log("Usage: node scripts/fetch-broll.mjs <EpisodeFolder> [--provider wikimedia|pixabay|pexels] [--doc <prompts.docx|.txt>] [--type video|image|gif] [--dry-run]");
  process.exit(0);
}

const epArg = argv[0];
const cli = {
  provider: "",
  doc: "",
  defaultType: "video",
  force: false,
  dryRun: false,
};

for (let i = 1; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--provider" && argv[i + 1]) cli.provider = argv[++i].toLowerCase();
  else if (a === "--doc" && argv[i + 1]) cli.doc = argv[++i];
  else if (a === "--type" && argv[i + 1]) cli.defaultType = argv[++i].toLowerCase();
  else if (a === "--force") cli.force = true;
  else if (a === "--dry-run") cli.dryRun = true;
}

if (!["video", "image", "gif"].includes(cli.defaultType)) {
  console.error(`Unsupported --type "${cli.defaultType}". Use video, image, or gif.`);
  process.exit(1);
}
if (cli.provider && !["wikimedia", "pixabay", "pexels"].includes(cli.provider)) {
  console.error(`Unsupported --provider "${cli.provider}". Use wikimedia, pixabay, or pexels.`);
  process.exit(1);
}

const epDir = fs.existsSync(epArg) ? path.resolve(epArg) : path.join(rootDir, "Episodes", epArg);
if (!fs.existsSync(epDir)) {
  console.error(`Episode folder not found: ${epDir}`);
  process.exit(1);
}
const epFolderName = path.basename(epDir);
const pixabayKey = process.env.PIXABAY_API_KEY || "";
const pexelsKey = process.env.PEXELS_API_KEY || "";
const activeProvider = cli.provider || (pixabayKey ? "pixabay" : pexelsKey ? "pexels" : "wikimedia");

// ---------- Pure-Node .docx / .txt reader ----------
function readZipEntry(zipBuffer, targetName) {
  let eocdOffset = -1;
  for (let i = zipBuffer.length - 22; i >= Math.max(0, zipBuffer.length - 65557); i--) {
    if (zipBuffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) throw new Error("Invalid .docx");
  const cdCount = zipBuffer.readUInt16LE(eocdOffset + 10);
  let cdOffset = zipBuffer.readUInt32LE(eocdOffset + 16);
  for (let i = 0; i < cdCount; i++) {
    if (zipBuffer.readUInt32LE(cdOffset) !== 0x02014b50) break;
    const comp = zipBuffer.readUInt16LE(cdOffset + 10);
    const cs = zipBuffer.readUInt32LE(cdOffset + 20);
    const nl = zipBuffer.readUInt16LE(cdOffset + 28);
    const el = zipBuffer.readUInt16LE(cdOffset + 30);
    const cl = zipBuffer.readUInt16LE(cdOffset + 32);
    const lho = zipBuffer.readUInt32LE(cdOffset + 42);
    const name = zipBuffer.subarray(cdOffset + 46, cdOffset + 46 + nl).toString("utf8");
    if (name === targetName) {
      const lnl = zipBuffer.readUInt16LE(lho + 26);
      const lel = zipBuffer.readUInt16LE(lho + 28);
      const ds = lho + 30 + lnl + lel;
      const compData = zipBuffer.subarray(ds, ds + cs);
      return comp === 8 ? zlib.inflateRawSync(compData) : compData;
    }
    cdOffset += 46 + nl + el + cl;
  }
  throw new Error(`Entry ${targetName} not found`);
}

function decodeXml(str) {
  return str
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function readPromptLines(filePath) {
  if (/\.docx$/i.test(filePath)) {
    const xml = readZipEntry(fs.readFileSync(filePath), "word/document.xml").toString("utf8");
    const lines = [];
    for (const pm of xml.matchAll(/<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g)) {
      const tx = [...pm[1].matchAll(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g)]
        .map((t) => decodeXml(t[1]))
        .join("")
        .replace(/\s+/g, " ")
        .trim();
      if (tx) lines.push(tx);
    }
    return lines;
  }
  return fs
    .readFileSync(filePath, "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
}

function parsePromptSpec(rawSpec, defaultType) {
  const m = /^(video|mp4|image|img|photo|png|jpg|gif)\s*:\s*(.+)$/i.exec(rawSpec.trim());
  if (!m) return { type: defaultType, query: rawSpec.trim() };
  const t = m[1].toLowerCase();
  const type = t === "gif" ? "gif" : ["image", "img", "photo", "png", "jpg"].includes(t) ? "image" : "video";
  return { type, query: m[2].trim() };
}

function parsePromptDoc(filePath, defaultType) {
  const lines = readPromptLines(filePath);
  const jobs = [];
  for (const line of lines) {
    const m = /^(?:(short)\s*0*(\d+)|(?:ch(?:apter)?\s*)?0*(\d+))\s*:\s*(.+)$/i.exec(line);
    if (!m) continue;
    const kind = m[1] ? "short" : "chapter";
    const num = Number(m[1] ? m[2] : m[3]);
    const parts = m[4].split(";").map((s) => s.trim()).filter(Boolean);
    for (const part of parts) {
      const spec = parsePromptSpec(part, defaultType);
      if (spec.query) {
        jobs.push({
          kind,
          num,
          orientation: kind === "short" ? "portrait" : "landscape",
          ...spec,
        });
      }
    }
  }
  return jobs;
}

function slugify(str) {
  return String(str || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 32) || "clip";
}

// ---------- Pixabay & Pexels APIs (with rate-limit backoff) ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchJsonWithRateLimit(url, options, label, maxRetries = 3) {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    const res = await fetch(url, options);
    if (res.ok) return await res.json();
    const errText = await res.text();
    if (res.status === 429 && attempt < maxRetries) {
      const retryAfter = Number(res.headers.get("retry-after") || res.headers.get("x-ratelimit-reset") || 0);
      const waitSec = retryAfter > 0 && retryAfter <= 65 ? retryAfter : attempt * 10;
      console.warn(`  ${label} rate limit (429), waiting ${waitSec}s before retry (${attempt}/${maxRetries})...`);
      await sleep(waitSec * 1000);
      continue;
    }
    throw new Error(`${label} API error (${res.status}): ${errText}`);
  }
}

async function fetchPixabayVideo(query, orientation, outMp4Path) {
  const url = `https://pixabay.com/api/videos/?key=${encodeURIComponent(pixabayKey)}&q=${encodeURIComponent(query)}&per_page=10&safesearch=true`;
  const data = await fetchJsonWithRateLimit(url, {}, "Pixabay Video");
  const hits = data.hits || [];
  if (!hits.length) return false;

  const wantPortrait = orientation === "portrait";
  const pickBestFile = (hit) => {
    const v = hit.videos || {};
    return v.large?.url ? v.large : v.medium?.url ? v.medium : v.small?.url ? v.small : v.tiny;
  };
  const oriented = hits.find((h) => {
    const f = pickBestFile(h);
    return f && (wantPortrait ? f.height >= f.width : f.width >= f.height);
  });
  const best = pickBestFile(oriented || hits[0]);
  if (!best?.url) return false;

  const dl = await fetch(best.url);
  if (!dl.ok) throw new Error(`Failed to download Pixabay video (${dl.status})`);
  fs.writeFileSync(outMp4Path, Buffer.from(await dl.arrayBuffer()));
  return true;
}

async function fetchPixabayImage(query, orientation, outImgPath) {
  const pixOrient = orientation === "portrait" ? "vertical" : "horizontal";
  const url = `https://pixabay.com/api/?key=${encodeURIComponent(pixabayKey)}&q=${encodeURIComponent(query)}&orientation=${pixOrient}&image_type=photo&per_page=5&safesearch=true`;
  const data = await fetchJsonWithRateLimit(url, {}, "Pixabay Image");
  const hit = data.hits?.[0];
  const srcUrl = hit?.largeImageURL || hit?.webformatURL;
  if (!srcUrl) return false;

  const dl = await fetch(srcUrl);
  if (!dl.ok) throw new Error(`Failed to download Pixabay photo (${dl.status})`);
  fs.writeFileSync(outImgPath, Buffer.from(await dl.arrayBuffer()));
  return true;
}

async function fetchPexelsVideo(query, orientation, outMp4Path) {
  const url = `https://api.pexels.com/videos/search?query=${encodeURIComponent(query)}&orientation=${orientation}&per_page=5`;
  const data = await fetchJsonWithRateLimit(url, { headers: { Authorization: pexelsKey } }, "Pexels Video");
  const video = data.videos?.[0];
  if (!video?.video_files?.length) return false;

  const mp4s = video.video_files.filter((f) => f.file_type === "video/mp4" && f.link);
  mp4s.sort((a, b) => Math.abs((a.width || 0) - 1920) - Math.abs((b.width || 0) - 1920));
  const best = mp4s[0] || video.video_files[0];

  const dl = await fetch(best.link);
  if (!dl.ok) throw new Error(`Failed to download video (${dl.status})`);
  fs.writeFileSync(outMp4Path, Buffer.from(await dl.arrayBuffer()));
  return true;
}

async function fetchPexelsImage(query, orientation, outImgPath) {
  const url = `https://api.pexels.com/v1/search?query=${encodeURIComponent(query)}&orientation=${orientation}&per_page=5`;
  const data = await fetchJsonWithRateLimit(url, { headers: { Authorization: pexelsKey } }, "Pexels Photo");
  const photo = data.photos?.[0];
  const srcUrl = photo?.src?.large2x || photo?.src?.original || photo?.src?.large;
  if (!srcUrl) return false;

  const dl = await fetch(srcUrl);
  if (!dl.ok) throw new Error(`Failed to download photo (${dl.status})`);
  fs.writeFileSync(outImgPath, Buffer.from(await dl.arrayBuffer()));
  return true;
}

const WIKIMEDIA_HEADERS = { "User-Agent": "LifestoriesPodcast/1.0 (https://github.com/suhailnajeem; local media fetcher)" };

const STOP_WORDS = new Set([
  "a", "an", "the", "and", "or", "with", "at", "in", "on", "of", "for", "to", "by", "from", "then",
  "into", "over", "under", "about", "their", "themselves", "slowly", "quickly", "friendly", "simple",
  "practical", "real", "world", "young", "using", "appearing", "trying", "completing", "checking",
]);

function buildQueryFallbacks(query) {
  const clean = query.replace(/[^\p{L}\p{N}\s]+/gu, " ").trim();
  const words = clean.split(/\s+/).filter(Boolean);
  const keywords = words.filter((w) => !STOP_WORDS.has(w.toLowerCase()) && w.length > 2);
  const list = [clean];
  if (keywords.length >= 3) list.push(keywords.slice(0, 3).join(" "));
  if (keywords.length >= 2) list.push(keywords.slice(0, 2).join(" "));
  if (keywords.length >= 1) list.push(keywords[0]);
  return [...new Set(list.filter(Boolean))];
}

async function fetchOpenverseImage(query, orientation, outImgPath) {
  const aspect = orientation === "portrait" ? "tall" : "wide";
  for (const q of buildQueryFallbacks(query)) {
    const url = `https://api.openverse.org/v1/images/?q=${encodeURIComponent(q)}&aspect_ratio=${aspect}&page_size=5`;
    try {
      const data = await fetchJsonWithRateLimit(url, { headers: WIKIMEDIA_HEADERS }, "Openverse Image");
      const hit = (data.results || []).find((r) => r.url && !/\.svg(\?|$)/i.test(r.url));
      if (!hit?.url) continue;
      const dl = await fetch(hit.url, { headers: WIKIMEDIA_HEADERS });
      if (!dl.ok) continue;
      const ctype = dl.headers.get("content-type") || "";
      if (!ctype.startsWith("image/")) continue;
      fs.writeFileSync(outImgPath, Buffer.from(await dl.arrayBuffer()));
      return true;
    } catch {
      // Try next fallback query
    }
  }
  return false;
}

async function fetchWikimediaImage(query, orientation, outImgPath) {
  for (const q of buildQueryFallbacks(query)) {
    const url =
      `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrnamespace=6` +
      `&gsrsearch=${encodeURIComponent(`${q} filetype:bitmap`)}&gsrlimit=12` +
      `&prop=imageinfo&iiprop=url|size|mime&iiurlwidth=1920&format=json`;
    const data = await fetchJsonWithRateLimit(url, { headers: WIKIMEDIA_HEADERS }, "Wikimedia Image");
    const pages = Object.values(data?.query?.pages || {});
    const candidates = pages
      .map((p) => p.imageinfo?.[0])
      .filter((info) => info?.url && /^image\/(jpeg|png|webp)$/i.test(info.mime || "") && (info.width || 0) >= 600);
    if (!candidates.length) continue;

    const wantPortrait = orientation === "portrait";
    const oriented = candidates.find((c) => (wantPortrait ? c.height >= c.width : c.width >= c.height));
    const best = oriented || candidates[0];
    const dlUrl = best.thumburl || best.url;

    const dl = await fetch(dlUrl, { headers: WIKIMEDIA_HEADERS });
    if (!dl.ok) continue;
    fs.writeFileSync(outImgPath, Buffer.from(await dl.arrayBuffer()));
    return true;
  }
  return fetchOpenverseImage(query, orientation, outImgPath);
}

async function fetchWikimediaVideo(query, orientation, outMp4Path) {
  for (const q of buildQueryFallbacks(query)) {
    const url =
      `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrnamespace=6` +
      `&gsrsearch=${encodeURIComponent(`${q} filetype:video`)}&gsrlimit=10` +
      `&prop=imageinfo&iiprop=url|size|mime&format=json`;
    const data = await fetchJsonWithRateLimit(url, { headers: WIKIMEDIA_HEADERS }, "Wikimedia Video");
    const pages = Object.values(data?.query?.pages || {});
    const candidates = pages
      .map((p) => p.imageinfo?.[0])
      .filter((info) => info?.url && /^video\//i.test(info.mime || ""));
    if (!candidates.length) continue;

    const wantPortrait = orientation === "portrait";
    const oriented = candidates.find((c) => (wantPortrait ? (c.height || 0) >= (c.width || 0) : (c.width || 0) >= (c.height || 0)));
    const best = oriented || candidates[0];

    const dl = await fetch(best.url, { headers: WIKIMEDIA_HEADERS });
    if (!dl.ok) continue;
    const ext = path.extname(new URL(best.url).pathname) || ".webm";
    const tmpFile = outMp4Path.replace(/\.mp4$/i, `.tmp${ext}`);
    fs.writeFileSync(tmpFile, Buffer.from(await dl.arrayBuffer()));

    if (ext.toLowerCase() === ".mp4") {
      fs.renameSync(tmpFile, outMp4Path);
      return true;
    }

    const ff = spawnSync(
      "ffmpeg",
      ["-y", "-t", "12", "-i", tmpFile, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-an", outMp4Path],
      { encoding: "utf8" },
    );
    if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    if (ff.status === 0) return true;
  }
  return false;
}

async function fetchGifFromVideo(query, orientation, outGifPath, provider) {
  const tmpMp4 = outGifPath.replace(/\.gif$/i, ".tmp.mp4");
  const ok =
    provider === "wikimedia"
      ? await fetchWikimediaVideo(query, orientation, tmpMp4)
      : provider === "pixabay"
        ? await fetchPixabayVideo(query, orientation, tmpMp4)
        : await fetchPexelsVideo(query, orientation, tmpMp4);
  if (!ok) return false;
  const scale = orientation === "portrait" ? "720:-1" : "960:-1";
  const res = spawnSync(
    "ffmpeg",
    [
      "-y",
      "-t",
      "3.5",
      "-i",
      tmpMp4,
      "-vf",
      `fps=15,scale=${scale}:flags=lanczos,split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse`,
      outGifPath,
    ],
    { encoding: "utf8" },
  );
  if (fs.existsSync(tmpMp4)) fs.unlinkSync(tmpMp4);
  if (res.status !== 0) throw new Error(`FFmpeg GIF conversion failed: ${res.stderr}`);
  return true;
}

async function main() {
  console.log(`\n=== Lifestories Free B-Roll Fetcher (${epFolderName}) ===\n`);

  const scriptDir = path.join(epDir, "01_Script");
  let docPath = cli.doc
    ? (fs.existsSync(cli.doc) ? path.resolve(cli.doc) : path.resolve(rootDir, cli.doc))
    : "";
  if (!docPath && fs.existsSync(scriptDir)) {
    const found = fs
      .readdirSync(scriptDir)
      .find((f) => /(broll|visual|prompt).*\.(docx|txt|md)$/i.test(f) && !f.startsWith("~$"));
    if (found) docPath = path.join(scriptDir, found);
  }

  let jobs = [];
  if (docPath && fs.existsSync(docPath)) {
    jobs = parsePromptDoc(docPath, cli.defaultType);
    console.log(`Loaded ${jobs.length} prompt(s) from ${path.relative(rootDir, docPath)}`);
  } else {
    const rl = createInterface({ input, output });
    const chaptersJsonPath = [
      path.join(epDir, "03_Assets", "chapters.json"),
      path.join(epDir, "04_HyperFrames", "assets", "chapters.json"),
    ].find((p) => fs.existsSync(p));

    if (chaptersJsonPath) {
      const chaps = JSON.parse(fs.readFileSync(chaptersJsonPath, "utf8"))?.chapters || [];
      console.log(`Enter B-roll prompts for ${chaps.length} chapter(s) (prefix with "image:" or "gif:" or "video:", Enter to skip):`);
      for (const ch of chaps) {
        const ans = (await rl.question(`  ch${String(ch.number).padStart(2, "0")} (${ch.title}): `)).trim();
        if (!ans) continue;
        for (const part of ans.split(";").map((s) => s.trim()).filter(Boolean)) {
          jobs.push({ kind: "chapter", num: ch.number, orientation: "landscape", ...parsePromptSpec(part, cli.defaultType) });
        }
      }
    } else {
      console.log("No broll_prompts doc or chapters.json found. Enter prompts like '01: video: classroom' or 'short01: image: books' (empty line to finish):");
      while (true) {
        const ans = (await rl.question("> ")).trim();
        if (!ans) break;
        const m = /^(?:(short)\s*0*(\d+)|(?:ch(?:apter)?\s*)?0*(\d+))\s*:\s*(.+)$/i.exec(ans);
        if (!m) {
          console.log("  Format: 01: video: query   OR   short01: image: query");
          continue;
        }
        const kind = m[1] ? "short" : "chapter";
        const num = Number(m[1] ? m[2] : m[3]);
        jobs.push({ kind, num, orientation: kind === "short" ? "portrait" : "landscape", ...parsePromptSpec(m[4], cli.defaultType) });
      }
    }
    rl.close();
  }

  if (!jobs.length) {
    console.log("No B-roll prompts provided. Exiting.");
    return;
  }

  if (cli.dryRun) {
    console.log(`Provider: ${activeProvider}`);
    console.log("\n--- Dry Run ---");
    for (const j of jobs) {
      const folder = j.kind === "short" ? `03_Assets/Shorts_9x16/short${String(j.num).padStart(2, "0")}/` : `03_Assets/Chapters_Visuals/ch${String(j.num).padStart(2, "0")}/`;
      console.log(`  [${j.type.toUpperCase()} | ${j.orientation}] "${j.query}" -> ${folder}`);
    }
    return;
  }

  if (activeProvider === "pixabay" && !pixabayKey) {
    console.error("\nMissing PIXABAY_API_KEY in .env. Get an instant free API key at https://pixabay.com/api/docs/ and add PIXABAY_API_KEY=... to .env");
    process.exit(1);
  }
  if (activeProvider === "pexels" && !pexelsKey) {
    console.error("\nMissing PEXELS_API_KEY in .env (or switch to Pixabay with PIXABAY_API_KEY in .env).");
    process.exit(1);
  }

  const counters = new Map();
  for (const job of jobs) {
    const pad = String(job.num).padStart(2, "0");
    const targetDir =
      job.kind === "short"
        ? path.join(epDir, "03_Assets", "Shorts_9x16", `short${pad}`)
        : path.join(epDir, "03_Assets", "Chapters_Visuals", `ch${pad}`);
    fs.mkdirSync(targetDir, { recursive: true });

    const key = `${job.kind}_${pad}`;
    const idx = (counters.get(key) || 0) + 1;
    counters.set(key, idx);

    const ext = job.type === "image" ? "jpg" : job.type === "gif" ? "gif" : "mp4";
    const fileName = `${String(idx).padStart(2, "0")}_${slugify(job.query)}.${ext}`;
    const outPath = path.join(targetDir, fileName);

    if (!cli.force && fs.existsSync(outPath) && fs.statSync(outPath).size > 0) {
      console.log(`Skipping existing: ${path.relative(epDir, outPath)}`);
      continue;
    }

    console.log(`Fetching [${activeProvider} | ${job.type} | ${job.orientation}] "${job.query}" -> ${path.relative(epDir, outPath)}...`);
    let ok = false;
    if (job.type === "image") {
      ok =
        activeProvider === "wikimedia"
          ? await fetchWikimediaImage(job.query, job.orientation, outPath)
          : activeProvider === "pixabay"
            ? await fetchPixabayImage(job.query, job.orientation, outPath)
            : await fetchPexelsImage(job.query, job.orientation, outPath);
    } else if (job.type === "gif") {
      ok = await fetchGifFromVideo(job.query, job.orientation, outPath, activeProvider);
    } else {
      ok =
        activeProvider === "wikimedia"
          ? await fetchWikimediaVideo(job.query, job.orientation, outPath)
          : activeProvider === "pixabay"
            ? await fetchPixabayVideo(job.query, job.orientation, outPath)
            : await fetchPexelsVideo(job.query, job.orientation, outPath);
    }

    if (!ok) console.warn(`  No ${activeProvider} result found for "${job.query}"`);
    await sleep(750);
  }

  console.log("\nDone! Run sync-chapters.mjs (for 16:9) or create-short.mjs (for 9:16) to wire/render.");
}

main().catch((err) => {
  console.error("\nError:", err.message || err);
  process.exit(1);
});
