#!/bin/bash
# Switch this machine from T3 Code to TX, or go back. The same command on a Mac and on Linux:
#
#   curl -fsSL https://raw.githubusercontent.com/Ilya-tx/tx/main/scripts/fork/switch-to-tx.sh | bash
#
# It finds the newest TX release, downloads and checks it, says what will happen, asks once and
# switches. Words at the end change that, for example "| bash -s -- check":
#
#   check             download and look only; T3 Code is not touched
#   back              put T3 Code back as it was before the switch
#   --version 26.12.1 this release instead of the newest
#   --board FILE      the shared board file, or "none"; normally found by itself
#   --app PATH        (Mac) the T3 Code app, if there is more than one
#   --service NAME    (Linux) the T3 Code service, if there is more than one
#
# Everything it keeps is in ~/.t3-switch. A saved copy of this file there also goes back without
# the internet: bash ~/.t3-switch/switch-to-tx.sh back
REPO="${TX_REPO:-Ilya-tx/tx}"
API="${TX_API:-https://api.github.com/repos/$REPO/releases?per_page=50}"
export AGAIN="curl -fsSL https://raw.githubusercontent.com/$REPO/main/scripts/fork/switch-to-tx.sh | bash -s --"

set -u
umask 077
DIR="$HOME/.t3-switch"
GET="$DIR/release"

say() { printf '%s\n' "$*"; }
stop() { printf '\nSTOPPED: %s\n' "$*" >&2; exit 1; }

# The newest TX release in GitHub's list, one line per file this machine needs: name, size, address.
pick() { # <list> <mac|pc> <version or nothing>
  python3 -I - "$@" <<'PY'
import json, os, sys
listing, box, wanted = sys.argv[1:]
def stop(text): print(text, file=sys.stderr); raise SystemExit(1)
try: releases = json.load(open(listing))
except ValueError: releases = None
if not isinstance(releases, list): stop("GitHub gave an answer that is no list of releases. Try again later.")
OURS = {"tx-release.json", "tx_switch.py", "switch-to-tx.sh"}  # what makes a release a TX one
files = lambda r: {a["name"]: a for a in r["assets"] if a.get("state", "uploaded") == "uploaded"}
found = [r for r in releases if not r.get("draft") and (OURS & set(files(r)) or any(n.startswith("TX-") for n in files(r)))]
if wanted: found = [r for r in found if r["tag_name"].lstrip("v") == wanted]
if not found: stop(f"There is no TX release {wanted}." if wanted else "There is no TX release yet.")
release = max(found, key=lambda r: r.get("published_at") or "")
version = release["tag_name"].lstrip("v")
package = f"TX-{version}-arm64.zip" if box == "mac" else f"t3-{version}-linux-x64.tar.gz"
need = ["SHA256SUMS", "tx-release.json", "tx_switch.py", "switch-to-tx.sh", package]
if missing := [n for n in need if n not in files(release)]:
    stop(f"The release TX {version} is not complete, missing: {', '.join(missing)}. Try again later, or name another one: {os.environ['AGAIN']} --version NUMBER")
print(version)
for n in need: print(n, files(release)[n]["size"], files(release)[n]["browser_download_url"], sep="\t")
PY
}

