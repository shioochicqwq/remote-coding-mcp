#!/bin/sh
# remote-coding-mcp release installer.
#
#   curl -fsSL https://raw.githubusercontent.com/shioochicqwq/remote-coding-mcp/main/scripts/install.sh | sudo bash
#   curl -fsSL .../scripts/install.sh | sudo bash -s -- --version 0.2.0 --non-interactive --port 3101 --public-url https://mcp.example.com --repos '*'
#   sudo bash scripts/install.sh --tarball ./remote-coding-mcp-0.3.0-preview.2-linux-x64.tar.gz
#
# The script downloads a published release archive and SHA256SUMS over HTTPS
# (or installs from a local --tarball), verifies the checksum when available,
# extracts into <prefix>/releases/<version>, points isolated-current at it,
# and execs bin/rcm.mjs setup. It never pipes an unverified archive into a shell.
set -eu

REPOSITORY="shioochicqwq/remote-coding-mcp"
PREFIX="${RCM_PREFIX:-/opt/remote-coding-mcp}"
VERSION="${RCM_VERSION:-}"
TARBALL=""
NON_INTERACTIVE=0
ASSUME_YES=0
PASSTHROUGH=""

usage() {
  cat <<'EOF'
Usage: install.sh [options] [-- setup-options]

  --version VERSION   release version to install (default: latest GitHub release)
  --tarball PATH      install from a local release .tar.gz archive (skips GitHub download)
  --prefix DIR        install prefix (default: /opt/remote-coding-mcp, env RCM_PREFIX)
  --non-interactive   pass --non-interactive to "rcm setup" (requires --port,
                      --public-url and --repos)
  --yes               accept confirmations (passed to rcm setup)
  --full-access       opt-in DANGEROUS mode: disable the bubblewrap sandbox
                      (forwarded to "rcm setup --full-access"; requires --yes)
  --help              show this help

Any other supported options are forwarded verbatim to "rcm setup", for example:
  --etc DIR  --var DIR  --data DIR  --port N  --public-url URL  --repos LIST
  --github-token-file FILE  --client-name NAME  --client-redirect URI
  --client-out FILE  --no-service
EOF
}

log() {
  printf '[install] %s\n' "$*"
}

die() {
  printf '[install] error: %s\n' "$*" >&2
  exit 1
}

detect_distro() {
  if [ -r /etc/os-release ]; then
    OS_ID="$(sed -n 's/^ID=//p' /etc/os-release | head -n 1 | tr -d '"' | tr -d "'" | tr '[:upper:]' '[:lower:]')"
    OS_LIKE="$(sed -n 's/^ID_LIKE=//p' /etc/os-release | head -n 1 | tr -d '"' | tr -d "'" | tr '[:upper:]' '[:lower:]')"
    case " $OS_ID $OS_LIKE " in
      *" debian "*|*" ubuntu "*|*" linuxmint "*|*" pop "*|*" raspbian "*)
        printf '%s' "debian"
        return
        ;;
      *" fedora "*|*" rhel "*|*" centos "*|*" rocky "*|*" almalinux "*|*" amzn "*)
        printf '%s' "fedora"
        return
        ;;
      *" arch "*|*" manjaro "*|*" endeavouros "*)
        printf '%s' "arch"
        return
        ;;
      *" alpine "*)
        printf '%s' "alpine"
        return
        ;;
    esac
  fi
  printf '%s' "unknown"
}

