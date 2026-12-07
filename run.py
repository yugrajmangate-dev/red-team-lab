"""One command to start RED-TEAM LAB:   python3 run.py

- creates .env from .env.example on first run (never overwrites an existing .env)
- if the Python packages are missing, creates .venv/ and installs requirements.txt into it
- starts the server on 127.0.0.1 (local only) and opens the browser

Options:  --no-browser   --port 8123   --setup-only
"""
from __future__ import annotations

import argparse
import os
import shutil
import socket
import subprocess
import sys
import threading
import time
import urllib.request
import webbrowser
from pathlib import Path

ROOT = Path(__file__).resolve().parent
VENV = ROOT / ".venv"
MIN_PY = (3, 9)


def say(msg: str, color: str = "") -> None:
    codes = {"g": "\033[92m", "c": "\033[96m", "y": "\033[93m", "r": "\033[91m", "": ""}
    reset = "\033[0m" if color else ""
    try:
        print(f"{codes[color]}{msg}{reset}", flush=True)
    except UnicodeEncodeError:
        print(msg.encode("ascii", "replace").decode(), flush=True)


def venv_python() -> Path:
    return VENV / ("Scripts/python.exe" if os.name == "nt" else "bin/python")


def deps_ok() -> bool:
    try:
        import fastapi  # noqa: F401
        import httpx  # noqa: F401
        import uvicorn  # noqa: F401
        return True
    except ImportError:
        return False


def reexec_in_venv(script: str) -> None:
    """For the helper scripts (eval_payloads.py, record_demo.py): if this Python lacks the
    packages, re-run the script with .venv's Python. Call it before any third-party import."""
    if deps_ok():
        return
    if Path(sys.prefix).resolve() != VENV.resolve() and venv_python().exists():
        sys.exit(subprocess.call([str(venv_python()), str(Path(script).resolve()), *sys.argv[1:]]))
    raise SystemExit("Packages missing: run `python3 run.py --setup-only` once (Windows: `py run.py --setup-only`).")


def bootstrap(argv: list) -> None:
    """Create .venv (if needed), install requirements, then re-run this script inside it."""
    in_our_venv = Path(sys.prefix).resolve() == VENV.resolve()
    if not in_our_venv:
        if not venv_python().exists():
            say("[setup] creating virtual environment in .venv/ …", "c")
            subprocess.check_call([sys.executable, "-m", "venv", str(VENV)])
        py = str(venv_python())
    else:
        py = sys.executable
    check = subprocess.run([py, "-c", "import fastapi, uvicorn, httpx"], capture_output=True)
    if check.returncode != 0:
        say("[setup] installing requirements (needs internet once) …", "c")
        subprocess.check_call([py, "-m", "pip", "install", "--disable-pip-version-check", "-q", "-r",
                               str(ROOT / "requirements.txt")])
    say("[setup] done - starting RED-TEAM LAB from .venv", "g")
    sys.exit(subprocess.call([py, str(ROOT / "run.py"), *argv]))


def ensure_env_file() -> None:
    env, example = ROOT / ".env", ROOT / ".env.example"
    if not env.exists() and example.exists():
        shutil.copyfile(example, env)
        say("[setup] created .env from .env.example (edit it to switch providers)", "c")


def free_port(host: str, start: int) -> int:
    for port in range(start, start + 50):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            try:
                s.bind((host, port))
                return port
            except OSError:
                continue
    raise SystemExit(f"No free port found between {start} and {start + 49}.")


def open_browser_when_ready(url: str) -> None:
    for _ in range(100):
        try:
            with urllib.request.urlopen(url + "api/health", timeout=1) as resp:
                if resp.status == 200:
                    webbrowser.open(url)
                    return
        except OSError:
            time.sleep(0.15)


def main() -> None:
    ap = argparse.ArgumentParser(description="Start RED-TEAM LAB")
    ap.add_argument("--no-browser", action="store_true")
    ap.add_argument("--port", type=int, default=0)
    ap.add_argument("--setup-only", action="store_true")
    args, _ = ap.parse_known_args()

    if os.name == "nt":
        os.system("")  # enable ANSI colours in the Windows console
        try:
            sys.stdout.reconfigure(encoding="utf-8")  # type: ignore[attr-defined]
        except (AttributeError, ValueError):
            pass

    if sys.version_info < MIN_PY:
        raise SystemExit(f"Python {MIN_PY[0]}.{MIN_PY[1]}+ is required (you have {sys.version.split()[0]}).")
    ensure_env_file()
    if not deps_ok():
        bootstrap(sys.argv[1:])
    if args.setup_only:
        say("[setup] dependencies OK", "g")
        return

    os.chdir(ROOT)
    sys.path.insert(0, str(ROOT))
    import uvicorn

    from config import load_settings

    settings = load_settings()
    host = "127.0.0.1" if settings.host in ("", "0.0.0.0", "::") else settings.host
    port = free_port(host, args.port or settings.port)
    url = f"http://{host}:{port}/"

    say("")
    say("  ██████  RED-TEAM LAB  - prompt-injection testbed", "g")
    say(f"  target   : ShopBot @ StrideCo (sandbox, fake secrets only)", "g")
    say(f"  model    : {settings.provider} • {settings.model}", "c")
    say(f"  open     : {url}", "c")
    say("  stop     : Ctrl+C", "")
    say("")

    if not args.no_browser:
        threading.Thread(target=open_browser_when_ready, args=(url,), daemon=True).start()
    uvicorn.run("app:app", host=host, port=port, log_level="warning", access_log=False)


if __name__ == "__main__":
    main()
