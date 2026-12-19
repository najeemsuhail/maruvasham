# Lifestories Podcast — Multi-Episode Workspace

## Folder Structure

```text
lifestories/
├── 00_Shared/                       # Reusable assets across all episodes
│   ├── Brand_Kit/                   # Fonts, design tokens, brand guide & board
│   ├── Audio_Library/               # Shared Music_Ambient & SFX
│   ├── Visual_Library/              # Shared B_Roll & Overlays_Textures
│   └── Templates/
│       └── episode-template/        # Starter HyperFrames project cloned for new episodes
├── Episodes/                        # One self-contained folder per episode
│   └── EP01_ammayayal/
│       ├── 01_Script/               # Episode script (.docx / .md)
│       ├── 02_Audio/
│       │   ├── Raw/                 # Raw voiceover recordings
│       │   └── Final_Mix/           # Mastered audio (-14 LUFS .mp3)
│       ├── 03_Assets/
│       │   ├── Chapters_Visuals/    # Chapter visuals (images, GIFs, B-roll MP4s, or ch01/ subfolders)
│       │   ├── Shorts_9x16/         # 9:16 Shorts visuals (short01/, short02/, ...)
│       │   ├── Subtitles/           # Synced .srt file
│       │   ├── chapters.json        # Exact chapter timestamps from TTS alignment
│       │   └── youtube_chapters.txt # Copy-paste YouTube description timestamps (00:00 ...)
│       ├── 04_HyperFrames/          # HyperFrames video project (index.html, compositions/, scripts/)
│       └── 05_Exports/              # Rendered videos & thumbnails
│           ├── YouTube_16x9/
│           ├── Reels_9x16/
│           ├── Square_1x1/
│           └── Thumbnails/
└── scripts/
    ├── create-episode.mjs           # Interactive end-to-end episode wizard (ElevenLabs + HyperFrames)
    ├── new-episode.mjs              # One-command episode scaffolder
    ├── generate-audio.mjs           # Generate MP3 + synced SRT + chapters.json from .docx (ElevenLabs or IndicF5)
    ├── sync-chapters.mjs            # Sync chapters.json + B-roll/GIF/images into HyperFrames index.html & compositions/
    ├── fetch-broll.mjs              # Fetch free Pixabay/Pexels videos, images & GIFs from broll_prompts.docx/.txt
    ├── create-short.mjs             # Interactive 9:16 YouTube Shorts / Reels creator (chapters/timestamps + burned-in SRT)
    ├── render-ffmpeg.mjs            # Fast direct FFmpeg 16:9 MP4 render (chapters + Ken Burns + audio + optional SRT)
    └── cloud-tts/                   # Modal / RunPod worker for open-source IndicF5 + CTC forced alignment
```

## One-Time TTS Setup (ElevenLabs and/or Cloud GPU)

Copy `.env.example` to `.env` and fill in either or both providers (`TTS_PROVIDER=elevenlabs` or `TTS_PROVIDER=indicf5`):
- **ElevenLabs:** `ELEVENLABS_API_KEY` and `ELEVENLABS_VOICE_ID`
- **Open-Source Cloud GPU (Modal / RunPod):** `CLOUD_TTS_URL`, `CLOUD_TTS_API_KEY`, `CLOUD_TTS_REF_AUDIO`, and `CLOUD_TTS_REF_TEXT` — see [scripts/cloud-tts/README.md](scripts/cloud-tts/README.md).

## Creating a New Episode (Interactive Wizard — No Agent Needed)