install_hint_for() {
  DEP="$1"
  DISTRO="$(detect_distro)"
  case "$DEP" in
    curl)
      case "$DISTRO" in
        debian) printf '%s' "sudo apt-get update && sudo apt-get install -y curl" ;;
        fedora) printf '%s' "sudo dnf install -y curl" ;;
        arch) printf '%s' "sudo pacman -S --needed curl" ;;
        alpine) printf '%s' "sudo apk add curl" ;;
        *) printf '%s' "install curl with your OS package manager" ;;
      esac
      ;;
    tar)
      case "$DISTRO" in
        debian) printf '%s' "sudo apt-get update && sudo apt-get install -y tar" ;;
        fedora) printf '%s' "sudo dnf install -y tar" ;;
        arch) printf '%s' "sudo pacman -S --needed tar" ;;
        alpine) printf '%s' "sudo apk add tar" ;;
        *) printf '%s' "install tar with your OS package manager" ;;
      esac
      ;;
    sha256sum)
      case "$DISTRO" in
        debian) printf '%s' "sudo apt-get update && sudo apt-get install -y coreutils" ;;
        fedora) printf '%s' "sudo dnf install -y coreutils" ;;
        arch) printf '%s' "sudo pacman -S --needed coreutils" ;;
        alpine) printf '%s' "sudo apk add coreutils" ;;
        *) printf '%s' "install coreutils (sha256sum) with your OS package manager" ;;
      esac
      ;;
    node)
      case "$DISTRO" in
        debian) printf '%s' "curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt-get install -y nodejs" ;;
        fedora) printf '%s' "curl -fsSL https://rpm.nodesource.com/setup_22.x | sudo bash - && sudo dnf install -y nodejs" ;;
        arch) printf '%s' "sudo pacman -S --needed nodejs" ;;
        alpine) printf '%s' "sudo apk add nodejs" ;;
        *) printf '%s' "install Node.js >= 20.19 (https://nodejs.org/)" ;;
      esac
      ;;
    *)
      printf '%s' "install ${DEP} with your OS package manager"
      ;;
  esac
}

require_cmd() {
  CMD="$1"
  if ! command -v "$CMD" >/dev/null 2>&1; then
    die "${CMD} is required. Install with: $(install_hint_for "$CMD")"
  fi
}

read_pkg_version() {
  sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$1" | head -n 1
}

node_version_ok() {
  CANDIDATE="$1"
  [ -n "$CANDIDATE" ] && [ -x "$CANDIDATE" ] || return 1
  MAJOR="$("$CANDIDATE" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
  MINOR="$("$CANDIDATE" -p 'process.versions.node.split(".")[1]' 2>/dev/null || echo 0)"
  case "$MAJOR" in *[!0-9]*|'') return 1 ;; esac
  case "$MINOR" in *[!0-9]*|'') return 1 ;; esac
  if [ "$MAJOR" -gt 20 ]; then
    return 0
  fi
  if [ "$MAJOR" -eq 20 ] && [ "$MINOR" -ge 19 ]; then
    return 0
  fi
  return 1
}

quote() {
  # Safe single-quoted shell word for the final eval'd exec.
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

append_passthrough() {
  if [ -z "$PASSTHROUGH" ]; then
    PASSTHROUGH="$(quote "$1")"
  else
    PASSTHROUGH="$PASSTHROUGH $(quote "$1")"
  fi
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --version)
      [ "$#" -ge 2 ] || die "--version requires a value"
      VERSION="$2"
      shift 2
      ;;
    --version=*)
      VERSION="${1#*=}"
      shift
      ;;
    --tarball)
      [ "$#" -ge 2 ] || die "--tarball requires a value"
      TARBALL="$2"
      shift 2
      ;;
    --tarball=*)
      TARBALL="${1#*=}"
      shift
      ;;
    --prefix)
      [ "$#" -ge 2 ] || die "--prefix requires a value"
      PREFIX="$2"
      shift 2
      ;;
    --prefix=*)
      PREFIX="${1#*=}"
      shift
      ;;
    --non-interactive)
      NON_INTERACTIVE=1
      shift
      ;;
    --yes|-y)
      ASSUME_YES=1
      shift
      ;;
    --help|-h)
      usage
      exit 0
      ;;
    --etc|--var|--data|--port|--public-url|--repos|--github-token-file|--client-name|--client-redirect|--client-out|--unit-dir|--unit-name)
      [ "$#" -ge 2 ] || die "$1 requires a value"
      append_passthrough "$1"
      append_passthrough "$2"
      shift 2
      ;;
    --etc=*|--var=*|--data=*|--port=*|--public-url=*|--repos=*|--github-token-file=*|--client-name=*|--client-redirect=*|--client-out=*|--unit-dir=*|--unit-name=*)
      append_passthrough "$1"
      shift
      ;;
    --no-service|--full-access|--sandboxed)
      append_passthrough "$1"
      shift
      ;;
    *)
      die "unknown option: $1 (run --help)"
      ;;
  esac
