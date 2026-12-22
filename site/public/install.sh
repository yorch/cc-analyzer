#!/bin/sh
# cc-analyzer installer for macOS and Linux.
#
#   curl -fsSL https://cc-analyzer.brnby.com/install.sh | sh
#
# Environment overrides:
#   CC_ANALYZER_VERSION      release tag to install (e.g. v0.2.0); default: latest
#   CC_ANALYZER_INSTALL_DIR  install directory; default: $HOME/.local/bin
set -eu

REPO="yorch/cc-analyzer"
BIN="cc-analyzer"
INSTALL_DIR="${CC_ANALYZER_INSTALL_DIR:-$HOME/.local/bin}"
VERSION="${CC_ANALYZER_VERSION:-latest}"

info() { printf '  %s\n' "$*"; }
err() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}

command -v curl >/dev/null 2>&1 || err "curl is required to run this installer"

# HTTPS only, no protocol downgrade via redirects.
CURL="curl --proto =https --tlsv1.2"

# --- detect platform -------------------------------------------------------
os=$(uname -s)
case "$os" in
  Linux) os=linux ;;
  Darwin) os=darwin ;;
  *) err "unsupported OS '$os' — this installer supports macOS and Linux; on Windows use install.ps1" ;;
esac

arch=$(uname -m)
case "$arch" in
  x86_64 | amd64) arch=x64 ;;
  arm64 | aarch64) arch=arm64 ;;
  *) err "unsupported architecture '$arch'" ;;
esac

asset="${BIN}-${os}-${arch}"

# --- resolve download URL --------------------------------------------------
# Resolve "latest" to a concrete tag once (via the /releases/latest redirect),
# so the binary and its SHA256SUMS come from the same release even if a new one
# is published mid-install. If that HEAD request is blocked (some proxies), fall
# back to the latest/download alias — a tiny asset/manifest race, but it installs.
if [ "$VERSION" = latest ]; then
  resolved=$($CURL -fsSLI -o /dev/null -w '%{url_effective}' "https://github.com/${REPO}/releases/latest" 2>/dev/null | sed 's|.*/||') || resolved=""
  case "$resolved" in
    v[0-9]*) base="https://github.com/${REPO}/releases/download/${resolved}" ;;
    *) base="https://github.com/${REPO}/releases/latest/download" ;;
  esac
else
  base="https://github.com/${REPO}/releases/download/${VERSION}"
fi
url="${base}/${asset}"
sums_url="${base}/SHA256SUMS"

# --- download --------------------------------------------------------------
info "cc-analyzer (${VERSION}) · ${os}/${arch}"
info "downloading ${asset}..."
tmp=$(mktemp) || err "could not create a temporary file"
trap 'rm -f "$tmp" "$tmp.sums"' EXIT INT TERM
$CURL -fSL --progress-bar "$url" -o "$tmp" ||
  err "download failed — is ${asset} published for ${VERSION}? (${url})"

# --- verify checksum -------------------------------------------------------
# Fails closed, like `cc-analyzer update`: when the manifest cannot be fetched or
# does not list the asset, or no tool here can hash the download, nothing is
# installed. The one exemption is a pinned
# release older than v0.3.0, the first to publish SHA256SUMS, and only when the
# server really answers 404.
predates_manifest() {
  case "$VERSION" in
    v0.[012].*) return 0 ;;
    *) return 1 ;;
  esac
}
verify_checksum() {
  sums_file="${tmp}.sums"
  status=$($CURL -sSL -o "$sums_file" -w '%{http_code}' "$sums_url") || status=000
  if [ "$status" = 404 ] && predates_manifest; then
    info "${VERSION} predates SHA256SUMS; skipping checksum verification"
    return 0
  fi
  [ "$status" = 200 ] ||
    err "could not fetch SHA256SUMS (HTTP ${status}), so the download cannot be verified; nothing was installed. Try again later. (${sums_url})"
  expected=$(awk -v a="$asset" '{f=$2; sub(/^\*/,"",f); if (f==a) print $1}' "$sums_file" | head -1)
  [ -n "$expected" ] ||
    err "SHA256SUMS does not list ${asset}, so the download cannot be verified; nothing was installed"
  if command -v sha256sum >/dev/null 2>&1; then
    actual=$(sha256sum "$tmp" | awk '{print $1}')
  elif command -v shasum >/dev/null 2>&1; then
    actual=$(shasum -a 256 "$tmp" | awk '{print $1}')
  elif command -v openssl >/dev/null 2>&1; then
    actual=$(openssl dgst -sha256 <"$tmp" | awk '{print $NF}')
  else
    err "no sha256sum, shasum or openssl found, so the download cannot be verified; nothing was installed. Install one of them and run this again"
  fi
  [ "$actual" = "$expected" ] ||
    err "checksum mismatch for ${asset} (expected ${expected}, got ${actual})"
  info "checksum verified"
}
verify_checksum

# --- install ---------------------------------------------------------------
mkdir -p "$INSTALL_DIR" || err "could not create ${INSTALL_DIR}"
target="${INSTALL_DIR}/${BIN}"
chmod +x "$tmp"
mv "$tmp" "$target" || err "could not move binary into ${INSTALL_DIR}"
rm -f "$tmp.sums"
trap - EXIT INT TERM
info "installed to ${target}"

# --- PATH guidance ---------------------------------------------------------
case ":${PATH}:" in
  *":${INSTALL_DIR}:"*) ;;
  *)
    info ""
    info "${INSTALL_DIR} is not on your PATH. Add it to your shell profile:"
    info "  export PATH=\"${INSTALL_DIR}:\$PATH\""
    ;;
esac

info ""
info "Done. Run '${BIN} help', or just '${BIN}' for the interactive TUI."
