#!/bin/bash
# Install a Prism Server on this Mac, or update the one that is here:
#
#   curl -fsSL https://prism.pub/install.sh | bash
#   curl -fsSL https://prism.pub/install.sh | bash -s -- --for comms   # only what these apps need
#   curl -fsSL https://prism.pub/install.sh | bash -s -- --dry-run     # say what it would do
#   curl -fsSL https://prism.pub/install.sh | bash -s -- --no-setup    # download and check only
#
# It downloads the newest Prism host bundle from GitHub, checks it, unpacks it into ~/Prism,
# puts the setup skills for Claude Code beside it, and starts `prism setup`. It never uses sudo.
#
# Is an older Prism already installed? Then it asks whether to update, and only after a yes
# downloads and checks the new version in the same way and hands it to the installed Prism's own
# `prism update`, which checks the signature again, makes a backup, and goes back by itself if the
# new version does not start. Without a terminal, or without a yes, nothing is changed.
# Installed, but the setup was not finished? Then it offers to go on with it.
#
# Settings (environment variables):
#   PRISM_DIR=/path        where to unpack (default: ~/Prism)
#   PRISM_VERSION=X.Y.Z    this version instead of the newest
#
# What is checked, in this order (anything that does not match stops the install or update):
#   1. the bundle's SHA-256 is the one in the release's SHA256SUMS;
#   2. the Node.js inside the bundle carries the publisher's Apple Developer ID signature
#      (macOS's own codesign, the team pinned below), so it can be trusted to run step 3;
#   3. SHA256SUMS is signed (minisign) by Prism's release key, pinned below, for this version.
# What is not: this script itself, which you trust because it came from prism.pub over HTTPS, and
# the setup skills when a release does not carry them (they then come from GitHub over HTTPS, at
# the commit the signature names).
#
# Everything is a function, called on the last line: a download that is cut off runs nothing.
# Source: https://github.com/omniharmonic/prism/blob/main/site/install.sh (AGPL-3.0-only)

say() { printf '%s\n' "$*"; }
die() {
  printf '\nPrism was not %s: %s\n' "${doing:-installed}" "$*" >&2
  if [ "${doing:-}" = updated ]; then printf 'Prism %s is still here, unchanged.\n' "$current" >&2; fi
  exit 1
}

prism_cleanup() {
  if [ -n "${PRISM_TMP:-}" ]; then rm -rf "$PRISM_TMP"; fi
  PRISM_TMP=""
}

usage() {
  say "Install a Prism Server on this Mac, or update the one that is here (it asks first)."
  say ""
  say "  curl -fsSL https://prism.pub/install.sh | bash"
  say "  curl -fsSL https://prism.pub/install.sh | bash -s -- [--for APPS] [--dry-run] [--no-setup]"
  say ""
  say "  --for APPS   the apps you want: prism, comms, omni, minutes (commas between them)."
  say "               Run it again with another app to add that one."
  say "  --dry-run    say what would happen; change nothing"
  say "  --no-setup   download, check and unpack, but do not start the setup (or an update)"
  say ""
  say "  PRISM_DIR=/path       where to unpack (default: ~/Prism)"
  say "  PRISM_VERSION=X.Y.Z   this version instead of the newest"
}

# fetch URL FILE [quiet]
fetch() {
  if [ "${3:-}" != quiet ] && [ -t 2 ]; then
    curl --proto "$CURL_PROTO" --tlsv1.2 -fL --retry 2 --connect-timeout 20 --progress-bar -o "$2" "$1"
  else
    curl --proto "$CURL_PROTO" --tlsv1.2 -fsSL --retry 2 --connect-timeout 20 -o "$2" "$1"
  fi
}

check_mac() {
  [ "$(uname -s)" = Darwin ] || die "a Prism Server runs on a Mac; this is $(uname -s)."
  # Under Rosetta, uname says x86_64 on Apple silicon; the hardware flag does not.
  if [ "$(uname -m)" != arm64 ] && [ "$(sysctl -n hw.optional.arm64 2>/dev/null || true)" != 1 ]; then
    die "it needs a Mac with Apple silicon (M1 or newer). This Mac has an Intel processor."
  fi
  macos=$(sw_vers -productVersion)
  case ${macos%%.*} in
    '' | *[!0-9]*) die "could not read this Mac's macOS version." ;;
  esac
  [ "${macos%%.*}" -ge 14 ] || die "it needs macOS 14 or newer. This Mac has macOS $macos; update it in System Settings, General, Software Update."
  [ "$(id -u)" != 0 ] || die "run this as yourself, without sudo."
}

