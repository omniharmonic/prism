#!/usr/bin/env python3
"""Connect a Prism host install to a Hermes agent on the same Mac, for the Omni app.

    python3 link-hermes.py            # dry run: names the settings it would change
    python3 link-hermes.py --apply    # writes them (never prints a value that is a secret)

Two secrets must be the same on both sides: Hermes' API key (Prism calls Hermes with it) and the
Omni service token (Hermes' omni-bridge plugin calls Prism with it). An existing one is kept;
a missing one is generated here. Every other line of both files stays as it is, and both files
end up readable by you only (0600).
"""
import argparse
import os
import re
import secrets
import sys
import tempfile
from pathlib import Path

LOOPBACK = {"127.0.0.1", "localhost", "::1"}


def read(path):
    values = {}
    for line in path.read_text().splitlines() if path.exists() else []:
        m = re.match(r"\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$", line)
        if m:
            values[m.group(1)] = m.group(2).strip("\"'")
    return values


def write(path, changes):
    lines = path.read_text().splitlines() if path.exists() else []
    left = dict(changes)
    out = []
    for line in lines:
        m = re.match(r"\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=", line)
        if m and m.group(1) in changes:
            if m.group(1) in left:
                out.append("%s=%s" % (m.group(1), left.pop(m.group(1))))
            continue
        out.append(line)
    out += ["%s=%s" % kv for kv in left.items()]
    path = path.resolve()  # a linked .env stays a link
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), prefix=".env.")  # created 0600
    with os.fdopen(fd, "w") as f:
        f.write("\n".join(out) + "\n")
    os.replace(tmp, path)


def main():
    home = Path.home()
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--prism-prefix", default=str(home / "Library/Application Support/Prism/Host"))
    p.add_argument("--hermes-home", default=os.environ.get("HERMES_HOME") or str(home / ".hermes"))
    p.add_argument("--apply", action="store_true")
    a = p.parse_args()
    prism_env = Path(a.prism_prefix).expanduser() / "config/.env"
    hermes_home = Path(a.hermes_home).expanduser()
    if not prism_env.exists():
        sys.exit("No Prism install at %s: run `prism setup` first." % a.prism_prefix)
    if not hermes_home.is_dir():
        sys.exit("No Hermes at %s: install Hermes first." % hermes_home)
    hermes_env = hermes_home / ".env"
    prism, hermes = read(prism_env), read(hermes_env)

    # Omni needs TRUST_LOCAL, which is only safe while nothing but this Mac can reach the port.
    if prism.get("BIND_HOST", "127.0.0.1") not in LOOPBACK:
        sys.exit("Prism listens on the network (BIND_HOST). Omni needs it on 127.0.0.1 only; nothing was changed.")

    def shared(*found):
        return next((v for v in found if len(v or "") >= 16), None) or secrets.token_hex(32)

    api_key = shared(hermes.get("API_SERVER_KEY"), prism.get("OMNI_HERMES_KEY"))
    token = shared(prism.get("OMNI_SERVICE_TOKEN"), hermes.get("OMNI_SERVICE_TOKEN"))
    api_port = hermes.get("API_SERVER_PORT") or "8642"
    want = [
        ("Prism", prism_env, prism, {
            "OMNI_ENABLED": "true",
            "TRUST_LOCAL": "true",
            "OMNI_HERMES_URL": "http://127.0.0.1:" + api_port,
            "OMNI_HERMES_KEY": api_key,
            "OMNI_SERVICE_TOKEN": token,
        }),
        ("Hermes", hermes_env, hermes, {
            "API_SERVER_HOST": "127.0.0.1",
            "API_SERVER_PORT": api_port,
            "API_SERVER_KEY": api_key,
            "OMNI_SERVICE_TOKEN": token,
            "OMNI_GATEWAY_URL": "http://127.0.0.1:" + (prism.get("PORT") or "8787"),
        }),
    ]
    for name, path, have, values in want:
        changes = {k: v for k, v in values.items() if have.get(k) != v}
        print("%s (%s): %s" % (name, path, ", ".join(changes) or "nothing to change"))
        if a.apply and changes:
            write(path, changes)
    print("Written. Restart both: `prism restart`, then `hermes gateway restart`." if a.apply else "Dry run: nothing written. Add --apply.")


if __name__ == "__main__":
    main()
