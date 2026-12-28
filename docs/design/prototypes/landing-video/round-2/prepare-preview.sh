#!/bin/sh
# Assemble an offline review copy with the two separately distributed films.
# Usage: sh prepare-preview.sh EN.mp4 UA.mp4 NEW_DIRECTORY
set -eu
if [ "$#" -ne 3 ] || [ ! -r "$1" ] || [ ! -r "$2" ]; then
  echo "Usage: sh prepare-preview.sh EN.mp4 UA.mp4 NEW_DIRECTORY" >&2
  exit 1
fi
source_dir=$(CDPATH="" cd -- "$(dirname -- "$0")" && pwd)
root="$3"
mkdir -- "$root"
round="$root/docs/design/prototypes/landing-video/round-2"
mkdir -p "$round/media" "$round/../assets/en" "$round/../assets/uk" "$root/public/brand"
cp "$source_dir"/*.html "$source_dir"/*.css "$source_dir"/*.js "$source_dir"/board-*.svg "$round/"
cp "$source_dir"/../assets/fonts.css "$source_dir"/../assets/FONT-LICENSE.txt "$source_dir"/../assets/delegatus-mark.svg "$round/../assets/"
for lang in en uk; do
  cp "$source_dir/../assets/$lang/captions.js" "$round/../assets/$lang/"
done
cp -R "$source_dir/../../../../../public/brand/schemes" "$root/public/brand/"
cp "$1" "$round/media/Delegatus-Arc-EN.mp4"
cp "$2" "$round/media/Delegatus-Arc-UA.mp4"
printf 'Open %s/film.html or %s/scheme.html\n' "$round" "$round"
