#!/usr/bin/env bash
# Updates the macOS Desktop app from unofficial fork GitHub Releases.
# Compatible with macOS default bash 3.2 and built-in macOS tools.

set -euo pipefail

DEFAULT_REPO="EliaSupernova/t3code"
DEFAULT_APP_PATH="/Applications/T3 Code (Beta).app"

REPO="$DEFAULT_REPO"
APP_PATH="$DEFAULT_APP_PATH"
TARGET_VERSION=""
CHECK_ONLY=0
ALLOW_DETACHED=0
BACKUP_ROOT="${HOME}/Library/Application Support/T3CodeForkBackups"

TMP_DIR=""
MOUNT_DIR=""
BACKUP_MADE=0
NEW_INSTALLED=0
BACKUP_APP_PATH=""

usage() {
  cat <<'EOF'
Usage: update-fork-mac.sh [OPTIONS]

Downloads, SHA-256 verifies, and installs a macOS Desktop release from a GitHub
fork repository with automatic backup and rollback on failure.

Options:
  --check             Read-only check: compare installed version vs GitHub Release
  --version <ver>     Install or check a specific release version (e.g. 0.0.48 or v0.0.48)
  --repo <owner/repo> GitHub repository (default: EliaSupernova/t3code)
  --app-path <path>   Installed .app bundle path (default: /Applications/T3 Code (Beta).app)
  --allow-detached    Allow running even when invoked from inside T3 Code
  -h, --help          Show this help message
EOF
}

log() {
  printf '[update-fork-mac] %s\n' "$*"
}

warn() {
  printf '[update-fork-mac] WARNING: %s\n' "$*" >&2
}

fail() {
  printf '[update-fork-mac] ERROR: %s\n' "$*" >&2
  exit 1
}

cleanup() {
  if [ -n "$MOUNT_DIR" ] && [ -d "$MOUNT_DIR" ]; then
    hdiutil detach "$MOUNT_DIR" -quiet >/dev/null 2>&1 || hdiutil detach "$MOUNT_DIR" -force -quiet >/dev/null 2>&1 || true
  fi
  if [ -n "$TMP_DIR" ] && [ -d "$TMP_DIR" ]; then
    rm -rf "$TMP_DIR"
  fi
}

trap cleanup EXIT

rollback() {
  warn "Rolling back update..."
  if [ "$NEW_INSTALLED" -eq 1 ] && [ -e "$APP_PATH" ]; then
    rm -rf "$APP_PATH" || warn "Could not remove failed app at $APP_PATH"
    NEW_INSTALLED=0
  fi
  if [ "$BACKUP_MADE" -eq 1 ] && [ -d "$BACKUP_APP_PATH" ]; then
    if mv "$BACKUP_APP_PATH" "$APP_PATH"; then
      BACKUP_MADE=0
      log "Restored previous app bundle from backup to: $APP_PATH"
    else
      warn "Automatic restore failed! Your previous app bundle is preserved at: $BACKUP_APP_PATH"
    fi
  fi
}

parse_args() {
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --check)
        CHECK_ONLY=1
        shift
        ;;
      --version)
        [ "$#" -ge 2 ] || fail "--version requires a value"
        TARGET_VERSION="$2"
        shift 2
        ;;
      --version=*)
        TARGET_VERSION="${1#--version=}"
        [ -n "$TARGET_VERSION" ] || fail "--version requires a value"
        shift
        ;;
      --repo)
        [ "$#" -ge 2 ] || fail "--repo requires a value"
        REPO="$2"
        shift 2
        ;;
      --repo=*)
        REPO="${1#--repo=}"
        [ -n "$REPO" ] || fail "--repo requires a value"
        shift
        ;;
      --app-path)
        [ "$#" -ge 2 ] || fail "--app-path requires a value"
        APP_PATH="$2"
        shift 2
        ;;
      --app-path=*)
        APP_PATH="${1#--app-path=}"
        [ -n "$APP_PATH" ] || fail "--app-path requires a value"
        shift
        ;;
      --allow-detached)
        ALLOW_DETACHED=1
        shift
        ;;
      -h|--help)
        usage
        exit 0
        ;;
      *)
        fail "Unknown argument: $1 (use --help for usage)"
        ;;
    esac
  done

  if ! printf '%s' "$REPO" | grep -Eq '^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$'; then
    fail "Invalid --repo value '$REPO' (expected owner/repo)"
  fi
}

