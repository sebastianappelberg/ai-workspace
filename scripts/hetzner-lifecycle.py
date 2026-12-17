#!/usr/bin/env python3
"""Explicit operator tooling. Never install HCLOUD_TOKEN in the app or worker."""
import argparse
import datetime
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request


def api(method, path, data=None, missing_ok=False):
    token = os.environ.get("HCLOUD_TOKEN")
    if not token:
        raise RuntimeError("Set HCLOUD_TOKEN on your trusted operator machine")
    request = urllib.request.Request(
        "https://api.hetzner.cloud/v1" + path,
        method=method,
        data=json.dumps(data).encode() if data is not None else None,
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(request, timeout=45) as response:
            content = response.read()
            return json.loads(content) if content else {}
    except urllib.error.HTTPError as error:
        if missing_ok and error.code == 404:
            return None
        raise RuntimeError(f"Hetzner {method} {path}: HTTP {error.code}; inspect the Cloud Console before retrying") from None


def wait_action(action):
    for _ in range(450):
        result = api("GET", f"/actions/{action['id']}")["action"]
        if result["status"] == "success":
            return
        if result["status"] == "error":
            raise RuntimeError(f"Hetzner action {action['id']} failed: {result.get('error')}")
        time.sleep(2)
    raise RuntimeError("Action did not complete within 15 minutes; no deletion performed")


def available_image(image_id):
    image = api("GET", f"/images/{image_id}")["image"]
    if image["status"] != "available" or image["type"] != "snapshot":
        raise RuntimeError("A completed, available snapshot is required")
    return image


def snapshot(args):
    if Path(args.receipt).exists():
        raise RuntimeError("Receipt already exists; choose a new receipt path")
    if not re.fullmatch(r"[a-zA-Z0-9_.@:-]+", args.ssh) or args.ssh.startswith("-"):
        raise RuntimeError("Invalid SSH destination")
    server = api("GET", f"/servers/{args.server}")["server"]
    if server.get("volumes"):
        raise RuntimeError("This workflow only snapshots the boot disk; detach/back up volumes separately")
    # The snapshot must boot inert for the first restoration rehearsal; no duplicate jobs.
    subprocess.run([
        "ssh", "-o", "BatchMode=yes", args.ssh,
        "sudo /opt/ai-workspace/current/deploy/checkpoint.sh && "
        "sudo systemctl disable ai-workspace ai-workspace-worker && "
        # With --proxy external a Caddy there is the owner's.
        "{ sudo grep -qx PROXY=external /etc/ai-workspace/caddy.env; proxy=$?; "
        "[ $proxy -eq 0 ] || { [ $proxy -eq 1 ] && sudo systemctl disable caddy; }; } && sudo sync",
    ], check=True)
    wait_action(api("POST", f"/servers/{args.server}/actions/shutdown", {})["action"])
    for _ in range(120):
        if api("GET", f"/servers/{args.server}")["server"]["status"] == "off":
            break
        time.sleep(2)
    else:
        raise RuntimeError("Server did not shut down; snapshot not attempted")
    stamp = datetime.datetime.now(datetime.timezone.utc).isoformat()
    result = api("POST", f"/servers/{args.server}/actions/create_image", {
        "type": "snapshot", "description": f"AI Workspace checkpoint {stamp}",
        "labels": {"application": "ai-workspace"},
    })
    wait_action(result["action"])
    image = available_image(result["image"]["id"])
    receipt = {
        "server_id": args.server, "snapshot_id": image["id"], "created_at": stamp,
        "primary_ip_ids": [entry["id"] for entry in (server["public_net"].get("ipv4"), server["public_net"].get("ipv6")) if entry],
        "server_name": server["name"], "server_type": server["server_type"]["name"],
        "location": server["datacenter"]["location"]["name"],
    }
    descriptor = os.open(args.receipt, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, "w") as output:
        json.dump(receipt, output, indent=2)
    print(f"Verified snapshot {image['id']}; receipt {args.receipt}. Original server is off, not deleted.")
    print("Restore a rehearsal server and verify the checklist before running down.")


def restore(args):
    receipt = json.loads(Path(args.receipt).read_text())
    available_image(receipt["snapshot_id"])
    result = api("POST", "/servers", {
        "name": args.name, "server_type": receipt["server_type"], "location": receipt["location"],
        "image": receipt["snapshot_id"], "ssh_keys": [args.ssh_key],
        "public_net": {"enable_ipv4": True, "enable_ipv6": True},
        "start_after_create": True,
        "labels": {"application": "ai-workspace"},
    })
    wait_action(result["action"])
    server = api("GET", f"/servers/{result['server']['id']}")["server"]
    print(json.dumps({"restored_server_id": server["id"], "public_net": server["public_net"]}, indent=2))
    print("Services are disabled in this image. Rehearse restoration before reconnecting DNS or enabling the worker.")


def down(args):
    receipt = json.loads(Path(args.receipt).read_text())
    server_id, snapshot_id = receipt["server_id"], receipt["snapshot_id"]
    expected = f"DELETE:{server_id}:SNAPSHOT:{snapshot_id}"
    if args.confirm != expected or not args.restoration_tested:
        raise RuntimeError(f"Requires --restoration-tested and --confirm {expected} after successful restoration rehearsal")
    image = available_image(snapshot_id)
    if (image.get("created_from") or {}).get("id") != server_id:
        raise RuntimeError("Snapshot does not belong to the receipt's server")
    server = api("GET", f"/servers/{server_id}", missing_ok=True)
    if server:
        if server["server"]["status"] != "off":
            raise RuntimeError("Server must remain off since snapshot creation; create a new snapshot if it was restarted")
        result = api("DELETE", f"/servers/{server_id}")
        if result.get("action"):
            wait_action(result["action"])
    for ip_id in receipt["primary_ip_ids"]:
        result = api("GET", f"/primary_ips/{ip_id}", missing_ok=True)
        if result:
            if result["primary_ip"].get("assignee_id"):
                raise RuntimeError(f"IP {ip_id} is still assigned; refusing to delete it")
            api("DELETE", f"/primary_ips/{ip_id}")
    print(f"Server {server_id} and its recorded primary IPs removed. Snapshot {snapshot_id} remains billable.")
    print("Check Cloud Console for rehearsal servers, floating IPs, volumes, and other remaining charges.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    snap = commands.add_parser("snapshot")
    snap.add_argument("--server", required=True, type=int)
    snap.add_argument("--ssh", required=True, help="SSH destination for the same server; operator verifies identity")
    snap.add_argument("--receipt", required=True)
    recovery = commands.add_parser("restore")
    recovery.add_argument("--receipt", required=True)
    recovery.add_argument("--name", required=True)
    recovery.add_argument("--ssh-key", required=True, type=int)
    stop = commands.add_parser("down")
    stop.add_argument("--receipt", required=True)
    stop.add_argument("--restoration-tested", action="store_true")
    stop.add_argument("--confirm", required=True)
    args = parser.parse_args()
    try:
        {"snapshot": snapshot, "restore": restore, "down": down}[args.command](args)
    except (RuntimeError, OSError, subprocess.CalledProcessError, KeyError, ValueError) as error:
        print(f"Stopped: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
