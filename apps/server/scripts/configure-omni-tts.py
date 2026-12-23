#!/usr/bin/env python3
"""Named Mini rollout helper: dry run by default, nonsensitive TTS values only.
Does not restart services or read Keychain. deploy.sh retains environment rendering.
The Omni voice token is only ever a Keychain *reference* (--omni-voice-token-ref writes
OMNI_TTS_OMNI_VOICE_TOKEN=@keychain, rendered by secrets.sh); the value is never accepted.
"""
import argparse
import datetime
import os
import re
import shutil
import tempfile
from pathlib import Path
from urllib.parse import urlsplit

parser = argparse.ArgumentParser()
parser.add_argument("--server-dir", type=Path, required=True)
parser.add_argument("--kokoro-executable", type=Path)
parser.add_argument("--kokoro-cache", type=Path)
parser.add_argument("--omni-voice-url")
parser.add_argument("--omni-voice-token-ref", action="store_true", help="write OMNI_TTS_OMNI_VOICE_TOKEN=@keychain (a reference, never a value)")
parser.add_argument("--apply", action="store_true")
args = parser.parse_args()
values = {}
if bool(args.kokoro_executable) != bool(args.kokoro_cache):
    parser.error("supply both Kokoro paths")
if args.kokoro_executable:
    values.update(OMNI_TTS_KOKORO_EXECUTABLE=str(args.kokoro_executable), OMNI_TTS_KOKORO_CACHE=str(args.kokoro_cache))
path_values = dict(values)
if args.omni_voice_url:
    # Same rule as the provider: https on *.ts.net, or http on loopback; no credentials/query/fragment.
    try:
        parts = urlsplit(args.omni_voice_url)
        host = (parts.hostname or "").lower()
        parts.port
    except ValueError:
        parser.error("invalid Omni voice URL")
    tailnet = parts.scheme == "https" and host.endswith(".ts.net") and len(host) > len(".ts.net")
    loopback = parts.scheme == "http" and host in ("localhost", "127.0.0.1", "::1")
    if not (tailnet or loopback) or parts.username or parts.password or parts.query or parts.fragment or not re.fullmatch(r"[A-Za-z0-9_./:\[\]-]+", args.omni_voice_url):
        parser.error("Omni voice URL must be https on a *.ts.net host or http on loopback, without credentials, query or fragment")
    values["OMNI_TTS_OMNI_VOICE_URL"] = args.omni_voice_url.rstrip("/")
if args.omni_voice_token_ref:
    values["OMNI_TTS_OMNI_VOICE_TOKEN"] = "@keychain"
if not values:
    parser.error("select Kokoro or Omni voice configuration")
for path in [args.server_dir, *map(Path, path_values.values())]:
    if not path.is_absolute() or not path.exists() or not re.fullmatch(r"/[A-Za-z0-9_./-]+", str(path)):
        parser.error("existing absolute paths with no dotenv metacharacters required")
if args.kokoro_executable and (not args.kokoro_executable.is_file() or not os.access(args.kokoro_executable, os.X_OK) or not args.kokoro_cache.is_dir()):
    parser.error("executable Kokoro worker and cache directory required")
target = args.server_dir / (".env.tmpl" if (args.server_dir / ".env.tmpl").exists() else ".env")
if target.is_symlink() or not target.is_file():
    parser.error("regular existing environment/template file required")
lines = target.read_text().splitlines(keepends=True)
for key in values:
    matches = [line for line in lines if re.match(r"^(?:export\s+)?" + key + r"\s*=", line)]
    if len(matches) > 1:
        parser.error("duplicate TTS setting; resolve through rollout review")
print("target=" + str(target))
for key, value in values.items():
    print(key + "=" + value)
if not args.apply:
    print("dry_run=true; no files changed; no restart")
    raise SystemExit(0)
backup = args.server_dir / ("omni-tts-config-backups/" + datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%S.%fZ"))
backup.mkdir(parents=True, mode=0o700)
os.chmod(backup.parent, 0o700)
for name in (".env", ".env.tmpl"):
    source = args.server_dir / name
    if source.is_symlink():
        parser.error("symlink environment refused")
    if source.exists():
        shutil.copyfile(source, backup / name)
        os.chmod(backup / name, 0o600)
updated = []
seen = set()
for line in lines:
    replaced = False
    for key, value in values.items():
        if re.match(r"^(?:export\s+)?" + key + r"\s*=", line):
            updated.append(key + "=" + value + "\n")
            seen.add(key)
            replaced = True
            break
    if not replaced:
        updated.append(line)
if updated and not updated[-1].endswith("\n"):
    updated[-1] += "\n"
for key, value in values.items():
    if key not in seen:
        updated.append(key + "=" + value + "\n")
fd, temporary = tempfile.mkstemp(prefix=".omni-tts-env-", dir=args.server_dir)
try:
    with os.fdopen(fd, "w") as output:
        output.write("".join(updated))
        output.flush()
        os.fsync(output.fileno())
    os.chmod(temporary, 0o600)
    os.replace(temporary, target)
finally:
    if os.path.exists(temporary):
        os.unlink(temporary)
print("backup=" + str(backup))
print("applied=true; no restart; deploy.sh renders template when present")
