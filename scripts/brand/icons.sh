#!/bin/sh
# Draws every icon size from icon.svg. Needs rsvg-convert and ImageMagick.
set -eu
cd "$(dirname "$0")"
out=assets
mkdir -p "$out"
tile=$(mktemp) bleed=$(mktemp)
trap 'rm -f "$tile" "$bleed"' EXIT
# Web, Windows and Linux icons fill their square; macOS keeps the margin its grid asks for.
sed 's/viewBox="0 0 1024 1024"/viewBox="98 98 828 828"/' icon.svg >"$tile"
sed 's/viewBox="0 0 1024 1024"/viewBox="130 130 764 764"/; s/ rx="186"//' icon.svg >"$bleed"
rsvg-convert -w 1024 -h 1024 icon.svg -o "$out/macos-1024.png"
rsvg-convert -w 1024 -h 1024 "$tile" -o "$out/universal-1024.png"
rsvg-convert -w 1024 -h 1024 "$bleed" -o "$out/ios-1024.png"
rsvg-convert -w 180 -h 180 "$bleed" -o "$out/web-apple-touch-180.png"
for size in 16 32; do rsvg-convert -w $size -h $size "$tile" -o "$out/web-favicon-$size.png"; done
for size in 192 512; do rsvg-convert -w $size -h $size "$tile" -o "$out/web-icon-$size.png"; done
magick -background none "$out/universal-1024.png" -define icon:auto-resize=256,128,64,48,32,24,16 "$out/icon.ico"