is_inside_t3_code() {
  local pid="$PPID"
  local depth=0
  local line ppid cmd comm

  while [ -n "$pid" ] && [ "$pid" -gt 1 ] && [ "$depth" -lt 64 ]; do
    line="$(ps -o ppid= -o command= -p "$pid" 2>/dev/null || true)"
    [ -n "$line" ] || break
    ppid="$(printf '%s\n' "$line" | awk '{print $1}')"
    cmd="$(printf '%s\n' "$line" | sed -E 's/^[[:space:]]*[0-9]+[[:space:]]+//')"
    comm="$(ps -o comm= -p "$pid" 2>/dev/null || true)"

    case "$cmd" in
      *"T3 Code"*) return 0 ;;
    esac
    case "$comm" in
      *"T3 Code"*) return 0 ;;
    esac

    if [ -z "$ppid" ] || [ "$ppid" = "$pid" ]; then
      break
    fi
    pid="$ppid"
    depth=$((depth + 1))
  done

  return 1
}

read_plist_key() {
  local plist_path="$1"
  local key="$2"

  [ -f "$plist_path" ] || return 1

  if [ -x /usr/libexec/PlistBuddy ]; then
    /usr/libexec/PlistBuddy -c "Print :${key}" "$plist_path" 2>/dev/null
    return $?
  fi

  if command -v plutil >/dev/null 2>&1; then
    plutil -extract "$key" raw -o - "$plist_path" 2>/dev/null
    return $?
  fi

  return 1
}

github_api_get() {
  local url="$1"
  local out_file="$2"
  local token="${GITHUB_TOKEN:-${GH_TOKEN:-}}"
  local http_code

  if [ -n "$token" ]; then
    http_code="$(curl -sSL -w '%{http_code}' \
      -H "Accept: application/vnd.github+json" \
      -H "X-GitHub-Api-Version: 2022-11-28" \
      -H "Authorization: Bearer ${token}" \
      "$url" -o "$out_file")" || return 1
  else
    http_code="$(curl -sSL -w '%{http_code}' \
      -H "Accept: application/vnd.github+json" \
      -H "X-GitHub-Api-Version: 2022-11-28" \
      "$url" -o "$out_file")" || return 1
  fi

  case "$http_code" in
    2??) return 0 ;;
    404) return 44 ;;
    *)
      warn "GitHub API request to $url failed with HTTP $http_code"
      return 1
      ;;
  esac
}

download_file() {
  local url="$1"
  local out_file="$2"
  local http_code

  http_code="$(curl -sSL -w '%{http_code}' "$url" -o "$out_file")" || return 1
  case "$http_code" in
    2??) return 0 ;;
    *)
      warn "Download from $url failed with HTTP $http_code"
      return 1
      ;;
  esac
}

