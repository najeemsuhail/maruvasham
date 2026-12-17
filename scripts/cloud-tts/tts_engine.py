"""Shared IndicF5 TTS + CTC forced-alignment engine for Modal and RunPod workers."""

from __future__ import annotations

import base64
import hashlib
import hmac
import os
import subprocess
import tempfile
from pathlib import Path
from typing import Any

import numpy as np
import soundfile as sf
import torch

LANGUAGE_MAP = {
    "": ("mal", True),
    "ML": ("mal", True),
    "MAL": ("mal", True),
    "MALAYALAM": ("mal", True),
    "HI": ("hin", True),
    "HIN": ("hin", True),
    "HINDI": ("hin", True),
    "EN": ("eng", False),
    "ENG": ("eng", False),
    "ENGLISH": ("eng", False),
    "TA": ("tam", True),
    "TAM": ("tam", True),
    "TE": ("tel", True),
    "TEL": ("tel", True),
    "KN": ("kan", True),
    "KAN": ("kan", True),
}


def verify_api_key(auth_header: str | None, x_api_key: str | None) -> bool:
    """Validate optional TTS_API_KEY against Bearer token or x-api-key header."""
    expected = os.environ.get("TTS_API_KEY", "").strip()
    if not expected:
        return True
    candidate = ""
    if auth_header and auth_header.lower().startswith("bearer "):
        candidate = auth_header[7:].strip()
    elif x_api_key:
        candidate = x_api_key.strip()
    if not candidate:
        return False
    return hmac.compare_digest(candidate, expected)


def resolve_language(lang: str | None) -> tuple[str, bool]:
    key = (lang or "").strip().upper()
    return LANGUAGE_MAP.get(key, ("mal", True))


def words_to_char_alignment(word_items: list[dict[str, Any]]) -> dict[str, list[Any]]:
    """Convert word-level [{start, end, text}] into ElevenLabs-style character alignment."""
    characters: list[str] = []
    starts: list[float] = []
    ends: list[float] = []

    for idx, item in enumerate(word_items):
        word = str(item.get("text") or item.get("word") or "").strip()
        if not word:
            continue
        w_start = float(item["start"])
        w_end = max(w_start + 0.01, float(item["end"]))
        step = (w_end - w_start) / len(word)

        for ci, ch in enumerate(word):
            characters.append(ch)
            starts.append(round(w_start + ci * step, 4))
            ends.append(round(w_start + (ci + 1) * step, 4))

        if idx < len(word_items) - 1:
            next_start = float(word_items[idx + 1]["start"])
            space_end = max(w_end, next_start)
            characters.append(" ")
            starts.append(round(w_end, 4))
            ends.append(round(space_end, 4))

    return {
        "characters": characters,
        "character_start_times_seconds": starts,
        "character_end_times_seconds": ends,
    }


def proportional_char_alignment(text: str, duration_sec: float) -> dict[str, list[Any]]:
    """Fallback alignment if forced alignment fails on short/punctuation-only chunks."""
    clean = " ".join(text.split())
    if not clean:
        return {"characters": [], "character_start_times_seconds": [], "character_end_times_seconds": []}
    step = max(duration_sec, 0.05) / len(clean)
    characters = list(clean)
    starts = [round(i * step, 4) for i in range(len(clean))]
    ends = [round((i + 1) * step, 4) for i in range(len(clean))]
    return {
        "characters": characters,
        "character_start_times_seconds": starts,
        "character_end_times_seconds": ends,
    }