done

[ "$(id -u)" -eq 0 ] || die "installing a system service requires root; re-run with sudo"

require_cmd tar
if [ -z "$TARBALL" ]; then
  require_cmd curl
  require_cmd sha256sum
else
  [ -f "$TARBALL" ] && [ -r "$TARBALL" ] || die "tarball not found or not readable: $TARBALL"
fi

case "$(uname -m)" in
  x86_64|amd64) ARCH="x64" ;;
  aarch64|arm64) ARCH="arm64" ;;
  *) die "unsupported architecture: $(uname -m) (supported: x86_64, aarch64)" ;;
esac
[ -n "$PREFIX" ] || die "empty prefix"
case "$PREFIX" in
  /|/opt|/etc|/var|/usr) die "refusing to use $PREFIX as the install prefix" ;;
esac

RELEASES_DIR="${PREFIX}/releases"

umask 077
TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/rcm-install.XXXXXX")"
cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT INT TERM

mkdir -p "$RELEASES_DIR"
chmod 0755 "$PREFIX" "$RELEASES_DIR" 2>/dev/null || true

if [ -n "$TARBALL" ]; then
  ARCHIVE_PATH="$TARBALL"
  ARCHIVE_NAME="$(basename "$TARBALL")"
  SIBLING_SUMS="$(dirname "$TARBALL")/SHA256SUMS"
  if [ -f "$SIBLING_SUMS" ] && command -v sha256sum >/dev/null 2>&1; then
    EXPECTED="$(awk -v file="$ARCHIVE_NAME" '$2 == file || $2 == "*" file { print $1; exit }' "$SIBLING_SUMS")"
    if [ -n "$EXPECTED" ]; then
      ACTUAL="$(sha256sum "$ARCHIVE_PATH" | awk '{ print $1 }')"
      if [ "$EXPECTED" != "$ACTUAL" ]; then
        die "SHA256 verification failed for ${ARCHIVE_NAME} (expected ${EXPECTED}, got ${ACTUAL})"
      fi
      log "SHA256 checksum verified from sibling SHA256SUMS"
    fi
  else
    log "installing from local tarball: ${ARCHIVE_PATH}"
  fi

  STAGING="${RELEASES_DIR}/.tarball.tmp.$$"
  rm -rf "$STAGING"
  mkdir -p "$STAGING"
  if tar -tzf "$ARCHIVE_PATH" | grep -Eq '(^/|(^|/)\.\.(/|$))'; then
    rm -rf "$STAGING"
    die "release archive contains an absolute or parent-directory path; refusing to extract"
  fi
  tar -xzf "$ARCHIVE_PATH" -C "$STAGING" || { rm -rf "$STAGING"; die "could not extract the release archive"; }
  for required in bin/rcm.mjs dist/src/index.js package.json; do
    [ -f "${STAGING}/${required}" ] || { rm -rf "$STAGING"; die "release archive is missing ${required}"; }
  done
  STAGED_VERSION="$(read_pkg_version "${STAGING}/package.json")"
  [ -n "$STAGED_VERSION" ] || { rm -rf "$STAGING"; die "could not read version from archive package.json"; }
  if [ -n "$VERSION" ]; then
    VERSION="${VERSION#v}"
    [ "$STAGED_VERSION" = "$VERSION" ] || { rm -rf "$STAGING"; die "release archive reports version ${STAGED_VERSION}, expected ${VERSION}"; }
  else
    VERSION="$STAGED_VERSION"
  fi
  case "$VERSION" in
    *[!0-9A-Za-z.+-]*) rm -rf "$STAGING"; die "invalid version: $VERSION" ;;
  esac
  TARGET="${RELEASES_DIR}/${VERSION}"
  if [ -d "$TARGET" ]; then
    rm -rf "$STAGING"
    INSTALLED_VERSION="$(read_pkg_version "$TARGET/package.json" 2>/dev/null || echo '')"
    if [ "$INSTALLED_VERSION" = "$VERSION" ]; then
      log "release ${VERSION} is already extracted at $TARGET"
    else
      die "$TARGET exists but is not version ${VERSION}; remove it manually before reinstalling"
    fi
  else
    mv "$STAGING" "$TARGET"
    chmod -R u=rwX,go=rX "$TARGET"
    log "extracted ${VERSION} to $TARGET"
  fi
