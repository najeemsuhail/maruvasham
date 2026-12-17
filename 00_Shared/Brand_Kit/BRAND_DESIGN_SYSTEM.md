# `[PODCAST_NAME]` — Brand Design System

> **Format:** Audio-first Malayalam & English reflective podcast (`16:9` YouTube ambient visualizer + `9:16` / `1:1` social clips)  
> **Aesthetic:** Golden Parchment & Espresso — Literary Editorial  
> **Tokens:** [`Tokens/brand-tokens.json`](./Tokens/brand-tokens.json) · **Interactive Preview:** [`brand-board.html`](./brand-board.html)

---

## 1. Brand Identity & Voice

- **Show Name Token:** `[PODCAST_NAME]` *(replace globally in `Tokens/brand-tokens.json` and `brand-board.html` once finalized)*
- **Tone:** Empathetic, unhurried, reflective, literary, and grounded. Never sensationalized or loud.
- **Visual Metaphor:** Double-exposure golden-hour silhouettes on textured parchment — holding space for both the visible warmth of motherhood and the unseen inner world of the woman.

---

## 2. Color System — Golden Parchment & Espresso

| Role | Name | Hex | Usage |
| :--- | :--- | :--- | :--- |
| **Primary Accent** | Warm Amber | `#D98A2B` | Audio waveform bars, chapter markers, rule dividers, subtle highlights |
| **Primary Surface** | Parchment | `#F4DFBE` | Title card backgrounds, editorial borders, quote card canvas |
| **Primary Ink / Dark** | Deep Espresso | `#2B1810` | Primary text on parchment, vignette shadows, dark social card base |
| **Secondary Accent** | Soft Terracotta | `#B85D3B` | Episode badges, `[pause]` beat accents, secondary callouts |
| **High-Contrast Caption** | Warm Cream | `#FAF2E4` | Bottom-third captions & pull-quotes over dark scrims |
| **Video Scrim** | Espresso Glass | `rgba(43, 24, 16, 0.72)` | Bottom-third gradient scrim (`180deg`, transparent → 72% espresso) for legibility |

### Contrast Rules
- Never place `#D98A2B` (Warm Amber) small text directly on `#F4DFBE` (Parchment) — use `#2B1810` (Deep Espresso) for body copy on parchment.
- Always apply the **Espresso Glass** bottom gradient scrim behind white/cream Malayalam captions on 16:9 and 9:16 video frames.

---

## 3. Typography — Literary Editorial (Malayalam + English)

| Role | Malayalam Font | English Font | Weight | Usage |
| :--- | :--- | :--- | :--- | :--- |
| **Display / Episode Titles** | `Noto Serif Malayalam` | `Playfair Display` | `600–700` | Episode intros, chapter cards, thumbnail hooks |
| **Pull-Quotes (`[pause]` beats)** | `Noto Serif Malayalam` | `Playfair Display` (Italic) | `500–600` | Reflective questions & key lines from script |
| **Captions / Subtitles / UI** | `Noto Sans Malayalam` | `Inter` | `400–600` | Synced captions, timestamps, waveform labels, social clips |

### Scale & Safe Zones
- **16:9 YouTube (`1920×1080`):**
  - Safe margin: `96px` horizontal, `72px` vertical.
  - Bottom-third pull-quote: `38–44px` (`Noto Serif Malayalam`), max 2 lines, centered or left-aligned above the gold waveform.
- **9:16 Reels / Shorts (`1080×1920`):**
  - Safe margin: `80px` left/right, `260px` top (status bar/UI), `380px` bottom (caption/like overlay).
  - Pull-quote / caption: `44–52px`, line-height `1.45` (Malayalam conjuncts need generous line height!).
- **1:1 Square (`1080×1080`):**
  - Safe margin: `80px` all around.
  - Ideal for single-thought quote cards paired with a 30–60s audio waveform strip.

---

## 4. Motion & Visualizer Language

1. **Slow Ken Burns on Chapter Art:**
   - Scale `1.00 → 1.06` (or `1.06 → 1.00` alternating) over `18–24 seconds` per shot, linear/sine ease.
   - Cross-dissolve between the 9 chapter PNGs (`1.2s–1.5s` warm dissolve) at major narrative shifts.
2. **Subtle Gold Waveform Bar:**
   - Height: `28–36px`, positioned at the bottom-third baseline (`y = 940px` on 1080p), Warm Amber (`#D98A2B`) at `85%` opacity with gentle smoothing (`attack 40ms / release 180ms`).
3. **`[pause]` Beat Pull-Quotes:**
   - Triggered during `[pause]` markers in `01_Scripts/Woment parent 2.docx`.
   - Fade in `400ms` (ease-out), hold `3.5–5s`, fade out `400ms` — giving the listener a quiet visual anchor while the voice pauses.

---

## 5. Chapter Artwork Mapping (`02_Assets/Chapters_PNG/`)

Recommended sequence for Episode 1 (`Woment parent 2.docx`):

1. **Opening / Unseen Motherhood:** `Golden Hour Within.png`
2. **Expectation vs. Reality (Pregnancy):** `Hopeful Nursery Dreams.png`
3. **Sleepless Nights & Recovery:** `Exhausted Mother’s Midnight Nursery.png`
4. **The Weight of Double-Duty:** `Balancing Work, Motherhood, and Home.png`
5. **Identity & Lost Dreams:** `Golden Double-Exposure Artist at Sunset.png`
6. **Layers of Family Life:** `Golden Dreams_ A Life in Layers.png`
7. **Quiet Solitude & Judgment:** `Golden Family Memories, Quiet Solitude.png`
8. **Shared Responsibility:** `Golden Threads of Family Life.png`
9. **Closing Reflection:** `Golden Double-Exposure Motherhood.png`

---

## 6. Audio & Export Standards

- **Podcast / YouTube Loudness:** `-14 LUFS` integrated (YouTube `16:9` & social clips), `-16 LUFS` for pure audio podcast feeds; True Peak `≤ -1.0 dBTP`.
- **Export Naming Convention:**  
  `EP01_[PODCAST_NAME]_16x9_v01.mp4` · `EP01_Clip01_9x16_v01.mp4` · `EP01_Quote01_1x1_v01.mp4`