class CloudTTSEngine:
    """Loads IndicF5 + MMS-300M forced aligner once per GPU worker."""

    def __init__(self) -> None:
        from ctc_forced_aligner import load_alignment_model
        from huggingface_hub import login
        from transformers import AutoModel

        hf_token = os.environ.get("HF_TOKEN", "").strip()
        if hf_token:
            login(token=hf_token)

        self.device = "cuda" if torch.cuda.is_available() else "cpu"
        self.dtype = torch.float16 if self.device == "cuda" else torch.float32

        print(f"[CloudTTSEngine] Loading ai4bharat/IndicF5 on {self.device}...")
        self.tts_model = AutoModel.from_pretrained(
            "ai4bharat/IndicF5",
            trust_remote_code=True,
            low_cpu_mem_usage=False,
            device_map=None,
            token=hf_token or None,
        ).to(self.device)

        print(f"[CloudTTSEngine] Loading CTC forced aligner on {self.device}...")
        try:
            self.align_model, self.align_tokenizer = load_alignment_model(
                self.device,
                dtype=self.dtype,
            )
        except TypeError:
            import inspect
            from transformers import AutoModelForCTC, AutoTokenizer

            sig = inspect.signature(load_alignment_model)
            model_path = sig.parameters["model_path"].default
            self.align_model = (
                AutoModelForCTC.from_pretrained(model_path, torch_dtype=self.dtype)
                .to(self.device)
                .eval()
            )
            self.align_tokenizer = AutoTokenizer.from_pretrained(model_path)
        self._ref_cache_dir = Path(tempfile.mkdtemp(prefix="indicf5_refs_"))
        print("[CloudTTSEngine] Ready.")

    def _prepare_ref_wav(self, ref_audio_base64: str | None, ref_audio_ext: str) -> Path:
        if not ref_audio_base64:
            default_path = os.environ.get("DEFAULT_REF_AUDIO_PATH", "/vol/ref_voice.wav")
            if Path(default_path).exists():
                return Path(default_path)
            raise ValueError(
                "No reference audio provided. Pass ref_audio_base64 in the request or set DEFAULT_REF_AUDIO_PATH."
            )

        raw_bytes = base64.b64decode(ref_audio_base64)
        digest = hashlib.sha1(raw_bytes).hexdigest()[:16]
        cached_wav = self._ref_cache_dir / f"ref_{digest}.wav"
        if cached_wav.exists():
            return cached_wav

        ext = ref_audio_ext if ref_audio_ext.startswith(".") else f".{ref_audio_ext}"
        raw_path = self._ref_cache_dir / f"raw_{digest}{ext}"
        raw_path.write_bytes(raw_bytes)

        subprocess.run(
            ["ffmpeg", "-y", "-i", str(raw_path), "-ar", "24000", "-ac", "1", str(cached_wav)],
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
        )
        raw_path.unlink(missing_ok=True)
        return cached_wav

    def _align_text(self, wav_path: Path, text: str, lang_iso: str, romanize: bool) -> list[dict[str, Any]]:
        from ctc_forced_aligner import (
            generate_emissions,
            get_alignments,
            get_spans,
            load_audio,
            postprocess_results,
            preprocess_text,
        )

        audio_waveform = load_audio(str(wav_path), self.align_model.dtype, self.align_model.device)
        emissions, stride = generate_emissions(self.align_model, audio_waveform, batch_size=8)
        tokens_starred, text_starred = preprocess_text(
            text,
            romanize=romanize,
            language=lang_iso,
        )
        segments, scores, blank_token = get_alignments(
            emissions,
            tokens_starred,
            self.align_tokenizer,
        )
        spans = get_spans(tokens_starred, segments, blank_token)
        return postprocess_results(text_starred, spans, stride, scores)

    def synthesize(
        self,
        text: str,
        language: str = "ML",
        ref_audio_base64: str | None = None,
        ref_audio_ext: str = ".wav",
        ref_text: str | None = None,
    ) -> dict[str, Any]:
        clean_text = " ".join((text or "").split()).strip()
        if not clean_text:
            raise ValueError("Input text is empty.")

        resolved_ref_text = (ref_text or os.environ.get("DEFAULT_REF_TEXT", "")).strip()
        if not resolved_ref_text:
            raise ValueError("No reference transcript provided. Pass ref_text or set DEFAULT_REF_TEXT.")

        ref_wav = self._prepare_ref_wav(ref_audio_base64, ref_audio_ext)
        lang_iso, romanize = resolve_language(language)

        with torch.inference_mode():
            audio = self.tts_model(
                clean_text,
                ref_audio_path=str(ref_wav),
                ref_text=resolved_ref_text,
            )

        audio_np = np.asarray(audio)
        if audio_np.dtype == np.int16:
            audio_np = audio_np.astype(np.float32) / 32768.0
        else:
            audio_np = audio_np.astype(np.float32)

        duration_sec = float(len(audio_np)) / 24000.0

        with tempfile.TemporaryDirectory(prefix="indicf5_out_") as tmp_dir:
            tmp = Path(tmp_dir)
            wav_path = tmp / "out.wav"
            mp3_path = tmp / "out.mp3"
            sf.write(str(wav_path), audio_np, samplerate=24000)

            # Match generate-audio.mjs silence MP3 specs (44100Hz mono 128k MP3)
            subprocess.run(
                [
                    "ffmpeg",
                    "-y",
                    "-i",
                    str(wav_path),
                    "-ar",
                    "44100",
                    "-ac",
                    "1",
                    "-c:a",
                    "libmp3lame",
                    "-b:a",
                    "128k",
                    str(mp3_path),
                ],
                check=True,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
            )
            mp3_b64 = base64.b64encode(mp3_path.read_bytes()).decode("ascii")

            alignment_method = "ctc_forced_aligner"
            try:
                word_items = self._align_text(wav_path, clean_text, lang_iso, romanize)
                alignment = words_to_char_alignment(word_items)
                if not alignment["characters"]:
                    raise ValueError("Empty forced alignment output")
            except Exception as exc:
                print(f"[CloudTTSEngine] Forced alignment fallback ({exc}); using proportional timing.")
                alignment_method = "proportional_fallback"
                alignment = proportional_char_alignment(clean_text, duration_sec)

        return {
            "audio_base64": mp3_b64,
            "alignment": alignment,
            "duration_seconds": round(duration_sec, 4),
            "alignment_method": alignment_method,
            "model": "ai4bharat/IndicF5",
        }
