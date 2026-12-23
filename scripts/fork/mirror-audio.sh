#!/usr/bin/env bash
# Keeps a copy of the read-aloud engine and voices in this repository's releases, because TX
# downloads them from here and never from the official project. Does nothing when they are there.
#   scripts/fork/mirror-audio.sh           GH_TOKEN needs write access to releases
#   DRY_RUN=<folder> …                     only download and verify
set -euo pipefail
cd "$(dirname "$0")/../.."
self=scripts/fork/mirror-audio.sh

FROM=pingdotgg/audio.cpp
TO="${GH_REPO:-${GITHUB_REPOSITORY:-}}"
[[ -n "$TO" || -n "${DRY_RUN:-}" ]] || { echo "Set GH_REPO." >&2; exit 1; }

engine="$(sed -n 's/^export const AUDIO_CPP_VERSION = "\(.*\)";$/\1/p' packages/audio-cpp/src/runtime.ts)"
voices="$(sed -n 's/^const VOICE_CLIP_RELEASE = "\(.*\)";$/\1/p' apps/server/src/speech/LocalSpeechSynthesis.ts)"
[[ -n "$engine" && -n "$voices" ]] || { echo "The versions moved; update this script." >&2; exit 1; }

# espeak-ng-1.52.0.tar.gz        bb4338102ff3b49a81423da8a1a158b420124b055b60fa76cfb4b18677130a23
# …-voices-NOTICE.txt            6cede55930cb67912d3f056b51f0c68ed4c700683f728bd4d3025274bd4bf475
mirror() { # <version> <file>...
  local version="$1" tag="audio-$1" work file
  shift
  if [[ -z "${DRY_RUN:-}" ]]; then
    local have
    have="$(gh release view "$tag" --repo "$TO" --json assets --jq '.assets[].name' 2>/dev/null || true)"
    local missing=0
    for file in "$@"; do grep -qxF "$file" <<<"$have" || missing=1; done
    [[ "$missing" == 1 ]] || { echo "$tag is complete."; return; }
  fi
  work="${DRY_RUN:-$(mktemp -d)}/$version"
  mkdir -p "$work"
  for file in "$@"; do
    curl -fsSL --retry 3 -o "$work/$file" "https://github.com/$FROM/releases/download/$version/$file"
  done
  # The app knows the files it asks for; the two only people read are listed above.
  for file in "$@"; do
    grep -qF "$(sha256sum "$work/$file" | cut -d' ' -f1)" "$self" \
      packages/audio-cpp/src/runtime.ts apps/server/src/speech/LocalSpeechSynthesis.ts ||
      { echo "$file is not the file the app expects." >&2; exit 1; }
    echo "$file OK"
  done
  [[ -z "${DRY_RUN:-}" ]] || return 0
  gh release view "$tag" --repo "$TO" >/dev/null 2>&1 ||
    gh release create "$tag" --repo "$TO" --prerelease --latest=false --title "Read-aloud files $version" \
      --notes "Unchanged copies of files from https://github.com/$FROM/releases/tag/$version, which TX downloads when you turn on local read-aloud. eSpeak NG is GPL-3.0; its source is attached. The voices are LibriTTS-R recordings, CC BY 4.0; see the notice."
  gh release upload "$tag" --repo "$TO" --clobber "${@/#/$work/}"
}

mirror "$engine" "audio-$engine-lib-macos-arm64-metal.tar.gz" "audio-$engine-lib-linux-x64-vulkan.tar.gz" \
  "audio-$engine-espeak-ng-data.bin" espeak-ng-1.52.0.tar.gz
mirror "$voices" "audio-$voices-voice-female-1.wav" "audio-$voices-voice-female-2.wav" \
  "audio-$voices-voice-male-1.wav" "audio-$voices-voice-male-2.wav" "audio-$voices-voices-NOTICE.txt"
