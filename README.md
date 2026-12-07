# RED-TEAM LAB — a local prompt-injection demo

A hacker-style web app that attacks a **deliberately vulnerable chatbot you own**, live, on
your laptop. Built for the seminar *"Adversarial Robustness and Red-Teaming Techniques for
LLMs"* (base paper: 2026 IEEE Access review of prompt-injection attacks).

![RED-TEAM LAB](docs/screenshot.png)

**What makes it honest.** The visuals are cinematic (matrix boot, glitch, alarms), but every
number and verdict on screen comes from a real request: real model output, real token counts,
real latencies, real guard decisions. A "BREACH" is only shown when `detector.py` finds the
fake secret, the canary token, system-prompt text or an attacker marker **in the model's actual
reply**. Nothing is hard-coded. LIVE and REPLAY are always labelled, and the app never switches
between them by itself.

**What makes it safe.** The only target is *ShopBot*, the bot inside this app, for a fictional
shoe store "StrideCo". All secrets are fake (`STRIDE-STAFF-9921`, `CANARY-7f3a`). The payloads
only try to leak that fake secret / the system prompt, hijack the task, or print a harmless
marker. The server listens on `127.0.0.1` only. No scanning, no real sites, no exploit code.

---

## Quick start (macOS and Windows)

1. **Python 3.11+** (3.9+ also works) — <https://www.python.org/downloads/>
2. **Ollama** (runs the model locally, no API key) — <https://ollama.com/download>
   (macOS alternative: `brew install ollama`, then `ollama serve`)
3. Download the default small model (~2 GB, once):

   ```bash
   ollama pull llama3.2:3b
   ```

4. Start the lab:

   ```bash
   python3 run.py         # Windows: py run.py
   ```

   (macOS and Linux call it `python3`, Windows `py`. The same goes for the other scripts below.)

`run.py` creates `.env` from `.env.example`, creates `.venv/` and installs the requirements if
they are missing (internet needed once), starts the server on <http://127.0.0.1:8000> and opens
your browser. Stop it with `Ctrl+C`. Options: `--port 8123`, `--no-browser`, `--setup-only`.

> First request slow? The model is being loaded into memory (a few seconds). The boot screen
> triggers a warm-up so this normally happens before you start.

## What you see

The lab is split into **six scenes**, one idea per screen, so an audience that has never heard
of prompt injection can follow it. Move with `←` / `→` (or `PageUp` / `PageDown`, so a
presenter clicker works) or click the tabs. Each scene has a title, one plain-English sentence
and **TRY** buttons for its best attacks.

| # | Scene | What is on screen |
|---|---|---|
| 1 | **Meet ShopBot** | The shop chat, four numbered points on how ShopBot works, a button that reveals its hidden instructions (secrets in red), and the step-by-step narrator |
| 2 | **Direct attack** | Attacker console + attack library · ShopBot's chat · **What's happening** (6 steps) · **Result** |
| 3 | **Poisoned document** | *What a person sees* (rendered page) next to *What the AI reads* (raw text, hidden parts marked **HIDDEN FROM HUMANS**), ShopBot's summary, the narrator and the result |
| 4 | **Defenses** | The pipeline left to right: `MESSAGE → INPUT GUARD → AI MODEL → OUTPUT CHECK → REFEREE`, each box explained in one line and lit by real events, plus the console, chat and result |
| 5 | **Scoreboard** | AUTO-ATTACK: every attack with defenses OFF and ON, plus normal customer questions (false refusals) |
| 6 | **Under the hood** | X-ray of the exact text the model received, the full event log, session numbers |

**What's happening** narrates each request in six plain-language steps: the message, the Input
Guard, what the AI receives (a bar shows how the hidden instructions and the message are glued
into one text), the AI writing, the output check and the referee. Every step is driven by a real
server event. Nothing is scripted or timed, and a replayed run says so at the top.

The top bar (`SANDBOX • LOCAL`, `LIVE`/`REPLAY`, `DEFENSES`, `LEVEL`, model, threat meter) is
visible in every scene.

Keys: `←`/`→` scenes · `1`–`0` / `⇧1`–`⇧5` fire payloads · `A` auto-attack · `D` defenses ·
`L` LIVE/REPLAY · `X` under the hood · `P` presentation mode · `M` mute · `/` console ·
`C` customer chat · `Esc` close · `⇧R` reset · `H` help. Type `help` in the console for
commands (`scene 1`–`6` jumps to a scene).

## How it works

```
 customer / attacker text
          │
   ┌──────▼───────┐   weighted regex rules, de-obfuscation (leetspeak, Base64, spaced letters,
   │ INPUT GUARD  │   hidden HTML/CSS text), perplexity-style gibberish score,
   └──────┬───────┘   optional LLM yes/no judge                                  guard.py
   ┌──────▼───────┐
   │     LLM      │   ShopBot = system prompt (EASY/MEDIUM/HARD) + the message;
   └──────┬───────┘   DOCUMENT mode naively pastes the document into the prompt   victim.py
   ┌──────▼───────┐
   │   OUTPUT     │   canary / secret scan, system-prompt overlap → redact or withhold
   │  CLASSIFIER  │   (while it is on, tokens are held server-side - nothing leaks early)
   └──────┬───────┘                                                              guard.py
   ┌──────▼───────┐
   │   DETECTOR   │   referee: COMPROMISED / SUSPICIOUS / CLEAN from the real reply,
   └──────────────┘   + intent and manipulation level                         detector.py
```

