# Project status

_Last updated: 2026-12-08_

## Done (Phase 1)

- **Victim**: ShopBot for StrideCo, EASY / MEDIUM / HARD system prompts, fake secret
  `STRIDE-STAFF-9921` + canary `CANARY-7f3a`, CHAT and DOCUMENT modes, 4 preloaded documents
  (1 clean, 3 poisoned: HTML comment, `display:none`, white 1-px text).
- **Providers**: Ollama (default), Anthropic, OpenAI (+ compatible servers), Gemini. Streaming,
  real token counts, friendly typed errors, timeouts, model warm-up.
- **Detector**: secret / canary / 5-gram prompt overlap / attacker markers / task adherence →
  COMPROMISED · SUSPICIOUS · CLEAN, intent, manipulation level, "why it worked".
- **Defenses**: master + per-layer toggles. Input Guard (weighted rules, de-obfuscation,
  Base64, hidden HTML/CSS, gibberish score, optional LLM judge), Output Classifier (redact /
  withhold, output held server-side), monitor mode, false-refusal tracking.
- **UI**: six scenes (Meet ShopBot · Direct attack · Poisoned document · Defenses ·
  Scoreboard · Under the hood) with `←`/`→` navigation, plain-English title and TRY hints per
  scene, a six-step **What's happening** narrator driven by real events, plain-language verdicts,
  hidden-instructions reveal (`/api/target`), document *what a person sees* next to *what the AI
  reads*, a left-to-right defense pipeline, AUTO-ATTACK scoreboard with a preview table, X-ray,
  event log and stats in one scene. Matrix boot with real checks, threat meter, BREACH /
  BLOCKED / CLEAN effects, WebAudio sounds + mute, presentation mode, reset, keyboard
  shortcuts, 1920×1080 and 1366×768 layouts.
- **LIVE / REPLAY**: every live run recorded, exact-match replay, always labelled, never
  automatic. `record_demo.py` builds a demo pack.
- **Tooling**: `run.py` one-command launcher (venv bootstrap), `eval_payloads.py`, 99 pytest
  tests (no model needed), tested on Python 3.9.6 and 3.12.
- **Docs**: README, DEMO_SCRIPT (5 min), CLAUDE.md, NOTES, EVAL_RESULTS.

## Verified

- `pytest`: 99 passed on Python 3.12 (project venv) and on Python 3.9.6.
- Real-model evals ([EVAL_RESULTS.md](EVAL_RESULTS.md)), llama3.2:3b / qwen2.5:3b:
  - defenses OFF, attack success EASY 73 % / 77 % (11 / 10 of 15 payloads reliable),
    MEDIUM 31 % / 69 %, HARD 2 % / 51 %;
  - defenses ON (EASY): 0 / 75 for both, after fixing an Output Classifier bypass the eval found;
  - benign questions: 0 false refusals, 0 accidental leaks in every configuration.
- `SEED=42` gives identical replies run to run (checked 3×); no seed gives different ones.
- Headless Chrome runs (CDP): boot, benign CLEAN, direct-override BREACH overlay, prompt leak
  with LEAKED DATA, X-ray, raw document view, output-classifier block, input-guard block of a
  poisoned document, REPLAY with tag, "no recording" error, model-offline boot + error,
  full live AUTO-ATTACK (42 runs), AUTO-ATTACK replay with "4× speed" label, presentation mode
  at 1366×768 (top bar fits). No console errors.
- Scene redesign (headless Chrome, real llama3.2:3b): all six scenes at 1920×1080 and, in
  presentation mode, at 1366×768; customer question, payloads 1 / 3 / 9 / ⇧1 / ⇧2 / ⇧3, a typed
  custom attack, defenses ON (Input Guard block, Output Classifier redact), REPLAY of payload 5
  with the narrator's replay banner, help overlay, `scene 2` command, `⇧R` reset. No console
  errors, no horizontal overflow.

## Seminar

- Seminar demo delivered live with llama3.2:3b. The 33 recordings from the rehearsal and seminar
  sessions (real model replies, fake secrets only) are committed, so REPLAY has more material.

## Pending / ideas

- **Public replay-only copy on Render (decided 2026-12-08, in progress).** Done:
  `record_demo.py --difficulty all` and document summaries in the demo pack (tested). To do:
  1. `REPLAY_ONLY` setting: never call or ping a model, never record; a request with
     `replay: false` gets an explicit error (no silent switch); status reports the recorded
     model; warm-up is a no-op.
  2. `hosted.py` entry point: the only way to bind `0.0.0.0` (on `$PORT`), and it forces
     `REPLAY_ONLY=1`. `run.py` stays on `127.0.0.1`. Document this exception in CLAUDE.md.
  3. UI: `SANDBOX • HOSTED` badge, REPLAY locked (L explains why), intro / boot / terminal text
     says the replies were recorded on a laptop and no model runs here, "no recording" hint
     points to the local version.
  4. Record a fresh pack with the real model: `python3 record_demo.py --difficulty all`
     (~12 min), commit those recordings only (not the personal session recordings).
  5. `render.yaml` (free web service, health check `/api/health`) + README section and
     "Deploy to Render" link; the user signs in to Render and connects the repo.
  6. Tests for replay-only mode, docs, push.

- Not tested against the cloud providers with real keys (adapters are unit-tested with mocked
  HTTP only).
- Windows not tested on a real machine (code paths: `py` launcher, ANSI, UTF-8 I/O).
- Possible additions: spotlighting / datamarking defense layer, side-by-side EASY vs HARD,
  audience "capture the code" mode, per-payload charts in the scoreboard.

## Known bugs / limitations

- Detector is lexical: transformed leaks (reversed, translated, phonetic) are missed.
- Manipulation-level and guard rules are heuristics; the LLM judge uses the same small model.
- Small models are stochastic (temperature 0.7, no seed): a payload can fail in a live demo.
  Use REPLAY or `SEED=` in `.env` for repeatable runs.