Run one command from the workspace root:
```bash
node scripts/create-episode.mjs
```
Or pass the episode details / existing folder directly:
```bash
node scripts/create-episode.mjs EP06 my-slug "Episode Title"
node scripts/create-episode.mjs EP06_my-slug   # resume an existing episode
```
The wizard will interactively:
1. Scaffold `Episodes/<EP_CODE>_<slug>/` (if it doesn't exist yet).
2. Check `01_Script/` and `02_Audio/Final_Mix/` — if missing, pause and ask you to drop your script (or audio) and press Enter.
3. Run an ElevenLabs `--dry-run` (0 credits), optionally test 1 chunk, and generate the `-14 LUFS` MP3 + synced `.srt`.
4. Measure exact audio duration with `ffprobe`.
5. Check `03_Assets/Chapters_Visuals/` (or legacy `Chapters_PNG/`) and `04_HyperFrames/assets/chapters/` — if missing, pause and ask you to add chapter visuals and press Enter.
6. Ask your options (HUD title, burned-in karaoke captions on/off, ambient background pad on/off, chapter durations).
7. Wire `compositions/chXX.html`, `hud-overlay.html`, `captions.html` (if enabled), and `index.html`, then run `npm run check` and optionally launch `npm run dev` for live browser preview.

When ready to export the final MP4 after previewing:
```bash
# Option A: Fast direct FFmpeg render -> Episodes/EP06_my-slug/05_Exports/YouTube_16x9/EP06_my-slug_ffmpeg.mp4
node scripts/render-ffmpeg.mjs EP06_my-slug

# Option B: Full HyperFrames HTML/GSAP render -> Episodes/EP06_my-slug/05_Exports/YouTube_16x9/EP06_my-slug_full.mp4
cd Episodes/EP06_my-slug/04_HyperFrames
npm run render

# 9:16 YouTube Shorts / Reels (interactive, or batch from 01_Script/shorts.docx) -> Episodes/EP06_my-slug/05_Exports/Reels_9x16/
node scripts/create-short.mjs EP06_my-slug
node scripts/create-short.mjs EP06_my-slug --doc Episodes/EP06_my-slug/01_Script/shorts.docx
```

## Manual CLI Steps (Individual Commands)

1. **Scaffold the episode folder:**
   ```bash
   node scripts/new-episode.mjs EP02 my-slug "Episode Title"
   ```
2. **Drop your script & chapter artwork:**
   - Script (`.docx` / `.txt`) → `Episodes/EP02_my-slug/01_Script/`
   - Chapter visuals (`.png`, `.jpg`, `.mp4`, `.gif`, or `ch01/` folders) → `Episodes/EP02_my-slug/03_Assets/Chapters_Visuals/` (or fetch free stock with `node scripts/fetch-broll.mjs EP02_my-slug`)
3. **Generate voiceover MP3 + synced SRT + chapter timestamps from the Word file:**
   Add `[chapter: 02 - Title]` markers or Word Heading styles (`Heading 1`/`Heading 2`) in your `.docx` (or `# Heading` in `.md`/`.txt`) to automatically output `03_Assets/chapters.json` and `03_Assets/youtube_chapters.txt` (`00:00 ...`) from TTS character alignment:
   ```bash
   # Dry-run first (0 credits / 0 GPU calls)
   node scripts/generate-audio.mjs EP02_my-slug --dry-run

   # Run with ElevenLabs (or default TTS_PROVIDER in .env)
   node scripts/generate-audio.mjs EP02_my-slug

   # Or regenerate chapters.json from existing cached chunks for 0 credits
   node scripts/generate-audio.mjs EP02_my-slug --chapters-only

   # Sync chapters.json timestamps into HyperFrames compositions & index.html
   node scripts/sync-chapters.mjs EP02_my-slug

   # Or switch to open-source IndicF5 on Modal/RunPod
   node scripts/generate-audio.mjs EP02_my-slug --provider indicf5 --dry-run
   node scripts/generate-audio.mjs EP02_my-slug --provider indicf5
   ```
4. **Preview in browser, and render after approval:**
   ```bash
   cd Episodes/EP02_my-slug/04_HyperFrames
   npm run dev          # Live interactive preview in browser
   npm run render       # Full YouTube 16:9 export -> ../05_Exports/YouTube_16x9/
   ```
   *(No burned-in captions by default — the `.srt` saved in `03_Assets/Subtitles/` can be uploaded directly to YouTube as toggleable CC.)*
"# maruvasham" 
