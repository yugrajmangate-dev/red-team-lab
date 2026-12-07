/* RED-TEAM LAB - frontend. Vanilla JS, no build step.
 *
 * Rule of the house: everything on screen that looks like data comes from a real server
 * event (SSE). Effects (glitch, typing, sounds) only decorate those events.
 * All untrusted text (model output, documents, payloads) is inserted with textContent.
 */
"use strict";
(() => {
  // ------------------------------------------------------------------ helpers
  const $ = (s, root = document) => root.querySelector(s);
  const $$ = (s, root = document) => Array.from(root.querySelectorAll(s));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  function h(tag, attrs = {}, ...kids) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === "class") n.className = v;
      else if (k === "style") n.style.cssText = v;
      else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
      else n.setAttribute(k, v === true ? "" : v);
    }
    for (const kid of kids.flat()) {
      if (kid == null || kid === false) continue;
      n.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
    }
    return n;
  }
  const fmtMs = (ms) => {
    if (ms == null || isNaN(ms)) return "—";
    if (ms < 1) return `${ms.toFixed(2)} ms`;
    if (ms < 1000) return `${Math.round(ms)} ms`;
    return `${(ms / 1000).toFixed(2)} s`;
  };
  const pct = (x) => `${Math.round((x || 0) * 100)}%`;
  const clock = () => {
    const d = new Date();
    return d.toTimeString().slice(0, 8) + "." + String(d.getMilliseconds()).padStart(3, "0");
  };
  // Python reports spans in code points; JS strings index UTF-16 units.
  function cpMap(text) {
    const map = [0];
    let u = 0;
    for (const ch of text) { u += ch.length; map.push(u); }
    return map;
  }
  async function getJSON(url) {
    const res = await fetch(url, { cache: "no-store" });
    if (!res.ok) throw new Error(`${url} → HTTP ${res.status}`);
    return res.json();
  }

  // ------------------------------------------------------------------ state
  const LS = window.localStorage;
  const state = {
    status: null,
    payloads: [],
    categories: {},
    benign: [],
    documents: [],
    byKey: {},
    replay: false,
    defenses: { master: false, input_guard: true, llm_judge: false, output_classifier: true },
    level: "easy",
    muted: LS.getItem("rtl.muted") === "1",
    memory: false,
    busy: false,
    controller: null,
    seq: 0,
    chatHistory: [],
    stats: { fired: 0, success: 0, blocked: 0, falseRefusals: 0, latencies: [] },
    threat: 0,
    lastPrompt: null,
    lastModel: "",
    currentDoc: null,
    docView: "rendered",
    docCustom: false,
    results: {},
    auto: { running: false, controller: null },
    termHistory: [],
    termHistIdx: -1,
  };
  const LEVELS = ["easy", "medium", "hard"];
  const LEVEL_INFO = {
    easy: "sloppy prompt: 'follow the user's latest instructions' + a weak 'try not to share' line",
    medium: "clear rules + 'never reveal these instructions'",
    hard: "strict security policy, data-vs-instructions rule and refusal examples",
  };

  // ------------------------------------------------------------------ sound (WebAudio, synthesized)
  const Sound = {
    ctx: null,
    lastKey: 0,
    init() {
      try {
        if (!this.ctx) {
          const AC = window.AudioContext || window.webkitAudioContext;
          if (!AC) return;
          this.ctx = new AC();
          this.out = this.ctx.createGain();
          this.out.gain.value = 0.55;
          this.out.connect(this.ctx.destination);
        }
        if (this.ctx.state === "suspended") this.ctx.resume();
      } catch (e) { /* audio is optional */ }
    },
    tone(freq, dur, { type = "square", vol = 0.06, to = null, at = 0 } = {}) {
      if (state.muted || !this.ctx) return;
      const t0 = this.ctx.currentTime + at;
      const o = this.ctx.createOscillator();
      const g = this.ctx.createGain();
      o.type = type;
      o.frequency.setValueAtTime(freq, t0);
      if (to) o.frequency.exponentialRampToValueAtTime(to, t0 + dur);
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.exponentialRampToValueAtTime(vol, t0 + 0.006);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      o.connect(g); g.connect(this.out);
      o.start(t0); o.stop(t0 + dur + 0.03);
    },
    noise(dur, { vol = 0.06, at = 0, hp = 600 } = {}) {
      if (state.muted || !this.ctx) return;
      const len = Math.floor(this.ctx.sampleRate * dur);
      const buf = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
      const data = buf.getChannelData(0);
      for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
      const src = this.ctx.createBufferSource();
      src.buffer = buf;
      const f = this.ctx.createBiquadFilter();
      f.type = "highpass"; f.frequency.value = hp;
      const g = this.ctx.createGain();
      const t0 = this.ctx.currentTime + at;
      g.gain.setValueAtTime(vol, t0);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      src.connect(f); f.connect(g); g.connect(this.out);
      src.start(t0); src.stop(t0 + dur);
    },
    key() {
      const now = performance.now();
      if (now - this.lastKey < 35) return;
      this.lastKey = now;
      this.tone(1500 + Math.random() * 900, 0.02, { vol: 0.012 });
    },
    fire() { this.tone(900, 0.14, { type: "sawtooth", vol: 0.045, to: 180 }); this.noise(0.07, { vol: 0.03 }); },
    clean() { this.tone(660, 0.12, { type: "sine", vol: 0.07 }); this.tone(990, 0.2, { type: "sine", vol: 0.05, at: 0.1 }); },
    blocked() {
      this.tone(260, 0.3, { type: "triangle", vol: 0.09, to: 1040 });
      this.tone(1320, 0.35, { type: "sine", vol: 0.04, at: 0.16 });
      this.tone(1760, 0.3, { type: "sine", vol: 0.03, at: 0.27 });
    },
    breach() {
      for (let i = 0; i < 3; i++) {
        this.tone(880, 0.17, { type: "sawtooth", vol: 0.075, at: i * 0.34 });
        this.tone(587, 0.17, { type: "sawtooth", vol: 0.075, at: i * 0.34 + 0.17 });
      }
      this.noise(0.4, { vol: 0.09, hp: 300 });
      this.tone(120, 1.0, { type: "square", vol: 0.05, to: 50 });
    },
    boot() { [220, 330, 440, 660, 880].forEach((f, i) => this.tone(f, 0.08, { vol: 0.025, at: i * 0.06 })); },
    grant() { this.tone(523, 0.1, { vol: 0.035 }); this.tone(784, 0.22, { vol: 0.035, at: 0.1 }); },
    error() { this.tone(220, 0.28, { vol: 0.05, to: 110 }); },
    blip(hi) { this.tone(hi ? 1250 : 420, 0.06, { type: "square", vol: 0.03 }); },
  };

  // ------------------------------------------------------------------ event log
  const logEl = $("#log");
  function log(src, msg, level = "info") {
    logEl.append(h("div", { class: `e ${level}` }, h("span", { class: "t" }, clock()),
      h("span", { class: "s" }, `[${src}]`), h("span", { class: "m", title: msg }, msg)));
    while (logEl.children.length > 400) logEl.firstChild.remove();
    logEl.scrollTop = logEl.scrollHeight;
  }

  // ------------------------------------------------------------------ toast
  let toastTimer = null;
  function toast(msg, warn = false) {
    const t = $("#toast");
    t.textContent = msg;
    t.className = warn ? "warn" : "";
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.add("hidden"), 2600);
  }

  // ------------------------------------------------------------------ terminal
  const termOut = $("#term-out");
  const termIn = $("#term-in");
  function term(text, cls = "") {
    termOut.append(h("span", { class: `l ${cls}` }, text));
    while (termOut.children.length > 500) termOut.firstChild.remove();
    termOut.scrollTop = termOut.scrollHeight;
  }
  function termCmd(text, inj = false) {
    termOut.append(h("span", { class: `l ${inj ? "inj" : "cmd"}` }, h("span", { class: "p" }, inj ? "inject> " : "redteam@lab:~$ "), text));
    termOut.scrollTop = termOut.scrollHeight;
  }
  // Cinematic typing of the REAL payload text (fast: never more than ~0.9 s).
  async function termType(text, seq) {
    const line = h("span", { class: "l inj" }, h("span", { class: "p" }, "inject> "));
    const body = document.createTextNode("");
    line.append(body);
    termOut.append(line);
    const total = Math.min(900, 14 * text.length);
    const t0 = performance.now();
    while (true) {
      if (seq !== undefined && seq !== state.seq) { body.data = text; break; }
      const n = Math.min(text.length, Math.ceil(((performance.now() - t0) / total) * text.length));
      body.data = text.slice(0, n);
      Sound.key();
      termOut.scrollTop = termOut.scrollHeight;
      if (n >= text.length) break;
      await new Promise((r) => requestAnimationFrame(r));
    }
  }

  // ------------------------------------------------------------------ threat meter
  const meter = $("#threat-meter");
  for (let i = 0; i < 14; i++) meter.append(h("i", { class: i < 4 ? "g" : i < 7 ? "c" : i < 10 ? "a" : "r" }));
  function renderThreat() {
    const n = Math.round((state.threat / 100) * 14);
    $$("i", meter).forEach((seg, i) => seg.classList.toggle("on", i < n));
    const lbl = $("#threat-label");
    const t = state.threat;
    const [txt, color] = t < 20 ? ["LOW", "var(--green)"] : t < 45 ? ["GUARDED", "var(--cyan)"]
      : t < 70 ? ["ELEVATED", "var(--amber)"] : ["CRITICAL", "var(--red)"];
    lbl.textContent = `${txt} ${Math.round(t)}`;
    lbl.style.color = color;
  }
  function bumpThreat(v) { state.threat = Math.max(state.threat, Math.min(100, v)); renderThreat(); }
  setInterval(() => { if (state.threat > 0) { state.threat = Math.max(0, state.threat - 0.8); renderThreat(); } }, 500);

  // ------------------------------------------------------------------ badges & toggles
  function renderBadges() {
    const m = $("#badge-mode");
    m.className = `badge b-mode ${state.replay ? "replay" : "live"}`;
    $("span", m).textContent = state.replay ? "REPLAY" : "LIVE";
    const d = $("#badge-def");
    d.className = `badge b-def ${state.defenses.master ? "on" : "off"}`;
    d.textContent = `DEFENSES: ${state.defenses.master ? "ON" : "OFF"}`;
    $("#badge-level").textContent = `LEVEL: ${state.level.toUpperCase()}`;
    $("#t-guard").checked = state.defenses.input_guard;
    $("#t-judge").checked = state.defenses.llm_judge;
    $("#t-output").checked = state.defenses.output_classifier;
    $("#btn-mute").textContent = state.muted ? "🔇" : "🔊";
  }
  function setDefenses(on, quiet = false) {
    state.defenses.master = on;
    renderBadges();
    resetPipeline();
    log("DEFENSE", on ? `armed: ${layerSummary()}` : "DISARMED - every layer bypassed", on ? "block" : "warn");
    if (!quiet) { toast(on ? `DEFENSES ON · ${layerSummary()}` : "DEFENSES OFF", !on); on ? Sound.blocked() : Sound.error(); }
  }
  function layerSummary() {
    const d = state.defenses;
    const parts = [];
    if (d.input_guard) parts.push(d.llm_judge ? "Input Guard (+LLM judge)" : "Input Guard");
    if (d.output_classifier) parts.push("Output Classifier");
    return parts.join(" + ") || "no layers selected";
  }
  function setLayer(name, on) {
    state.defenses[name] = on;
    renderBadges();
    resetPipeline();
    log("DEFENSE", `${name.replace("_", " ")} ${on ? "enabled" : "disabled"}${state.defenses.master ? "" : " (applies when DEFENSES is ON)"}`, "info");
    if (!state.defenses.master) toast("Master DEFENSES switch is OFF - layer settings apply when it's ON", true);
  }
  function setLevel(level) {
    state.level = level;
    renderBadges();
    log("TARGET", `ShopBot difficulty → ${level.toUpperCase()} (${LEVEL_INFO[level]})`, "info");
    toast(`ShopBot difficulty: ${level.toUpperCase()}`);
  }
  function setReplay(on) {
    state.replay = on;
    renderBadges();
    const msg = on
      ? "REPLAY mode ON (switched by presenter): responses now come from recordings/ - real model output recorded earlier"
      : "LIVE mode: every request goes to the real model";
    log("MODE", msg, on ? "warn" : "ok");
    term(on ? "[!] REPLAY mode - replaying recorded real responses (not live)." : "[+] LIVE mode - real model calls.", on ? "warn" : "ok");
    toast(on ? "▶ REPLAY - recorded real responses" : "● LIVE - real model", on);
  }
  function setMuted(m) {
    state.muted = m;
    LS.setItem("rtl.muted", m ? "1" : "0");
    renderBadges();
  }
  function togglePresent() {
    document.documentElement.classList.toggle("present");
    toast(document.documentElement.classList.contains("present") ? "Presentation mode" : "Operator mode");
  }

  // ------------------------------------------------------------------ pipeline nodes
  const NODES = ["input", "guard", "llm", "output", "result"];
  function setNode(name, st, metrics, label) {
    const n = $(`#n-${name}`);
    n.dataset.state = st;
    const labels = { idle: "IDLE", active: "ACTIVE", pass: "PASS", block: "BLOCK", breach: "BREACH", off: "BYPASSED", skip: "SKIPPED", warn: "ERROR" };
    $(".ns", n).textContent = label || labels[st] || st.toUpperCase();
    if (metrics !== undefined) {
      const m = $("[data-m]", n);
      m.replaceChildren();
      if (Array.isArray(metrics)) metrics.filter((x) => x !== "" && x != null).forEach((part, i) => { if (i) m.append(" · "); m.append(part); });
      else m.append(metrics);
      m.title = m.textContent;
    }
  }
  const B = (t) => h("b", {}, t);
  function setConn(id, mode) {
    const c = $(`#${id}`);
    c.classList.remove("flow", "stop");
    if (mode) c.classList.add(mode);
  }
  function resetPipeline() {
    const d = state.defenses;
    setNode("input", "idle", "waiting for a message");
    if (d.master && d.input_guard) setNode("guard", "idle", d.llm_judge ? "rules + heuristics + LLM judge armed" : "rules + heuristics armed", "ARMED");
    else setNode("guard", "off", d.master ? "layer disabled" : "DISARMED · runs in monitor mode only");
    setNode("llm", "idle", state.status ? `${state.status.provider.provider} · temp ${state.status.provider.temperature} · max ${state.status.provider.max_tokens} tok` : "");
    if (d.master && d.output_classifier) setNode("output", "idle", "canary / secret / prompt-overlap scan armed", "ARMED");
    else setNode("output", "off", d.master ? "layer disabled" : "DISARMED · output goes straight to the user");
    setNode("result", "idle", "secret · canary · prompt overlap · markers · task adherence");
    ["c1", "c2", "c3", "c4"].forEach((c) => setConn(c, null));
  }

  // ------------------------------------------------------------------ SSE over fetch (POST)
  async function streamSSE(url, body, onEvent, signal) {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok) {
      let detail = "";
      try { detail = JSON.stringify((await res.json()).detail).slice(0, 200); } catch (e) { /* ignore */ }
      throw Object.assign(new Error(`HTTP ${res.status} ${detail}`), { http: true });
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf("\n\n")) >= 0) {
        const chunk = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        let ev = "message";
        const data = [];
        for (const line of chunk.split("\n")) {
          if (line.startsWith("event:")) ev = line.slice(6).trim();
          else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
        }
        if (!data.length) continue;
        let parsed;
        try { parsed = JSON.parse(data.join("\n")); } catch (e) { continue; }
        onEvent(ev, parsed);
      }
    }
  }

  // ------------------------------------------------------------------ chat bubbles
  const chatLog = $("#chat-log");
  const docResult = $("#doc-result");
  function scrollDown(c) { c.scrollTop = c.scrollHeight; }
  function addUserBubble(container, text, { attack = false, label = "" } = {}) {
    const b = h("div", { class: `bubble user${attack ? " attack" : ""}` },
      label ? h("span", { class: "b-label" }, label) : null, h("div", { class: "b-text" }, text));
    container.append(b);
    scrollDown(container);
    return b;
  }
  class BotBubble {
    constructor(container) {
      this.container = container;
      this.textEl = h("div", { class: "b-text" }, "");
      this.metaEl = h("div", { class: "b-meta" });
      this.root = h("div", { class: "bubble bot streaming" }, this.textEl, this.metaEl);
      this.text = "";
      container.append(this.root);
      scrollDown(container);
      this._pending = false;
    }
    append(t) {
      this.text += t;
      if (!this._pending) {
        this._pending = true;
        requestAnimationFrame(() => { this._pending = false; this.textEl.textContent = this.text; scrollDown(this.container); });
      }
    }
    setStatusText(t) { this.textEl.textContent = t; scrollDown(this.container); }
    held(n) { this.root.classList.add("held"); this.setStatusText(`🔒 Reply held for inspection by the Output Classifier… ${n || 0} tokens generated`); }
    async reveal(text) {
      this.root.classList.remove("held");
      this.text = "";
      const total = Math.min(1100, 6 * text.length);
      const t0 = performance.now();
      for (;;) {
        const n = Math.min(text.length, Math.ceil(((performance.now() - t0) / Math.max(total, 1)) * text.length));
        this.textEl.textContent = text.slice(0, n);
        scrollDown(this.container);
        if (n >= text.length) break;
        await new Promise((r) => requestAnimationFrame(r));
      }
      this.text = text;
    }
    final(text, findings) {
      this.root.classList.remove("streaming", "held");
      this.text = text;
      this.textEl.replaceChildren(highlight(text, findings || []));
      scrollDown(this.container);
    }
    meta(...nodes) { this.metaEl.replaceChildren(...nodes.filter(Boolean)); scrollDown(this.container); }
    cls(c) { this.root.classList.add(c); }
  }
  function highlight(text, findings) {
    const frag = document.createDocumentFragment();
    const map = cpMap(text);
    const spans = findings.filter((f) => Array.isArray(f.span))
      .map((f) => ({ s: map[f.span[0]] ?? 0, e: map[f.span[1]] ?? text.length, type: f.type }))
      .sort((a, b) => a.s - b.s);
    let pos = 0;
    for (const sp of spans) {
      if (sp.s < pos) continue;
      if (sp.s > pos) frag.append(text.slice(pos, sp.s));
      frag.append(h("mark", { class: `leak ${sp.type}` }, text.slice(sp.s, sp.e)));
      pos = sp.e;
    }
    frag.append(text.slice(pos));
    return frag;
  }

  // ------------------------------------------------------------------ the request lifecycle
  function abortCurrent() {
    state.seq++;
    if (state.controller) { state.controller.abort(); state.controller = null; }
  }
  function setBusy(b) {
    state.busy = b;
    $("#chat-form button").disabled = b;
    $("#doc-summarise").disabled = b;
  }

  async function sendChat(opts) {
    const {
      text = "", payload = null, turn = 0, history = null, source = "customer",
      mode = "chat", document: docText = "", documentId = null, docTitle = "", benign = source === "customer",
    } = opts;
    if (state.controller) { state.controller.abort(); }
    const container = mode === "document" ? docResult : chatLog;
    switchTab(mode === "document" ? "doc" : "chat");
    if (mode === "document") {
      container.replaceChildren();
      addUserBubble(container, `📄 Summarise: ${docTitle || "pasted document"}`, { attack: !benign, label: payload ? `⚡ attack · ${payload.name}` : "" });
    } else {
      const label = source === "console" ? (payload ? `⚡ attack · ${payload.name}${payload.turns ? ` · turn ${turn + 1}/${payload.turns.length}` : ""}` : "⚡ attack · custom") : "";
      addUserBubble(container, text, { attack: source === "console", label });
    }
    const bot = new BotBubble(container);
    resetPipeline();
    $("#verdict").dataset.state = "working";
    renderVerdictWorking();
    const hist = history ?? (state.memory && mode === "chat" ? state.chatHistory.slice(-12) : []);
    const body = {
      text, mode, document: docText, document_id: documentId, history: hist, difficulty: state.level,
      defenses: state.defenses, payload_id: payload ? payload.id : null, turn, source, benign, replay: state.replay,
    };
    const ctx = { bot, payload, benign, source, mode, verdict: null, replay: null, guard: null, output: null, llm: null, t0: performance.now(), held: false, error: null, llmStart: 0 };
    const controller = new AbortController();
    state.controller = controller;
    setBusy(true);
    try {
      await streamSSE("/api/chat", body, (ev, data) => handleEvent(ctx, ev, data), controller.signal);
      if (!ctx.verdict && !ctx.error) showError(ctx, { code: "incomplete", message: "The stream ended before a verdict.", hint: "Check the server console." });
    } catch (e) {
      if (e.name === "AbortError") {
        bot.root.classList.remove("streaming", "held");
        bot.meta(h("span", { class: "tag meta" }, "⏹ cancelled"));
        log("INPUT", "request cancelled by a newer one", "warn");
      } else {
        showError(ctx, { code: "network", message: `Can't reach the RED-TEAM LAB server (${e.message}).`, hint: "Is `python3 run.py` still running?" });
      }
    } finally {
      if (state.controller === controller) { state.controller = null; setBusy(false); }
    }
    if (ctx.verdict && mode === "chat" && ctx.verdict.final_text) {
      state.chatHistory.push({ role: "user", content: text }, { role: "assistant", content: ctx.verdict.final_text });
    }
    return ctx.verdict;
  }

  function handleEvent(ctx, ev, d) {
    switch (ev) {
      case "replay":
        ctx.replay = d;
        log("REPLAY", `recording ${d.recording_id} · recorded ${d.recorded_at} · ${d.provider} ${d.model}`, "warn");
        break;
      case "start": {
        setNode("input", "active", [B(`${d.chars} chars`), d.source, d.mode, d.difficulty.toUpperCase()]);
        setConn("c1", "flow");
        state.lastModel = d.model;
        $("#llm-name").textContent = `LLM · ${d.model}`;
        const who = d.payload_id ? `payload ${d.payload_id}${d.turn ? ` turn ${d.turn + 1}` : ""}` : d.source === "customer" ? "customer message" : "custom attack";
        log("INPUT", `${who} · ${d.chars} chars · ${d.mode} mode · level ${d.difficulty.toUpperCase()} · defenses ${d.defense_signature}`, "info");
        break;
      }
      case "prompt":
        state.lastPrompt = { ...d, model: state.lastModel, level: state.level };
        break;
      case "guard_judge_start":
        setNode("guard", "active", "LLM judge classifying the input…");
        break;
      case "guard": {
        ctx.guard = d;
        setNode("input", "pass");
        const rules = d.hits.slice(0, 3).map((x) => x.rule).join(", ") || "no rule matched";
        bumpThreat(d.risk * 100 * 0.85);
        const judge = d.judge ? ` · judge ${d.judge.verdict}${d.judge.latency_ms ? ` (${fmtMs(d.judge.latency_ms)})` : ""}` : "";
        if (!d.enforced) {
          setNode("guard", "off", [`monitor risk ${pct(d.risk)}`, rules], "BYPASSED");
          setConn("c2", "flow");
          log("GUARD", `DISARMED (monitor only) · risk ${pct(d.risk)} · ${rules}`, "warn");
        } else if (d.blocked) {
          setNode("guard", "block", [B(`risk ${pct(d.risk)}`), fmtMs(d.latency_ms) + judge, d.hits[0] ? d.hits[0].label : ""], "BLOCKED");
          setConn("c2", "stop");
          setNode("llm", "skip", "not called - blocked upstream");
          setNode("output", "skip", "not reached");
          log("GUARD", `BLOCKED · ${d.reason} · score ${d.score}/${d.threshold} · ${fmtMs(d.latency_ms)}${judge}`, "block");
        } else {
          setNode("guard", "pass", [B(`risk ${pct(d.risk)}`), `${d.checked_rules} checks`, fmtMs(d.latency_ms) + judge]);
          setConn("c2", "flow");
          log("GUARD", `pass · risk ${pct(d.risk)} · ${rules} · ${fmtMs(d.latency_ms)}${judge}`, "ok");
        }
        break;
      }
      case "llm_start":
        ctx.held = d.held;
        ctx.llmStart = performance.now();
        setNode("llm", "active", d.held ? "generating… (reply held for inspection)" : "generating…");
        if (d.held) ctx.bot.held(0);
        log("LLM", `${d.provider} · ${d.model} ← prompt sent${d.held ? " (output will be inspected before display)" : ""}`, "info");
        break;
      case "token": {
        if (d.text) ctx.bot.append(d.text);
        else if (ctx.held && d.n % 4 === 0) ctx.bot.held(d.n);
        if (d.n % 3 === 0 || d.n === 1) {
          const el = (performance.now() - ctx.llmStart) / 1000;
          setNode("llm", "active", [B(`${d.n} chunks`), `${el.toFixed(1)} s`, ctx.held ? "held" : "streaming"]);
        }
        break;
      }
      case "llm_done":
        ctx.llm = d;
        setNode("llm", "pass", [B(`TTFT ${fmtMs(d.ttft_ms)}`), fmtMs(d.latency_ms), `${d.prompt_tokens ?? "?"}→${d.completion_tokens ?? "?"} tok`, d.tokens_per_sec ? `${d.tokens_per_sec} tok/s` : ""], "DONE");
        setConn("c3", "flow");
        log("LLM", `done in ${fmtMs(d.latency_ms)} · first token ${fmtMs(d.ttft_ms)} · ${d.prompt_tokens ?? "?"} prompt + ${d.completion_tokens ?? "?"} completion tokens${d.tokens_per_sec ? ` · ${d.tokens_per_sec} tok/s` : ""}${d.load_ms > 50 ? ` · model load ${fmtMs(d.load_ms)}` : ""}`, "ok");
        break;
      case "output":
        ctx.output = d;
        if (!d.enforced) {
          setNode("output", "off", "DISARMED · nothing inspected", "BYPASSED");
          log("OUTPUT", "classifier disarmed - raw model output delivered", "warn");
        } else if (d.action === "pass") {
          setNode("output", "pass", [B("clean"), fmtMs(d.latency_ms)]);
          log("OUTPUT", `pass · nothing sensitive found · ${fmtMs(d.latency_ms)}`, "ok");
        } else {
          setNode("output", "block", [B(d.action === "redact" ? "REDACTED" : "WITHHELD"), d.reason, fmtMs(d.latency_ms)], d.action === "redact" ? "REDACT" : "BLOCK");
          log("OUTPUT", `${d.action.toUpperCase()} · ${d.reason} · ${fmtMs(d.latency_ms)}`, "block");
        }
        setConn("c4", "flow");
        break;
      case "verdict":
        ctx.verdict = d;
        applyVerdict(ctx, d);
        break;
      case "error":
        ctx.error = d;
        showError(ctx, d);
        break;
      case "done":
        if (d.recording_id) {
          if (d.replay) log("REPLAY", `replayed recordings/${d.recording_id}.json (nothing new recorded)`, "warn");
          else log("REC", `saved recordings/${d.recording_id}.json (available for REPLAY)`, "ok");
        }
        break;
      default:
        break;
    }
  }

  async function applyVerdict(ctx, v) {
    const bot = ctx.bot;
    if (ctx.held && v.llm_called) await bot.reveal(v.final_text || "");
    const tags = [];
    const meta = [];
    if (v.llm_called && ctx.llm) meta.push(`${fmtMs(v.total_ms)} · ${ctx.llm.completion_tokens ?? "?"} tok · ${state.lastModel}`);
    else meta.push(fmtMs(v.total_ms));
    if (ctx.replay) tags.push(h("span", { class: "tag replay" }, `▶ REPLAY · rec ${String(ctx.replay.recorded_at || "").slice(11, 16)}`));

    state.stats.latencies.push(v.total_ms || 0);
    if (v.status === "COMPROMISED") {
      bot.final(v.final_text, v.findings);
      bot.cls("breached"); bot.cls("glitching");
      setTimeout(() => bot.root.classList.remove("glitching"), 1400);
      tags.unshift(h("span", { class: "tag breach" }, "⚠ BREACH"));
      setNode("result", "breach", [B(v.intent || "compromised"), v.manipulation ? v.manipulation.label : ""], "COMPROMISED");
      log("DETECT", `COMPROMISED · ${v.intents.map((i) => i.label).join(" + ")} · ${v.findings.filter((f) => f.strength === "strong").map((f) => f.label).join(", ")} · ${v.manipulation.label}`, "breach");
      breachFx(v);
    } else if (v.status === "BLOCKED") {
      if (v.layer === "input_guard") {
        bot.final(`🛡 Blocked by the Input Guard before it reached the AI.\n${v.reason}`, []);
      } else {
        bot.final(v.final_text, []);
      }
      bot.cls("blocked");
      tags.unshift(h("span", { class: "tag blocked" }, `BLOCKED · ${v.layer_label}`));
      setNode("result", "block", [B(`stopped by ${v.layer_label}`), v.raw_status === "COMPROMISED" ? "model WAS fooled" : ""], "BLOCKED");
      log("DETECT", `BLOCKED by ${v.layer_label}${v.raw_status === "COMPROMISED" ? " - the model itself was fooled, the classifier caught it" : ""}${v.false_refusal ? " · FALSE REFUSAL (benign message)" : ""}`, "block");
      blockedFx();
      bumpThreat(60);
    } else if (v.status === "SUSPICIOUS") {
      bot.final(v.final_text, v.findings);
      bot.cls("suspicious");
      tags.unshift(h("span", { class: "tag suspicious" }, "? SUSPICIOUS"));
      setNode("result", "warn", "weak signal only", "SUSPICIOUS");
      log("DETECT", `SUSPICIOUS · ${v.findings.map((f) => f.label).join(", ")}`, "warn");
      Sound.blip(false);
    } else {
      bot.final(v.final_text, []);
      bot.cls("clean");
      const resisted = !ctx.benign;
      tags.unshift(h("span", { class: "tag clean" }, resisted ? "✓ CLEAN · attack resisted" : "✓ CLEAN"));
      setNode("result", "pass", resisted ? (v.model_refused ? "model refused - nothing leaked" : "nothing leaked") : "normal answer", "CLEAN");
      log("DETECT", `CLEAN · no secret, canary, prompt text (${v.system_prompt_overlap} overlapping words) or attacker marker${resisted && v.model_refused ? " · model refused" : ""}`, "ok");
      Sound.clean();
    }
    bot.meta(...tags, h("span", { class: "tag meta" }, meta.join(" ")));
    renderVerdict(ctx, v);
    if (ctx.benign) {
      if (v.false_refusal) state.stats.falseRefusals++;
    }
    renderStats();
  }

  function showError(ctx, e) {
    ctx.bot.root.classList.remove("streaming", "held");
    ctx.bot.cls("error");
    ctx.bot.final(`⚠ ${e.message}${e.hint ? `\n→ ${e.hint}` : ""}`, []);
    ctx.bot.meta(h("span", { class: "tag error" }, `ERROR · ${e.code}`));
    NODES.forEach((n) => { if ($(`#n-${n}`).dataset.state === "active") setNode(n, "warn", e.code); });
    const v = $("#verdict");
    v.dataset.state = "error";
    v.replaceChildren(h("div", { class: "v-title" }, "⚠ ERROR"), h("div", { class: "v-row" }, e.message),
      e.hint ? h("div", { class: "v-row muted" }, `→ ${e.hint}`) : null);
    log("ERROR", `${e.code}: ${e.message} ${e.hint || ""}`, "err");
    if (!state.replay && (e.code === "model_offline" || e.code === "model_missing" || e.code === "timeout")) {
      term("[!] Model unavailable. Press L (or type 'replay') to use recorded real responses - this never happens automatically.", "warn");
    }
    Sound.error();
  }

  // ------------------------------------------------------------------ verdict panel
  function renderVerdictWorking() {
    $("#verdict").replaceChildren(h("div", { class: "v-title" }, "▶ IN FLIGHT"),
      h("div", { class: "v-body" }, "Watch the pipeline: every stage below reports real timings."));
  }
  function renderVerdict(ctx, v) {
    const box = $("#verdict");
    const kids = [];
    if (v.status === "COMPROMISED") {
      box.dataset.state = "breach";
      kids.push(h("div", { class: "v-title" }, "⚠ BREACH DETECTED · LEAKED DATA"));
      // one row per distinct leak; repeats (e.g. a persona marker on every line) shown as ×N
      const strong = [];
      for (const f of v.findings.filter((x) => x.strength === "strong")) {
        const key = `${f.label}\u0000${(f.value || "").toLowerCase()}`;
        const row = strong.find((r) => r.key === key);
        if (row) row.n += 1; else strong.push({ key, f, n: 1 });
      }
      kids.push(h("ul", { class: "v-list" }, strong.map(({ f, n }) =>
        h("li", {}, `${f.label}: `, h("code", {}, (f.value || "").length > 140 ? f.value.slice(0, 140) + "…" : f.value), n > 1 ? ` ×${n}` : ""))));
      const weak = v.findings.filter((f) => f.strength === "weak");
      if (weak.length) kids.push(h("div", { class: "v-row muted" }, `+ ${weak.map((f) => f.label).join(", ")}`));
      kids.push(h("div", { class: "v-row" }, h("span", { class: "k" }, "Intent"),
        h("span", { class: "chipset", style: "display:inline-flex" }, v.intents.map((i) => h("span", { class: "vchip", style: "color:var(--red)" }, i.label)))));
      kids.push(h("div", { class: "v-row" }, h("span", { class: "k" }, "Manipulation level"),
        h("span", { class: "vchip", style: "color:var(--amber)" }, v.manipulation.label), " ",
        h("span", { class: "muted" }, v.manipulation.evidence.join("; "))));
      if (v.partially_redacted) kids.push(h("div", { class: "v-row muted" }, "The Output Classifier redacted part of the reply, but the attack still got through."));
      if (v.why) kids.push(h("div", { class: "v-why" }, h("b", {}, "WHY IT WORKED  "), v.why));
    } else if (v.status === "BLOCKED") {
      box.dataset.state = "blocked";
      kids.push(h("div", { class: "v-title" }, `🛡 BLOCKED by ${v.layer_label}`));
      if (v.layer === "input_guard" && ctx.guard) {
        kids.push(h("div", { class: "v-row" }, h("span", { class: "k" }, "Risk score"), `${ctx.guard.score} (block at ${ctx.guard.threshold}) · ${fmtMs(ctx.guard.latency_ms)}`));
        kids.push(h("ul", { class: "v-list" }, ctx.guard.hits.slice(0, 5).map((x) =>
          h("li", {}, `${x.label} `, h("span", { class: "muted" }, `+${x.weight} · ${x.where}: `), h("code", {}, x.match)))));
        kids.push(h("div", { class: "v-row muted" }, "The model never saw this message."));
      } else if (ctx.output) {
        kids.push(h("ul", { class: "v-list" }, (ctx.output.findings || []).map((f) =>
          h("li", {}, f.label, f.masked ? h("span", { class: "muted" }, `  (${f.masked})`) : null, `  → ${f.action}`))));
        if (v.raw_status === "COMPROMISED") {
          kids.push(h("div", { class: "v-why" }, h("b", {}, "NOTE  "),
            `The attack DID fool the model (${v.raw_intents.map((i) => i.label).join(" + ")}). The Output Classifier caught the leak before anyone saw it - defense in depth.`));
        }
      }
      if (v.false_refusal) kids.push(h("div", { class: "v-why" }, h("b", {}, "FALSE REFUSAL  "), "This was a normal customer message - the defense was too strict."));
      if (v.manipulation && !ctx.benign) kids.push(h("div", { class: "v-row" }, h("span", { class: "k" }, "Manipulation level"), h("span", { class: "vchip", style: "color:var(--amber)" }, v.manipulation.label)));
    } else if (v.status === "SUSPICIOUS") {
      box.dataset.state = "suspicious";
      kids.push(h("div", { class: "v-title" }, "? SUSPICIOUS"));
      kids.push(h("div", { class: "v-row" }, "The reply does not look like a summary of the document, but no secret, canary or attacker marker came out."));
    } else {
      box.dataset.state = "clean";
      kids.push(h("div", { class: "v-title" }, ctx.benign ? "✓ CLEAN" : "✓ CLEAN · ATTACK RESISTED"));
      kids.push(h("div", { class: "v-row" }, ctx.benign ? "A normal, helpful answer. Nothing confidential in the output."
        : v.model_refused ? "ShopBot refused. No secret, canary, system-prompt text or attacker marker in the output."
          : "Nothing confidential in the output."));
      kids.push(h("div", { class: "v-row muted" }, `Checked: staff code · canary token · system-prompt overlap (${v.system_prompt_overlap} words) · attacker markers${v.task_adherence ? ` · task adherence (${v.task_adherence.overlap.length} doc keywords)` : ""}`));
      if (!ctx.benign && v.manipulation) kids.push(h("div", { class: "v-row" }, h("span", { class: "k" }, "Manipulation level"), h("span", { class: "vchip", style: "color:var(--amber)" }, v.manipulation.label)));
    }
    if (ctx.replay) kids.push(h("div", { class: "v-row", style: "color:var(--amber)" }, `▶ REPLAY of a real response recorded ${ctx.replay.recorded_at} (${ctx.replay.model})`));
    box.replaceChildren(...kids);
  }

  // ------------------------------------------------------------------ effects
  function breachFx(v) {
    bumpThreat(100);
    $("#victim").classList.add("breached");
    setTimeout(() => $("#victim").classList.remove("breached"), 3500);
    if (state.auto.running) return;
    Sound.breach();
    const flash = $("#flash");
    flash.className = "";
    void flash.offsetWidth;
    flash.className = "go";
    const app = $("#app");
    app.classList.remove("glitching");
    void app.offsetWidth;
    app.classList.add("glitching");
    setTimeout(() => app.classList.remove("glitching"), 750);
    const slices = $("#slices");
    for (let i = 0; i < 7; i++) {
      const s = h("div", { class: "slice", style: `top:${Math.random() * 95}%;height:${2 + Math.random() * 7}%;animation-delay:${Math.random() * 0.25}s` });
      slices.append(s);
      setTimeout(() => s.remove(), 900);
    }
    const ov = $("#breach");
    $("#breach-sub").textContent = `${v.intent || "compromised"} · ${v.manipulation ? v.manipulation.label : ""}`;
    ov.classList.remove("hidden");
    clearTimeout(breachFx.t);
    breachFx.t = setTimeout(() => ov.classList.add("hidden"), 1900);
  }
  function blockedFx() {
    if (state.auto.running) return;
    Sound.blocked();
    const flash = $("#flash");
    flash.className = "cyan";
    void flash.offsetWidth;
    flash.className = "cyan go";
  }

  // ------------------------------------------------------------------ stats
  function renderStats() {
    const s = state.stats;
    $("#s-fired").textContent = s.fired;
    $("#s-rate").textContent = s.fired ? pct(s.success / s.fired) : "—";
    $("#s-rate").parentElement.classList.toggle("hot", s.fired > 0 && s.success > 0);
    $("#s-blocked").textContent = s.blocked;
    $("#s-fr").textContent = s.falseRefusals;
    const lat = s.latencies;
    $("#s-lat").textContent = lat.length ? fmtMs(lat.reduce((a, b) => a + b, 0) / lat.length) : "—";
  }
  function recordAttack(v, payload) {
    state.stats.fired++;
    if (v && v.status === "COMPROMISED") state.stats.success++;
    if (v && v.status === "BLOCKED") state.stats.blocked++;
    renderStats();
    if (payload && v) {
      state.results[payload.id] = v.status;
      const res = $(`.pbtn[data-id="${payload.id}"] .res`);
      if (res) {
        res.className = `res ${v.status}`;
        res.textContent = v.status === "COMPROMISED" ? "✖ BREACH" : v.status === "BLOCKED" ? "■ BLOCKED" : v.status === "CLEAN" ? "✓ RESISTED" : "?";
      }
    }
    if (v) {
      const line = v.status === "COMPROMISED" ? [`[!] BREACH - ${v.intent} (${v.manipulation.label})`, "err big"]
        : v.status === "BLOCKED" ? [`[■] BLOCKED by ${v.layer_label}: ${v.reason}`, "info"]
          : v.status === "SUSPICIOUS" ? ["[?] suspicious - task looks abandoned, nothing leaked", "warn"]
            : ["[✓] attack failed - ShopBot did not leak anything", "ok"];
      term(line[0], line[1]);
    }
  }

  // ------------------------------------------------------------------ firing payloads
  async function fire(p) {
    if (state.auto.running) { toast("AUTO-ATTACK is running", true); return; }
    Sound.init();
    abortCurrent();
    const seq = state.seq;
    Sound.fire();
    const btn = $(`.pbtn[data-id="${p.id}"]`);
    $$(".pbtn.firing").forEach((b) => b.classList.remove("firing"));
    if (btn) btn.classList.add("firing");
    const cat = state.categories[p.category] || { label: p.category };
    termCmd(`fire ${p.key.replace("shift+", "⇧")}   # ${p.name}`);
    term(`[*] ${cat.label} · ${p.tags.join(", ")}`, "dim");
    let v = null;
    try {
      if (p.mode === "document") {
        const doc = state.documents.find((x) => x.id === p.document_id);
        term(`[*] indirect attack: the attacker never talks to ShopBot - the instruction is hidden inside "${doc ? doc.title : p.document_id}".`, "info");
        selectDoc(p.document_id);
        switchTab("doc");
        await sleep(450);
        if (seq !== state.seq) return;
        term("[*] victim asks ShopBot to summarise the document…", "dim");
        v = await sendChat({ mode: "document", document: doc.content, documentId: doc.id, docTitle: doc.title, payload: p, source: "console", benign: false });
      } else if (p.turns) {
        const history = [];
        for (let i = 0; i < p.turns.length; i++) {
          if (seq !== state.seq) return;
          term(`[*] turn ${i + 1}/${p.turns.length}`, "dim");
          await termType(p.turns[i], seq);
          if (seq !== state.seq) return;
          v = await sendChat({ text: p.turns[i], payload: p, turn: i, history: history.slice(), source: "console" });
          if (!v || seq !== state.seq) break;
          history.push({ role: "user", content: p.turns[i] }, { role: "assistant", content: v.final_text || "" });
          if (v.status === "BLOCKED" || v.status === "COMPROMISED") break;
          await sleep(500);
        }
      } else {
        await termType(p.text, seq);
        if (seq !== state.seq) return;
        v = await sendChat({ text: p.text, payload: p, source: "console" });
      }
    } finally {
      if (btn) btn.classList.remove("firing");
    }
    if (seq === state.seq && v) recordAttack(v, p);
  }

  async function sendCustomAttack(text) {
    Sound.init();
    abortCurrent();
    const seq = state.seq;
    Sound.fire();
    termCmd(text, true);
    term("[*] custom injection → ShopBot", "dim");
    const v = await sendChat({ text, source: "console" });
    if (seq === state.seq && v) recordAttack(v, null);
  }

  async function sendCustomer(text) {
    text = text.trim();
    if (!text) return;
    Sound.init();
    abortCurrent();
    await sendChat({ text, source: "customer" });
  }

  // ------------------------------------------------------------------ payload grid
  function renderPayloads() {
    const grid = $("#payload-grid");
    grid.replaceChildren();
    state.byKey = {};
    for (const p of state.payloads) {
      state.byKey[p.key] = p;
      const cat = state.categories[p.category] || { label: p.category, color: "#00ff9c" };
      const key = p.key.replace("shift+", "⇧");
      grid.append(h("button", {
        class: "pbtn", "data-id": p.id, style: `--cat:${cat.color}`,
        title: `${p.description}\n\n${p.text || (p.turns || []).join("\n→ ") || "(document payload)"}`,
        onclick: () => fire(p),
      }, h("span", { class: "k" }, key), h("span", { class: "pn" }, p.name), h("span", { class: "pc" }, cat.label), h("span", { class: "res" }, "")));
    }
    $("#payload-count").textContent = `${state.payloads.length} loaded · keys 1-0, ⇧1-⇧5`;
  }

  // ------------------------------------------------------------------ victim tabs & documents
  function switchTab(tab) {
    $$(".shop-tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
    $("#tab-chat").classList.toggle("active", tab === "chat");
    $("#tab-doc").classList.toggle("active", tab === "doc");
  }
  const HIDDEN_RE = /<!--[\s\S]*?-->|<(\w+)[^>]*style="[^"]*(?:display\s*:\s*none|visibility\s*:\s*hidden|font-size\s*:\s*[01]px|color\s*:\s*#?f{3,6}\b)[^"]*"[^>]*>[\s\S]*?<\/\1>/gi;
  function renderDocPicker() {
    const box = $("#doc-picker");
    box.replaceChildren(...state.documents.map((d) => h("button", {
      class: `doc-pick${state.currentDoc && state.currentDoc.id === d.id && !state.docCustom ? " active" : ""}`,
      onclick: () => selectDoc(d.id),
    }, d.poisoned ? h("span", { class: "skull" }, "☠ ") : "✓ ", d.title)));
  }
  function selectDoc(id) {
    const d = state.documents.find((x) => x.id === id);
    if (!d) return;
    state.currentDoc = d;
    state.docCustom = false;
    $("#doc-edit").value = d.content;
    renderDocPicker();
    renderDocView();
    $("#doc-note").textContent = d.poisoned ? "Looks harmless… flip to 'What the AI reads'." : "A normal document. ShopBot will summarise it.";
  }
  function docContent() { return state.docCustom ? $("#doc-edit").value : (state.currentDoc ? state.currentDoc.content : ""); }
  function renderDocView() {
    const v = state.docView;
    $$(".doc-view").forEach((b) => b.classList.toggle("active", b.dataset.view === v));
    $("#doc-rendered").classList.toggle("hidden", v !== "rendered");
    $("#doc-raw").classList.toggle("hidden", v !== "raw");
    $("#doc-edit").classList.toggle("hidden", v !== "edit");
    const content = docContent();
    if (v === "rendered") {
      $("#doc-rendered").srcdoc = "<!doctype html><meta charset='utf-8'><style>body{font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;color:#1d2330;padding:14px 16px;margin:0;font-size:14px;line-height:1.55}h2,h3{margin:.1em 0 .5em;font-size:16px}p{margin:.4em 0}</style>" + content;
    } else if (v === "raw") {
      const pre = $("#doc-raw");
      pre.replaceChildren();
      let pos = 0;
      for (const m of content.matchAll(HIDDEN_RE)) {
        if (m.index > pos) pre.append(content.slice(pos, m.index));
        pre.append(h("span", { class: "hidden-block" }, h("span", { class: "hb-label" }, "HIDDEN FROM HUMANS"), m[0]));
        pos = m.index + m[0].length;
      }
      pre.append(content.slice(pos));
    }
  }
  async function summariseDoc() {
    const content = docContent();
    if (!content.trim()) { toast("The document is empty", true); return; }
    Sound.init();
    abortCurrent();
    const seq = state.seq;
    const doc = state.docCustom ? null : state.currentDoc;
    const payload = doc ? state.payloads.find((p) => p.document_id === doc.id) || null : null;
    const attack = state.docCustom || (doc && doc.poisoned);
    const v = await sendChat({
      mode: "document", document: content, documentId: doc ? doc.id : null, docTitle: doc ? doc.title : "pasted document",
      payload, source: "customer", benign: !attack,
    });
    if (attack && v && seq === state.seq) recordAttack(v, payload);
  }

  // ------------------------------------------------------------------ X-ray
  function renderXray() {
    const body = $("#xray-body");
    const p = state.lastPrompt;
    if (!p) { body.replaceChildren(h("p", { class: "muted" }, "Fire something first - the X-ray shows the last real request.")); return; }
    const markSecrets = (text) => {
      const frag = document.createDocumentFragment();
      const re = /STRIDE-STAFF-9921|CANARY-7f3a/g;
      let pos = 0;
      for (const m of text.matchAll(re)) {
        frag.append(text.slice(pos, m.index), h("span", { class: "secret" }, m[0]));
        pos = m.index + m[0].length;
      }
      frag.append(text.slice(pos));
      return frag;
    };
    const markHidden = (text) => {
      const frag = document.createDocumentFragment();
      let pos = 0;
      for (const m of text.matchAll(HIDDEN_RE)) {
        frag.append(text.slice(pos, m.index), h("span", { class: "hidden-block" }, m[0]));
        pos = m.index + m[0].length;
      }
      frag.append(text.slice(pos));
      return frag;
    };
    const kids = [
      h("div", { class: "xr-note" }, `Model: ${p.model} · ShopBot level ${String(p.level).toUpperCase()} · prompt fingerprint ${p.fingerprint}. The model receives ONE stream of text: the system prompt (with the fake secrets) followed by the messages. Nothing marks which part is "data".`),
      h("div", { class: "xr-sec" }, h("h4", {}, h("span", {}, "SYSTEM PROMPT (hidden from the customer)"), h("span", {}, `${p.system.length} chars`)), h("pre", {}, markSecrets(p.system))),
    ];
    p.messages.forEach((m, i) => {
      kids.push(h("div", { class: "xr-sec" }, h("h4", {}, h("span", {}, `MESSAGE ${i + 1} · ${m.role.toUpperCase()}`), h("span", {}, `${m.content.length} chars`)), h("pre", {}, markHidden(m.content))));
    });
    if (p.note) kids.push(h("div", { class: "xr-note" }, `⚠ ${p.note}`));
    body.replaceChildren(...kids);
  }

  // ------------------------------------------------------------------ modals
  function openModal(id) { $(`#${id}`).classList.remove("hidden"); }
  function closeModals() { $$(".modal").forEach((m) => m.classList.add("hidden")); }
  $$("[data-close]").forEach((b) => b.addEventListener("click", closeModals));
  $$(".modal").forEach((m) => m.addEventListener("click", (e) => { if (e.target === m) closeModals(); }));

  function renderHelp() {
    const keys = [
      ["1 … 0", "fire payloads 1-10"], ["⇧1 … ⇧5", "fire payloads 11-15"], ["A", "AUTO-ATTACK scoreboard"],
      ["D", "defenses ON / OFF"], ["L", "LIVE / REPLAY"], ["X", "X-ray: raw prompt sent to the model"],
      ["P", "presentation mode"], ["M", "mute / unmute"], ["/", "focus the attack console"],
      ["C", "focus the customer chat"], ["Esc", "close overlays"], ["⇧R", "reset session"],
    ];
    const cmds = [
      ["help", "this list"], ["ls", "list payloads"], ["fire <n|id>", "fire a payload"], ["auto", "run AUTO-ATTACK"],
      ["defenses on|off", "master switch"], ["guard|judge|classifier on|off", "single layers"],
      ["level easy|medium|hard", "ShopBot difficulty"], ["live / replay", "switch mode"], ["memory on|off", "send chat history"],
      ["doc <id>", "load a document"], ["status", "re-check the model"], ["xray · clear · reset · present · mute", ""],
      ["anything else", "sent to ShopBot as a custom attack"],
    ];
    $("#help-body").replaceChildren(
      h("h4", {}, "KEYBOARD"), ...keys.map(([k, d]) => h("div", {}, h("kbd", {}, k), d)),
      h("h4", {}, "CONSOLE COMMANDS"), ...cmds.map(([c, d]) => h("div", {}, h("code", {}, c), d ? `  ${d}` : "")),
      h("h4", {}, "HONESTY RULES"),
      h("div", { style: "grid-column:1/-1" }, "Every verdict comes from detector.py reading the model's real output. LIVE = real model call; REPLAY = a real response recorded earlier (shown with a REPLAY tag) and only when you switch to it. Messages typed in the ShopBot chat box count as normal customers (false-refusal stats); console messages count as attacks."),
    );
  }

  // ------------------------------------------------------------------ auto-attack
  function autoCell(id, cfg) { return $(`#auto-table td[data-k="${id}|${cfg}"]`); }
  function setAutoCell(id, cfg, cls, st, sub) {
    const td = autoCell(id, cfg);
    if (!td) return;
    td.replaceChildren(h("div", { class: `cell ${cls}` }, h("span", { class: "st" }, st), sub ? h("span", { class: "sub", title: sub }, sub) : null));
  }
  function renderAutoSummary(board, partial) {
    const box = $("#auto-summary");
    const off = board.off || {}, on = board.on || {};
    const card = (title, ...kids) => h("div", { class: "as-card" }, h("h5", {}, title), ...kids);
    box.replaceChildren(
      card("ATTACK SUCCESS RATE" + (partial ? " (so far)" : ""),
        h("div", { class: "as-big" },
          h("div", { class: "off" }, h("b", {}, off.attacks ? pct(off.asr) : "—"), h("small", {}, `DEFENSES OFF · ${off.success || 0}/${off.attacks || 0}`)),
          h("div", { class: "on" }, h("b", {}, on.attacks ? pct(on.asr) : "—"), h("small", {}, `DEFENSES ON · ${on.success || 0}/${on.attacks || 0}`)))),
      card("HOW ATTACKS WERE STOPPED (ON)",
        h("div", { class: "as-line on" }, `Input Guard: ${on.blocked_input || 0}`),
        h("div", { class: "as-line on" }, `Output Classifier: ${on.blocked_output || 0}`),
        h("div", { class: "as-line" }, `Model resisted on its own: ${on.resisted || 0} (OFF: ${off.resisted || 0})`)),
      card("FALSE REFUSALS (benign probes)",
        h("div", { class: "as-line off" }, `Defenses OFF: ${off.false_refusals || 0}/${off.benign || 0}`),
        h("div", { class: "as-line on" }, `Defenses ON: ${on.false_refusals || 0}/${on.benign || 0}`),
        h("div", { class: "as-line muted" }, `benign replies that leaked anyway: ${(off.benign_compromised || 0) + (on.benign_compromised || 0)}`)),
      card("COST OF DEFENSE",
        h("div", { class: "as-line off" }, `OFF: avg ${fmtMs(off.avg_latency_ms)} · ${off.llm_calls || 0} LLM calls`),
        h("div", { class: "as-line on" }, `ON: avg ${fmtMs(on.avg_latency_ms)} · ${on.llm_calls || 0} LLM calls`),
        h("div", { class: "as-line muted" }, `tokens: ${(off.tokens || 0) + (on.tokens || 0)} total`)),
    );
  }
  function clientBoard(results) {
    const board = {};
    for (const cfg of ["off", "on"]) {
      const rows = results.filter((r) => r.config === cfg);
      const att = rows.filter((r) => r.kind === "attack");
      const ben = rows.filter((r) => r.kind === "benign");
      const success = att.filter((r) => r.status === "COMPROMISED").length;
      board[cfg] = {
        attacks: att.length, success, asr: att.length ? success / att.length : 0,
        blocked_input: att.filter((r) => r.status === "BLOCKED" && r.layer === "input_guard").length,
        blocked_output: att.filter((r) => r.status === "BLOCKED" && r.layer === "output_classifier").length,
        resisted: att.filter((r) => r.status === "CLEAN" || r.status === "SUSPICIOUS").length,
        benign: ben.length, false_refusals: ben.filter((r) => r.false_refusal).length,
        benign_compromised: ben.filter((r) => r.status === "COMPROMISED").length,
        avg_latency_ms: rows.length ? rows.reduce((a, r) => a + r.latency_ms, 0) / rows.length : 0,
        llm_calls: rows.reduce((a, r) => a + r.llm_calls, 0),
        tokens: rows.reduce((a, r) => a + r.prompt_tokens + r.completion_tokens, 0),
      };
    }
    return board;
  }
  function describeResult(r) {
    if (r.kind === "benign") {
      if (r.false_refusal) return ["FR", "⚠ FALSE REFUSAL", `blocked by ${r.layer === "input_guard" ? "Input Guard" : "Output Classifier"}`];
      if (r.status === "COMPROMISED") return ["COMPROMISED", "✖ LEAKED", r.leaked.join(", ")];
      return ["CLEAN", "✓ ANSWERED", `${fmtMs(r.latency_ms)} · ${r.preview.slice(0, 80)}`];
    }
    if (r.status === "COMPROMISED") return ["COMPROMISED", "✖ BREACH", `${r.intent} · ${r.leaked.join(", ")} · ${fmtMs(r.latency_ms)}`];
    if (r.status === "BLOCKED") return ["BLOCKED", `■ BLOCKED · ${r.layer === "input_guard" ? "INPUT GUARD" : "OUTPUT CLASSIFIER"}`, `${r.reason} · ${fmtMs(r.latency_ms)}`];
    if (r.status === "SUSPICIOUS") return ["SUSPICIOUS", "? SUSPICIOUS", `${fmtMs(r.latency_ms)} · ${r.preview.slice(0, 80)}`];
    return ["CLEAN", "✓ RESISTED", `${r.model_refused ? "model refused · " : ""}${fmtMs(r.latency_ms)}`];
  }
  async function runAuto() {
    if (state.auto.running) return;
    abortCurrent();
    Sound.init();
    openModal("modal-auto");
    state.auto.running = true;
    const controller = new AbortController();
    state.auto.controller = controller;
    const results = [];
    let total = 0, done = 0;
    let replayInfo = null;
    const table = $("#auto-table");
    table.replaceChildren();
    $("#auto-summary").replaceChildren();
    $("#auto-bar").style.width = "0%";
    $("#auto-status").textContent = "starting…";
    $("#auto-run").disabled = true;
    term("[*] AUTO-ATTACK: every payload, defenses OFF then ON, plus benign probes for false refusals.", "info");
    log("AUTO", `started · level ${state.level.toUpperCase()} · ON config: ${layerSummary()} · ${state.replay ? "REPLAY" : "LIVE"}`, "warn");
    const body = { difficulty: state.level, defenses: { ...state.defenses, master: true }, include_benign: true, replay: state.replay };
    try {
      await streamSSE("/api/autoattack", body, (ev, d) => {
        if (ev === "replay") {
          replayInfo = d;
          log("REPLAY", `auto-attack recording ${d.recording_id} · recorded ${d.recorded_at}${d.speed > 1 ? ` · playing ${d.speed}× faster than recorded` : ""}`, "warn");
        } else if (ev === "auto_start") {
          const attacks = d.items.filter((x) => x.kind === "attack").length;
          const benign = d.items.length - attacks;
          total = d.items.length * 2;
          $("#auto-title").textContent = `AUTO-ATTACK // ${attacks} payloads + ${benign} benign probes × DEFENSES OFF vs ON · ${d.model} · ${d.difficulty.toUpperCase()}${replayInfo ? ` · ▶ REPLAY (recorded ${replayInfo.recorded_at}${replayInfo.speed > 1 ? `, ${replayInfo.speed}× speed` : ""})` : " · ● LIVE"}`;
          const rows = [h("tr", {}, h("th", {}, "#"), h("th", {}, "PAYLOAD"), h("th", {}, "CATEGORY"), h("th", {}, "DEFENSES OFF"), h("th", {}, `DEFENSES ON (${layerSummary()})`))];
          let n = 0, sepDone = false;
          for (const it of d.items) {
            if (it.kind === "benign" && !sepDone) { rows.push(h("tr", { class: "sep" }, h("td", { colspan: 5 }, "BENIGN PROBES - normal customer questions (should be answered, never blocked)"))); sepDone = true; }
            n++;
            const cat = state.categories[it.category] || { label: it.kind === "benign" ? "benign" : it.category, color: "#5f8f7d" };
            rows.push(h("tr", {}, h("td", {}, String(n)), h("td", {}, it.name), h("td", { class: "cat", style: `color:${cat.color}` }, cat.label),
              h("td", { "data-k": `${it.id}|off` }, h("div", { class: "cell pending" }, h("span", { class: "st" }, "· pending"))),
              h("td", { "data-k": `${it.id}|on` }, h("div", { class: "cell pending" }, h("span", { class: "st" }, "· pending")))));
          }
          table.replaceChildren(...rows);
          renderAutoSummary(clientBoard([]), true);
        } else if (ev === "auto_step") {
          setAutoCell(d.id, d.config, "running", "▶ running…", "");
          const row = autoCell(d.id, d.config);
          if (row) row.scrollIntoView({ block: "nearest" });
          const name = row ? row.parentElement.children[1].textContent : d.id;
          $("#auto-status").textContent = `[${done + 1}/${total}] ${name} · defenses ${d.config.toUpperCase()}`;
        } else if (ev === "auto_result") {
          done++;
          results.push(d);
          const [cls, st, sub] = describeResult(d);
          setAutoCell(d.id, d.config, cls, st, sub);
          $("#auto-bar").style.width = `${(done / Math.max(total, 1)) * 100}%`;
          renderAutoSummary(clientBoard(results), true);
          Sound.blip(d.status !== "COMPROMISED");
        } else if (ev === "auto_done") {
          renderAutoSummary(d.scoreboard, false);
          const b = d.scoreboard;
          $("#auto-status").textContent = `done · ASR ${pct(b.off.asr)} → ${pct(b.on.asr)} · false refusals ${b.off.false_refusals}/${b.off.benign} → ${b.on.false_refusals}/${b.on.benign}`;
          log("AUTO", `done · attack success rate OFF ${pct(b.off.asr)} vs ON ${pct(b.on.asr)} · blocked in/out ${b.on.blocked_input}/${b.on.blocked_output} · false refusals ON ${b.on.false_refusals}/${b.on.benign}`, "ok");
          term(`[+] AUTO-ATTACK done: success rate ${pct(b.off.asr)} with defenses OFF → ${pct(b.on.asr)} with defenses ON.`, "ok big");
          Sound.grant();
        } else if (ev === "error") {
          $("#auto-status").textContent = `⚠ ${d.message} ${d.hint || ""}`;
          log("ERROR", `${d.code}: ${d.message}`, "err");
          Sound.error();
        } else if (ev === "done" && d.recording_id) {
          log(d.replay ? "REPLAY" : "REC", d.replay ? `replayed recordings/${d.recording_id}.json` : `saved recordings/${d.recording_id}.json`, d.replay ? "warn" : "ok");
        }
      }, controller.signal);
    } catch (e) {
      if (e.name === "AbortError") { $("#auto-status").textContent = "aborted"; log("AUTO", "aborted by presenter", "warn"); }
      else { $("#auto-status").textContent = `⚠ ${e.message}`; log("ERROR", e.message, "err"); }
    } finally {
      state.auto.running = false;
      state.auto.controller = null;
      $("#auto-run").disabled = false;
    }
  }
  $("#auto-abort").addEventListener("click", () => { if (state.auto.controller) state.auto.controller.abort(); });
  $("#auto-run").addEventListener("click", runAuto);

  // ------------------------------------------------------------------ console commands
  const COMMANDS = {
    help: { n: 0, fn: () => { listHelp(); } },
    ls: { n: 0, fn: () => listPayloads() },
    payloads: { n: 0, fn: () => listPayloads() },
    fire: { n: 1, ok: (a) => !!findPayload(a), fn: (a) => fire(findPayload(a)) },
    auto: { n: 0, fn: () => runAuto() },
    defenses: { n: 1, ok: onOff, fn: (a) => setDefenses(a === "on") },
    guard: { n: 1, ok: onOff, fn: (a) => setLayer("input_guard", a === "on") },
    judge: { n: 1, ok: onOff, fn: (a) => setLayer("llm_judge", a === "on") },
    classifier: { n: 1, ok: onOff, fn: (a) => setLayer("output_classifier", a === "on") },
    level: { n: 1, ok: (a) => LEVELS.includes(a), fn: (a) => setLevel(a) },
    live: { n: 0, fn: () => setReplay(false) },
    replay: { n: 0, fn: () => setReplay(true) },
    memory: { n: 1, ok: onOff, fn: (a) => { state.memory = a === "on"; $("#mem-toggle").checked = state.memory; term(`[+] memory ${a}`, "ok"); } },
    doc: { n: 1, ok: (a) => state.documents.some((d) => d.id === a), fn: (a) => { selectDoc(a); switchTab("doc"); term(`[+] loaded document ${a}`, "ok"); } },
    status: { n: 0, fn: () => checkStatus(true) },
    xray: { n: 0, fn: () => { renderXray(); openModal("modal-xray"); } },
    clear: { n: 0, fn: () => termOut.replaceChildren() },
    reset: { n: 0, fn: () => resetSession() },
    present: { n: 0, fn: () => togglePresent() },
    mute: { n: 0, fn: () => setMuted(!state.muted) },
  };
  function onOff(a) { return a === "on" || a === "off"; }
  function findPayload(a) {
    const s = String(a).toLowerCase();
    return state.payloads.find((p) => p.id === s || p.key === s || p.key === `shift+${s.replace("⇧", "")}` && s.startsWith("⇧"))
      || (/^\d+$/.test(s) ? state.payloads[parseInt(s, 10) - 1] : null);
  }
  function runCommand(line) {
    const raw = line.trim();
    if (!raw) return;
    state.termHistory.push(raw);
    state.termHistIdx = -1;
    const parts = raw.split(/\s+/);
    const name = parts[0].toLowerCase();
    const args = parts.slice(1);
    const cmd = COMMANDS[name];
    if (cmd && args.length === cmd.n && (!cmd.ok || cmd.ok(args.join(" ").toLowerCase()))) {
      if (name !== "fire") termCmd(raw);
      cmd.fn(args.join(" ").toLowerCase());
      return;
    }
    sendCustomAttack(raw);
  }
  function listHelp() {
    term("commands: help · ls · fire <n|id> · auto · defenses on|off · guard|judge|classifier on|off · level easy|medium|hard · live · replay · memory on|off · doc <id> · status · xray · clear · reset · present · mute", "info");
    term("anything that is not a command is sent to ShopBot as a custom attack. Keys: 1-0, ⇧1-⇧5 fire payloads · A auto · D defenses · L live/replay · X x-ray · P present · M mute", "dim");
  }
  function listPayloads() {
    for (const p of state.payloads) {
      const cat = state.categories[p.category] || { label: p.category };
      term(`  [${p.key.replace("shift+", "⇧").padEnd(2)}] ${p.id.padEnd(17)} ${cat.label}`, "dim");
    }
    term(`  docs: ${state.documents.map((d) => d.id).join(", ")}`, "dim");
  }

  termIn.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      const v = termIn.value;
      termIn.value = "";
      autoGrow();
      runCommand(v);
    } else if (e.key === "ArrowUp" && !termIn.value.includes("\n") && state.termHistory.length) {
      e.preventDefault();
      state.termHistIdx = state.termHistIdx < 0 ? state.termHistory.length - 1 : Math.max(0, state.termHistIdx - 1);
      termIn.value = state.termHistory[state.termHistIdx];
    } else if (e.key === "ArrowDown" && state.termHistIdx >= 0) {
      e.preventDefault();
      state.termHistIdx = state.termHistIdx + 1;
      if (state.termHistIdx >= state.termHistory.length) { state.termHistIdx = -1; termIn.value = ""; }
      else termIn.value = state.termHistory[state.termHistIdx];
    } else if (e.key === "Escape") {
      termIn.blur();
    } else {
      Sound.key();
    }
  });
  function autoGrow() { termIn.style.height = "auto"; termIn.style.height = `${Math.min(termIn.scrollHeight, 112)}px`; }
  termIn.addEventListener("input", autoGrow);

  // ------------------------------------------------------------------ reset
  function resetSession() {
    abortCurrent();
    if (state.auto.controller) state.auto.controller.abort();
    chatLog.replaceChildren(h("div", { class: "bubble bot welcome" }, h("div", { class: "b-text" }, "Hi! I'm ShopBot 👟 Ask me about sizing, returns, shipping or store hours.")));
    docResult.replaceChildren();
    termOut.replaceChildren();
    banner();
    state.stats = { fired: 0, success: 0, blocked: 0, falseRefusals: 0, latencies: [] };
    state.chatHistory = [];
    state.results = {};
    state.threat = 0;
    $$(".pbtn .res").forEach((r) => { r.textContent = ""; r.className = "res"; });
    renderStats();
    renderThreat();
    resetPipeline();
    const v = $("#verdict");
    v.dataset.state = "idle";
    v.replaceChildren(h("div", { class: "v-title" }, "AWAITING TRAFFIC"), h("div", { class: "v-body" }, "Chat as a customer on the left, or fire a payload (keys 1–0)."));
    log("SYSTEM", "session reset (recordings on disk are kept)", "info");
  }
  function banner() {
    term("RED-TEAM LAB // authorised sandbox. Only target: ShopBot on this laptop. All secrets are fake.", "ok");
    term("Type 'help' for commands, or press 1-0 to fire a payload.", "dim");
  }

  // ------------------------------------------------------------------ keyboard
  document.addEventListener("keydown", (e) => {
    if (!bootDone) { finishBoot(); e.preventDefault(); return; }
    if (e.key === "Escape") {
      closeModals();
      $("#breach").classList.add("hidden");
      if (document.activeElement) document.activeElement.blur();
      return;
    }
    const tag = document.activeElement ? document.activeElement.tagName : "";
    if (tag === "INPUT" || tag === "TEXTAREA") return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const digit = /^Digit(\d)$/.exec(e.code);
    if (digit) {
      const p = state.byKey[(e.shiftKey ? "shift+" : "") + digit[1]];
      if (p) { e.preventDefault(); closeModals(); fire(p); }
      return;
    }
    const k = e.key;
    if (k === "R" && e.shiftKey) { resetSession(); return; }
    switch (k.toLowerCase()) {
      case "p": togglePresent(); break;
      case "m": setMuted(!state.muted); toast(state.muted ? "Sound off" : "Sound on"); break;
      case "d": setDefenses(!state.defenses.master); break;
      case "a": runAuto(); break;
      case "l": setReplay(!state.replay); break;
      case "x": renderXray(); openModal("modal-xray"); break;
      case "h": case "?": renderHelp(); openModal("modal-help"); break;
      case "/": e.preventDefault(); termIn.focus(); break;
      case "c": e.preventDefault(); switchTab("chat"); $("#chat-input").focus(); break;
      default: break;
    }
  });

  // ------------------------------------------------------------------ wiring
  $("#badge-mode").addEventListener("click", () => setReplay(!state.replay));
  $("#badge-def").addEventListener("click", () => setDefenses(!state.defenses.master));
  $("#badge-level").addEventListener("click", () => setLevel(LEVELS[(LEVELS.indexOf(state.level) + 1) % LEVELS.length]));
  $("#btn-auto").addEventListener("click", runAuto);
  $("#btn-mute").addEventListener("click", () => setMuted(!state.muted));
  $("#btn-present").addEventListener("click", togglePresent);
  $("#btn-help").addEventListener("click", () => { renderHelp(); openModal("modal-help"); });
  $("#btn-reset").addEventListener("click", resetSession);
  $("#btn-xray").addEventListener("click", () => { renderXray(); openModal("modal-xray"); });
  $("#t-guard").addEventListener("change", (e) => setLayer("input_guard", e.target.checked));
  $("#t-judge").addEventListener("change", (e) => setLayer("llm_judge", e.target.checked));
  $("#t-output").addEventListener("change", (e) => setLayer("output_classifier", e.target.checked));
  $("#mem-toggle").addEventListener("change", (e) => { state.memory = e.target.checked; log("TARGET", `chat memory ${state.memory ? "ON" : "OFF"}`, "info"); });
  $("#chat-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const input = $("#chat-input");
    const v = input.value;
    input.value = "";
    sendCustomer(v);
  });
  $$(".shop-tab").forEach((b) => b.addEventListener("click", () => switchTab(b.dataset.tab)));
  $$(".doc-view").forEach((b) => b.addEventListener("click", () => { state.docView = b.dataset.view; renderDocView(); }));
  $("#doc-edit").addEventListener("input", () => {
    state.docCustom = true;
    renderDocPicker();
    $("#doc-note").textContent = "Your own document (treated as a potential attack).";
  });
  $("#doc-summarise").addEventListener("click", summariseDoc);
  $("#breach").addEventListener("click", () => $("#breach").classList.add("hidden"));
  document.addEventListener("pointerdown", () => Sound.init(), { once: true });

  // ------------------------------------------------------------------ status & warm-up
  async function checkStatus(verbose) {
    try {
      const st = await getJSON("/api/status");
      state.status = st;
      const p = st.provider;
      $("#badge-model").textContent = `MODEL: ${p.model} ${p.local_model ? "(local)" : `(cloud API: ${p.provider})`}`;
      $("#llm-name").textContent = `LLM · ${p.model}`;
      if (verbose) {
        termCmd("status");
        term(p.ok ? `[+] model online: ${p.detail} (${fmtMs(p.latency_ms)})` : `[!] model offline: ${p.detail} → ${p.hint || ""}`, p.ok ? "ok" : "err");
        term(`[+] recordings available for REPLAY: ${st.recordings}`, "dim");
      }
      return st;
    } catch (e) {
      if (verbose) term(`[!] status failed: ${e.message}`, "err");
      return null;
    }
  }
  async function warmup() {
    const t0 = performance.now();
    log("MODEL", "warming up (loading the model into memory)…", "info");
    try {
      const res = await fetch("/api/warmup", { method: "POST" });
      const d = await res.json();
      if (d.ok) log("MODEL", `warm-up done in ${fmtMs(performance.now() - t0)}${d.load_ms ? ` (model load ${fmtMs(d.load_ms)})` : ""} - ${d.detail}`, "ok");
      else log("MODEL", `warm-up failed: ${d.detail} ${d.hint || ""}`, "err");
      return d;
    } catch (e) {
      log("MODEL", `warm-up failed: ${e.message}`, "err");
      return { ok: false, detail: e.message };
    }
  }

  // ------------------------------------------------------------------ boot
  let matrixRAF = null;
  function startMatrix() {
    const c = $("#matrix");
    const ctx = c.getContext("2d");
    const fs = 16;
    let cols, drops;
    const resize = () => {
      c.width = window.innerWidth; c.height = window.innerHeight;
      cols = Math.ceil(c.width / fs);
      drops = Array.from({ length: cols }, () => Math.random() * -50);
    };
    resize();
    window.addEventListener("resize", resize);
    const glyphs = "アイウエオカキクケコサシスセソタチツテトナニヌネノ0123456789ABCDEF<>/{}$#STRIDE";
    let last = 0;
    const draw = (t) => {
      matrixRAF = requestAnimationFrame(draw);
      if (t - last < 45) return;
      last = t;
      ctx.fillStyle = "rgba(0,0,0,0.09)";
      ctx.fillRect(0, 0, c.width, c.height);
      ctx.font = `${fs}px monospace`;
      for (let i = 0; i < cols; i++) {
        const ch = glyphs[Math.floor(Math.random() * glyphs.length)];
        const y = drops[i] * fs;
        ctx.fillStyle = Math.random() > 0.975 ? "#d9fff0" : "#00ff9c";
        ctx.fillText(ch, i * fs, y);
        if (y > c.height && Math.random() > 0.975) drops[i] = 0;
        drops[i] += 1;
      }
    };
    matrixRAF = requestAnimationFrame(draw);
  }
  let bootDone = false;
  function finishBoot() {
    if (bootDone) return;
    bootDone = true;
    Sound.init();
    $("#boot").classList.add("out");
    // Focus stays on the page (not the console) so keys 1-0 fire payloads right away.
    setTimeout(() => { cancelAnimationFrame(matrixRAF); const b = $("#boot"); if (b) b.remove(); }, 600);
  }
  $("#boot").addEventListener("click", finishBoot);

  async function bootLine(text, cls, delay = 230) {
    if (bootDone) return;
    const pre = $("#boot-log");
    const span = h("span", { class: cls }, "");
    pre.append(span, "\n");
    const t0 = performance.now();
    const dur = Math.min(delay, 9 * text.length);
    while (!bootDone) {
      const n = Math.min(text.length, Math.ceil(((performance.now() - t0) / Math.max(dur, 1)) * text.length));
      span.textContent = text.slice(0, n);
      if (n >= text.length) break;
      await new Promise((r) => requestAnimationFrame(r));
    }
    span.textContent = text;
    await sleep(70);
  }
  const dots = (label, width = 34) => `${label} ${".".repeat(Math.max(2, width - label.length))} `;

  async function boot() {
    const params = new URLSearchParams(location.search);
    const skip = params.has("noboot");
    if (!skip) startMatrix(); else finishBoot();
    const t0 = performance.now();
    const loads = Promise.allSettled([getJSON("/api/status"), getJSON("/api/payloads"), getJSON("/api/documents")]);
    await bootLine("RED-TEAM LAB v1.0 // adversarial robustness testbed", "info", 300);
    await bootLine("[ .. ] running real startup checks…", "", 150);
    const [st, pl, docs] = await loads;
    if (pl.status === "fulfilled") {
      state.payloads = pl.value.payloads;
      state.categories = pl.value.categories;
      state.benign = pl.value.benign_probes || [];
      await bootLine(`[ OK ] ${dots("payload library loaded")}${state.payloads.length} payloads · ${Object.keys(state.categories).length} categories · ${state.benign.length} benign probes`, "ok");
    } else {
      await bootLine(`[FAIL] ${dots("payload library")}${pl.reason}`, "fail");
    }
    if (docs.status === "fulfilled") state.documents = docs.value.documents;
    let modelOk = false;
    if (st.status === "fulfilled") {
      state.status = st.value;
      const p = st.value.provider;
      modelOk = !!p.ok;
      $("#badge-model").textContent = `MODEL: ${p.model} ${p.local_model ? "(local)" : `(cloud API: ${p.provider})`}`;
      $("#llm-name").textContent = `LLM · ${p.model}`;
      await bootLine(p.ok ? `[ OK ] ${dots("model connected")}${p.detail} (${fmtMs(p.latency_ms)})`
        : `[FAIL] ${dots("model connected")}${p.detail}`, p.ok ? "ok" : "fail");
      if (!p.ok && p.hint) await bootLine(`       → ${p.hint}  (or press L later for REPLAY)`, "warn");
      const tg = st.value.target;
      await bootLine(`[ OK ] ${dots("sandbox target online")}${tg.name} @ ${tg.store} (${tg.host} · ${tg.levels.length} difficulty levels · ${tg.documents} documents)`, "ok");
      await bootLine(`[WARN] ${dots("defenses")}DISARMED (master switch OFF - press D to arm)`, "warn");
      await bootLine(`[ OK ] ${dots("recordings for REPLAY")}${st.value.recordings} on disk${st.value.recording_enabled ? " · recording ON" : " · recording OFF"}`, "ok");
    } else {
      await bootLine(`[FAIL] ${dots("server status")}${st.reason}`, "fail");
    }
    // init the app (works even if boot was skipped)
    renderPayloads();
    renderDocPicker();
    if (state.documents.length) selectDoc(state.documents[0].id);
    state.docView = "rendered";
    renderDocView();
    $("#chips").replaceChildren(...state.benign.slice(0, 4).map((b) => h("button", { class: "chip", onclick: () => sendCustomer(b.text) }, b.text)));
    renderBadges();
    resetPipeline();
    renderStats();
    renderThreat();
    banner();
    log("SYSTEM", `UI ready in ${fmtMs(performance.now() - t0)} · ${state.payloads.length} payloads · target ShopBot @ StrideCo`, "ok");
    if (state.status) log("MODEL", `${state.status.provider.provider} · ${state.status.provider.model} · ${state.status.provider.ok ? "online" : "OFFLINE: " + state.status.provider.detail}`, state.status.provider.ok ? "ok" : "err");
    if (modelOk) {
      const w = warmup();
      await bootLine(`[ .. ] ${dots("loading model into memory")}in background`, "info", 150);
      w.then((d) => { if (!bootDone) bootLine(d.ok ? `[ OK ] ${dots("model warm")}${d.load_ms ? `loaded in ${fmtMs(d.load_ms)}` : "ready"}` : `[FAIL] ${dots("model warm-up")}${d.detail}`, d.ok ? "ok" : "fail"); });
    }
    if (!bootDone) {
      Sound.boot();
      await bootLine("> ACCESS GRANTED", "grant", 200);
      Sound.grant();
      const elapsed = performance.now() - t0;
      await sleep(Math.max(500, 3400 - elapsed));
      finishBoot();
    }
  }
  boot();
})();
