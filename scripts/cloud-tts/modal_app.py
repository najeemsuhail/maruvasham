"""Modal serverless GPU deployment for IndicF5 + CTC Forced Aligner.

Deploy:
  pip install modal
  modal setup
  modal secret create huggingface-secret HF_TOKEN=hf_...
  modal secret create cloud-tts-secret TTS_API_KEY=your_chosen_bearer_secret
  modal deploy scripts/cloud-tts/modal_app.py
"""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any

import modal

APP_DIR = Path(__file__).resolve().parent

gpu_image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("ffmpeg", "git", "perl")
    .pip_install(
        "torch>=2.3.0",
        "torchaudio>=2.3.0",
        "transformers==4.49.0",
        "tokenizers>=0.21.2,<0.22",
        "huggingface_hub>=0.25.0,<1.0",
        "soundfile>=0.12.1",
        "numpy>=1.26.4,<2.4",
        "git+https://github.com/ai4bharat/IndicF5.git",
        "git+https://github.com/MahmoudAshraf97/ctc-forced-aligner.git",
    )
    .add_local_file(str(APP_DIR / "tts_engine.py"), remote_path="/root/tts_engine.py")
)

web_image = (
    modal.Image.debian_slim(python_version="3.11")
    .pip_install("fastapi[standard]>=0.115.0", "pydantic>=2.9.0")
    .add_local_file(str(APP_DIR / "tts_engine.py"), remote_path="/root/tts_engine.py")
)

hf_cache = modal.Volume.from_name("lifestories-hf-cache", create_if_missing=True)
app = modal.App("lifestories-indicf5-tts")


@app.cls(
    image=gpu_image,
    gpu="L4",
    scaledown_window=300,
    timeout=600,
    volumes={"/root/.cache/huggingface": hf_cache},
    secrets=[modal.Secret.from_name("huggingface-secret")],
)
class IndicF5Worker:
    @modal.enter()
    def startup(self) -> None:
        import sys

        if "/root" not in sys.path:
            sys.path.insert(0, "/root")
        from tts_engine import CloudTTSEngine

        os.environ.setdefault("HF_HOME", "/root/.cache/huggingface")
        self.engine = CloudTTSEngine()
        hf_cache.commit()

    @modal.method()
    def synthesize(
        self,
        text: str,
        language: str = "ML",
        ref_audio_base64: str | None = None,
        ref_audio_ext: str = ".wav",
        ref_text: str | None = None,
    ) -> dict[str, Any]:
        return self.engine.synthesize(
            text=text,
            language=language,
            ref_audio_base64=ref_audio_base64,
            ref_audio_ext=ref_audio_ext,
            ref_text=ref_text,
        )


@app.function(
    image=web_image,
    timeout=600,
    secrets=[modal.Secret.from_name("cloud-tts-secret")],
)
@modal.asgi_app()
def web() -> Any:
    import sys

    if "/root" not in sys.path:
        sys.path.insert(0, "/root")

    from fastapi import FastAPI, Header, HTTPException
    from pydantic import BaseModel
    from tts_engine import verify_api_key

    web_app = FastAPI(title="Lifestories Cloud TTS (Modal + IndicF5)")

    class SynthesizeRequest(BaseModel):
        text: str
        language: str = "ML"
        ref_audio_base64: str | None = None
        ref_audio_ext: str = ".wav"
        ref_text: str | None = None

    @web_app.get("/health")
    def health() -> dict[str, str]:
        return {"status": "ok", "model": "ai4bharat/IndicF5"}

    @web_app.post("/synthesize")
    def synthesize(
        req: SynthesizeRequest,
        authorization: str | None = Header(default=None),
        x_api_key: str | None = Header(default=None),
    ) -> dict[str, Any]:
        if not verify_api_key(authorization, x_api_key):
            raise HTTPException(status_code=401, detail="Invalid or missing TTS API key")
        try:
            return IndicF5Worker().synthesize.remote(
                text=req.text,
                language=req.language,
                ref_audio_base64=req.ref_audio_base64,
                ref_audio_ext=req.ref_audio_ext,
                ref_text=req.ref_text,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    return web_app