else
  if [ -z "$VERSION" ]; then
    log "resolving the latest release"
    LATEST_JSON="$(curl -fsSL --max-time 30 -H 'Accept: application/vnd.github+json' \
      -H 'User-Agent: remote-coding-mcp-install' \
      "https://api.github.com/repos/${REPOSITORY}/releases/latest")" || die "could not query the latest release"
    VERSION="$(printf '%s' "$LATEST_JSON" | sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\(v\{0,1\}[^"]*\)".*/\1/p' | head -n 1)"
    [ -n "$VERSION" ] || die "could not determine the latest version; pass --version explicitly"
  fi
  VERSION="${VERSION#v}"
  case "$VERSION" in
    *[!0-9A-Za-z.+-]*) die "invalid version: $VERSION" ;;
  esac

  ARTIFACT="remote-coding-mcp-${VERSION}-linux-${ARCH}.tar.gz"
  BASE_URL="https://github.com/${REPOSITORY}/releases/download/v${VERSION}"
  TARGET="${RELEASES_DIR}/${VERSION}"

  REUSE=0
  if [ -d "$TARGET" ]; then
    if [ -f "$TARGET/bin/rcm.mjs" ] && [ -f "$TARGET/dist/src/index.js" ] && [ -f "$TARGET/package.json" ]; then
      INSTALLED_VERSION="$(read_pkg_version "$TARGET/package.json" 2>/dev/null || echo '')"
      if [ "$INSTALLED_VERSION" = "$VERSION" ]; then
        REUSE=1
        log "release ${VERSION} is already extracted at $TARGET"
      else
        die "$TARGET exists but is not version ${VERSION}; remove it manually before reinstalling"
      fi
    else
      die "$TARGET exists but looks incomplete; remove it manually before reinstalling"
    fi
  fi

  if [ "$REUSE" -eq 0 ]; then
    log "downloading ${BASE_URL}/${ARTIFACT}"
    curl -fL --retry 3 --retry-delay 2 --max-time 300 -o "${TMP_DIR}/${ARTIFACT}" "${BASE_URL}/${ARTIFACT}" \
      || die "download failed: ${BASE_URL}/${ARTIFACT}"
    curl -fsSL --retry 3 --max-time 60 -o "${TMP_DIR}/SHA256SUMS" "${BASE_URL}/SHA256SUMS" \
      || die "download failed: ${BASE_URL}/SHA256SUMS"

    EXPECTED="$(awk -v file="$ARTIFACT" '$2 == file || $2 == "*" file { print $1; exit }' "${TMP_DIR}/SHA256SUMS")"
    [ -n "$EXPECTED" ] || die "SHA256SUMS does not list ${ARTIFACT}; refusing to install an unverified archive"
    ACTUAL="$(sha256sum "${TMP_DIR}/${ARTIFACT}" | awk '{ print $1 }')"
    if [ "$EXPECTED" != "$ACTUAL" ]; then
      die "SHA256 verification failed for ${ARTIFACT} (expected ${EXPECTED}, got ${ACTUAL})"
    fi
    log "SHA256 checksum verified"

    STAGING="${RELEASES_DIR}/.${VERSION}.tmp.$$"
    rm -rf "$STAGING"
    mkdir -p "$STAGING"
    if tar -tzf "${TMP_DIR}/${ARTIFACT}" | grep -Eq '(^/|(^|/)\.\.(/|$))'; then
      rm -rf "$STAGING"
      die "release archive contains an absolute or parent-directory path; refusing to extract"
    fi
    tar -xzf "${TMP_DIR}/${ARTIFACT}" -C "$STAGING" || { rm -rf "$STAGING"; die "could not extract the release archive"; }
    for required in bin/rcm.mjs dist/src/index.js package.json; do
      [ -f "${STAGING}/${required}" ] || { rm -rf "$STAGING"; die "release archive is missing ${required}"; }
    done
    STAGED_VERSION="$(read_pkg_version "${STAGING}/package.json")"
    [ "$STAGED_VERSION" = "$VERSION" ] || { rm -rf "$STAGING"; die "release archive reports version ${STAGED_VERSION:-unknown}, expected ${VERSION}"; }
    if [ -d "$TARGET" ]; then
      rm -rf "$STAGING"
      die "$TARGET appeared during installation; aborting"
    fi
    mv "$STAGING" "$TARGET"
    chmod -R u=rwX,go=rX "$TARGET"
    log "extracted ${VERSION} to $TARGET"
  fi
