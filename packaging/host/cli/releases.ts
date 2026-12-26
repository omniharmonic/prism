/**
 * The published Prism hosts on GitHub, for `prism update` without a file (docs/host-bundle.md
 * § Update and rollback). This only finds and downloads: whether a download may be installed is
 * decided by the update itself (signature, checksum, version gate), exactly as for a file the
 * person brought. Downloads go through macOS's curl, HTTPS only (redirects too), without ~/.curlrc.
 */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CliError, EXIT } from "./exit-codes";
import { maxVersion } from "./semver";

export const RELEASES_API = "https://api.github.com/repos/omniharmonic/prism/releases?per_page=100";
export const RELEASE_DOWNLOADS = "https://github.com/omniharmonic/prism/releases/download";

/** Fetch `url` into `file`; null = done, else why not. */
export type Download = (url: string, file: string) => Promise<string | null>;

export const curlArgs = (url: string, file: string): string[] => ["-q", "--proto", "=https", "--tlsv1.2", "-fsSL", "--retry", "2", "--connect-timeout", "20", "--speed-limit", "1000", "--speed-time", "60", "-o", file, "--", url];

export const curlDownload: Download = (url, file) =>
  new Promise((done) => {
    const c = spawn("/usr/bin/curl", curlArgs(url, file), { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    c.stderr.on("data", (d) => (err += d));
    c.on("error", (e) => done(e.message));
    c.on("close", (code) => done(code === 0 ? null : err.trim().split("\n").at(-1) || `curl ended with ${code}`));
  });

/** The newest published `prism-host-vX.Y.Z` in GitHub's list: never a draft, a pre-release or another app. */
export function newestHost(list: unknown): string | null {
  const versions = (Array.isArray(list) ? list : []).flatMap((r: { tag_name?: unknown; draft?: unknown; prerelease?: unknown } | null) => {
    const m = r && r.draft === false && r.prerelease === false ? /^prism-host-v(\d+\.\d+\.\d+)$/.exec(String(r.tag_name)) : null;
    return m ? [m[1]!] : [];
  });
  return maxVersion(...versions);
}

const failed = (what: string, why: string): never => {
  throw new CliError(EXIT.ERROR, `${what} (${why}). Nothing was changed. Check the connection and try again.`);
};

export async function findNewestHost(download: Download, dir: string): Promise<string> {
  const file = join(dir, "releases.json");
  const why = await download(RELEASES_API, file);
  if (why) failed("the newest version could not be looked up at GitHub", why);
  let list: unknown;
  try {
    list = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    failed("the newest version could not be looked up at GitHub", "its answer could not be read");
  }
  return newestHost(list) ?? failed("the newest version could not be looked up at GitHub", "no published Prism host in its answer");
}

/** The release's tarball with SHA256SUMS and its signature beside it (where the update looks for them). */
export async function downloadHost(download: Download, version: string, dir: string): Promise<string> {
  const tarball = `prism-host-${version}-darwin-arm64.tar.gz`;
  for (const f of ["SHA256SUMS", "SHA256SUMS.minisig", tarball]) {
    const why = await download(`${RELEASE_DOWNLOADS}/prism-host-v${version}/${f}`, join(dir, f));
    if (why) failed(`${f} of Prism ${version} could not be downloaded`, why);
  }
  return join(dir, tarball);
}
