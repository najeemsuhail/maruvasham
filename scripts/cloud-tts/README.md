# Lifestories Cloud GPU TTS (IndicF5 + Forced Alignment)

Run open-source **AI4Bharat IndicF5** (Malayalam, Hindi, Indian-English voice cloning) + **MMS-300M CTC Forced Aligner** (for synced `.srt` subtitles) on a cloud GPU via **Modal** or **RunPod**, and switch cleanly between `indicf5` and `elevenlabs` from `scripts/generate-audio.mjs`.

## 1. Prerequisites (One-Time)

1. **Accept the gated Hugging Face model license:**
   - Visit https://huggingface.co/ai4bharat/IndicF5 while logged in and click **Agree and access repository**.
   - Create a Read access token at https://huggingface.co/settings/tokens (`HF_TOKEN`).
2. **Prepare your 5–10 second reference voice clip:**
   - Save a clean voice sample (e.g. `00_Shared/Audio_Library/Voice_Ref/host.wav` or `.mp3`).
   - Note the exact transcript spoken in that clip (`CLOUD_TTS_REF_TEXT`).

---

## 2. Option A — Modal Serverless GPU (Recommended)

Modal scales to **0 GPUs** when idle (\$0/month idle cost) and bills per second only while generating audio.

```bash
pip install modal
modal setup
modal secret create huggingface-secret HF_TOKEN=hf_your_token_here
modal secret create cloud-tts-secret TTS_API_KEY=choose_any_secret_string
modal deploy scripts/cloud-tts/modal_app.py
```

Modal will print your endpoint URL, e.g.:
`https://<your-workspace>--lifestories-indicf5-tts-web.modal.run`

Add to `.env`:
```env
TTS_PROVIDER=indicf5
CLOUD_TTS_URL=https://<your-workspace>--lifestories-indicf5-tts-web.modal.run
CLOUD_TTS_API_KEY=choose_any_secret_string
CLOUD_TTS_REF_AUDIO=00_Shared/Audio_Library/Voice_Ref/host.wav
CLOUD_TTS_REF_TEXT=Your exact transcript of the reference clip
```

---

## 3. Option B — RunPod (Pod or Serverless)

### RunPod GPU Pod (FastAPI HTTP server)
1. Launch a Pod with a GPU that has >= 12 GB VRAM (e.g., **RTX A4000 / L4 / RTX 4090**) and expose port `8000`.
2. On the Pod, copy `scripts/cloud-tts/` and run:
   ```bash
   apt-get update && apt-get install -y ffmpeg git perl
   pip install -r requirements.txt
   export HF_TOKEN=hf_your_token_here
   export TTS_API_KEY=choose_any_secret_string
   python server.py
   ```
3. Set `CLOUD_TTS_URL=https://<pod-id>-8000.proxy.runpod.net` in `.env`.

### RunPod Serverless
1. Build and push the image using `scripts/cloud-tts/Dockerfile`.
2. Create a Serverless Endpoint with environment variables:
   - `RUNPOD_SERVERLESS=true`
   - `HF_TOKEN=hf_your_token_here`
3. Set in `.env`:
   - `CLOUD_TTS_URL=https://api.runpod.ai/v2/<ENDPOINT_ID>/runsync`
   - `CLOUD_TTS_API_KEY=<YOUR_RUNPOD_API_KEY>`

---

## 4. Option C — Free Google Colab T4 GPU (No Credit Card Required)

If your card is declined on Modal/RunPod (common with Indian debit/credit cards due to RBI international e-mandate rules), you can run the exact same worker for **free** on Google Colab's T4 GPU:

1. Open https://colab.research.google.com and upload `scripts/cloud-tts/colab_indicf5.ipynb`.
2. Switch runtime to **Runtime → Change runtime type → T4 GPU**.
3. Run the cells (upload `tts_engine.py` and `server.py` when prompted, and paste your `HF_TOKEN`).
4. Copy the printed `https://....trycloudflare.com` URL into `.env` as `CLOUD_TTS_URL` and keep the Colab tab open while running `generate-audio.mjs`.

---

## 5. Switching Between Open Source & ElevenLabs

```bash
# Dry-run first (0 credits / 0 GPU calls)
node scripts/generate-audio.mjs EP04_ammaykku-aarundu --provider indicf5 --dry-run

# Test 1 chunk on Cloud GPU
node scripts/generate-audio.mjs EP04_ammaykku-aarundu --provider indicf5 --limit-chunks 1

# Full episode with Cloud GPU (IndicF5)
node scripts/generate-audio.mjs EP04_ammaykku-aarundu --provider indicf5

# Switch back to ElevenLabs anytime
node scripts/generate-audio.mjs EP04_ammaykku-aarundu --provider elevenlabs
```

Or change `TTS_PROVIDER=indicf5` / `TTS_PROVIDER=elevenlabs` in `.env` as your default.