parse_release_json() {
  local json_file="$1"

  if command -v jq >/dev/null 2>&1; then
    jq -r '
      "TAG\t" + (.tag_name // ""),
      (.assets[]? | "ASSET\t" + (.name // "") + "\t" + (.browser_download_url // ""))
    ' "$json_file"
    return $?
  fi

  if [ "$(uname -s)" = "Darwin" ] && command -v osascript >/dev/null 2>&1; then
    osascript -l JavaScript - "$json_file" <<'JXA'
ObjC.import("Foundation");

function run(argv) {
  var path = argv[0];
  var nsStr = $.NSString.stringWithContentsOfFileEncodingError(
    path,
    $.NSUTF8StringEncoding,
    null
  );
  if (!nsStr || nsStr.isNil()) {
    throw new Error("Failed to read release JSON");
  }
  var data = JSON.parse(ObjC.unwrap(nsStr));
  var lines = [];
  lines.push("TAG\t" + (data.tag_name || ""));
  var assets = data.assets || [];
  for (var i = 0; i < assets.length; i++) {
    var a = assets[i] || {};
    lines.push("ASSET\t" + (a.name || "") + "\t" + (a.browser_download_url || ""));
  }
  return lines.join("\n");
}
JXA
    return $?
  fi

  if command -v python3 >/dev/null 2>&1; then
    python3 - "$json_file" <<'PY'
import json
import sys

with open(sys.argv[1], "r", encoding="utf-8") as fh:
    data = json.load(fh)
print("TAG\t" + str(data.get("tag_name") or ""))
for asset in data.get("assets") or []:
    print("ASSET\t" + str(asset.get("name") or "") + "\t" + str(asset.get("browser_download_url") or ""))
PY
    return $?
  fi

  fail "No JSON parser available (expected jq, osascript, or python3)"
}

fetch_release_metadata() {
  local json_file="$1"
  local url status

  if [ -z "$TARGET_VERSION" ]; then
    url="https://api.github.com/repos/${REPO}/releases/latest"
    github_api_get "$url" "$json_file" || fail "Could not fetch latest release from ${REPO}"
    return 0
  fi

  local normalized_tag="v${TARGET_VERSION#v}"
  url="https://api.github.com/repos/${REPO}/releases/tags/${normalized_tag}"
  status=0
  github_api_get "$url" "$json_file" || status=$?
  if [ "$status" -eq 0 ]; then
    return 0
  fi

  if [ "$status" -eq 44 ] && [ "$normalized_tag" != "$TARGET_VERSION" ]; then
    url="https://api.github.com/repos/${REPO}/releases/tags/${TARGET_VERSION}"
    github_api_get "$url" "$json_file" || fail "Release '${TARGET_VERSION}' not found in ${REPO}"
    return 0
  fi

  fail "Could not fetch release '${TARGET_VERSION}' from ${REPO}"
}

select_release_assets() {
  local parsed_file="$1"
  local kind name url lower

  RELEASE_TAG=""
  ASSET_NAME=""
  ASSET_URL=""
  CHECKSUM_NAME=""
  CHECKSUM_URL=""

  local arm_zip_name="" arm_zip_url=""
  local mac_zip_name="" mac_zip_url=""
  local arm_dmg_name="" arm_dmg_url=""
  local any_dmg_name="" any_dmg_url=""

  while IFS=$'\t' read -r kind name url; do
    if [ "$kind" = "TAG" ]; then
      RELEASE_TAG="$name"
      continue
    fi
    [ "$kind" = "ASSET" ] || continue
    [ -n "$name" ] && [ -n "$url" ] || continue

    if [ "$name" = "SHA256SUMS" ]; then
      CHECKSUM_NAME="$name"
      CHECKSUM_URL="$url"
      continue
    fi
    if [ -z "$CHECKSUM_NAME" ] && { [ "$name" = "SHA256SUMS.txt" ] || [ "$name" = "SHASUMS256.txt" ]; }; then
      CHECKSUM_NAME="$name"
      CHECKSUM_URL="$url"
      continue
    fi

    lower="$(printf '%s' "$name" | tr '[:upper:]' '[:lower:]')"
    case "$lower" in
      *.blockmap|*.sha256|*.sig|*.asc|*linux*|*windows*|*win32*|*x86_64*|*x64*|*amd64*)
        continue
        ;;
    esac

    case "$lower" in
      *arm64*.zip|*aarch64*.zip)
        if [ -z "$arm_zip_name" ]; then
          arm_zip_name="$name"
          arm_zip_url="$url"
        fi
        ;;
      *mac*.zip|*darwin*.zip|*universal*.zip)
        if [ -z "$mac_zip_name" ]; then
          mac_zip_name="$name"
          mac_zip_url="$url"
        fi
        ;;
      *arm64*.dmg|*aarch64*.dmg)
        if [ -z "$arm_dmg_name" ]; then
          arm_dmg_name="$name"
          arm_dmg_url="$url"
        fi
        ;;
      *.dmg)
        if [ -z "$any_dmg_name" ]; then
          any_dmg_name="$name"
          any_dmg_url="$url"
        fi
        ;;
    esac
  done < "$parsed_file"

  if [ -n "$arm_zip_name" ]; then
    ASSET_NAME="$arm_zip_name"
    ASSET_URL="$arm_zip_url"
  elif [ -n "$mac_zip_name" ]; then
    ASSET_NAME="$mac_zip_name"
    ASSET_URL="$mac_zip_url"
  elif [ -n "$arm_dmg_name" ]; then
    ASSET_NAME="$arm_dmg_name"
    ASSET_URL="$arm_dmg_url"
  elif [ -n "$any_dmg_name" ]; then
    ASSET_NAME="$any_dmg_name"
    ASSET_URL="$any_dmg_url"
  fi
}