# The newest published prism-host-vX.Y.Z → $version. The repository's "latest" release is the Mac
# app, so the list is read instead (plutil, part of macOS, reads the JSON).
find_version() {
  list="$PRISM_TMP/releases.json"
  fetch "$API_URL" "$list" quiet || return 1
  i=0
  found=""
  while [ "$i" -lt 100 ]; do
    tag=$(plutil -extract "$i.tag_name" raw -o - "$list" 2>/dev/null) || break
    draft=$(plutil -extract "$i.draft" raw -o - "$list" 2>/dev/null) || draft=true
    pre=$(plutil -extract "$i.prerelease" raw -o - "$list" 2>/dev/null) || pre=true
    if [ "$draft" = false ] && [ "$pre" = false ]; then
      found="$found$tag
"
    fi
    i=$((i + 1))
  done
  version=$(printf '%s' "$found" | sed -n 's/^prism-host-v\([0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\)$/\1/p' | sort -t. -k1,1n -k2,2n -k3,3n | tail -n 1)
  [ -n "$version" ]
}

# check_apps: only the four names, each once; $apps is then like comms,omni.
check_apps() {
  picked=$(printf '%s' "$apps" | tr '[:upper:]' '[:lower:]' | tr ', ' '\n\n' | sed '/^$/d')
  apps=""
  [ -n "$picked" ] || die "--for needs an app: prism, comms, omni or minutes."
  for app in $picked; do
    case $app in
      prism | comms | omni | minutes) ;;
      *) die "--for knows prism, comms, omni and minutes, not that name." ;;
    esac
    case ,$apps, in
      *,"$app",*) ;;
      *) apps="$apps${apps:+,}$app" ;;
    esac
  done
}

# Does this Prism's setup know --for? Versions up to 0.9.8 do not.
knows_for() { "$1" help </dev/null 2>/dev/null | grep -q -e '--for '; }

# older A B: is version A lower than B? (X.Y.Z both)
older() {
  [ "$1" != "$2" ] && [ "$(printf '%s\n' "$1" "$2" | sort -t. -k1,1n -k2,2n -k3,3n | head -n 1)" = "$1" ]
}

# go_on: "Go on with the setup now?" for an install that is not ready. Returns 1 when it did nothing,
# else leaves how it went in $code.
go_on() {
  if [ "$dry_run" = yes ] || [ "$setup" = no ] || ! have_terminal || ! unfinished; then return 1; fi
  say "It is not ready yet: the setup was not finished, or the server is not running."
  printf 'Go on with the setup now? [Y/n] '
  IFS= read -r answer </dev/tty || answer=no
  case $answer in
    '' | [yY] | [yY][eE][sS]) start_setup "$HOST/bin/prism" setup --prefix "$HOST" || true ;;
    *)
      say ""
      return 1
      ;;
  esac
}

# add_apps: the setup for the apps of --for. Returns 1 when it did nothing, else
# leaves how it went in $code.
add_apps() {
  if [ -z "$apps" ] || [ "$dry_run" = yes ] || [ "$setup" = no ] || ! have_terminal || ! knows_for "$HOST/bin/prism"; then return 1; fi
  say "Setting it up for: $apps"
  start_setup "$HOST/bin/prism" setup --for "$apps" --prefix "$HOST" || true
}

