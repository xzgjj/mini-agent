#!/usr/bin/env sh
# dsh-min installer (Linux/macOS, no sudo).
#
#   sh scripts/install.sh
#   DSH_MIN_PREFIX=/opt/dsh-min sh scripts/install.sh
#   sh scripts/install.sh --uninstall
set -eu

PREFIX="${DSH_MIN_PREFIX:-$HOME/.local/share/dsh-min}"
BIN_DIR="${DSH_MIN_BIN:-$HOME/.local/bin}"
HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
ROOT=$(dirname "$HERE")

if [ "${1:-}" = "--uninstall" ]; then
  rm -rf "$PREFIX"
  rm -f "$BIN_DIR/dsh-min"
  echo "dsh-min: removed $PREFIX and $BIN_DIR/dsh-min"
  exit 0
fi

if ! command -v node >/dev/null 2>&1; then
  echo "dsh-min: Node.js >= 22.19 is required (node not found)" >&2
  exit 1
fi
node -e 'const v=process.versions.node.split(".").map(Number);process.exit(v[0]>=22&&(v[0]>22||v[1]>=19)?0:1)' || {
  echo "dsh-min: Node.js >= 22.19 is required; found $(node --version)" >&2
  exit 1
}

if [ ! -f "$ROOT/bin/dsh-min.mjs" ]; then
  echo "dsh-min: source does not contain bin/dsh-min.mjs: $ROOT" >&2
  exit 1
fi

mkdir -p "$PREFIX" "$BIN_DIR"
rm -rf "$PREFIX/bin" "$PREFIX/src"
cp -R "$ROOT/bin" "$PREFIX/bin"
cp -R "$ROOT/src" "$PREFIX/src"
for file in package.json README.md LICENSE; do
  [ -f "$ROOT/$file" ] && cp "$ROOT/$file" "$PREFIX/$file"
done

cat > "$BIN_DIR/dsh-min" <<EOF
#!/usr/bin/env sh
exec node "$PREFIX/bin/dsh-min.mjs" "\$@"
EOF
chmod +x "$BIN_DIR/dsh-min"

echo "dsh-min: installed to $PREFIX"
echo "  run:  dsh-min -p \"hello\""
case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *) echo "  add to PATH:  export PATH=\"$BIN_DIR:\$PATH\"" ;;
esac
