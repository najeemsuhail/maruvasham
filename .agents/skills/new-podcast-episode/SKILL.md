---
name: new-podcast-episode
description: >-
  End-to-end procedure for creating a new Lifestories podcast episode from a Word (.docx) script,
  optionally generating ElevenLabs voiceover + synced SRT subtitles if audio is not provided,
  wiring HyperFrames chapters/HUD/captions, and launching live preview before rendering.
  Use when the user asks to create, scaffold, or build a new podcast episode.
---

# New Podcast Episode Workflow

Follow these steps in order whenever creating or setting up a new episode:

## 1. Scaffold the Episode Folder
Run the scaffolder from the workspace root (if the episode folder does not already exist):
```bash
node scripts/new-episode.mjs <EP_CODE> <slug> "<Episode Title>"
```
This creates `Episodes/<EP_CODE>_<slug>/` with `01_Script/`, `02_Audio/`, `03_Assets/`, `04_HyperFrames/`, and `05_Exports/`.

## 2. Check or Generate Voiceover Audio & Subtitles
- **If final audio is already provided:** place/verify it in `02_Audio/Final_Mix/` and `04_HyperFrames/assets/audio/episode.mp3`.
- **If audio is NOT provided:** generate a single normalized (`-14 LUFS`) MP3 + synced `.srt` from the script in `01_Script/`:
  ```bash
  # Check chunk count & characters first (0 credits)
  node scripts/generate-audio.mjs <EP_FOLDER> --dry-run

  # Optional: test 1 chunk first if verifying a new voice/model
  node scripts/generate-audio.mjs <EP_FOLDER> --limit-chunks 1

  # Generate full episode audio + synced SRT + chapters.json (reuses cached chunks for 0 extra credits)
  node scripts/generate-audio.mjs <EP_FOLDER>
  ```
- If the script contains `[chapter: 02 - Title]` markers or Word/Markdown headings, `generate-audio.mjs` also writes `03_Assets/chapters.json`, `04_HyperFrames/assets/chapters.json`, and `03_Assets/youtube_chapters.txt` (`00:00 ...`) from exact TTS alignment.
- Measure the exact audio duration with `ffprobe` for timeline setup.
- **Ask episode options every time:** Before wiring/rendering, confirm with the user: (1) whether to add/use `[chapter: 02 - Title]` markers or Word headings in the `.docx` script for exact story transitions & YouTube chapters (run `--chapters-only` if audio is already cached), (2) burned-in Malayalam captions on/off, (3) whether to translate/generate Hindi or English audio + `.srt` (always `--dry-run` first), and (4) whether to cut `9:16` Shorts/Reels.

## 3. Wire Chapters, Timeline & HUD
Inside `Episodes/<EP_FOLDER>/04_HyperFrames/`:
1. **Check chapter visuals first:** Inspect `Episodes/<EP_FOLDER>/03_Assets/Chapters_Visuals/` (or legacy `Chapters_PNG/`) and `04_HyperFrames/assets/chapters/`. If new chapter visuals have not been provided yet, **pause and ask the user to upload/provide them** (or fetch free B-roll/images/GIFs via `node scripts/fetch-broll.mjs <EP_FOLDER>`) before proceeding.
2. Once provided, copy/place the chapter PNGs in `assets/chapters/` and create/update `compositions/ch01.html` … `chXX.html` following `00_Shared/Brand_Kit/BRAND_DESIGN_SYSTEM.md`. If `chapters.json` exists, run `node scripts/sync-chapters.mjs <EP_FOLDER>` from the workspace root to wire exact story timestamps automatically.
3. Update `index.html` with exact `data-duration`, audio `src`, and chapter `data-start` / `data-duration` timestamps (no burned-in captions track by default; the `.srt` in `03_Assets/Subtitles/` is kept for YouTube CC upload).
4. Update `compositions/hud-overlay.html` with the episode title, finite GSAP waveform repeats, bottom-third waveform placement, and duration.

## 4. Validate & Preview First (STOP Before Rendering)
1. Run `npm run check` to catch lint/layout/contrast issues.
2. Start live browser preview (`npm run dev`) and share the preview URL with the user.
3. **Stop and wait for user verification.** Do **not** run `npm run render` until the user explicitly approves rendering.

## 5. Render After Approval
Once the user says to render:
```bash
npm run render
```
Verify the exported MP4 in `Episodes/<EP_FOLDER>/05_Exports/YouTube_16x9/`.

## 6. Create 9:16 Shorts / Reels (If Requested)
Run the interactive Shorts creator from the workspace root:
```bash
node scripts/create-short.mjs <EP_FOLDER>
```
It lets you pick a chapter, enter a custom timestamp, or batch-process a `01_Script/shorts.docx` (`[short: 01 - Title]` markers or Word Headings matched against the episode `.srt`), waits for dedicated images in `03_Assets/Shorts_9x16/`, slices & burns in `.srt` captions, and exports `1080×1920` MP4s to `05_Exports/Reels_9x16/`.
