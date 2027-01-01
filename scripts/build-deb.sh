#!/usr/bin/env bash
# Build a Debian .deb package for LaCLI using only dpkg-deb.
# No debhelper / fpm required.
#
# Usage: scripts/build-deb.sh [version]
# Output: dist/lacli_<version>_all.deb
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VERSION="${1:-$(node -p "require('$ROOT/package.json').version")}"
PKG="lacli"
ARCH="all"
OUT="$ROOT/dist"
STAGE="$OUT/stage"

echo "==> Building $PKG $VERSION ($ARCH)"

rm -rf "$STAGE"
mkdir -p "$STAGE/DEBIAN"
mkdir -p "$STAGE/usr/bin"
mkdir -p "$STAGE/usr/lib/$PKG"
mkdir -p "$STAGE/usr/share/doc/$PKG"
mkdir -p "$STAGE/usr/share/licenses/$PKG"

# Runtime payload: zero-dependency, so just copy the sources.
cp -r "$ROOT/src" "$STAGE/usr/lib/$PKG/"
install -m 755 "$ROOT/bin/lacli.js" "$STAGE/usr/bin/$PKG"

# Docs & license
cp "$ROOT/README.md" "$STAGE/usr/share/doc/$PKG/"
cp "$ROOT/LICENSE" "$STAGE/usr/share/licenses/$PKG/LICENSE"
gzip -9n -c "$ROOT/README.md" > "$STAGE/usr/share/doc/$PKG/README.md.gz"
cat > "$STAGE/usr/share/doc/$PKG/copyright" <<'COPYRIGHT'
Format: https://www.debian.org/doc/packaging-manuals/copyright-format/1.0/
Upstream-Name: lacli
Source: https://github.com/YannChemin/LaCLI

Files: *
Copyright: Yann Chemin
License: Unlicense
 This is free and unencumbered software released into the public domain.
COPYRIGHT
gzip -9n -c "$STAGE/usr/share/doc/$PKG/copyright" > "$STAGE/usr/share/doc/$PKG/copyright.gz"

# Maintainer scripts & metadata
cat > "$STAGE/DEBIAN/control" <<CONTROL
Package: $PKG
Version: $VERSION
Section: interpreters
Priority: optional
Architecture: $ARCH
Depends: nodejs (>= 18)
Recommends: gnome-terminal
Suggests: gsettings-desktop-schemas
Installed-Size: $(du -sk "$STAGE" | cut -f1)
Maintainer: Yann Chemin <yann.chemin@example.com>
Description: Zen terminal agent with live GNOME theme adaptation
 LaCLI is a minimalistic, zero-dependency command-line agent in the
 spirit of Mistral Vibe and Claude Code. It opens straight to a prompt
 (no banner, no logo), adapts seamlessly to the running GNOME theme
 (dark or light, live) and stays out of the way.
 .
 Features: live GNOME dark/light adaptation, slash commands with tab
 completion, agent tools (read/write/edit/bash/glob/grep), background jobs that
 wake the agent when they finish, approval modes
 (plan/ask/guarded/auto/yolo) with rules and remembered grants, unattended work
 towards a goal or a TODO.md with check and review, auto-compact
 before the model context window fills, providers (Ollama default, OpenAI,
 Anthropic, Mistral, custom), session persistence, zero npm dependencies.
License: Unlicense
CONTROL

cat > "$STAGE/DEBIAN/postinst" <<'POSTINST'
#!/bin/sh
set -e
# Convenience symlink for users who type `lacli`.
if [ ! -e /usr/local/bin/lacli ]; then
  ln -sf /usr/bin/lacli /usr/local/bin/lacli 2>/dev/null || true
fi
POSTINST
chmod 755 "$STAGE/DEBIAN/postinst"

cat > "$STAGE/DEBIAN/postrm" <<'POSTRM'
#!/bin/sh
set -e
if [ "$1" = remove ] || [ "$1" = purge ]; then
  rm -f /usr/local/bin/lacli 2>/dev/null || true
fi
POSTRM
chmod 755 "$STAGE/DEBIAN/postrm"

# Build
mkdir -p "$OUT"
DEB="$OUT/${PKG}_${VERSION}_${ARCH}.deb"
dpkg-deb --build --root-owner-group "$STAGE" "$DEB"

echo "==> Built: $DEB"
dpkg-deb --info "$DEB" | sed 's/^/    /'