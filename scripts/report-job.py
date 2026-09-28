#!/usr/bin/env python3
"""Report an existing scheduler's job without changing where it executes."""
import argparse
import json
import os
import selectors
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid


def report(url, monitor, token, event, run_id, output=""):
    body = json.dumps({"event": event, "runId": run_id, "output": output}).encode()
    request = urllib.request.Request(
        f"{url.rstrip('/')}/api/reports/{urllib.parse.quote(monitor, safe='')}",
        data=body,
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(request, timeout=20) as response:
        response.read(4096)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", default=os.getenv("WORKSPACE_URL"))
    parser.add_argument("--monitor", required=True)
    parser.add_argument("--max-output-bytes", type=int, default=16000)
    parser.add_argument("--timeout", type=float, default=0, help="Seconds; zero uses the external scheduler's timeout")
    parser.add_argument("command", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    command = args.command[1:] if args.command[:1] == ["--"] else args.command
    token = os.getenv("WORKSPACE_REPORT_TOKEN")
    if not args.url or not token or not command:
        parser.error("Provide --url (or WORKSPACE_URL), WORKSPACE_REPORT_TOKEN, and -- command")
    if not 1 <= args.max_output_bytes <= 16000 or args.timeout < 0:
        parser.error("Output limit must be 1..16000; timeout must be nonnegative")
    parsed = urllib.parse.urlparse(args.url)
    if parsed.scheme != "https" and not (parsed.scheme == "http" and parsed.hostname in ("localhost", "127.0.0.1", "::1")):
        parser.error("HTTPS is required except for local development")
    run_id = str(uuid.uuid4())
    try:
        report(args.url, args.monitor, token, "start", run_id)
    except (OSError, urllib.error.URLError) as error:
        print(f"Could not report job start ({type(error).__name__}); executing the scheduled command; run {run_id}.", file=sys.stderr)
    retained = bytearray()
    started = time.monotonic()
    timed_out = False
    # Do not give application monitoring credentials to the wrapped command.
    child_env = dict(os.environ)
    child_env.pop("WORKSPACE_REPORT_TOKEN", None)
    try:
        process = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=child_env, start_new_session=True)
        with selectors.DefaultSelector() as selector:
            selector.register(process.stdout, selectors.EVENT_READ, sys.stdout.buffer)
            selector.register(process.stderr, selectors.EVENT_READ, sys.stderr.buffer)
            while selector.get_map():
                if args.timeout and not timed_out and time.monotonic() - started > args.timeout:
                    import signal
                    os.killpg(process.pid, signal.SIGKILL)
                    timed_out = True
                for key, _ in selector.select(timeout=0.25):
                    chunk = os.read(key.fileobj.fileno(), 8192)
                    if not chunk:
                        selector.unregister(key.fileobj)
                        key.fileobj.close()
                        continue
                    key.data.write(chunk)
                    key.data.flush()
                    retained.extend(chunk)
                    del retained[:-args.max_output_bytes]
        exit_code = process.wait()
    except OSError as error:
        retained.extend(f"Command failed to start: {error}".encode())
        exit_code = 127
    output = retained[-args.max_output_bytes:].decode("utf-8", errors="replace")
    output += f"\n[exit={exit_code}; timed_out={str(timed_out).lower()}; tail retained]"
    try:
        report(args.url, args.monitor, token, "complete" if exit_code == 0 else "failure", run_id, output)
    except (OSError, urllib.error.URLError) as error:
        print(f"Could not report job result ({type(error).__name__}); run {run_id}. Check scheduler logs.", file=sys.stderr)
    return exit_code if exit_code >= 0 else 128 - exit_code


if __name__ == "__main__":
    sys.exit(main())