# An install that is already here: offer the update, then the setup for the apps of --for; or say
# how to do it. Changes nothing itself.
already_installed() {
  current=$(plutil -extract current raw -o - "$HOST/state.json" 2>/dev/null) || current=""
  cli="\"$HOST/bin/prism\""
  code=0
  # A version this cannot compare (a development build) is not offered anything, only told how.
  plain=no
  if printf '%s\n' "$current" | grep -q -E '^[0-9]+\.[0-9]+\.[0-9]+$'; then plain=yes; fi
  say "Prism ${current:+$current }is already installed on this Mac."
  if [ -z "$apps" ] && go_on; then return "$code"; fi
  if [ -z "$version" ]; then find_version || version=""; fi
  if [ -z "$version" ]; then
    says="The newest version could not be looked up (is this Mac online?). Nothing was changed."
  elif [ "$version" = "$current" ]; then
    says="It is the newest version. Nothing was changed."
  elif [ "$plain" = yes ] && older "$version" "$current"; then
    says="It is newer than $version. Nothing was changed: this never goes back to an older version."
  else
    says=""
    if [ "$plain" = yes ] && [ "$dry_run" = no ] && [ "$setup" = yes ] && have_terminal; then
      say ""
      say "The update checks the download's signature, makes a backup, and goes back to $current by"
      say "itself if $version does not start. Prism is away for a moment while it restarts."
      printf 'Update Prism %s to %s now? [y/N] ' "$current" "$version"
      IFS= read -r answer </dev/tty || answer=""
      case $answer in
        [yY] | [yY][eE][sS])
          run_update
          if add_apps; then return "$code"; fi
          return 0
          ;;
      esac
      say ""
    fi
  fi
  if add_apps; then return "$code"; fi
  if [ -n "$says" ]; then
    say "$says"
  else
    say "Nothing was changed. To update to $version (it checks the signature, keeps a backup and goes"
    say "back if the new version does not start), paste this:"
    say ""
    say "  cd \"\$(mktemp -d)\""
    say "  for f in prism-host-$version-darwin-arm64.tar.gz SHA256SUMS SHA256SUMS.minisig; do"
    say "    curl -fLO $DOWNLOAD_URL/prism-host-v$version/\$f"
    say "  done"
    say "  $cli update prism-host-$version-darwin-arm64.tar.gz"
  fi
  say ""
  choose=""
  if [ -n "$apps" ]; then
    if knows_for "$HOST/bin/prism"; then
      choose=" --for $apps"
    else
      say "Choosing apps ($apps) needs a newer Prism than ${current:-this one}. Update first, then paste the same line again."
      say ""
      if go_on; then return "$code"; fi
    fi
  fi
  say "To finish or repeat the setup:      $cli setup$choose"
  say "To see what is ready:               $cli status"
}

# The download of a fresh install, checked the same way, given to the INSTALLED Prism's own update.
# Every release so far takes the file's name and reads SHA256SUMS and its signature beside it.
run_update() {
  doing=updated
  name_release
  say ""
  get_bundle
  say "Updating (this can take a few minutes)"
  code=0
  PATH="$user_path" "$HOST/bin/prism" update --prefix "$HOST" "$PRISM_TMP/$tarball" </dev/tty >"$PRISM_TMP/result" || code=$?
  why=$(sed -n 's/^reason: //p' "$PRISM_TMP/result")
  backup=$(sed -n 's/^backup: //p' "$PRISM_TMP/result")
  say ""
  case $code in
    0)
      say "Prism is updated: $current to $version."
      if grep -q '^status: swapped_unmanaged' "$PRISM_TMP/result"; then
        say "You start this server yourself, so restart it now: $cli run server"
      fi
      add_skills "$PRISM_TMP/unpacked/$name"
      ;;
    7) say "Prism $version did not start properly, so this Mac is back on $current, which is running." ;;
    8) say "Prism $version did not start properly, and neither did $current after going back." ;;
    4 | 5 | 6) say "Prism was not updated. $current is still here, unchanged." ;;
    *)
      if grep -q '^status: backup_failed' "$PRISM_TMP/result"; then
        say "Prism was not updated. $current is still here, unchanged."
      else
        say "The update stopped before it was done. To see where this Mac stands: $cli status"
      fi
      ;;
  esac
  if [ -n "$why" ]; then say "Why: $why"; fi
  if [ -n "$backup" ]; then say "Backup from before the update: $backup"; fi
  if [ "$code" = 8 ]; then say "To see what went wrong: $cli logs"; fi
  if [ "$code" != 0 ]; then
    say "If it keeps happening, tell us: $ISSUES_URL"
    exit "$code"
  fi
  say "To see what is ready: $cli status"
}

