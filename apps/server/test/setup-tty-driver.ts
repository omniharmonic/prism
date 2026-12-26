/**
 * Run by host-setup-guided.test.ts in a real terminal (expect): the CLI's own main() on a made-up
 * Mac (setup-world.ts) in the folder argv[2]. `curl` there writes a "bun installer" and that `bun`
 * installs the fake Parachute, so the real pinned commands run and reach nothing outside the folder.
 * The seed uses the global fetch, so that is the made-up one too.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../../../packaging/host/cli/main";
import { FAKE_HUB, FAKE_VAULT, ctxFor, world } from "./setup-world";

const [root, ...argv] = process.argv.slice(2) as [string, ...string[]];
const w = world({}, root);
globalThis.fetch = ctxFor(w).fetch as unknown as typeof fetch;

const bin = join(root, "fake-bin");
mkdirSync(bin);
writeFileSync(join(bin, "hub"), FAKE_HUB, { mode: 0o755 });
writeFileSync(join(bin, "vault"), FAKE_VAULT, { mode: 0o755 });
writeFileSync(join(bin, "fake-bun"), `#!/bin/sh\necho "bun $*" >>"$HOME/calls"\ncp "${bin}/hub" "$HOME/.bun/bin/parachute"\ncp "${bin}/vault" "$HOME/.bun/bin/parachute-vault"\necho "installed @openparachute/hub, @openparachute/vault"\n`, { mode: 0o755 });
writeFileSync(join(bin, "curl"), `#!/bin/sh\necho "curl $*" >>"$HOME/calls"\n[ ! -e "${root}/offline" ] || { echo "curl: (6) Could not resolve host: bun.sh" >&2; exit 6; }\necho 'mkdir -p "$HOME/.bun/bin"; cp "${bin}/fake-bun" "$HOME/.bun/bin/bun"; echo "bun was installed"'\n`, { mode: 0o755 });
// What the guided setup runs gets this process's environment.
process.env.HOME = w.home;
process.env.PATH = `${bin}:/usr/bin:/bin`;

const ctx = ctxFor(w);
ctx.openUrl = async () => {
  // The browser: the person signs in there and sets a password, unless told not to.
  if (!existsSync(join(root, "no-signin"))) w.checklist.find((s) => s.id === "owner")!.done = true;
};
main(["setup", ...argv], ctx).then((code) => process.exit(code));