# What this machine has now. Prints "tx" when it is switched already, otherwise the settings file is written.
settle() { # <mac|pc> <version> <release info> <package> <app> <service> <board>
  python3 -I - "$DIR" "$@" <<'PY'
import contextlib, fcntl, json, os, pathlib, plistlib, re, shutil, sqlite3, sys
folder, box, version, info, package, app, service, board = sys.argv[1:]
folder, user = pathlib.Path(folder), pathlib.Path.home()
def stop(text): print(text, file=sys.stderr); raise SystemExit(1)
def one(what, option, found):
    if len(found) > 1: stop(f"There is more than one {what}: {', '.join(map(str, found))}. Name the right one: {os.environ['AGAIN']} {option} '{found[0]}'")
    return found[0] if found else None

with open(folder / "lock", "w") as f:
    try: fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError: stop("A switch is running in another window. Wait for it to end.")
for b in sorted(folder.glob("tx-switch-*/before.json"), reverse=True):
    try:
        was = json.loads(b.read_text())
        was["counts"]
    except (OSError, ValueError, TypeError, LookupError): was = {"changed": (b.parent / "statev2.sqlite").exists()}  # damaged; tx_switch.py reads the backup
    if was.get("changed") and not was.get("undone") and not was.get("finished"): print("cut"); raise SystemExit
    if was.get("changed"): break

cfg = {"home": str(user / ".t3"), "version": version, "backups": str(folder)}
if box == "mac":
    apps = [pathlib.Path(p) for p in os.environ.get("TX_APPS", f"/Applications:{user}/Applications").split(":")]
    name = lambda a: plistlib.loads((a / "Contents/Info.plist").read_bytes()).get("CFBundleShortVersionString")
    old = pathlib.Path(app) if app else one("T3 Code app", "--app", [a for d in apps for a in sorted(d.glob("T3 Code*.app"))])
    new = [d / "TX.app" for d in apps if (d / "TX.app").exists()]
    if new and not old: print("tx"); raise SystemExit
    if new: stop(f"{old.name} and TX are both installed. Move {new[0]} away first, then run this again.")
    if not old or not (old / "Contents/Info.plist").exists(): stop("T3 Code is not installed on this Mac.")
    cfg.update(old_app=str(old), new_app=str(old.with_name("TX.app")), updater_cache=str(user / "Library/Caches/t3code-updater/pending"))
    if (user / ".t3/bin/t3").exists(): cfg["cli"] = str(user / ".t3/bin/t3")
    now, where, env = name(old), str(old), ""
else:
    units = user / ".config/systemd/user"
    runs = lambda f: re.search(r"^ExecStart=.*?(/[^\s\"']*)/runtime/versions/([^/]+)/t3\b", f.read_text(), re.M)
    mine = [units / (service if service.endswith(".service") else service + ".service")] if service else sorted(units.glob("*.service"))
    unit = one("T3 Code service", "--service", [f for f in mine if f.is_file() and runs(f)])
    if not unit: stop("No T3 Code service was found for this user.")
    env, (home, now) = unit.read_text(), runs(unit).groups()
    if re.search(r"^Description=TX\b", env, re.M): print("tx"); raise SystemExit
    launcher = next((p for p in (user / ".local/bin/t3", pathlib.Path(shutil.which("t3") or "/nonexistent")) if p.is_file() and b"/runtime/versions/" in p.read_bytes()[:4096]), None)
    if not launcher: stop("The t3 command that starts T3 Code was not found.")
    cfg.update(home=home, unit=unit.name, unit_file=str(unit), launcher=str(launcher), cli=str(launcher))
    where = unit.name

db = pathlib.Path(cfg["home"]) / "userdata/statev2.sqlite"
if not db.exists(): stop(f"The chats were not found at {db}.")
if not board:
    # The old app found a shared board by a fixed place, TX has to be told: it lies in one of the projects.
    named = re.search(r"^Environment=\"?T3_BOARD_PATH=([^\"\n]+)", env, re.M)
    if named: board = named[1]
    else:
        with contextlib.closing(sqlite3.connect(f"file:{db}?mode={'ro' if pathlib.Path(f'{db}-shm').exists() else 'rw'}", uri=True, timeout=20)) as c:
            c.execute("pragma query_only=on")
            columns = [r[1] for r in c.execute("pragma table_info(projection_projects)")]
            roots = [r[0] for r in c.execute("select workspace_root from projection_projects where deleted_at is null")] if "workspace_root" in columns else []
        board = one("shared board", "--board", sorted({str((pathlib.Path(r) / "board/board.jsonl").resolve()) for r in roots if r and (pathlib.Path(r) / "board/board.jsonl").is_file()}))
elif board != "none" and not pathlib.Path(board).is_file(): stop(f"There is no board file at {board}.")
if board and board != "none": cfg["board"] = str(pathlib.Path(board).absolute())

release = json.loads(pathlib.Path(info).read_text())
if release["version"] != version: stop("The release files do not belong together.")
cfg.update(step=release["step"], archive=package, unpacked=release["unpacked"][pathlib.Path(package).name])
cfg.update(json.loads(os.environ.get("TX_SWITCH_TEST") or "{}"))  # shorter waits in rehearsals
part = folder / "switch.json.part"
part.write_text(json.dumps({box: cfg}, indent=2) + "\n")
part.replace(folder / "switch.json")
print("ready", now, where, cfg.get("board", "none"), sep="\t")
PY
}

