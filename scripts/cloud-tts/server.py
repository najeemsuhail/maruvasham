"""FastAPI HTTP server + optional RunPod Serverless handler for IndicF5 + CTC Forced Aligner."""

from __future__ import annotations

import os
from functools import lru_cache
from typing import Any

from fastapi import FastAPI, Header, HTTPException
from pydantic import BaseModel

from tts_engine import CloudTTSEngine, verify_api_key

app = FastAPI(title="Lifestories Cloud TTS (IndicF5)")


@lru_cache(maxsize=1)
def get_engine() -> CloudTTSEngine:
    return CloudTTSEngine()


class SynthesizeRequest(BaseModel):
    text: str
    language: str = "ML"
    ref_audio_base64: str | None = None
    ref_audio_ext: str = ".wav"
    ref_text: str | None = None


@app.on_event("startup")
def warmup() -> None:
    if os.environ.get("RUNPOD_SERVERLESS", "").lower() != "true":
        get_engine()


@app.get("/health")
def health() -> dict[str, str]:
    return {"status": "ok", "model": "ai4bharat/IndicF5"}


@app.post("/synthesize")
def synthesize(
    req: SynthesizeRequest,
    authorization: str | None = Header(default=None),
    x_api_key: str | None = Header(default=None),
) -> dict[str, Any]:
    if not verify_api_key(authorization, x_api_key):
        raise HTTPException(status_code=401, detail="Invalid or missing TTS API key")
    try:
        return get_engine().synthesize(
            text=req.text,
            language=req.language,
            ref_audio_base64=req.ref_audio_base64,
            ref_audio_ext=req.ref_audio_ext,
            ref_text=req.ref_text,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


def runpod_handler(job: dict[str, Any]) -> dict[str, Any]:
    """RunPod Serverless entrypoint if deployed with RUNPOD_SERVERLESS=true."""
    inp = job.get("input") or {}
    return get_engine().synthesize(
        text=inp["text"],
        language=inp.get("language", "ML"),
        ref_audio_base64=inp.get("ref_audio_base64"),
        ref_audio_ext=inp.get("ref_audio_ext", ".wav"),
        ref_text=inp.get("ref_text"),
    )


if __name__ == "__main__":
    if os.environ.get("RUNPOD_SERVERLESS", "").lower() == "true":
        import runpod

        runpod.serverless.start({"handler": runpod_handler})
    else:
        import uvicorn

        port = int(os.environ.get("PORT", "8000"))
        uvicorn.run(app, host="0.0.0.0", port=port)
