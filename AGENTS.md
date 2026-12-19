# Lifestories Podcast — Workspace Guardrails

## Mandatory Production Rules
1. **Preview First, Render Only After Approval:**
   - Never run a full MP4 render (`npm run render` or `hyperframes render`) automatically after building or editing an episode.
   - Always run `npm run check` / `npm run dev` (HyperFrames live preview) first so the user can review visuals, audio, and caption sync.
   - Only render the final MP4 after the user explicitly says to render.
2. **Generate Voice Only If Audio Is Not Provided:**
   - Check `Episodes/<EP>/02_Audio/Final_Mix/` (and `04_HyperFrames/assets/audio/`) first.
   - If final audio is already provided, use it and do **not** call ElevenLabs.
   - If audio is not provided and a script exists in `01_Script/`, generate a **single** voiceover version via `scripts/generate-audio.mjs` (using the user's cloned voice configured in `.env`).
   - Run `--dry-run` (or `--limit-chunks 1` for voice/model tests) before spending credits on a full episode whenever testing a new model or confirming character count, and rely on `.elevenlabs_cache/` so unchanged chunks are never billed twice.
3. **Ask Episode Options Every Time (Captions, Multi-Language & Shorts):**
   - When starting a new episode, always ask the user before building/rendering:
     1. Whether to include **burned-in Malayalam captions** in the video (default: yes unless the user opts out for multi-language).
     2. Whether to generate **Hindi / English translations, audio, or `.srt`** (always show `--dry-run` character counts before spending ElevenLabs credits; generate secondary language audio with `--lang HI` / `--lang EN`).
     3. Whether to also cut **9:16 YouTube Shorts / Reels** from the episode.
4. **Ask for New Episode Images If Not Provided:**
   - Check `Episodes/<EP>/03_Assets/Chapters_Visuals/` (or legacy `Chapters_PNG/`) and `04_HyperFrames/assets/chapters/` before wiring chapter compositions.
   - If chapter images are missing, ask the user to upload/provide new images for the episode (and suggest chapter themes from the script if helpful). Do not reuse previous episodes' artwork or placeholder images without explicit user approval.
5. **Secrets & Environment Safety:**
   - Never read, print, or expose `.env` contents in terminal output or chat.
6. **Multi-Episode Structure:**
   - Keep shared assets under `00_Shared/` and all episode-specific files self-contained under `Episodes/<EP_CODE>_<slug>/`.
