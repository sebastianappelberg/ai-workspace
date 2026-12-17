#!/usr/bin/env python3
"""Whether the workbench can be reached through a web server in front of it.

  python3 deploy/check-proxy.py --app ai.example.com --preview preview.ai.example.com

Asks over HTTPS, as a browser does: the application's hostname and one below the
preview hostname must reach the workbench with the Host header as it was sent,
for requests and for WebSockets. It changes nothing and runs on any computer.

  --instance ID   the workbench that must answer: "instance" in
                  http://127.0.0.1:3000/api/front-door on its server
  --connect IP    go to this address instead of the one the hostnames have

Exit status: 0 when it all works, 1 when something does not, 2 for wrong usage,
3 when something could not be asked, because no connection was made, and 4 when
all works but the certificate for previews, which is not tested.
"""
import argparse
import base64
import json
import os
import socket
import ssl
import sys

PATH = "/api/front-door"
LIMIT = 5000  # The answer is far shorter, and what else comes back is not worth more memory.


class NotAsked(Exception):
    """No connection was made, so this says nothing about the proxy."""


class Refused(Exception):
    """The proxy ended the TLS handshake: it has no certificate for the name."""


class Failed(Exception):
    pass


def exchange(host, connect=None, upgrade=False, tls_name=None):
    """What came back for one request: its status, and its body or first WebSocket message."""
    name = tls_name or host
    try:
        connection = socket.create_connection((connect or name, 443), timeout=10)
    except OSError as error:
        raise NotAsked(f"no connection to {connect or name} port 443: {error}") from None
    with connection:
        context, known = ssl.create_default_context(), ssl.get_default_verify_paths()
        if not (context.cert_store_stats()["x509_ca"] or known.cafile or known.capath):
            raise NotAsked("this computer's Python has no certificate authorities to check a certificate with")
        try:
            stream = context.wrap_socket(connection, server_hostname=name)
        except ssl.SSLCertVerificationError as error:
            raise Failed(f"its certificate is not valid for {name}: {error.verify_message}") from None
        except (ssl.SSLError, OSError) as error:
            raise Refused(f"no TLS connection for {name}: {error}") from None
        with stream:
            lines = [f"GET {PATH} HTTP/1.1", f"Host: {host}", "User-Agent: ai-workspace-check"]
            if upgrade:
                key = base64.b64encode(os.urandom(16)).decode()
                lines += ["Connection: Upgrade", "Upgrade: websocket", "Sec-WebSocket-Version: 13", f"Sec-WebSocket-Key: {key}"]
            else:
                lines += ["Connection: close"]
            try:
                stream.sendall("\r\n".join([*lines, "", ""]).encode())
                return answer(stream.makefile("rb"), upgrade)
            except (OSError, ValueError) as error:
                raise Failed(f"the answer ended early: {error}") from None


def answer(file, upgrade):
    parts = file.readline(1000).split()
    if len(parts) < 2 or not parts[1].isdigit():
        raise Failed("the answer is not HTTP")
    status, headers = int(parts[1]), {}
    while (line := file.readline(10000).strip()):
        key, _, value = line.decode("latin-1").partition(":")
        headers[key.strip().lower()] = value.strip()
    if upgrade and status == 101:
        # One short text message, which a server sends unmasked.
        kind, length = file.read(2)
        if length == 126:
            length = int.from_bytes(file.read(2), "big")
        return status, file.read(length) if kind == 0x81 and length < LIMIT else b""
    if headers.get("transfer-encoding", "").lower() == "chunked":
        body = b""
        while len(body) < LIMIT and (size := int(file.readline(100).split(b";")[0] or b"0", 16)) > 0:
            body += file.read(min(size, LIMIT - len(body)))
            file.readline(10)
        return status, body
    return status, file.read(max(0, min(int(headers.get("content-length") or LIMIT), LIMIT)))


def check(host, instance, connect, upgrade, tls_name=None):
    status, body = exchange(host, connect, upgrade, tls_name)
    try:
        said = json.loads(body)
        came = said["product"] == "Hosted Agent Workbench" and said
    except (ValueError, KeyError, TypeError):
        came = None
    if upgrade and status != 101:
        raise Failed(f"a WebSocket was answered with HTTP status {status} instead of 101, so the proxy does not pass on the upgrade")
    if not came:
        raise Failed(f"HTTP status {status} came back, and not from the workbench"
                     + (", so the proxy works and the workbench behind it does not answer" if status in (502, 503, 504) else ""))
    if came["host"] != host:
        raise Failed(f"the workbench received the Host header {came['host']!r} instead of {host!r}, so the proxy does not keep it")
    if instance and came["instance"] != instance:
        raise Failed("another workbench answers, or another run of it: the hostname or the proxy leads to a different one")


def run(app, preview, instance=None, connect=None, say=print):
    """Says one line for each thing, and returns the exit status."""
    statuses = []

    def test(what, host, upgrade, tls_name=None):
        """Whether it works, or how the TLS connection was refused."""
        try:
            check(host, instance, connect, upgrade, tls_name)
        except Refused as error:
            return error
        except (NotAsked, Failed) as error:
            asked = isinstance(error, Failed)
            say(f"{'FAILED    ' if asked else 'NOT TESTED'}  {what}: {error}")
            statuses.append(1 if asked else 3)
            return False
        say(f"OK          {what}")
        return True

    def both(host, tls_name=None):
        over = f", over a connection for {tls_name}" if tls_name else ""
        works = test(f"https://{host}{over}", host, False, tls_name)
        if works is True:
            works = test(f"WebSocket to {host}{over}", host, True, tls_name)
        return works

    refused = both(app)
    if isinstance(refused, Refused):
        say(f"FAILED      https://{app}: {refused}")
        statuses.append(1)
    below = f"check.{preview}"
    refused = both(below)
    if isinstance(refused, Refused):
        # A proxy that obtains certificates on demand has none for a name that is
        # no session's, so what it does with the name is tested without one.
        works = both(below, app)
        if works is True:
            say(f"NOT TESTED  the certificate for names below {preview}: {refused}. A proxy that obtains certificates on demand is right "
                "to refuse this name, which is no session's: open a session's preview to see one work. "
                f"Any other lacks a certificate for *.{preview}")
            statuses.append(4)
        else:
            say(f"FAILED      https://{below}: {refused}")
            statuses.append(1)
    return next((status for status in (1, 3, 4) if status in statuses), 0)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--app", required=True)
    parser.add_argument("--preview", required=True)
    parser.add_argument("--instance")
    parser.add_argument("--connect", metavar="IP")
    args = parser.parse_args()
    return run(args.app, args.preview, args.instance, args.connect)


if __name__ == "__main__":
    sys.exit(main())