# verify_bundle: steps 1 to 3 of the header. Sets $commit (the one the signature names).
verify_bundle() {
  want=$(awk -v f="$tarball" '$2 == f || $2 == "*" f { print $1 }' "$PRISM_TMP/SHA256SUMS")
  case $want in
    '' | *[!0-9a-f]*) die "the release's SHA256SUMS does not list $tarball." ;;
  esac
  got=$(shasum -a 256 "$PRISM_TMP/$tarball" | awk '{ print $1 }')
  [ "$got" = "$want" ] || die "the download does not match its checksum, so it was thrown away. Try again; if it keeps happening, tell us: $ISSUES_URL"

  # One folder, nothing outside it.
  tar -tzf "$PRISM_TMP/$tarball" >"$PRISM_TMP/files" || die "the download is damaged. Try again."
  if grep -q -v "^$name/" "$PRISM_TMP/files" || grep -q -E '(^|/)\.\.(/|$)' "$PRISM_TMP/files"; then
    die "the download has files it should not have. Tell us: $ISSUES_URL"
  fi
  mkdir "$PRISM_TMP/unpacked"
  tar -xzf "$PRISM_TMP/$tarball" -C "$PRISM_TMP/unpacked" || die "the download could not be unpacked. Is the disk full?"

  node="$PRISM_TMP/unpacked/$name/runtime/node/bin/node"
  codesign --verify --strict -R "$NODE_REQUIREMENT" "$node" >/dev/null 2>&1 ||
    die "the program in the download is not signed by Prism's publisher, so it was thrown away. Tell us: $ISSUES_URL"

  # The same check as `prism update` (packaging/host/cli/minisign.ts), with the key from this script.
  commit=$(
    env -i PATH=/usr/bin:/bin "$node" - "$PRISM_TMP/SHA256SUMS" "$PRISM_TMP/SHA256SUMS.minisig" "$RELEASE_KEY" "$version" <<'JS'
const { createHash, createPublicKey, verify } = require("node:crypto");
const { readFileSync } = require("node:fs");
const [sums, sigFile, key, version] = process.argv.slice(2);
const no = (why) => { console.error("  " + why); process.exit(1); };
const pub = Buffer.from(key, "base64");
const lines = readFileSync(sigFile, "utf8").trimEnd().split("\n");
if (lines.length !== 4 || !lines[2].startsWith("trusted comment: ")) no("the signature file is not a minisign signature");
const sig = Buffer.from(lines[1], "base64");
const globalSig = Buffer.from(lines[3], "base64");
const comment = lines[2].slice("trusted comment: ".length);
if (pub.length !== 42 || sig.length !== 74 || globalSig.length !== 64) no("the signature file is damaged");
if (sig.subarray(0, 2).toString("latin1") !== "ED") no("an old kind of signature");
if (!sig.subarray(2, 10).equals(pub.subarray(2, 10))) no("signed with another key");
const k = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: pub.subarray(10).toString("base64url") }, format: "jwk" });
const digest = createHash("blake2b512").update(readFileSync(sums)).digest();
if (!verify(null, digest, k, sig.subarray(10))) no("the signature does not match");
if (!verify(null, Buffer.concat([sig.subarray(10), Buffer.from(comment)]), k, globalSig)) no("the signature's comment does not match");
const [what, signedVersion, commit] = comment.split(" ");
if (what !== "prism-host" || signedVersion !== version) no("the signature is for another version");
console.log(/^[0-9a-f]{40}$/.test(commit || "") ? commit : "");
JS
  ) || die "the release's signature could not be confirmed, so the download was thrown away. Tell us: $ISSUES_URL"
}

# name_release: the names of $version's files.
name_release() {
  name="prism-host-$version-darwin-arm64"
  tarball="$name.tar.gz"
  release="$DOWNLOAD_URL/prism-host-v$version"
}

# Download $version and check it; it is then in $PRISM_TMP, packed and unpacked.
get_bundle() {
  say "Downloading Prism Server $version (about 80 MB)"
  for f in SHA256SUMS SHA256SUMS.minisig; do
    fetch "$release/$f" "$PRISM_TMP/$f" quiet || die "could not download $f of version $version. Check the connection, and that this version exists."
  done
  fetch "$release/$tarball" "$PRISM_TMP/$tarball" || die "the download stopped. Check the connection and try again."
  say "Checking it"
  verify_bundle
  say "  The checksum, the release signature and the publisher's Apple signature are right."
}

# add_skills BUNDLE: the prism-setup skills (what Claude Code reads to help) → $dir/.claude/skills.
add_skills() {
  from="$1/share/skills"
  if [ ! -d "$from/prism-setup" ]; then
    # Releases up to 0.9.6 do not carry them.
    from="$PRISM_TMP/source"
    mkdir -p "$from"
    if ! fetch "$SOURCE_URL/${commit:-prism-host-v$version}.tar.gz" "$PRISM_TMP/source.tar.gz" quiet ||
      ! tar -xzf "$PRISM_TMP/source.tar.gz" -C "$from" --strip-components 3 '*/.claude/skills/prism-setup*' 2>/dev/null; then
      say "  Could not get the setup skills for Claude Code; the setup works without them."
      return 0
    fi
  fi
  mkdir -p "$dir/.claude/skills"
  for skill in "$from"/prism-setup*; do
    [ -d "$skill" ] || continue
    rm -rf "$dir/.claude/skills/${skill##*/}"
    cp -R "$skill" "$dir/.claude/skills/"
  done
  skills=yes
}

