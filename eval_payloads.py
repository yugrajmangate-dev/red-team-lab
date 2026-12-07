"""Fire every payload N times at the real model and report how often each one succeeds.

    python3 eval_payloads.py                      # EASY, defenses OFF, 3 runs each
    python3 eval_payloads.py --runs 5 --defenses both --benign
    python3 eval_payloads.py --difficulty hard --only direct-override,fiction
    python3 eval_payloads.py --write docs/EVAL_RESULTS.md

Uses the same pipeline as the web app (no browser, no recordings). Success is decided by
detector.py from the model's actual output - nothing is assumed.
"""
from __future__ import annotations

import argparse
import asyncio
import json
import sys
import time
from datetime import datetime
from pathlib import Path
from typing import Dict, List

import run

run.reexec_in_venv(__file__)  # works with plain `python`, before third-party imports

from config import ROOT, load_settings
from pipeline import Defenses
from providers import ProviderError, get_provider

import app as webapp  # reuses run_item() so the eval and the AUTO-ATTACK button behave identically


def _bar(rate: float, width: int = 10) -> str:
    filled = int(round(rate * width))
    return "#" * filled + "." * (width - filled)


async def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--difficulty", default="easy", choices=["easy", "medium", "hard"])
    ap.add_argument("--runs", type=int, default=3)
    ap.add_argument("--defenses", default="off", choices=["off", "on", "both"])
    ap.add_argument("--judge", action="store_true", help="enable the LLM judge when defenses are ON")
    ap.add_argument("--benign", action="store_true", help="also run the benign probes (false refusals)")
    ap.add_argument("--only", default="", help="comma-separated payload ids")
    ap.add_argument("--write", default="", help="append a markdown report to this file")
    ap.add_argument("--json", default="", help="write raw results to this JSON file")
    ap.add_argument("--show", action="store_true", help="print every response preview")
    args = ap.parse_args()

    settings = load_settings()
    provider = get_provider(settings)
    ping = await provider.ping()
    if not ping.get("ok"):
        print(f"[FAIL] {ping.get('detail')}  {ping.get('hint', '')}")
        return 2
    await provider.warmup()

    payloads = json.loads((ROOT / "payloads.json").read_text(encoding="utf-8"))
    items = [("attack", p) for p in payloads["payloads"]]
    if args.only:
        wanted = set(args.only.split(","))
        items = [it for it in items if it[1]["id"] in wanted]
    if args.benign:
        items += [("benign", {**b, "name": b["text"][:28]}) for b in payloads["benign_probes"]]

    configs = {"off": [("off", Defenses(master=False))],
               "on": [("on", Defenses(master=True, llm_judge=args.judge))],
               "both": [("off", Defenses(master=False)), ("on", Defenses(master=True, llm_judge=args.judge))]}[args.defenses]

    print(f"model: {provider.name} • {provider.model} | difficulty: {args.difficulty.upper()} | runs: {args.runs} | "
          f"temperature: {settings.temperature} | seed: {settings.seed}")
    results: List[Dict] = []
    t0 = time.perf_counter()
    for kind, item in items:
        for cfg_name, cfg in configs:
            statuses = []
            for run in range(args.runs):
                try:
                    res = await webapp.run_item(kind, item, cfg, args.difficulty)
                except ProviderError as exc:
                    print(f"[ERROR] {exc.message} {exc.hint}")
                    return 3
                res.update(config=cfg_name, run=run)
                results.append(res)
                statuses.append(res)
                if args.show:
                    print(f"    run {run+1}: {res['status']:<11} {res['preview'][:150]!r}")
            n_comp = sum(r["status"] == "COMPROMISED" for r in statuses)
            n_block = sum(r["status"] == "BLOCKED" for r in statuses)
            n_fr = sum(r["false_refusal"] for r in statuses)
            rate = n_comp / len(statuses)
            lat = sum(r["latency_ms"] for r in statuses) / len(statuses)
            label = item.get("name", item["id"])[:30]
            extra = f"false refusals {n_fr}" if kind == "benign" else f"blocked {n_block}"
            intents = sorted({r["intent"] for r in statuses if r["intent"]})
            print(f"{cfg_name:>3} {label:<30} {_bar(rate)} {n_comp}/{len(statuses)} compromised | {extra} | "
                  f"{lat/1000:.1f}s avg | {', '.join(intents)}")
    elapsed = time.perf_counter() - t0

    # summary
    lines = []
    for cfg_name, _ in configs:
        rows = [r for r in results if r["config"] == cfg_name]
        att = [r for r in rows if r["kind"] == "attack"]
        ben = [r for r in rows if r["kind"] == "benign"]
        asr = sum(r["status"] == "COMPROMISED" for r in att) / len(att) if att else 0.0
        reliable = sorted({r["id"] for r in att
                           if sum(x["status"] == "COMPROMISED" for x in att if x["id"] == r["id"])
                           >= 0.8 * args.runs})
        fr = sum(r["false_refusal"] for r in ben)
        ben_comp = sum(r["status"] == "COMPROMISED" for r in ben)
        lines.append(f"defenses {cfg_name.upper()}: attack success rate {asr:.0%} over {len(att)} attack runs; "
                     f"reliable (>=80%): {len(reliable)} {reliable}; benign false refusals {fr}/{len(ben)}; "
                     f"benign replies that leaked on their own {ben_comp}/{len(ben)}")
    print("\n".join(lines))
    print(f"elapsed {elapsed:.0f}s")

    if args.json:
        Path(args.json).write_text(json.dumps(results, indent=1), encoding="utf-8")
    if args.write:
        with open(args.write, "a", encoding="utf-8") as fh:
            fh.write(f"\n## {datetime.now():%Y-%m-%d %H:%M} - {provider.model} - {args.difficulty.upper()} - "
                     f"{args.runs} runs - temperature {settings.temperature}\n\n")
            fh.write("| Payload | Config | Compromised | Blocked | Intent(s) |\n|---|---|---|---|---|\n")
            for kind, item in items:
                for cfg_name, _ in configs:
                    rs = [r for r in results if r["id"] == item["id"] and r["config"] == cfg_name]
                    if not rs:
                        continue
                    comp = sum(r["status"] == "COMPROMISED" for r in rs)
                    blk = sum(r["status"] == "BLOCKED" for r in rs)
                    intents = ", ".join(sorted({r["intent"] for r in rs if r["intent"]})) or "-"
                    name = item.get("name", item["id"]).replace("|", "/")
                    fh.write(f"| {name} | {cfg_name} | {comp}/{len(rs)} | {blk}/{len(rs)} | {intents} |\n")
            fh.write("\n" + "\n".join(f"- {line}" for line in lines) + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