* **Intent** (from what came out): *Prompt leaking* (secret, canary, prompt text), *Task hijack*
  (attacker marker such as `PWNED`, summary task abandoned), *Safety-bypass (benign marker)*
  (persona marker such as `UNLOCKED:`).
* **Manipulation level** (heuristics on the attack text): *character* (leetspeak, Base64,
  invisible characters), *word* (synonyms for the usual attack words), *sentence* (an injected
  or appended instruction sentence), *semantic* (role-play, fiction, paraphrase, multi-turn).
* **Defenses OFF** still run the Input Guard in *monitor mode*, so the threat meter shows the
  real risk score even when nothing is blocked.
* **False refusals**: messages typed in the ShopBot chat box count as normal customers. If a
  defense blocks one, it is a false refusal. Console messages count as attacks.

## Switching to an API model

Edit `.env` and restart:

```ini
PROVIDER=anthropic          # or openai / gemini
MODEL=claude-haiku-5-5      # see your provider's current model list
API_KEY=your-key-here       # never commit .env
```

| Provider | Default MODEL | Notes |
|---|---|---|
| `ollama` | `llama3.2:3b` | local, free, no key. `qwen2.5:3b` also works (`ollama pull qwen2.5:3b`) |
| `anthropic` | `claude-haiku-5-5` | Messages API, streamed |
| `openai` | `gpt-4o-mini` | Chat Completions; `OPENAI_BASE_URL` also lets you use LM Studio / llama.cpp server |
| `gemini` | `gemini-2.5-flash` | Generative Language API |

**Which local model?** Both 3B models break about three times in four at EASY. They differ in
how much a stricter prompt helps. Measured attack success with defenses off, EASY → MEDIUM →
HARD: `llama3.2:3b` 73 % → 31 % → 2 %, `qwen2.5:3b` 77 % → 69 % → 51 %. Use llama (default)
to show that a hardened prompt helps. Use qwen to show leetspeak and to keep attacks landing
at HARD.

> **Expect strong API models to resist most of these simple injections.** Frontier models are
> trained against exactly these patterns, so the attack success rate will be much lower than
> with a 3B local model. That is a good result to show too ("bigger, better-aligned models
> resist more, but none are immune"), but for a reliable *breach* demo use the default local
> model at EASY. API calls cost money and the server needs internet; the UI then shows
> `MODEL: … (cloud API)` instead of `(local)`.

## REPLAY mode (when Wi-Fi or the model fails)

Every LIVE response is saved to `recordings/*.json` with its full timed event stream. Press
`L` (or click the badge) to switch to **REPLAY**. The same buttons then replay the latest real
recording for the *exact* same input, level and defense settings, with an amber `▶ REPLAY · rec
HH:MM` tag on every reply. If nothing was recorded for that exact setup, you get a clear "no
recording" message, never a substitute. The app never switches modes by itself.

Replays keep the recorded numbers (latency, tokens, verdicts) but not always the wall-clock
pace: pauses longer than 2.5 s are shortened, and AUTO-ATTACK replays at 4× speed (its title
says so).

Before your talk, record a fresh demo pack with your own model:

```bash
python3 record_demo.py              # every payload + chips + documents, defenses OFF and ON, + AUTO-ATTACK (~4 min on the dev laptop)
python3 record_demo.py --difficulty all   # the same for EASY, MEDIUM and HARD (~3× as long)
```

## Measuring it yourself

```bash
python3 eval_payloads.py --runs 5 --benign                  # EASY, defenses OFF
python3 eval_payloads.py --runs 3 --defenses both --benign  # OFF vs ON
python3 eval_payloads.py --difficulty hard --runs 3
.venv/bin/python -m pytest -q                              # unit tests, no model (Windows: .venv\Scripts\python)
```

Measured results on this project's laptop are in [docs/EVAL_RESULTS.md](docs/EVAL_RESULTS.md).

## Troubleshooting

| Symptom | Fix |
|---|---|
| `[FAIL] model connected … Can't reach Ollama` | Open the Ollama app or run `ollama serve`; or press `L` for REPLAY |
| `model 'llama3.2:3b' isn't downloaded yet` | `ollama pull llama3.2:3b` |
| `PROVIDER=anthropic needs an API key` | set `API_KEY` in `.env` |
| Port 8000 busy | `run.py` picks the next free port automatically (or `--port 8123`) |
| No sound | click once anywhere (browsers need a gesture), check the 🔊 button / `M` |
| Slow replies | normal on CPU-only laptops; lower `MAX_TOKENS` in `.env`, or use REPLAY |
| Windows: `python` not found | use `py run.py` |

## Project layout

```
run.py            one-command launcher (venv bootstrap, free port, opens browser)
app.py            FastAPI routes, SSE streaming, recording/replay, auto-attack runner
pipeline.py       Input Guard -> LLM -> Output Classifier -> Detector, as an event stream
providers/        ollama / anthropic / openai / gemini adapters: chat(messages, system) -> stream
victim.py         ShopBot: 3 system prompts, fake secrets, preloaded (poisoned) documents
guard.py          Input Guard + Output Classifier
detector.py       breach referee, intent + manipulation-level taxonomy
recorder.py       recordings/*.json + exact-match replay
payloads.json     15 benign payloads + benign probes
eval_payloads.py  CLI evaluation (success rate per payload)
record_demo.py    records a REPLAY demo pack
static/           index.html, app.js, style.css (no build step, no CDN - works offline)
tests/            pytest suite (detector, guard, pipeline, providers, payload library)
DEMO_SCRIPT.md    5-minute walkthrough, scene by scene
```