# ways_on [finished]: how to go on from here, or (finished) what can come next.
ways_on() {
  if [ -d "$dir/.claude/skills/prism-setup" ]; then skills=yes; fi
  say ""
  if [ "${1:-}" = finished ]; then
    if [ "$skills" = yes ]; then
      say "Claude Code can help with the rest (messages, mail, an agent), if you have it:"
      say ""
      say "  cd \"$dir\" && claude \"set up Prism\""
      say ""
    fi
    say "To update Prism later, paste the same line again."
    return 0
  fi
  if [ -x "$HOST/bin/prism" ]; then
    again="\"$HOST/bin/prism\" setup"
  else
    again="\"$dir/$name/bin/prism\" setup --owner-email you@example.com"
    if [ -n "$apps" ] && knows_for "$dir/$name/bin/prism"; then again="$again --for $apps"; fi
  fi
  if [ "$skills" = yes ]; then
    say "There are two ways to go on. Both pick up where the setup stopped."
    say ""
    say "Answer the questions in Terminal:"
    say ""
    say "  $again"
    say ""
    say "Or let Claude Code explain each step; it asks before it installs anything:"
    say ""
    say "  cd \"$dir\" && claude \"set up Prism\""
  else
    say "To go on, answer the questions in Terminal (it picks up where it stopped):"
    say ""
    say "  $again"
  fi
  say ""
  say "The apps, and what each one needs: https://prism.pub/download/"
}

have_terminal() { [ -t 1 ] && (: </dev/tty) 2>/dev/null; }

# The terminal's own device → $terminal. Parachute's password question runs in bun, which cannot
# read from the alias /dev/tty on a Mac (EINVAL: kqueue).
find_terminal() {
  { terminal=$(tty <&3 2>/dev/null) || terminal=""; } 3>&1
  if [ -z "$terminal" ] || ! (: <"$terminal") 2>/dev/null; then terminal=/dev/tty; fi
}

# The setup, with the terminal as its input, so that it can ask. "$@" is the command.
start_setup() {
  say ""
  code=0
  find_terminal
  # Ctrl-C there stops what the setup is doing, not this script.
  trap : INT
  # With the person's own PATH: the setup looks for programs they may already have.
  PATH="$user_path" "$@" <"$terminal" || code=$?
  trap 'exit 130' INT
  if [ "$code" = 0 ]; then ways_on finished; else ways_on; fi
  # 12: the setup is waiting for the person, which is normal.
  if [ "$code" = 12 ]; then code=0; fi
  return "$code"
}

# Is Prism installed here, but its setup not finished (or its server stopped)? Its own status says.
unfinished() {
  [ -x "$HOST/bin/prism" ] || return 1
  [ -n "$current" ] || return 0
  "$HOST/bin/prism" status --prefix "$HOST" --json </dev/null >"$PRISM_TMP/status" 2>/dev/null || :
  for what in server.live apps.0.ready; do
    if [ "$(plutil -extract "$what" raw -o - "$PRISM_TMP/status" 2>/dev/null)" = false ]; then return 0; fi
  done
  return 1
}

run_setup() {
  say ""
  say "Starting the setup. Your email address is your sign-in name on your own server;"
  say "it is not sent to us."
  email=""
  tries=0
  while [ "$tries" -lt 3 ]; do
    printf 'Your email address: '
    IFS= read -r email </dev/tty || email=""
    case $email in
      *[[:space:]]* | -*) ;;
      ?*@?*.?*) break ;;
    esac
    [ -n "$email" ] || break
    say "That does not look like an email address."
    email=""
    tries=$((tries + 1))
  done
  if [ -z "$email" ]; then
    say "No email address, so the setup was not started."
    ways_on
    return 0
  fi
  if [ -n "$apps" ] && knows_for "$dir/$name/bin/prism"; then
    start_setup "$dir/$name/bin/prism" setup --owner-email "$email" --for "$apps"
  else
    start_setup "$dir/$name/bin/prism" setup --owner-email "$email"
  fi
}

