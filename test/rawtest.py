#!/usr/bin/env python3
"""Minimal raw-mode stdin test: does a node program in a pty see written keys?"""
import os, pty, select, time, sys

pid, fd = pty.fork()
if pid == 0:
    os.execvp("node", ["node", "-e", """
process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.setEncoding('utf8');
let buf = '';
process.stdout.write('READY\\n');
process.stdin.on('data', (d) => {
  buf += d;
  process.stdout.write('GOT:' + JSON.stringify(d) + '\\n');
  if (d.includes('\\r') || d.includes('\\n')) {
    process.stdout.write('LINE:' + JSON.stringify(buf) + '\\n');
    buf = '';
  }
  if (d === '\\x04') process.exit(0);
});
"""])
else:
    output = bytearray()
    def drain(t=0.5):
        end = time.time() + t
        while time.time() < end:
            r, _, _ = select.select([fd], [], [], 0.1)
            if r:
                try: c = os.read(fd, 65536)
                except OSError: return
                if not c: return
                output.extend(c)
    drain(1.0)
    os.write(fd, b"hello\r")
    drain(0.8)
    os.write(fd, b"\x04")
    drain(0.5)
    try: os.close(fd)
    except OSError: pass
    text = output.decode("utf-8", "replace")
    print(text[-1500:])
    print("=== saw READY:", "READY" in text)
    print("=== saw GOT:", "GOT" in text)
    print("=== saw LINE:", "LINE" in text)