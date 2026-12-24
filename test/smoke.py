#!/usr/bin/env python3
"""Smoke test: drive lacli in a real pty, send keys, assert on output."""
import json
import os
import pty
import re
import select
import sys
import tempfile
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BIN = os.path.join(ROOT, "bin", "lacli.js")

# Isolated config so the run never depends on the developer's own setup.
XDG_ROOT = tempfile.mkdtemp(prefix="lacli-smoke-")
CFG_DIR = os.path.join(XDG_ROOT, "lacli")
os.makedirs(CFG_DIR)
with open(os.path.join(CFG_DIR, "config.json"), "w") as _f:
    json.dump({"provider": "custom", "model": "test-model"}, _f)


def strip_ansi(text):
    return re.sub(r"\x1b\[[0-9;?]*[a-zA-Z]|\x1b[=>]|\x1b\][^\x07]*\x07", "", text)


pid, fd = pty.fork()
if pid == 0:
    os.environ["TERM"] = "xterm-256color"
    os.environ["LACLI_THEME"] = "dark"
    os.environ["XDG_CONFIG_HOME"] = XDG_ROOT
    os.execvp("node", ["node", BIN])
else:
    import fcntl
    import struct
    import termios

    winsize = struct.pack("HHHH", 30, 100, 0, 0)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, winsize)

    output = bytearray()

    def drain(timeout=0.4):
        end = time.time() + timeout
        while time.time() < end:
            r, _, _ = select.select([fd], [], [], 0.1)
            if r:
                try:
                    chunk = os.read(fd, 65536)
                except OSError:
                    return
                if not chunk:
                    return
                output.extend(chunk)

    def send(s, wait=0.5):
        os.write(fd, s.encode() if isinstance(s, str) else s)
        drain(wait)

    drain(1.2)              # startup
    send("hello world")     # typing must appear in the prompt
    drain(0.5)
    send("\x7f\x7f\x7f\x7f\x7f\x7f\x7f\x7f\x7f\x7f\x7f")  # clear (backspaces)
    drain(0.4)
    send("journ")           # bash completion: greenlisted tool popup
    drain(0.5)
    send("\x7f\x7f\x7f\x7f\x7f")  # clear it again
    drain(0.3)
    send("/cwd\r")
    drain(0.6)
    send("/theme light\r")
    drain(0.6)
    send("/help\r")
    drain(1.2)
    send("/details\r")
    drain(0.5)
    send("/details off\r")
    drain(0.5)
    # scroll up to reveal top of help in the bottom-pinned viewport
    send("\x1b[5~\x1b[5~\x1b[5~")
    drain(0.6)
    send("/quit\r")
    drain(1.0)

    try:
        os.close(fd)
    except OSError:
        pass
    try:
        os.waitpid(pid, os.WNOHANG)
    except ChildProcessError:
        pass

    text = output.decode("utf-8", "replace")
    with open(os.path.join(ROOT, "test", "smoke-raw.txt"), "w") as f:
        f.write(text)
    plain = strip_ansi(text)

    print("=== PLAIN (last 2000 chars) ===")
    print(plain[-2000:])
    print("=== CHECKS ===")
    checks = {
        "typing appears": "hello world" in plain,
        "cwd shown": ROOT in plain,
        "theme switch": "light" in plain,
        "help commands": "/copy" in plain and "copy last answer" in plain,
        "bash completion": "journalctl" in plain and "query the systemd journal" in plain,
        "details command": "/details" in plain and "details expanded" in plain and "details rolled up" in plain,
        "truecolor fg": "38;2;" in text,
        "prompt char": "❯" in plain,
        "no banner": "version" not in plain.lower(),
        "status line": "custom" in plain and "test-model" in plain,
    }
    # Second run: launch with -c in an isolated HOME containing one prior session.
    resume_home = tempfile.mkdtemp(prefix="lacli-resume-smoke-")
    sessions = os.path.join(resume_home, ".local", "share", "lacli", "sessions")
    os.makedirs(sessions)
    with open(os.path.join(sessions, "prior.json"), "w") as _f:
        json.dump({
            "id": "prior-session",
            "cwd": ROOT,
            "updated": time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime()),
            "messages": [
                {"role": "user", "content": "previous fixture question"},
                {"role": "assistant", "content": "previous fixture answer"},
            ],
            "transcript": [
                {"role": "user", "text": "previous fixture question"},
                {"role": "assistant", "text": "previous fixture answer"},
            ],
        }, _f)

    pid2, fd2 = pty.fork()
    if pid2 == 0:
        os.environ["TERM"] = "xterm-256color"
        os.environ["LACLI_THEME"] = "dark"
        os.environ["XDG_CONFIG_HOME"] = XDG_ROOT
        os.environ["HOME"] = resume_home
        os.execvp("node", ["node", BIN, "-c"])
    else:
        output2 = bytearray()
        end = time.time() + 2.0
        while time.time() < end:
            r, _, _ = select.select([fd2], [], [], 0.1)
            if r:
                try:
                    chunk = os.read(fd2, 65536)
                except OSError:
                    break
                if not chunk:
                    break
                output2.extend(chunk)
        try:
            os.write(fd2, b"/quit\r")
        except OSError:
            pass
        try:
            os.close(fd2)
        except OSError:
            pass
        plain2 = strip_ansi(output2.decode("utf-8", "replace"))
        checks["-c resumes prior session"] = (
            "resumed lacli" in plain2
            and "previous fixture question" in plain2
            and "previous fixture answer" in plain2
        )

    ok = True
    for name, passed in checks.items():
        print(("PASS" if passed else "FAIL"), name)
        if not passed:
            ok = False
    sys.exit(0 if ok else 1)