fi

LINK_TMP="${PREFIX}/.isolated-current.$$"
rm -f "$LINK_TMP"
ln -sfn "releases/${VERSION}" "$LINK_TMP"
if mv -Tf "$LINK_TMP" "$PREFIX/isolated-current" 2>/dev/null; then
  :
else
  rm -f "$PREFIX/isolated-current"
  mv "$LINK_TMP" "$PREFIX/isolated-current"
fi
log "isolated-current -> releases/${VERSION}"

# Prefer the Node.js binary bundled inside the extracted release; fall back to host PATH.
NODE_BIN=""
BUNDLED_NODE="${PREFIX}/isolated-current/bin/node"
if node_version_ok "$BUNDLED_NODE"; then
  NODE_BIN="$BUNDLED_NODE"
  log "using bundled Node runtime: ${NODE_BIN} ($("$NODE_BIN" --version 2>/dev/null || echo unknown))"
else
  HOST_NODE="$(command -v node 2>/dev/null || true)"
  if node_version_ok "$HOST_NODE"; then
    NODE_BIN="$HOST_NODE"
  elif [ -n "$HOST_NODE" ]; then
    die "$HOST_NODE is $("$HOST_NODE" --version 2>/dev/null || echo unknown); Node.js >= 20.19 is required. Install with: $(install_hint_for node)"
  else
    die "Node.js >= 20.19 is required (no bundled bin/node in release and node is not on PATH). Install with: $(install_hint_for node)"
  fi
fi

if [ "$NON_INTERACTIVE" -eq 0 ] && [ ! -t 0 ]; then
  # curl | bash leaves stdin as a pipe, but an interactive terminal may still be
  # available. Reattach it so the setup wizard works; otherwise finish with a hint.
  if ( : < /dev/tty ) 2>/dev/null; then
    exec < /dev/tty
  else
    log "no terminal is available for the interactive setup wizard"
    log "release ${VERSION} is installed at ${PREFIX}/isolated-current"
    log "run: sudo ${NODE_BIN} ${PREFIX}/isolated-current/bin/rcm.mjs setup --prefix ${PREFIX}"
    exit 0
  fi
fi

SETUP_CMD="exec $(quote "$NODE_BIN") $(quote "${PREFIX}/isolated-current/bin/rcm.mjs") setup --prefix $(quote "$PREFIX")"
if [ "$NON_INTERACTIVE" -eq 1 ]; then
  SETUP_CMD="$SETUP_CMD --non-interactive"
fi
if [ "$ASSUME_YES" -eq 1 ]; then
  SETUP_CMD="$SETUP_CMD --yes"
fi
if [ -n "$PASSTHROUGH" ]; then
  SETUP_CMD="$SETUP_CMD $PASSTHROUGH"
fi
log "running rcm setup"
eval "$SETUP_CMD"
