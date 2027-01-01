#!/bin/sh
# Installs the built package, runs the smoke test and removes the package.
set -eu

sudo apt-get update -q
sudo apt-get install -y ./dist/home-theater-linux-x64.deb desktop-file-utils
desktop-file-validate /usr/share/applications/home-theater-package.desktop
bun smoke.ts /usr/bin/home-theater
files=$(dpkg -L home-theater)
sudo apt-get remove -y home-theater

for file in $files; do
  if [ -f "$file" ] || [ -L "$file" ]; then
    echo "The package left $file"
    exit 1
  fi
done
echo 'Package: installed, tested and removed'
