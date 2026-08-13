# Membership Assistant

A bilingual AI membership assistant prototype. Customers chat with a local Ollama model. Voice output (Fish Audio) is optional.

## Stack

- **Frontend:** HTML, Bootstrap 5, vanilla JavaScript
- **Backend:** Node.js, Express (ES modules)
- **AI:** Ollama (`vivium` model based on `llama3.2`)
- **Voice TTS / ASR:** Fish Audio (optional)
- **Storage:** Local JSON files (prototype only)

## Setup

```bash
# Install Ollama: https://ollama.com
ollama pull llama3.2

cd backend
ollama create vivium -f Modelfile

cp .env.example .env
npm install
npm start
```

Open:

- Chat: [http://localhost:3000](http://localhost:3000)
- Admin: [http://localhost:3000/admin.html](http://localhost:3000/admin.html)
- Health: [http://localhost:3000/api/health](http://localhost:3000/api/health)

## Environment variables

| Variable | Description |
|----------|-------------|
| `PORT` | Server port (default `3000`) |
| `OLLAMA_BASE_URL` | Ollama host (default `http://localhost:11434`) |
| `OLLAMA_MODEL` | Model name (default `vivium`) |
| `FISH_AUDIO_API_KEY` | Fish Audio API key (optional TTS + mic transcription) |
| `FISH_AUDIO_TTS_MODEL` | TTS model (default `s2.1-pro-free`) |
| `FISH_AUDIO_VOICE_ID` | Fish Audio reference voice ID |
| `FISH_AUDIO_LATENCY` | TTS latency mode: `balanced` (faster) or `normal` |
| `FISH_AUDIO_SPEECH_SPEED` | Spoken playback speed (default `1.15`) |
| `ADMIN_USERNAME` | Basic Auth username for admin APIs |
| `ADMIN_PASSWORD` | Basic Auth password for admin APIs |
| `AI_TIMEOUT_MS` | Chat timeout in ms |
| `VOICE_TIMEOUT_MS` | Fish Audio timeout in ms |
| `MAX_AUDIO_SIZE_MB` | Max uploaded audio size |

## Behavior

- Every user message is sent to Ollama; the model reply is shown as-is
- Persona / rules live in `knowledge/system-instructions.txt` (also baked into `Modelfile`)
- Mic input uses the browser’s speech recognition when available; otherwise Fish Audio ASR (`FISH_AUDIO_API_KEY`)
- Voice TTS failure never removes the text reply
- Secrets are never exposed to the browser

## Customising the assistant

1. Edit `backend/knowledge/system-instructions.txt`
2. Optionally update `backend/Modelfile` to match, then recreate:

```bash
cd backend
ollama create vivium -f Modelfile
```

## Data retention and access

- **Active chats** live in `backend/data/conversations.json` while a session is open
- **Completed chats** are archived to `backend/data/chat-history.json` when the user ends the chat
- **Appointments** and **errors** are stored in matching JSON files under `backend/data/`
- **Audio recordings are never permanently stored**
- Admin pages require Basic Authentication (`ADMIN_USERNAME` / `ADMIN_PASSWORD`)
- JSON storage is for prototype use only — not suitable for production concurrency or compliance at scale

## Project layout

```
membership-assistant/
├── frontend/          # Chat and admin UI
├── backend/
│   ├── data/          # Local JSON stores
│   ├── knowledge/     # system-instructions.txt
│   ├── Modelfile      # ollama create vivium
│   ├── services/      # AI and storage services
│   └── server.js
└── README.md
```
