# J.A.R.V.I.S. (jarvis-android)

Personal AI assistant: a holographic mobile-first web UI, a Cloudflare Worker backend, Gemini as the AI brain, and (planned) ElevenLabs voice with browser speech as fallback.

## Layout

| Path | What it is | Status |
|---|---|---|
| `index.html` | Frontend (GitHub Pages). Voice in/out, chat UI. | Working (demo replies) |
| `worker/` | Cloudflare Worker backend (primary). | Stage 1 |
| `backend/` | Original FastAPI backend (placeholder `/chat`). | Kept, not primary |

`backend/backend/main.py` is nested twice. This is known and intentionally left unchanged for now.

## Architecture (target)

```
GitHub Pages (index.html)
   ├─ POST /chat ─▶ Cloudflare Worker ─▶ Gemini
   └─ POST /tts  ─▶ Cloudflare Worker ─▶ ElevenLabs   (fallback: browser speechSynthesis)
```

API keys exist only as Cloudflare Worker secrets. They never appear in `index.html` or in Git.

## Secrets

- Local dev: copy `worker/.dev.vars.example` to `worker/.dev.vars` (git-ignored).
- Production: `cd worker && npx wrangler secret put GEMINI_API_KEY`

## Roadmap

0. Hygiene and backup
1. Worker + Gemini
2. Wire frontend to the Worker
3. History and persistent memory
4. ElevenLabs voice with browser fallback
5. UI polish and PWA
6. Android app wrapper
