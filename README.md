# Call Assistant

A Windows desktop copilot for calls (Teams, Zoom, Meet, WhatsApp, anything that plays through your speakers):

- **Live transcript.** Your mic is labelled **Me**. The other people in the call audio are told apart by voice and labelled **User 1**, **User 2**, … (locally, with a WavLM voice-fingerprint model, about 380 MB, downloaded on first use).
- **Live insights** every 45 s: a running summary, suggested approaches, questions to ask, action items, decisions, and risks.
- **What I have to answer:** questions the other side asked you that you haven't answered yet, each with a suggested reply. Any still open at the end get their own section in the minutes.
- **Screen reading:** every 20 s during a call, if the screen has changed, a screenshot of the main screen goes to Claude, which notes the slides, documents, numbers, chat and names shown. Those notes feed live insights, Ask and the minutes, and are saved as `screen-notes.md`. Screenshots themselves are never saved. It uses `claude-haiku-5-5` (fast and cheap); turn it off or change the model in Settings → Screen reading.
- **Follows your mute button:** while you're muted in Teams, Zoom, Meet, WhatsApp, Slack, Webex or Discord, your mic isn't recorded; unmute and it records again. It reads the call app's mute button through Windows UI Automation (about every 0.4 s). The Mic button under the audio sources pauses your mic by hand. Turn it off in Settings → Microphone.
- **Invisible to screen capture:** the app window never appears in screen sharing (Teams, Zoom, Meet), screen recordings or screenshots (Windows 10 version 2004 or later).
- **Ask the copilot** a question mid-call ("how do I handle this objection?").
- **Minutes of meeting** when you stop: summary, topics, decisions, an action-item table (owner, due date, priority), open questions, risks, recommended next steps, and a draft follow-up email.
- Everything is saved to `Documents\CallAssistant\<date>_<time>_call\` (`transcript.md`, `mom.md`, `live-insights.json`).

## Quick start

```powershell
npm install
copy .env.example .env      # then put your keys in .env (or use the Settings screen)
npm start
```

The first run downloads the Whisper speech model (about 150 MB for `whisper-base`) into `%APPDATA%\call-assistant\models`.

## Where to put the API keys

You have two options. Use either one.

| Option | Where | When to use it |
|---|---|---|
| **Settings screen** (recommended) | Click **Settings** and paste the keys. They are encrypted with Windows DPAPI (Electron `safeStorage`, tied to your Windows login) and stored in `%APPDATA%\call-assistant\secure-keys.json`. | Day-to-day local use |
| **`.env` file** | `ANTHROPIC_API_KEY=...` and `DEEPSEEK_API_KEY=...` in `.env` in the project root. It is listed in `.gitignore`. | Development |

If both are set, the Settings key wins. Keys stay in the Electron main process; the UI can only see whether a key is set.

Get keys from https://console.anthropic.com and https://platform.deepseek.com.

## How it works

```
Mic ─────────┐                                        ┌─> DeepSeek: live insights / Ask (fast, cheap)
             ├─> 16 kHz PCM ─> voice detection ─> Whisper (local, CPU) ─> transcript
System audio ┘   (AudioWorklet)                         └─> Claude Opus 5.5: minutes of meeting (at the end)
(WASAPI loopback)
```

| Job | Default | Why |
|---|---|---|
| Speech to text | Whisper, running locally (`@huggingface/transformers` in an Electron utility process) | Neither DeepSeek nor Anthropic offers speech to text. Running it locally keeps audio on your PC and costs nothing. |
| Live insights + Ask | DeepSeek (`deepseek-chat`) | Called every 45 s, so speed and cost matter most |
| Minutes of meeting | Claude Opus 5.5 (`claude-opus-5-5`, adaptive thinking, effort `high`, streamed) | Runs once per call, where quality matters most |

You can switch any job to the other provider, and change models, effort, refresh interval, Whisper model, and language, in **Settings**.

## Project layout

```
src/main/main.js          window, audio permissions, system-audio loopback, IPC
src/main/keys.js          API key storage (encrypted settings, then .env)
src/main/settings.js      non-secret settings + defaults
src/main/llm.js           DeepSeek + Anthropic calls
src/main/prompts.js       all prompts (tune these!)
src/main/transcriber.mjs  local Whisper worker (utility process)
src/main/systemaudio.js   call audio: runs system-audio.ps1, which loopback-records every
                          playback device (speakers, wired/USB/Bluetooth headsets)
src/preload.js            the only bridge from the UI to the main process
src/renderer/             UI: index.html, app.js, audio.js (capture + VAD), pcm-worklet.js
```

## Tips & known limitations

- **Use headphones.** With speakers, your mic also picks up the other side, so their words show up twice, once labelled "Me".
- **Indian English / Hinglish:** set Whisper to `small` for better accuracy. Set the language to `hindi`, or leave it blank for auto-detect, if people speak Hindi.
- **Graphics card:** Settings → *Run models on* = Auto uses your GPU through DirectML (NVIDIA, AMD, or Intel on 64-bit Windows) and falls back to the CPU if that fails. The status bar shows which one is in use. On an RTX 4050 laptop, each stretch of call audio took about 1.1 s instead of 1.6 s, and the CPU stays freer. On laptops with two GPUs, Windows' default one is used; you can set Electron to "High performance" in Windows Settings → System → Display → Graphics.
- On slower PCs, if the "transcribing N…" counter keeps growing, switch to `whisper-tiny` or `whisper-base`.
- If background noise gets transcribed, raise the **Silence threshold**. If quiet speech is missed, lower it.
- **Speaker separation** (Settings → Speaker separation): if you know how many people are on the other side, enter it in **People on the other side** so no extra users appear. If two people share one label, raise the **Voice match threshold** (for example 0.85). If one person is split across several users, lower it (for example 0.72). Separation works per utterance, so when two people speak with no pause between them, both get one label. Labels restart for each call.
- Live insights use the most recent part of the transcript plus a running summary. The MOM uses the full transcript.
- **Get consent before recording calls.** Recording laws vary by country and state.
- In VS Code's terminal, launch with `npm start`. It clears `ELECTRON_RUN_AS_NODE`, which VS Code sets and which breaks Electron. Use `npm run debug` to print UI console output to the terminal.

## Path to enterprise

1. **Don't put keys on employee machines.** Add a small backend (for example Node/Fastify) that holds the keys in a vault (Azure Key Vault, AWS Secrets Manager, or HashiCorp Vault). Move the code in `llm.js` behind it. The desktop app then authenticates users with SSO (Entra ID / Okta, OIDC + PKCE) and calls your backend. Only `llm.js` and `keys.js` need to change.
2. **Per-user quotas, audit logs, and cost tracking** in that backend.
3. **Data handling:** set retention policies, scrub PII before sending transcripts to an LLM, and choose an LLM region or data-residency setting. Claude is also available through AWS Bedrock, Google Vertex, and Azure Foundry if your company needs a cloud contract.
4. **Better speech-to-text at scale:** use a GPU Whisper server, or a streaming STT API with speaker diarization (Deepgram, AssemblyAI, Azure Speech) for real per-person names.
5. **Integrations:** push action items to Jira, Asana, or Teams, email the MOM, and sync with calendars to get attendee names.
6. **Packaging:** use `electron-builder` with code signing and auto-update, and roll out through Intune.