sum() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1; }
expected() { awk -v n="$1" '$2 == n || $2 == "*" n { print $1; exit }' "$GET/SHA256SUMS"; }
size() { wc -c <"$1" | tr -d ' '; }

# Downloads into a .part file named after its checksum, so a cut-off download goes on where it stopped.
fetch() { # <name> <size> <address>
  local name=$1 bytes=$2 url=$3 want part try code
  want=$(expected "$name")
  [ ${#want} -eq 64 ] || stop "The release has no checksum for $name. Nothing was changed."
  if [ -f "$GET/$name" ] && [ "$(sum "$GET/$name")" = "$want" ]; then return 0; fi
  part="$GET/$name.${want:0:12}.part"
  for try in 1 2 3 4 5; do
    if [ -f "$part" ] && [ "$(size "$part")" -ge "$bytes" ]; then break; fi
    if [ "$bytes" -gt 5000000 ]; then
      [ -s "$part" ] && say "Going on with the download of $name."
      curl -fL --progress-bar --connect-timeout 20 --speed-limit 1000 --speed-time 60 -C - -o "$part" "$url"
    else
      curl -fsSL --connect-timeout 20 -o "$part" "$url"
    fi
    code=$?
    [ $code -eq 0 ] && break
    [ $code -eq 23 ] && stop "The disk is full. Nothing was changed."
    [ $code -eq 33 ] && rm -f "$part"  # this server cannot go on in the middle
    [ "$try" -eq 5 ] && stop "The download of $name was cut off. Nothing was changed. Run the same command again; it goes on from there."
    sleep "${TX_PAUSE:-$((try * 2))}"
  done
  if [ "$(sum "$part")" != "$want" ]; then
    rm -f "$part"
    stop "$name does not match its checksum, so it was thrown away. Nothing was changed. Run the same command again."
  fi
  mv -f "$part" "$GET/$name"
}

switch() { python3 -I "$DIR/tx_switch.py" "$@"; }

main() {
  local mode=go version='' app='' service='' board='' box list lines name bytes url package='' left state now where
  local package_size=0 package_url='' code
  while [ $# -gt 0 ]; do
    case "$1" in
      go | check | back) mode=$1 ;;
      --version | --app | --service | --board)
        [ $# -ge 2 ] || stop "$1 needs a value."
        AGAIN="$AGAIN $1 '$2'"  # so a printed command keeps what was given
        case "$1" in --version) version=${2#v} ;; --app) app=${2%/} ;; --service) service=$2 ;; --board) board=$2 ;; esac
        shift ;;
      *) stop "Unknown word: $1. Use check, back or nothing." ;;
    esac
    shift
  done

  case "$(uname -s)" in
    Darwin)
      box=mac
      [ "$(sysctl -n hw.optional.arm64 2>/dev/null)" = 1 ] || stop "TX for the Mac needs Apple silicon."
      # Without Apple's tools, /usr/bin/python3 only opens a window that offers to install them.
      if [ "$(command -v python3)" = /usr/bin/python3 ] && ! xcode-select -p >/dev/null 2>&1; then
        stop "Python is missing. Run: xcode-select --install   Then run this again."
      fi ;;
    Linux) box=pc; [ "$(uname -m)" = x86_64 ] || stop "TX for Linux needs an x64 machine." ;;
    *) stop "TX runs on a Mac or on Linux." ;;
  esac
  python3 -I -c 'import sys; raise SystemExit(sys.version_info < (3, 8))' 2>/dev/null || stop "Python 3.8 or newer is needed."
  if [ "$mode" != check ]; then
    # The script itself may come through a pipe, so answers are read from the window.
    { exec 3</dev/tty; } 2>/dev/null || stop "Run this in a terminal window; it has to ask you."
  fi

  if [ "$mode" = back ]; then
    [ -f "$DIR/tx_switch.py" ] && [ -f "$DIR/switch.json" ] || stop "There is no switch to undo on this machine."
    switch back last <&3 || exit 1
    say ""; say "This machine runs T3 Code again."
    return 0
  fi

  command -v curl >/dev/null 2>&1 || stop "curl is needed."
  mkdir -p "$GET" || stop "The folder $GET cannot be made."
  say "Looking for the newest TX release..."
  list="$GET/releases.json"
  code=$(curl -sSL --connect-timeout 20 --retry 3 -H 'Accept: application/vnd.github+json' -o "$list" -w '%{http_code}' "$API")
  case "$code" in
    200) ;;
    403 | 429) stop "GitHub answers one address only so many times an hour. Nothing was changed. Try again in an hour." ;;
    404) stop "GitHub knows no releases of $REPO. Nothing was changed." ;;
    *) stop "GitHub does not answer. Nothing was changed. Try again in a while." ;;
  esac
  lines=$(pick "$list" "$box" "$version") || stop "Nothing was changed."
  version=${lines%%$'\n'*}
  rm -f "$GET/SHA256SUMS"
  while IFS=$'\t' read -r name bytes url; do
    case "$name" in
      SHA256SUMS) curl -fsSL --connect-timeout 20 --retry 3 -o "$GET/SHA256SUMS" "$url" || stop "The checksums did not arrive. Nothing was changed." ;;
      TX-* | t3-*) package=$name; package_size=$bytes; package_url=$url; [ -n "$(expected "$name")" ] || stop "The release has no checksum for $name. Nothing was changed." ;;
      *) fetch "$name" "$bytes" "$url" </dev/null || exit 1 ;;
    esac
  done <<<"${lines#*$'\n'}"

  state=$(settle "$box" "$version" "$GET/tx-release.json" "$GET/$package" "$app" "$service" "$board") || stop "Nothing was changed."
  if [ "$state" = cut ]; then
    switch accept </dev/null || exit 1
    state=tx
  fi
  if [ "$state" = tx ]; then
    say "TX is already on this machine. Nothing to do."
    [ "$box" = mac ] && say "A new version shows as a button in the app." || say "To get the newest version: tx update"
    say "To go back to T3 Code: bash ~/.t3-switch/switch-to-tx.sh back"
    return 0
  fi
  IFS=$'\t' read -r _ now where board <<<"$state"
  # Whole files take the place of older ones in one move, also under a copy that is running.
  for name in tx_switch.py switch-to-tx.sh; do
    cp "$GET/$name" "$DIR/$name.part" && mv -f "$DIR/$name.part" "$DIR/$name" || stop "The files cannot be saved in $DIR."
  done

  # Before the big download: a window that is not T3's own, and enough room.
  left=$package_size
  if [ -f "$GET/$package" ]; then left=0; fi
  for name in "$GET/$package".*.part; do [ -f "$name" ] && left=$((package_size - $(size "$name"))); done
  switch room "$left" "$mode" </dev/null || exit 1
  say "Downloading TX $version ($((package_size / 1000000)) MB)..."
  fetch "$package" "$package_size" "$package_url" || exit 1
  say "The download is complete and its checksum is right."
  say ""
  switch check </dev/null || exit 1

  say ""
  say "What will happen on this machine:"
  say "  1. T3 Code $now closes. Chats that are still working finish first, for up to 30 minutes."
  say "  2. A backup of your chats and settings goes into ~/.t3-switch."
  say "  3. TX $version takes its place and opens with the same chats and settings."
  say "  4. If anything is wrong, T3 Code comes back by itself."
  if [ "$box" = mac ]; then
    say "macOS may ask three things:"
    say "  - Whether this window may control T3 Code. Allow it, that is how T3 Code is closed."
    say "  - Your password for \"t3code Safe Storage\". Type it and choose Always Allow. TX waits up to 15 minutes for it."
    say "  - Whether TX may find devices on your network. Allow it, for your other machine and your phone."
  fi
  say "Found: $where"
  [ "$board" = none ] && say "Shared board: none" || say "Shared board: $board"
  say ""
  if [ "$mode" = check ]; then
    say "This was only a look. Nothing was changed."
    return 0
  fi
  printf 'Type yes to switch: '
  name=''; read -r name <&3
  case "$name" in yes | Yes | YES | y | Y) ;; *) say "Nothing was changed."; return 0 ;; esac
  trap : INT  # Ctrl-C belongs to the switch, which decides whether it can still stop
  if switch go </dev/null; then
    say ""; say "This machine now runs TX. To go back: bash ~/.t3-switch/switch-to-tx.sh back"
  else
    say ""; say "The switch did not go through. The lines above say why and what runs now."
    exit 1
  fi
}

# The last line starts everything, so half a downloaded script does nothing.
main "$@"
