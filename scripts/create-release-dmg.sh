#!/bin/bash
set -euo pipefail

stage=${1:?Expected the staged release directory}
volume_name=${2:?Expected the disk image volume name}
output=${3:?Expected an output DMG path}
script_dir="$(cd "$(dirname "$0")" && pwd)"
scratch="$(mktemp -d)"
mount_dir="$scratch/volume"
layout_image="$scratch/layout.dmg"

cleanup() {
  # Never recursively delete a directory that might still be a mounted disk.
  if [[ -e "$mount_dir/.background/harbor.tiff" ]]; then
    hdiutil detach "$mount_dir" >/dev/null || return 1
  fi
  rm -f "$layout_image"
  if [[ -d "$mount_dir" ]]; then rmdir "$mount_dir"; fi
  rmdir "$scratch"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

mkdir -p "$stage/.background" "$mount_dir"
cp "$script_dir/../branding/dmg/harbor.tiff" "$stage/.background/harbor.tiff"
hdiutil create -quiet -volname "$volume_name" -srcfolder "$stage" -fs HFS+ -format UDRW "$layout_image"
hdiutil attach -quiet -nobrowse -noautoopen -mountpoint "$mount_dir" "$layout_image"

# Finder binds the background to this volume and saves the icon positions on close.
osascript - "$mount_dir" <<'APPLESCRIPT'
on run argv
    set mountPath to item 1 of argv
    set volumeRoot to POSIX file mountPath as alias
    set artwork to POSIX file (mountPath & "/.background/harbor.tiff") as alias
    tell application "Finder"
        set w to make new Finder window to volumeRoot
        set current view of w to icon view
        set toolbar visible of w to false
        set statusbar visible of w to false
        set pathbar visible of w to false
        set bounds of w to {140, 100, 860, 570}
        set opts to icon view options of w
        set arrangement of opts to not arranged
        set label position of opts to bottom
        set icon size of opts to 72
        set text size of opts to 13
        set shows item info of opts to false
        set background picture of opts to artwork
        set position of item "DBDock.app" of w to {355, 197}
        set position of item "Applications" of w to {588, 197}
        set position of item "Read Me.txt" of w to {595, 338}
        update volumeRoot without registering applications
        close w
    end tell
end run
APPLESCRIPT

for ((attempt = 0; attempt < 20; attempt++)); do
  [[ -s "$mount_dir/.DS_Store" ]] && break
  sleep 0.5
done
[[ -s "$mount_dir/.DS_Store" ]] || { echo "Finder did not save the DMG layout" >&2; exit 1; }
hdiutil detach "$mount_dir" >/dev/null
hdiutil convert -quiet "$layout_image" -format UDZO -o "$output"
hdiutil verify "$output" >/dev/null
