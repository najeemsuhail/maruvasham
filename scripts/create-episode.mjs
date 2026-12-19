#!/usr/bin/env node
/**
 * Interactive CLI wizard to create and wire a Lifestories podcast episode
 * without needing an AI agent.
 *
 * Usage:
 *   node scripts/create-episode.mjs
 *   node scripts/create-episode.mjs <EP_CODE> <slug> ["Episode Title"]
 *   node scripts/create-episode.mjs <ExistingEpisodeFolder>
 *
 * Examples:
 *   node scripts/create-episode.mjs
 *   node scripts/create-episode.mjs EP06 quiet-strength "Quiet Strength"
 *   node scripts/create-episode.mjs EP06_quiet-strength
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync, spawn } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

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

function runSync(cmd, args, cwd = rootDir) {
  const res = spawnSync(cmd, args, {
    cwd,
    stdio: "inherit",
    shell: process.platform === "win32",
  });
  return res.status ?? 1;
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
  const val = Number.parseFloat((res.stdout || "").trim());
  if (!Number.isFinite(val) || val <= 0) {
    throw new Error(`Invalid audio duration from ffprobe for ${filePath}: ${res.stdout}`);
  }
  return val;
}

function listFiles(dir, regex) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => regex.test(f) && !f.startsWith("~$") && !f.startsWith("."))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" }));
}

function escapeHtmlAttr(str) {
  return str
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeHtmlText(str) {
  return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function buildChapterHtml(chId, duration, imgRelPath, altText, index) {
  const isFirst = index === 0;
  // Alternate gentle Ken Burns zoom-in / zoom-out with subtle pan
  const fromVars = isFirst
    ? `{ scale: 1.0, x: 0, y: 0 }`
    : index % 2 === 1
      ? `{ scale: 1.0, x: 0, y: 0 }`
      : `{ scale: 1.12, x: 14, y: -8 }`;
  const toVars = isFirst
    ? `{ scale: 1.12, x: -12, y: -8, duration: ${duration}, ease: "none" }`
    : index % 2 === 1
      ? `{ scale: 1.12, x: -14, y: -8, duration: ${duration}, ease: "none" }`
      : `{ scale: 1.0, x: 0, y: 0, duration: ${duration}, ease: "none" }`;
  const fadeLine = isFirst
    ? ""
    : `\n    tl.fromTo("#${chId}-bg", { opacity: 0 }, { opacity: 1, duration: 1.2, ease: "power1.out" }, 0);`;

  return `<template>
  <style>
    #root { position: absolute; inset: 0; overflow: hidden; background: #2B1810; }
    #${chId}-bg { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; transform-origin: center center; }
    #${chId}-scrim {
      position: absolute; inset: 0;
      background:
        radial-gradient(ellipse at center, rgba(43,24,16,0.0) 48%, rgba(20,10,6,0.58) 100%),
        linear-gradient(180deg, rgba(43,24,16,0.34) 0%, rgba(43,24,16,0.0) 35%, rgba(43,24,16,0.78) 100%);
      pointer-events: none;
    }
  </style>
  <div id="root" data-composition-id="${chId}" data-duration="${duration}" data-width="1920" data-height="1080">
    <img id="${chId}-bg" class="clip" data-layout-allow-overflow data-start="0" data-duration="${duration}" src="${escapeHtmlAttr(imgRelPath)}" alt="${escapeHtmlAttr(altText)}" />
    <div id="${chId}-scrim"></div>
  </div>
  <script>
    const tl = gsap.timeline({ paused: true });${fadeLine}
    tl.fromTo("#${chId}-bg", ${fromVars}, ${toVars}, 0);
    window.__timelines["${chId}"] = tl;
  </script>
</template>
`;
}

function updateHudOverlay(hudPath, title, totalDuration) {
  let content = fs.readFileSync(hudPath, "utf8");
  content = content
    .replace(/data-duration="\d+"/g, `data-duration="${totalDuration}"`)
    .replace(/const totalDuration = \d+;/, `const totalDuration = ${totalDuration};`)
    .replace(
      /(<div id="hud-title"[^>]*>)([\s\S]*?)(<\/div>)/,
      `$1${escapeHtmlText(title)}$3`
    );
  fs.writeFileSync(hudPath, content, "utf8");
}

function buildIndexHtml({
  totalDuration,
  exactDuration,
  chapters,
  ambientPadDuration,
  includeCaptions,
}) {
  const lines = [];
  lines.push(
    `      <audio id="voiceover" class="clip" src="assets/audio/episode.mp3" data-start="0" data-duration="${exactDuration.toFixed(2)}" data-volume="1" data-track-index="0"></audio>`
  );

  if (ambientPadDuration && ambientPadDuration > 0) {
    const step = Math.floor(ambientPadDuration);
    for (let start = 0; start < totalDuration; start += step) {
      const dur = Math.min(step, totalDuration - start);
      lines.push(
        `      <audio id="pad-${start}" class="clip" src="assets/audio/ambient-pad.mp3" data-start="${start}" data-duration="${dur}" data-volume="0.24" data-track-index="4"></audio>`
      );
    }
  }

  for (const ch of chapters) {
    lines.push(
      `      <div id="${ch.id}" data-composition-id="${ch.id}" data-composition-src="compositions/${ch.id}.html" data-start="${ch.start}" data-duration="${ch.duration}" data-track-index="1" data-track-kind="graphics" data-width="1920" data-height="1080" style="z-index: 1;"></div>`
    );
  }

  lines.push(
    `      <div id="hud" data-composition-id="hud" data-composition-src="compositions/hud-overlay.html" data-start="0" data-duration="${totalDuration}" data-track-index="2" data-track-kind="graphics" data-width="1920" data-height="1080" style="z-index: 2;"></div>`
  );

  if (includeCaptions) {
    lines.push(
      `      <div id="captions" data-composition-id="captions" data-composition-src="compositions/captions.html" data-start="0" data-duration="${totalDuration}" data-track-index="3" data-track-kind="captions" data-width="1920" data-height="1080" style="z-index: 3;"></div>`
    );
  }

  return `<!doctype html>
<html lang="ml">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=1920, height=1080" />
    <script src="https://cdn.jsdelivr.net/npm/gsap@3.15.0/dist/gsap.min.js"></script>
    <style>
      * { margin: 0; padding: 0; box-sizing: border-box; }
      html, body { margin: 0; width: 1920px; height: 1080px; overflow: hidden; background: #2B1810; }
      #root { position: relative; width: 100%; height: 100%; }
    </style>
  </head>
  <body>
    <div id="root" data-composition-id="main" data-start="0" data-duration="${totalDuration}" data-width="1920" data-height="1080" data-fps="30">
${lines.join("\n")}
    </div>
    <script>
      window.__timelines["main"] = gsap.timeline({ paused: true });
    </script>
  </body>
</html>
`;
}

async function main() {
  console.log("\n=== Lifestories Interactive Episode Wizard (ElevenLabs) ===\n");

  const args = process.argv.slice(2);
  let epFolderName = "";
  let epDir = "";
  let epTitle = "";

  // 1. Resolve or scaffold episode folder
  if (args.length === 1 && fs.existsSync(path.join(rootDir, "Episodes", args[0]))) {
    epFolderName = args[0];
    epDir = path.join(rootDir, "Episodes", epFolderName);
    console.log(`Using existing episode folder: Episodes/${epFolderName}`);
  } else {
    let epCode = args[0] || "";
    let slug = args[1] || "";
    epTitle = args.slice(2).join(" ");

    if (!epCode) {
      epCode = await ask("Episode code (e.g. EP06)");
    }
    if (!epCode) {
      console.error("Episode code is required.");
      process.exit(1);
    }

    // Allow passing an existing folder name directly at the first prompt
    const directDir = path.join(rootDir, "Episodes", epCode);
    if (!slug && fs.existsSync(directDir)) {
      epFolderName = epCode;
      epDir = directDir;
      console.log(`Using existing episode folder: Episodes/${epFolderName}`);
    } else {
      if (!slug) {
        slug = await ask("Episode slug (e.g. quiet-strength)");
      }
      if (!slug) {
        console.error("Episode slug is required.");
        process.exit(1);
      }
      const normalizedCode = epCode.toUpperCase();
      const normalizedSlug = slug
        .toLowerCase()
        .replace(/[^a-z0-9-_]+/g, "-")
        .replace(/^-|-$/g, "");
      epFolderName = `${normalizedCode}_${normalizedSlug}`;
      epDir = path.join(rootDir, "Episodes", epFolderName);

      if (fs.existsSync(epDir)) {
        console.log(`Found existing episode folder: Episodes/${epFolderName}`);
      } else {
        if (!epTitle) {
          epTitle = await ask("Episode title (shown in HUD)", epFolderName);
        }
        const status = runSync("node", [
          path.join("scripts", "new-episode.mjs"),
          normalizedCode,
          normalizedSlug,
          epTitle,
        ]);
        if (status !== 0) process.exit(status);
      }
    }
  }

  const scriptDir = path.join(epDir, "01_Script");
  const finalMixDir = path.join(epDir, "02_Audio", "Final_Mix");
  const chaptersVisualsDir = path.join(epDir, "03_Assets", "Chapters_Visuals");
  const chaptersLegacyDir = path.join(epDir, "03_Assets", "Chapters_PNG");
  const chaptersPngDir = fs.existsSync(chaptersVisualsDir) ? chaptersVisualsDir : chaptersLegacyDir;
  const subDir = path.join(epDir, "03_Assets", "Subtitles");
  const hfDir = path.join(epDir, "04_HyperFrames");
  const hfAudioDir = path.join(hfDir, "assets", "audio");
  const hfChaptersDir = path.join(hfDir, "assets", "chapters");
  const hfSubDir = path.join(hfDir, "assets", "subtitles");
  const hfEpisodeMp3 = path.join(hfAudioDir, "episode.mp3");
  const metaPath = path.join(hfDir, "meta.json");

  if (!epTitle && fs.existsSync(metaPath)) {
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
      epTitle = meta.title || epFolderName;
    } catch {
      epTitle = epFolderName;
    }
  }

  // 2. Check for audio or script (wait interactively if missing)
  console.log("\n--- Step 2: Audio & Script ---");
  let hasAudio = fs.existsSync(hfEpisodeMp3);
  if (!hasAudio) {
    const existingMix = listFiles(finalMixDir, /\.mp3$/i);
    if (existingMix.length) {
      fs.mkdirSync(hfAudioDir, { recursive: true });
      fs.copyFileSync(path.join(finalMixDir, existingMix[0]), hfEpisodeMp3);
      console.log(`Copied existing audio: 02_Audio/Final_Mix/${existingMix[0]} -> 04_HyperFrames/assets/audio/episode.mp3`);
      hasAudio = true;
    }
  } else {
    console.log(`Found existing audio: Episodes/${epFolderName}/04_HyperFrames/assets/audio/episode.mp3`);
  }

  let generateAudio = !hasAudio;
  if (hasAudio) {
    const regen = await askYesNo("Audio already exists. Re-generate via ElevenLabs?", false);
    generateAudio = regen;
  }

  if (generateAudio) {
    while (true) {
      const allScripts = listFiles(scriptDir, /\.(docx|txt|md)$/i);
      const mainScripts = allScripts.filter((f) => !/(short|broll|visual|prompt)/i.test(f));
      const scripts = mainScripts.length ? mainScripts : allScripts;
      const mixes = listFiles(finalMixDir, /\.mp3$/i);
      if (scripts.length > 0) {
        console.log(`Found script: Episodes/${epFolderName}/01_Script/${scripts[0]}`);
        break;
      }
      if (!hasAudio && mixes.length > 0) {
        fs.mkdirSync(hfAudioDir, { recursive: true });
        fs.copyFileSync(path.join(finalMixDir, mixes[0]), hfEpisodeMp3);
        console.log(`Found final audio: 02_Audio/Final_Mix/${mixes[0]}`);
        generateAudio = false;
        break;
      }
      console.log(`\n[Waiting for script] No .docx / .txt / .md script found in:`);
      console.log(`  ${scriptDir}`);
      console.log(`(Or place an existing mastered .mp3 in ${finalMixDir})`);
      await rl.question("Add the file and press Enter to re-check...");
    }
  }

  if (generateAudio) {
    console.log("\nRunning ElevenLabs dry-run (0 credits)...");
    const dryStatus = runSync("node", [
      path.join("scripts", "generate-audio.mjs"),
      epFolderName,
      "--provider",
      "elevenlabs",
      "--dry-run",
    ]);
    if (dryStatus !== 0) process.exit(dryStatus);

    const testOne = await askYesNo("\nTest 1 chunk first (--limit-chunks 1) before full generation?", false);
    if (testOne) {
      const testStatus = runSync("node", [
        path.join("scripts", "generate-audio.mjs"),
        epFolderName,
        "--provider",
        "elevenlabs",
        "--limit-chunks",
        "1",
      ]);
      if (testStatus !== 0) process.exit(testStatus);
      console.log(`\nSample saved in Episodes/${epFolderName}/02_Audio/Raw/. Listen to verify quality.`);
    }

    const proceedFull = await askYesNo("Generate full ElevenLabs episode audio + synced SRT now?", true);
    if (!proceedFull) {
      console.log("Stopped before full ElevenLabs generation. Re-run this script anytime to continue.");
      rl.close();
      return;
    }

    const genStatus = runSync("node", [
      path.join("scripts", "generate-audio.mjs"),
      epFolderName,
      "--provider",
      "elevenlabs",
    ]);
    if (genStatus !== 0) process.exit(genStatus);
  }

  // 2b. Optional secondary language audio (Hindi, Tamil, English, etc.) via ElevenLabs
  const genExtraLangs = await askYesNo(
    "\nGenerate secondary language audio + .srt via ElevenLabs (e.g. HI, TA, EN)?",
    false
  );
  if (genExtraLangs) {
    const langsRaw = await ask("Language codes (comma-separated, e.g. HI, TA, EN)", "HI");
    const langs = langsRaw
      .split(",")
      .map((s) => s.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, ""))
      .filter(Boolean);

    for (const lang of langs) {
      const findLangScript = () => {
        const re = new RegExp(`_${lang}\\.(docx|txt|md)$`, "i");
        const found = listFiles(scriptDir, re);
        return found.length ? path.join(scriptDir, found[0]) : "";
      };

      let langScript = findLangScript();
      if (!langScript) {
        console.log(`\nNo translated script (*_${lang}.docx/.txt/.md) found in 01_Script/.`);
        const waitOrSkip = await ask(`Add *_${lang}.docx/.txt to 01_Script/ and press Enter (or type 'skip')`, "");
        if (waitOrSkip.toLowerCase() !== "skip") {
          langScript = findLangScript();
        }
      }

      if (!langScript) {
        console.log(`Skipping ${lang} (no *_${lang} script found).`);
        continue;
      }

      console.log(`\nRunning ${lang} ElevenLabs dry-run (0 credits) using ${path.basename(langScript)}...`);
      const dryLangStatus = runSync("node", [
        path.join("scripts", "generate-audio.mjs"),
        epFolderName,
        "--provider",
        "elevenlabs",
        "--lang",
        lang,
        "--script",
        langScript,
        "--dry-run",
      ]);
      if (dryLangStatus !== 0) continue;

      const proceedLang = await askYesNo(`Generate full ${lang} ElevenLabs audio + .srt now?`, true);
      if (proceedLang) {
        runSync("node", [
          path.join("scripts", "generate-audio.mjs"),
          epFolderName,
          "--provider",
          "elevenlabs",
          "--lang",
          lang,
          "--script",
          langScript,
        ]);
      }
    }
  }

  // 3. Measure exact audio duration
  console.log("\n--- Step 3: Audio Duration ---");
  const exactDuration = getAudioDuration(hfEpisodeMp3);
  const totalDuration = Math.ceil(exactDuration);
  console.log(`Measured audio duration: ${exactDuration.toFixed(2)}s (timeline: ${totalDuration}s)`);

  // 4. Check for chapter images (wait interactively if missing)
  console.log("\n--- Step 4: Chapter Images ---");
  const imgRegex = /\.(png|jpe?g|webp)$/i;
  let chapterFiles = [];

  while (true) {
    const hfImgs = listFiles(hfChaptersDir, imgRegex);
    const assetImgs = listFiles(chaptersPngDir, imgRegex);

    if (assetImgs.length > 0) {
      const needsSync =
        assetImgs.length !== hfImgs.length ||
        assetImgs.some((f, idx) => {
          if (hfImgs[idx] !== f) return true;
          const srcStat = fs.statSync(path.join(chaptersPngDir, f));
          const dstStat = fs.statSync(path.join(hfChaptersDir, f));
          return srcStat.size !== dstStat.size || srcStat.mtimeMs > dstStat.mtimeMs;
        });
      if (needsSync) {
        fs.mkdirSync(hfChaptersDir, { recursive: true });
        for (const oldFile of hfImgs) {
          if (!assetImgs.includes(oldFile)) {
            fs.unlinkSync(path.join(hfChaptersDir, oldFile));
          }
        }
        for (const f of assetImgs) {
          fs.copyFileSync(path.join(chaptersPngDir, f), path.join(hfChaptersDir, f));
        }
        console.log(`Synced ${assetImgs.length} image(s) from ${path.basename(chaptersPngDir)}/ -> 04_HyperFrames/assets/chapters/`);
      }
    }

    chapterFiles = listFiles(hfChaptersDir, imgRegex);
    if (chapterFiles.length > 0) {
      break;
    }

    console.log(`\n[Waiting for chapter images] No images (.png / .jpg / .webp) found in:`);
    console.log(`  ${chaptersPngDir}`);
    console.log(`  or ${hfChaptersDir}`);
    console.log(`Tip: Name them in order (e.g. 01-intro.png, 02-story.png, ...) for automatic sequencing.`);
    await rl.question("Add your chapter images and press Enter to re-check...");
  }

  console.log(`Found ${chapterFiles.length} chapter image(s):`);
  chapterFiles.forEach((f, idx) => console.log(`  ${idx + 1}. ${f}`));

  // Check for chapters.json generated by generate-audio.mjs
  const findChaptersJson = () =>
    [
      path.join(hfDir, "assets", "chapters.json"),
      path.join(epDir, "03_Assets", "chapters.json"),
    ].find((p) => fs.existsSync(p));

  let chaptersJsonPath = findChaptersJson();
  if (!chaptersJsonPath && listFiles(scriptDir, /\.(docx|txt|md)$/i).length > 0) {
    const addMarkers = await askYesNo(
      "\nNo chapters.json found. Add [chapter: 02 - Title] markers or Word headings to 01_Script/ for exact story transitions & YouTube chapters?",
      false
    );
    if (addMarkers) {
      await rl.question("Update your script in 01_Script/ and press Enter to extract chapter timestamps...");
      const chStatus = runSync("node", [
        path.join("scripts", "generate-audio.mjs"),
        epFolderName,
        "--chapters-only",
      ]);
      if (chStatus !== 0) {
        console.log("Could not generate chapters.json automatically (e.g. uncached/external audio). Falling back to manual/equal split.");
      }
      chaptersJsonPath = findChaptersJson();
    }
  }

  let alignedChapters = null;
  if (chaptersJsonPath) {
    try {
      const parsedJson = JSON.parse(fs.readFileSync(chaptersJsonPath, "utf8"));
      if (Array.isArray(parsedJson?.chapters) && parsedJson.chapters.length > 0) {
        alignedChapters = parsedJson.chapters;
      }
    } catch {
      // Ignore malformed chapters.json
    }
  }

  // Compute default durations (prefer exact chapters.json timestamps if count matches, else equal split)
  const baseDur = Math.floor(totalDuration / chapterFiles.length);
  const remainder = totalDuration - baseDur * chapterFiles.length;
  let defaultDurs = chapterFiles.map((_, idx) => (idx === chapterFiles.length - 1 ? baseDur + remainder : baseDur));
  let defaultSourceLabel = "equal split";

  if (alignedChapters && alignedChapters.length === chapterFiles.length) {
    let cursorCheck = 0;
    defaultDurs = alignedChapters.map((ch, idx) => {
      const dur =
        idx === alignedChapters.length - 1
          ? Number(Math.max(0.5, totalDuration - cursorCheck).toFixed(2))
          : Number(Number(ch.duration).toFixed(2));
      cursorCheck = Number((cursorCheck + dur).toFixed(2));
      return dur;
    });
    defaultSourceLabel = "chapters.json TTS alignment";
    console.log(`\nLoaded exact chapter timestamps from ${path.relative(rootDir, chaptersJsonPath)}:`);
    alignedChapters.forEach((ch, idx) => {
      console.log(`  ${ch.timestamp}  ch${String(idx + 1).padStart(2, "0")} (${defaultDurs[idx]}s) - ${ch.title}`);
    });
  } else if (alignedChapters) {
    console.log(
      `\nNote: ${path.relative(rootDir, chaptersJsonPath)} has ${alignedChapters.length} chapter(s) vs ${chapterFiles.length} image(s) — defaulting to equal split.`
    );
  }

  const customDursRaw = await ask(
    `Chapter durations in seconds (comma-separated, or Enter for ${defaultSourceLabel}: ${defaultDurs.join(",")})`,
    ""
  );

  let chapterDurs = defaultDurs;
  if (customDursRaw) {
    const parsed = customDursRaw
      .split(",")
      .map((s) => Number.parseFloat(s.trim()))
      .filter((n) => Number.isFinite(n) && n > 0);
    if (parsed.length === chapterFiles.length) {
      chapterDurs = parsed.map((n) => Number(n.toFixed(2)));
    } else {
      console.log(
        `Expected ${chapterFiles.length} numbers, got ${parsed.length}. Using ${defaultSourceLabel}: ${defaultDurs.join(",")}`
      );
    }
  }

  // 5. Episode options
  console.log("\n--- Step 5: Episode Options ---");
  const titleOverride = await ask("Episode HUD title", epTitle || epFolderName);
  epTitle = titleOverride || epFolderName;

  // Sync subtitles if available
  const hfSrts = listFiles(hfSubDir, /\.srt$/i);
  const assetSrts = listFiles(subDir, /\.srt$/i);
  if (assetSrts.length > 0 && hfSrts.length === 0) {
    fs.mkdirSync(hfSubDir, { recursive: true });
    fs.copyFileSync(path.join(subDir, assetSrts[0]), path.join(hfSubDir, assetSrts[0]));
  }
  const availableSrts = listFiles(hfSubDir, /\.srt$/i);

  let includeCaptions = false;
  if (availableSrts.length > 0) {
    includeCaptions = await askYesNo(
      `Include burned-in karaoke captions from ${availableSrts[0]}? (No = clean video + YouTube CC)`,
      false
    );
  } else {
    console.log("No .srt subtitle file found — skipping burned-in captions.");
  }

  const sharedPadPath = path.join(rootDir, "00_Shared", "Audio_Library", "Music_Ambient", "warm_reflective_pad.mp3");
  let ambientPadDuration = 0;
  if (fs.existsSync(sharedPadPath)) {
    const useAmbient = await askYesNo("Add ambient background music pad (warm_reflective_pad.mp3)?", true);
    if (useAmbient) {
      const destPad = path.join(hfAudioDir, "ambient-pad.mp3");
      fs.copyFileSync(sharedPadPath, destPad);
      ambientPadDuration = getAudioDuration(destPad);
      console.log(`Added ambient pad (${ambientPadDuration.toFixed(1)}s looped at 24% volume).`);
    }
  }

  // 6. Wire HyperFrames compositions, HUD, captions & index.html
  console.log("\n--- Step 6: Wiring HyperFrames ---");
  const compDir = path.join(hfDir, "compositions");
  fs.mkdirSync(compDir, { recursive: true });

  const chapters = [];
  let cursor = 0;
  for (let i = 0; i < chapterFiles.length; i++) {
    const chNum = String(i + 1).padStart(2, "0");
    const chId = `ch${chNum}`;
    const dur = chapterDurs[i];
    const fileName = chapterFiles[i];
    const alignedTitle = alignedChapters?.[i]?.title;
    const altText = alignedTitle || fileName.replace(/\.[^.]+$/, "").replace(/^\d+[-_]?/, "").replace(/[-_]+/g, " ");
    const html = buildChapterHtml(chId, dur, `assets/chapters/${fileName}`, altText || `Chapter ${i + 1}`, i);
    fs.writeFileSync(path.join(compDir, `${chId}.html`), html, "utf8");
    chapters.push({ id: chId, start: Number(cursor.toFixed(2)), duration: dur });
    cursor = Number((cursor + dur).toFixed(2));
  }
  console.log(`Generated ${chapters.length} chapter composition(s) (ch01..ch${String(chapters.length).padStart(2, "0")}).`);

  const hudPath = path.join(compDir, "hud-overlay.html");
  if (fs.existsSync(hudPath)) {
    updateHudOverlay(hudPath, epTitle, totalDuration);
    console.log(`Updated hud-overlay.html ("${epTitle}", ${totalDuration}s).`);
  }

  if (fs.existsSync(metaPath)) {
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
      meta.title = epTitle;
      fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2) + "\n", "utf8");
    } catch {
      // ignore invalid meta.json
    }
  }

  if (includeCaptions) {
    const syncStatus = runSync("node", [path.join("scripts", "sync-subtitles.mjs")], hfDir);
    if (syncStatus !== 0) process.exit(syncStatus);
  }

  const indexHtml = buildIndexHtml({
    totalDuration,
    exactDuration,
    chapters,
    ambientPadDuration,
    includeCaptions,
  });
  fs.writeFileSync(path.join(hfDir, "index.html"), indexHtml, "utf8");
  console.log(`Updated index.html (${totalDuration}s total).`);

  // 7. Validate & optional preview
  console.log("\n--- Step 7: HyperFrames Check ---");
  const checkStatus = runSync("npm", ["run", "check"], hfDir);
  if (checkStatus !== 0) {
    console.log("\nWarning: `npm run check` reported issues above. Review before rendering.");
  }

  const launchPreview = await askYesNo("\nStart HyperFrames live preview in browser now (npm run dev)?", true);

  if (launchPreview) {
    rl.close();
    console.log(`\nLaunching preview for Episodes/${epFolderName}... (Press Ctrl+C when done)`);
    console.log(`When ready to export MP4, run either:`);
    console.log(`  node scripts/render-ffmpeg.mjs ${epFolderName}   # Fast FFmpeg render`);
    console.log(`  cd Episodes/${epFolderName}/04_HyperFrames && npm run render   # HyperFrames render\n`);
    const child = spawn("npm", ["run", "dev"], {
      cwd: hfDir,
      stdio: "inherit",
      shell: process.platform === "win32",
    });
    child.on("exit", (code) => process.exit(code ?? 0));
  } else {
    const renderNow = await askYesNo("Render final 16:9 MP4 now using FFmpeg?", false);
    rl.close();
    if (renderNow) {
      const ffStatus = runSync("node", [path.join("scripts", "render-ffmpeg.mjs"), epFolderName]);
      if (ffStatus !== 0) process.exit(ffStatus);
    } else {
      console.log(`\nAll set! Next commands:`);
      console.log(`  node scripts/render-ffmpeg.mjs ${epFolderName}                      # Fast FFmpeg render`);
      console.log(`  cd Episodes/${epFolderName}/04_HyperFrames && npm run dev         # Preview in browser`);
      console.log(`  cd Episodes/${epFolderName}/04_HyperFrames && npm run render      # HyperFrames render`);
    }
  }
}

main().catch((err) => {
  rl.close();
  console.error("\nError:", err.message || err);
  process.exit(1);
});