lookup_sha256() {
  local sums_file="$1"
  local target_name="$2"
  local line hash raw_file clean_file

  while IFS= read -r line || [ -n "$line" ]; do
    line="$(printf '%s' "$line" | tr -d '\r')"
    [ -n "$line" ] || continue
    case "$line" in
      \#*) continue ;;
    esac
    hash="$(printf '%s\n' "$line" | awk '{print $1}')"
    raw_file="$(printf '%s\n' "$line" | sed -E 's/^[[:space:]]*[A-Fa-f0-9]+[[:space:]]+\*?//')"
    clean_file="$(basename "$raw_file")"
    if [ "$raw_file" = "$target_name" ] || [ "$clean_file" = "$target_name" ]; then
      printf '%s\n' "$hash" | tr '[:upper:]' '[:lower:]'
      return 0
    fi
  done < "$sums_file"

  return 1
}

verify_sha256() {
  local archive_path="$1"
  local sums_file="$2"
  local asset_name="$3"
  local expected actual

  expected="$(lookup_sha256 "$sums_file" "$asset_name" || true)"
  if ! printf '%s' "$expected" | grep -Eq '^[a-f0-9]{64}$'; then
    fail "Could not find a valid SHA-256 entry for '${asset_name}' in ${CHECKSUM_NAME}"
  fi

  actual="$(shasum -a 256 "$archive_path" | awk '{print $1}' | tr '[:upper:]' '[:lower:]')"
  if [ "$actual" != "$expected" ]; then
    fail "SHA-256 verification failed for ${asset_name}! Expected ${expected}, got ${actual}"
  fi

  log "SHA-256 verified: ${actual}"
}

is_app_running() {
  local bundle_path="$1"
  local exec_prefix="${bundle_path}/Contents/MacOS/"
  ps -eo command= 2>/dev/null | TARGET_EXEC_PREFIX="$exec_prefix" awk '
    index($0, ENVIRON["TARGET_EXEC_PREFIX"]) > 0 { found = 1 }
    END { exit (found ? 0 : 1) }
  '
}

quit_running_app() {
  local bundle_path="$1"
  local app_name="$2"
  local bundle_id="$3"
  local waited=0
  local max_wait=25

  if ! is_app_running "$bundle_path"; then
    log "App is not currently running."
    return 0
  fi

  log "Quitting running app cleanly (${app_name})..."
  if [ -n "$bundle_id" ]; then
    osascript -e 'on run argv' -e 'tell application id (item 1 of argv) to quit' -e 'end run' -- "$bundle_id" >/dev/null 2>&1 || true
  fi
  osascript -e 'on run argv' -e 'tell application (item 1 of argv) to quit' -e 'end run' -- "$app_name" >/dev/null 2>&1 || true

  while is_app_running "$bundle_path"; do
    if [ "$waited" -ge "$max_wait" ]; then
      fail "App did not exit within ${max_wait}s. Please quit '${app_name}' manually and re-run this script."
    fi
    sleep 1
    waited=$((waited + 1))
  done

  log "App exited cleanly."
}

