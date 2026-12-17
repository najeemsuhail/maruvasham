#!/usr/bin/env node
/**
 * Reads assets/subtitles/women-parent-en.srt (or --srt <path>)
 * and regenerates compositions/captions.html with word-by-word karaoke highlights.
 *
 * Usage:
 *   node scripts/sync-subtitles.mjs
 *   node scripts/sync-subtitles.mjs --srt assets/subtitles/custom.srt
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectDir = path.resolve(__dirname, "..");

const args = process.argv.slice(2);
let srtRel = null;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--srt" && args[i + 1]) {
    srtRel = args[i + 1];
    i++;
  }
}

if (!srtRel) {
  const subDir = path.join(projectDir, "assets", "subtitles");
  const found = fs.existsSync(subDir)
    ? fs.readdirSync(subDir).find((f) => f.toLowerCase().endsWith(".srt"))
    : null;
  srtRel = found ? path.join("assets", "subtitles", found) : "assets/subtitles/episode.srt";
}

const srtPath = path.isAbsolute(srtRel) ? srtRel : path.join(projectDir, srtRel);
const outPath = path.join(projectDir, "compositions", "captions.html");

if (!fs.existsSync(srtPath)) {
  console.error(`SRT file not found: ${srtPath}`);
  process.exit(1);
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
    if (lines.length < 2) continue;
    let timeIdx = lines.findIndex((l) => l.includes("-->"));
    if (timeIdx === -1) continue;
    const [startStr, endStr] = lines[timeIdx].split("-->");
    const start = parseSrtTime(startStr);
    const end = parseSrtTime(endStr);
    const text = lines.slice(timeIdx + 1).join(" ").replace(/\s+/g, " ").trim();
    if (!text || end <= start) continue;
    cues.push({ start: Number(start.toFixed(3)), end: Number(end.toFixed(3)), text });
  }
  return cues;
}

function escapeHtml(s) {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

const cues = parseSrt(fs.readFileSync(srtPath, "utf8"));
if (!cues.length) {
  console.error("No valid SRT cues found.");
  process.exit(1);
}

const cueHtml = [];
const cueData = [];

for (let i = 0; i < cues.length; i++) {
  const c = cues[i];
  const dur = Number((c.end - c.start).toFixed(3));
  const words = c.text.split(/\s+/).filter(Boolean);
  const weights = words.map((w) => Math.max(2, w.replace(/[^a-zA-Z0-9]/g, "").length));
  const totalW = weights.reduce((a, b) => a + b, 0);

  // Leave small fade-in / fade-out padding inside the cue for smooth karaoke pacing
  const padIn = Math.min(0.06, dur * 0.08);
  const padOut = Math.min(0.1, dur * 0.12);
  const activeSpan = Math.max(0.15, dur - padIn - padOut);

  let t = c.start + padIn;
  const wordSpans = [];
  const wordTimes = [];

  for (let w = 0; w < words.length; w++) {
    const wDur = (weights[w] / totalW) * activeSpan;
    const wStart = Number(t.toFixed(3));
    const wEnd = Number((t + wDur).toFixed(3));
    wordSpans.push(`<span class="cap-word" id="cap-${i}-w${w}">${escapeHtml(words[w])}</span>`);
    wordTimes.push([wStart, wEnd]);
    t += wDur;
  }

  cueHtml.push(
    `    <div id="cap-${i}" class="clip cap-group" data-start="${c.start}" data-duration="${dur}"><span class="cap-pill" id="cap-${i}-pill">${wordSpans.join(" ")}</span></div>`,
  );
  cueData.push([i, c.start, c.end, wordTimes]);
}

const template = `<template>
  <style>
    #root {
      position: absolute;
      inset: 0;
      pointer-events: none;
      overflow: visible;
    }
    .cap-group {
      position: absolute;
      left: 192px;
      right: 192px;
      bottom: 96px;
      text-align: center;
      overflow: visible;
      visibility: hidden;
    }
    .cap-pill {
      display: inline-block;
      max-width: 100%;
      padding: 12px 28px;
      border-radius: 14px;
      background: rgba(24, 13, 8, 0.56);
      border: 1px solid rgba(217, 138, 43, 0.24);
      font-family: 'Inter', system-ui, -apple-system, sans-serif;
      font-size: 38px;
      font-weight: 600;
      line-height: 1.38;
      letter-spacing: 0.01em;
      opacity: 0;
    }
    .cap-word {
      color: rgba(244, 223, 190, 0.44);
      text-shadow: 0 2px 10px rgba(0, 0, 0, 0.72);
    }
  </style>
  <div id="root" data-composition-id="captions" data-width="1920" data-height="1080">
${cueHtml.join("\n")}
  </div>
  <script>
    const tl = gsap.timeline({ paused: true });
    const CUES = ${JSON.stringify(cueData)};
    for (let k = 0; k < CUES.length; k++) {
      const [idx, start, end, words] = CUES[k];
      const dur = end - start;
      const fadeIn = Math.min(0.12, dur * 0.2);
      const fadeOut = Math.min(0.12, dur * 0.2);
      const groupSel = "#cap-" + idx;
      const pillSel = "#cap-" + idx + "-pill";

      tl.set(groupSel, { visibility: "visible" }, start);
      tl.fromTo(pillSel, { opacity: 0 }, { opacity: 1, duration: fadeIn, ease: "power2.out" }, start);

      for (let w = 0; w < words.length; w++) {
        const [ws, we] = words[w];
        const wSel = "#cap-" + idx + "-w" + w;
        const wDur = Math.max(0.06, we - ws);
        // Active word lights up in warm amber-gold
        tl.to(
          wSel,
          {
            color: "#F5B841",
            textShadow: "0 0 18px rgba(217, 138, 43, 0.65), 0 2px 10px rgba(0, 0, 0, 0.85)",
            duration: Math.min(0.08, wDur * 0.45),
            ease: "power1.out",
          },
          ws
        );
        // After spoken, settle to crisp warm cream
        if (w < words.length - 1) {
          tl.to(
            wSel,
            {
              color: "#FAF2E4",
              textShadow: "0 2px 10px rgba(0, 0, 0, 0.75)",
              duration: 0.1,
              ease: "power1.out",
            },
            we
          );
        }
      }

      tl.to(pillSel, { opacity: 0, duration: fadeOut, ease: "power2.in" }, Math.max(start + fadeIn, end - fadeOut));
      tl.set(groupSel, { visibility: "hidden" }, end);
    }
    window.__timelines["captions"] = tl;
  </script>
</template>
`;

fs.writeFileSync(outPath, template, "utf8");
console.log(`Synced ${cues.length} cues from ${path.relative(projectDir, srtPath)} -> ${path.relative(projectDir, outPath)}`);
