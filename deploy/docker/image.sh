#!/bin/sh
# Stops when an image is older than this recipe needs, and runs the command after it otherwise:
# ./image.sh <image> [command]. update.sh asks it first of all, and each server before it starts.
# An image named by its digest alone or by another tag, such as one built from a commit, is taken
# as it is.
set -eu

# The oldest release whose server knows every setting of this recipe. Raise it together with a
# change that needs a newer server.
needs=1.0.0

image=$1
shift
version=$(echo "$image" | sed -nE 's#^(.*/)?groveindex:([0-9]+\.[0-9]+\.[0-9]+)(-(slim|text))?(@.*)?$#\2#p')
if [ -n "$version" ] && [ "$(printf '%s\n' "$needs" "$version" | sort -V | head -n 1)" != "$needs" ]; then
  echo "GROVEINDEX_IMAGE names GroveIndex $version, and this recipe needs $needs or later." >&2
  echo "An older server ignores the settings it does not know, such as the index's copy." >&2
  echo "Name a later image in .env. The main branch names it in .env.example once it is released." >&2
  exit 1
fi
[ $# -eq 0 ] || exec "$@"
