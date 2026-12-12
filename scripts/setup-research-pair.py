"""Provision a private two-Mac receiver. Each app still requires a separate opt-in."""
import argparse
import json
import os
import plistlib
import re
import secrets
import shlex
import stat
import subprocess
import sys
from pathlib import Path

PROJECT = Path(__file__).resolve().parents[1]
LAB = Path.home() / "Library/Application Support/@agy-mirage/desktop/research"
LABEL = "com.audrey.agy-mirage.expire-reports"

# The pairing secret travels only over stdin of the preexisting trusted SSH link.
PEER = """
from pathlib import Path
import os, stat, sys
d = Path.home() / 'Library/Application Support/@agy-mirage/desktop/research'
meta = d.lstat()
if (d.resolve() != d or not stat.S_ISDIR(meta.st_mode) or meta.st_uid != os.geteuid()
        or meta.st_mode & 0o077 or (d/'pair.json').exists()):
    raise SystemExit('Expected a private, unpaired research directory on the sender')
if sys.argv[1] == 'install':
    os.umask(0o077)
    payload = sys.stdin.buffer.read(1025)
    if not 0 < len(payload) <= 1024:
        raise SystemExit('Invalid pairing')
    with (d/'pair.json').open('xb') as f:
        f.write(payload)
"""


def create(path: Path, data: bytes) -> None:
    with path.open("xb") as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())


def install_transport(receiver: Path, alias: str) -> None:
    # A per-login socket-activated worker. It accepts no commands, paths or
    # destination from clients. SSH and nc only transport the paired protocol.
    if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}", alias):
        raise ValueError("Invalid SSH host alias")
    label = "com.audrey.agy-mirage.collect-reports"
    job = Path.home() / "Library/LaunchAgents" / (label + ".plist")
    path = receiver / "collect.sock"
    if len(os.fsencode(path)) >= 104 or path.exists():
        raise ValueError("Unavailable socket path")
    program = ["/usr/bin/ssh", "-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
               "-o", "ConnectTimeout=6", "-o", "ForwardAgent=no", "-o", "ClearAllForwardings=yes",
               "-o", "RequestTTY=no", "-o", "ServerAliveInterval=8", "-o", "ServerAliveCountMax=1",
               alias, 'exec /usr/bin/nc -U "$HOME/Library/Application Support/@agy-mirage/desktop/research/pair.sock"']
    create(job, plistlib.dumps(dict(
        Label=label, ProgramArguments=program, ProcessType="Background", StandardErrorPath="/dev/null",
        inetdCompatibility=dict(Wait=False), Sockets=dict(Listener=dict(
            SockPathName=str(path), SockType="stream", SockPathMode=0o600)))))
    subprocess.run(["/bin/launchctl", "bootstrap", "gui/" + str(os.getuid()), str(job)], check=True)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--peer", required=True, help="Previously trusted SSH alias")
    parser.add_argument("--receiver", required=True, help="Display name shown on both devices")
    parser.add_argument("--wheel", type=Path, required=True, help="Trusted Feedback Lab 0.2.0 wheel")
    args = parser.parse_args()
    if sys.platform != "darwin" or sys.version_info[:2] != (3, 11):
        parser.error("Requires macOS and Python 3.11")
    if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}", args.peer):
        parser.error("Use an SSH host alias")
    if not re.fullmatch(r"[a-zA-Z0-9 ._-]{1,48}", args.receiver):
        parser.error("Use a short display name")
    if not args.wheel.is_file() or args.wheel.name != "feedback_lab-0.2.0-py3-none-any.whl":
        parser.error("Expected a local Feedback Lab 0.2.0 wheel")
    os.umask(0o077)
    ssh = ["/usr/bin/ssh", "-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
           "-o", "ConnectTimeout=8", "-o", "ForwardAgent=no", "-o", "ClearAllForwardings=yes",
           args.peer, "/usr/bin/python3 -I -c " + shlex.quote(PEER)]
    receiver = LAB / "receiver"
    agents = Path.home() / "Library/LaunchAgents"
    job = agents / (LABEL + ".plist")
    meta = LAB.lstat()
    if (LAB.resolve() != LAB or not stat.S_ISDIR(meta.st_mode) or meta.st_uid != os.geteuid()
            or meta.st_mode & 0o077 or (LAB/"pair.json").exists() or receiver.exists() or job.exists()):
        parser.error("Expected a private, unpaired research directory on the receiver")
    subprocess.run(ssh + ["check"], input=b"", check=True, timeout=15)
    receiver.mkdir(mode=0o700)
    venv = receiver / "venv"
    python = venv / "bin/python"
    subprocess.run(["uv", "venv", "--offline", "--python", str(Path(sys.executable).resolve()), str(venv)], check=True)
    subprocess.run(["uv", "pip", "install", "--offline", "--python", str(python), str(args.wheel.resolve())], check=True)
    helper = receiver / "ingest.py"
    question = "research-delivery-question.json"
    create(helper, (PROJECT / "scripts/research-inbox.py").read_bytes())
    create(receiver / question, (PROJECT / "apps/desktop/src" / question).read_bytes())
    command = [str(python), "-I", str(helper)]
    if json.loads(subprocess.check_output(command + ["status"]))["decision"] != "empty":
        raise ValueError("Unexpected inbox")
    # Local expiry only, including while the desktop app is closed. No network
    # or permission to collect or hand off reports in this job.
    agents.mkdir(exist_ok=True)
    create(job, plistlib.dumps(dict(Label=LABEL, ProgramArguments=command + ["purge"],
           StartInterval=3600, RunAtLoad=True, ProcessType="Background",
           StartCalendarInterval=dict(Minute=0), StandardOutPath="/dev/null", StandardErrorPath="/dev/null")))
    subprocess.run(["/bin/launchctl", "bootstrap", "gui/" + str(os.getuid()), str(job)], check=True)
    install_transport(receiver, args.peer)
    pair = dict(key=secrets.token_hex(32), receiver=args.receiver)
    create(LAB / "pair.json", json.dumps(dict(pair, role="receiver", peer=args.peer)).encode())
    subprocess.run(ssh + ["install"], input=json.dumps(dict(pair, role="sender")).encode(),
                   check=True, timeout=15)
    print("Paired. Restart Mirage on each Mac. Both delivery switches remain off until enabled.")


if __name__ == "__main__":
    main()