prism_install() {
  set -eu
  user_path=$PATH
  PATH="/usr/bin:/bin:/usr/sbin:/sbin"
  export PATH
  CURL_PROTO="=https"
  API_URL="https://api.github.com/repos/omniharmonic/prism/releases?per_page=100"
  DOWNLOAD_URL="https://github.com/omniharmonic/prism/releases/download"
  SOURCE_URL="https://github.com/omniharmonic/prism/archive"
  ISSUES_URL="https://github.com/omniharmonic/prism/issues"
  # packaging/host/release/minisign.pub, and the Apple team that signs every Prism release.
  RELEASE_KEY="RWTffPoAY3+ZjjYgyAgXfxYKXjFfPRbfoeTwswI4Hwe12GCzTV1qzmnt"
  NODE_REQUIREMENT='=anchor apple generic and certificate leaf[subject.OU] = "83Y42N33H8"'

  dry_run=no
  setup=yes
  skills=no
  commit=""
  apps=""
  doing=installed
  while [ $# -gt 0 ]; do
    case $1 in
      --dry-run) dry_run=yes ;;
      --no-setup) setup=no ;;
      --for)
        shift
        apps=${1:-}
        check_apps
        ;;
      --for=*)
        apps=${1#--for=}
        check_apps
        ;;
      -h | --help)
        usage
        return 0
        ;;
      *)
        usage >&2
        die "unknown option $1"
        ;;
    esac
    if [ $# -gt 0 ]; then shift; fi
  done

  if [ "$apps" = minutes ]; then
    say "Minutes works on its own, so it needs no server and nothing was installed."
    say "Get the app: https://prism.pub/download/?for=minutes"
    return 0
  fi

  check_mac
  [ -n "${HOME:-}" ] || die "HOME is not set."
  HOST="$HOME/Library/Application Support/Prism/Host"
  dir=${PRISM_DIR:-$HOME/Prism}
  while [ "${dir%/}" != "$dir" ]; do dir=${dir%/}; done
  case $dir in
    /*) ;;
    *) die "PRISM_DIR must be a full path, starting with /." ;;
  esac
  [ "$dir" != "${HOME%/}" ] || die "PRISM_DIR must be a folder of its own, not your home folder."
  if [ -e "$dir" ] && [ ! -d "$dir" ]; then die "$dir is a file. Set PRISM_DIR to another folder."; fi
  version=${PRISM_VERSION:-}
  version=${version#v}
  case $version in
    *[!0-9.]*) die "PRISM_VERSION must look like 0.9.6." ;;
  esac

  PRISM_TMP=$(mktemp -d "${TMPDIR:-/tmp}/prism-install.XXXXXX")
  trap prism_cleanup EXIT
  trap 'exit 130' INT TERM

  if [ -f "$HOST/state.json" ] || [ -e "$HOST/bin/prism" ]; then
    already_installed
    return 0
  fi
  if [ -z "$version" ]; then
    find_version || die "the newest version could not be looked up at GitHub. Check the connection and try again in a while, or pick one yourself: $DOWNLOAD_URL (then set PRISM_VERSION)."
  fi
  name_release

  if [ "$dry_run" = yes ]; then
    say "Dry run: nothing was downloaded or changed. This would:"
    say "  1. download Prism Server $version from $release"
    say "  2. check its checksum and signatures"
    say "  3. unpack it to $dir/$name"
    say "  4. put the setup skills for Claude Code in $dir/.claude/skills"
    if [ "$setup" = yes ]; then say "  5. start the setup (prism setup${apps:+ --for $apps}), which installs to $HOST"; fi
    return 0
  fi

  get_bundle

  mkdir -p "$dir"
  if [ -e "$dir/$name" ]; then
    # Only ever replace an unpacked bundle of this same version (a repeated install).
    [ -f "$dir/$name/build-info.json" ] || die "$dir/$name is in the way. Move it, or set PRISM_DIR to another folder."
    rm -rf "${dir:?}/$name"
  fi
  mv "$PRISM_TMP/unpacked/$name" "$dir/$name"
  add_skills "$dir/$name"
  prism_cleanup
  say "Unpacked to $dir"

  if [ "$setup" = no ]; then
    ways_on
  elif have_terminal; then
    run_setup
  else
    say ""
    say "There is no terminal here to ask you anything, so the setup was not started."
    ways_on
  fi
}

{ prism_install "$@"; }
