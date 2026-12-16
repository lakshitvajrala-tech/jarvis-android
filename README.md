# J.A.R.V.I.S. (jarvis-android)

Personal AI assistant: a holographic mobile-first web UI, a Cloudflare Worker backend, Gemini as the AI brain, and (planned) ElevenLabs voice with browser speech as fallback.

## Layout

| Path | What it is | Status |
|---|---|---|
| `index.html` | Original frontend. **Untouched** (Git blob `9027cb6`). | Kept as-is |
| `index-holo.html` | Holographic UI (primary). Modes, saved chat, token, voice. | Dec 18 baseline, browser-tested |
| `worker/` | Cloudflare Worker backend (primary): token auth, structured replies, College Mode. | Dec 18 baseline, mock-tested |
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

## Dec 18 baseline (branch `stage-dec18`)

A browser-based web app (GitHub Pages + Worker). It is not a native Windows or Android app.

- **Replies mirror your language:** English, Tanglish (Roman Telugu), Telugu script, Hindi/Hinglish.
- **Structured replies:** the Worker returns `{display, speech, lang}` plus a legacy `reply`. The UI also accepts the old `{reply}` shape.
- **College Mode** (Settings): Study, Coding, Assignment, Exam Prep. Only "IIT Ropar, Engineering Physics, first year" and your optional notes are sent to the AI. Chat mode sends no college context.
- **Saved chat:** stored in this browser only (`localStorage`, last 200 messages). "Clear" deletes it.
- **Access token:** every `/chat` call needs `Authorization: Bearer <token>`. `/health` is public. The token is stored on the device in Settings.

### Deploy (run by you, nothing is deployed from CI)

Use a NEW Worker name so the old `jarvis-backend` is never overwritten:

```
cd worker
npx wrangler deploy --name jarvis-backend-dec18
npx wrangler secret put GEMINI_API_KEY --name jarvis-backend-dec18
npx wrangler secret put JARVIS_ACCESS_TOKEN --name jarvis-backend-dec18   # 16+ chars
```

Generate a token: `node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"`.
Then in the UI: Settings > API URL = the new Worker URL, paste the token, tap Test.

### Rollback

Point the UI's API URL back to the old Worker (the UI still reads `{reply}`), or check out tag `holo-ui-v0.4`.

### Tests

```
cd worker && npm test                                   # Worker, node --test
NODE_PATH=$(npm root -g) node tests/ui/baseline.js      # Dec 18 UI + Worker in-process, mocked Gemini
for f in run mic tang; do NODE_PATH=$(npm root -g) node tests/ui/regression/$f.js; done   # original 82 checks
```

Needs Playwright (`npm i -g playwright`). Gemini is mocked: live model behaviour, Telugu quality and installed phone voices must be checked by hand.

## Roadmap

0. Hygiene and backup
1. Worker + Gemini
2. Wire frontend to the Worker
3. History and persistent memory
4. ElevenLabs voice with browser fallback
5. UI polish and PWA
6. Android app wrapper