main() {
  parse_args "$@"

  local host_os
  host_os="$(uname -s)"
  if [ "$host_os" != "Darwin" ]; then
    fail "This updater is for macOS only (detected: ${host_os})."
  fi

  if [ "$CHECK_ONLY" -eq 0 ] && [ "$ALLOW_DETACHED" -eq 0 ]; then
    if is_inside_t3_code; then
      fail "Refusing to update while running inside T3 Code (quitting the app would terminate this updater). Please run this script from macOS Terminal.app (or pass --allow-detached if running outside the app lifecycle)."
    fi
  elif [ "$CHECK_ONLY" -eq 1 ] && is_inside_t3_code; then
    warn "Running inside T3 Code (--check is read-only; run the actual update from macOS Terminal.app)."
  fi

  command -v curl >/dev/null 2>&1 || fail "curl is required"
  command -v shasum >/dev/null 2>&1 || fail "shasum is required"

  local installed_version="not installed"
  local installed_bundle_id=""
  local installed_app_name
  installed_app_name="$(basename "$APP_PATH" .app)"
  if [ -f "${APP_PATH}/Contents/Info.plist" ]; then
    installed_version="$(read_plist_key "${APP_PATH}/Contents/Info.plist" "CFBundleShortVersionString" || printf 'unknown')"
    installed_bundle_id="$(read_plist_key "${APP_PATH}/Contents/Info.plist" "CFBundleIdentifier" || true)"
  fi

  TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/t3-fork-update.XXXXXX")"
  local release_json="${TMP_DIR}/release.json"
  local parsed_release="${TMP_DIR}/release.tsv"

  log "Checking release on ${REPO}..."
  fetch_release_metadata "$release_json"
  parse_release_json "$release_json" > "$parsed_release"
  select_release_assets "$parsed_release"

  [ -n "$RELEASE_TAG" ] || fail "Release response from ${REPO} did not include tag_name"
  local release_version="${RELEASE_TAG#v}"

  log "Repository:        ${REPO}"
  log "App path:          ${APP_PATH}"
  log "Installed version: ${installed_version}"
  log "Target release:    ${release_version} (${RELEASE_TAG})"
  if [ -n "$ASSET_NAME" ]; then
    log "macOS asset:       ${ASSET_NAME}"
  else
    log "macOS asset:       none found"
  fi
  if [ -n "$CHECKSUM_NAME" ]; then
    log "Checksum manifest: ${CHECKSUM_NAME}"
  else
    log "Checksum manifest: none found"
  fi

  if [ "$CHECK_ONLY" -eq 1 ]; then
    if [ "$installed_version" = "$release_version" ]; then
      log "Up to date."
    elif [ "$installed_version" = "not installed" ]; then
      log "App is not currently installed at ${APP_PATH}; release ${release_version} is available."
    else
      log "Update available: ${installed_version} -> ${release_version}"
    fi
    exit 0
  fi

  [ -n "$ASSET_NAME" ] && [ -n "$ASSET_URL" ] || fail "No macOS arm64 .zip or .dmg asset found in release ${RELEASE_TAG}"
  [ -n "$CHECKSUM_NAME" ] && [ -n "$CHECKSUM_URL" ] || fail "No SHA256SUMS manifest found in release ${RELEASE_TAG}; refusing unverified install"

  local app_parent
  app_parent="$(dirname "$APP_PATH")"
  [ -d "$app_parent" ] || fail "Target directory does not exist: ${app_parent}"
  [ -w "$app_parent" ] || fail "No write permission to ${app_parent}. Check permissions or re-run with appropriate access."
  if [ -e "$APP_PATH" ] && [ ! -w "$APP_PATH" ]; then
    fail "No write permission to existing app bundle: ${APP_PATH}"
  fi

  local archive_path="${TMP_DIR}/${ASSET_NAME}"
  local sums_path="${TMP_DIR}/${CHECKSUM_NAME}"

  log "Downloading ${CHECKSUM_NAME}..."
  download_file "$CHECKSUM_URL" "$sums_path" || fail "Failed to download ${CHECKSUM_NAME}"

  log "Downloading ${ASSET_NAME}..."
  download_file "$ASSET_URL" "$archive_path" || fail "Failed to download ${ASSET_NAME}"

  log "Verifying SHA-256 checksum before touching /Applications..."
  verify_sha256 "$archive_path" "$sums_path" "$ASSET_NAME"

  local extract_dir="${TMP_DIR}/extract"
  mkdir -p "$extract_dir"

  local lower_asset
  lower_asset="$(printf '%s' "$ASSET_NAME" | tr '[:upper:]' '[:lower:]')"
  case "$lower_asset" in
    *.zip)
      log "Extracting ZIP archive..."
      if command -v ditto >/dev/null 2>&1; then
        ditto -xk "$archive_path" "$extract_dir"
      else
        unzip -q "$archive_path" -d "$extract_dir"
      fi
      ;;
    *.dmg)
      log "Mounting DMG archive..."
      MOUNT_DIR="${TMP_DIR}/dmg-mount"
      mkdir -p "$MOUNT_DIR"
      hdiutil attach "$archive_path" -nobrowse -readonly -mountpoint "$MOUNT_DIR" -quiet || fail "Failed to mount ${ASSET_NAME}"
      local dmg_app=""
      dmg_app="$(find "$MOUNT_DIR" -maxdepth 2 -name "*.app" -type d | awk 'NR == 1 { print }')"
      [ -n "$dmg_app" ] || fail "No .app bundle found inside ${ASSET_NAME}"
      log "Copying app bundle from DMG..."
      ditto "$dmg_app" "${extract_dir}/$(basename "$dmg_app")"
      hdiutil detach "$MOUNT_DIR" -quiet || true
      MOUNT_DIR=""
      ;;
    *)
      fail "Unsupported archive format: ${ASSET_NAME}"
      ;;
  esac

  local new_app=""
  new_app="$(find "$extract_dir" -maxdepth 2 -name "*.app" -type d | awk 'NR == 1 { print }')"
  [ -n "$new_app" ] && [ -d "$new_app" ] || fail "Extracted archive did not contain a .app bundle"

  local new_plist="${new_app}/Contents/Info.plist"
  [ -f "$new_plist" ] || fail "Extracted .app bundle is missing Contents/Info.plist"
  if command -v plutil >/dev/null 2>&1; then
    plutil -lint "$new_plist" >/dev/null || fail "Extracted Info.plist failed validation"
  fi

  local new_version new_bundle_id new_executable
  new_version="$(read_plist_key "$new_plist" "CFBundleShortVersionString" || true)"
  new_bundle_id="$(read_plist_key "$new_plist" "CFBundleIdentifier" || true)"
  new_executable="$(read_plist_key "$new_plist" "CFBundleExecutable" || true)"

  [ -n "$new_version" ] || fail "Could not read CFBundleShortVersionString from extracted Info.plist"
  [ -n "$new_executable" ] || fail "Could not read CFBundleExecutable from extracted Info.plist"
  [ -x "${new_app}/Contents/MacOS/${new_executable}" ] || fail "Extracted app executable is missing or not executable: ${new_executable}"

  log "Verified extracted bundle: $(basename "$new_app") v${new_version} (${new_bundle_id:-unknown})"

  local quit_bundle_id="${installed_bundle_id:-$new_bundle_id}"
  quit_running_app "$APP_PATH" "$installed_app_name" "$quit_bundle_id"

  local timestamp backup_dir
  timestamp="$(date '+%Y%m%d-%H%M%S')"
  backup_dir="${BACKUP_ROOT}/${timestamp}"
  BACKUP_APP_PATH="${backup_dir}/$(basename "$APP_PATH")"

  if [ -d "$APP_PATH" ]; then
    log "Backing up existing app to ${BACKUP_APP_PATH}..."
    mkdir -p "$backup_dir"
    if ! mv "$APP_PATH" "$BACKUP_APP_PATH"; then
      fail "Failed to back up existing app bundle"
    fi
    BACKUP_MADE=1
  fi

  log "Installing new app bundle to ${APP_PATH}..."
  if ! mv "$new_app" "$APP_PATH"; then
    rollback
    fail "Failed to move new app bundle into ${APP_PATH}"
  fi
  NEW_INSTALLED=1

  log "Removing com.apple.quarantine extended attribute..."
  xattr -dr com.apple.quarantine "$APP_PATH" 2>/dev/null || true
  if xattr -p com.apple.quarantine "$APP_PATH" >/dev/null 2>&1; then
    rollback
    fail "Failed to clear com.apple.quarantine on ${APP_PATH}"
  fi

  log "Launching ${APP_PATH}..."
  if ! open -a "$APP_PATH"; then
    rollback
    fail "Failed to launch updated app at ${APP_PATH}"
  fi

  local launch_wait=0
  local started=0
  while [ "$launch_wait" -lt 10 ]; do
    if is_app_running "$APP_PATH"; then
      started=1
      break
    fi
    sleep 1
    launch_wait=$((launch_wait + 1))
  done

  if [ "$started" -eq 1 ]; then
    sleep 2
    if ! is_app_running "$APP_PATH"; then
      started=0
    fi
  fi

  if [ "$started" -ne 1 ]; then
    rollback
    if [ -d "$APP_PATH" ]; then
      open -a "$APP_PATH" >/dev/null 2>&1 || true
    fi
    fail "Updated app did not stay running after launch; rolled back to previous version."
  fi

  log "Update complete: ${installed_version} -> ${new_version}"
  if [ "$BACKUP_MADE" -eq 1 ]; then
    log "Previous app backup kept at: ${BACKUP_APP_PATH}"
  fi
}

main "$@"
