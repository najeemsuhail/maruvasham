#!/usr/bin/env node
/**
 * Scaffolds a new podcast episode folder from 00_Shared/Templates/episode-template.
 *
 * Usage:
 *   node scripts/new-episode.mjs <EP_CODE> <slug> [Episode Title]
 *
 * Example:
 *   node scripts/new-episode.mjs EP02 quiet-strength "Quiet Strength"
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

const [epCodeRaw, slugRaw, ...titleParts] = process.argv.slice(2);

if (!epCodeRaw || !slugRaw) {
  console.error('Usage: node scripts/new-episode.mjs <EP_CODE> <slug> ["Episode Title"]');
  console.error('Example: node scripts/new-episode.mjs EP02 quiet-strength "Quiet Strength"');
  process.exit(1);
}

const epCode = epCodeRaw.toUpperCase();
const slug = slugRaw.toLowerCase().replace(/[^a-z0-9-_]+/g, "-").replace(/^-|-$/g, "");
const epFolderName = `${epCode}_${slug}`;
const epId = `${epCode.toLowerCase()}-${slug}`;
const epTitle = titleParts.length ? titleParts.join(" ") : epFolderName;

const epDir = path.join(rootDir, "Episodes", epFolderName);
const templateDir = path.join(rootDir, "00_Shared", "Templates", "episode-template");

if (fs.existsSync(epDir)) {
  console.error(`Episode folder already exists: ${epDir}`);
  process.exit(1);
}

if (!fs.existsSync(templateDir)) {
  console.error(`Template folder not found: ${templateDir}`);
  process.exit(1);
}

const subdirs = [
  "01_Script",
  "02_Audio/Raw",
  "02_Audio/Final_Mix",
  "03_Assets/Chapters_Visuals",
  "03_Assets/Shorts_9x16",
  "03_Assets/Subtitles",
  "05_Exports/YouTube_16x9",
  "05_Exports/Reels_9x16",
  "05_Exports/Square_1x1",
  "05_Exports/Thumbnails",
];

for (const sub of subdirs) {
  fs.mkdirSync(path.join(epDir, sub), { recursive: true });
}

const hfDir = path.join(epDir, "04_HyperFrames");
fs.cpSync(templateDir, hfDir, { recursive: true });

const replacements = {
  "{{EPISODE_ID}}": epId,
  "{{EPISODE_FOLDER}}": epFolderName,
  "{{EPISODE_TITLE}}": epTitle,
  "{{CREATED_AT}}": new Date().toISOString(),
};

const filesToTokenize = [
  path.join(hfDir, "package.json"),
  path.join(hfDir, "meta.json"),
  path.join(hfDir, "compositions", "hud-overlay.html"),
];

for (const file of filesToTokenize) {
  if (!fs.existsSync(file)) continue;
  let content = fs.readFileSync(file, "utf8");
  for (const [token, val] of Object.entries(replacements)) {
    content = content.replaceAll(token, val);
  }
  fs.writeFileSync(file, content, "utf8");
}

console.log(`Created episode: Episodes/${epFolderName}`);
console.log("");
console.log("Next steps:");
console.log(`  1. Put script in:       Episodes/${epFolderName}/01_Script/`);
console.log(`  2. Put final audio in:  Episodes/${epFolderName}/02_Audio/Final_Mix/ (and 04_HyperFrames/assets/audio/episode.mp3)`);
console.log(`  3. Put chapter visuals in: Episodes/${epFolderName}/03_Assets/Chapters_Visuals/ (and 04_HyperFrames/assets/chapters/)`);
console.log(`  4. Put .srt file in:    Episodes/${epFolderName}/03_Assets/Subtitles/ (and 04_HyperFrames/assets/subtitles/)`);
console.log(`  5. Preview & render:    cd Episodes/${epFolderName}/04_HyperFrames && npm run sync-subtitles && npm run dev`);
