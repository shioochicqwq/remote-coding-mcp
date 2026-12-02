#!/bin/sh
# remote-coding-mcp release installer.
#
#   curl -fsSL https://raw.githubusercontent.com/shioochicqwq/remote-coding-mcp/main/scripts/install.sh | sudo bash
#   curl -fsSL .../scripts/install.sh | sudo bash -s -- --version 0.2.0 --non-interactive --port 3101 --public-url https://mcp.example.com --repos '*'
#   sudo bash scripts/install.sh --tarball ./remote-coding-mcp-0.3.0-linux-x64.tar.gz
#
# The script downloads a published release archive and SHA256SUMS over HTTPS
# (or installs from a local --tarball and trusted SHA256SUMS), verifies the
# archive before extraction, and runs bin/rcm.mjs setup from the release.
set -eu

REPOSITORY="shioochicqwq/remote-coding-mcp"
PREFIX="${RCM_PREFIX:-/opt/remote-coding-mcp}"
VERSION="${RCM_VERSION:-}"
TARBALL=""
SHA256SUMS_FILE=""
NON_INTERACTIVE=0
NO_SETUP=0
ASSUME_YES=0
FULL_ACCESS=0
PASSTHROUGH=""

usage() {
  cat <<'EOF'
Usage: install.sh [options] [-- setup-options]

  --version VERSION   release version to install (default: latest GitHub release)
  --tarball PATH       install from a trusted local release archive (skips GitHub download)
  --sha256sums PATH    checksum file for --tarball (default: SHA256SUMS beside the archive)
                       a unique, matching SHA-256 entry is required
  --prefix DIR        install prefix (default: /opt/remote-coding-mcp, env RCM_PREFIX)
  --non-interactive   pass --non-interactive to "rcm setup" (requires --port,
                      --public-url and --repos)
  --no-setup          install the release and rcm binary only; skip running "rcm setup"
  --yes               accept confirmations (passed to rcm setup)
  --full-access       opt-in DANGEROUS mode: disable the bubblewrap sandbox
                      (forwarded to "rcm setup --full-access"; requires --yes)
  --help              show this help

Any other supported options are forwarded verbatim to "rcm setup", for example:
  --etc DIR  --var DIR  --data DIR  --port N  --public-url URL  --repos LIST
  --github-token-file FILE  --client-name NAME  --client-redirect URI
  --client-out FILE  --no-service  --no-wait  --sandboxed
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

detect_distro_label() {
  if [ -r /etc/os-release ]; then
    LABEL="$(sed -n 's/^PRETTY_NAME=//p' /etc/os-release | head -n 1 | tr -d '"' | tr -d "'")"
    if [ -n "$LABEL" ]; then
      printf '%s' "$LABEL"
      return
    fi
  fi
  printf '%s' "$(detect_distro)"
}

has_tty() {
  if [ -t 0 ]; then
    return 0
  fi
  if [ -r /dev/tty ] && ( : < /dev/tty ) 2>/dev/null; then
    return 0
  fi
  return 1
}

prompt_confirm() {
  PROMPT_MSG="$1"
  DEFAULT_ANSWER="${2:-y}"
  if [ "$NON_INTERACTIVE" -eq 1 ]; then
    return 1
  fi
  if [ "$ASSUME_YES" -eq 1 ]; then
    return 0
  fi
  if ! has_tty; then
    return 1
  fi
  if [ "$DEFAULT_ANSWER" = "y" ]; then
    SUFFIX="[Y/n]"
  else
    SUFFIX="[y/N]"
  fi
  printf '[install] %s %s ' "$PROMPT_MSG" "$SUFFIX" >&2
  ANSWER=""
  if [ -t 0 ]; then
    IFS= read -r ANSWER || ANSWER=""
  else
    IFS= read -r ANSWER < /dev/tty || ANSWER=""
  fi
  case "$ANSWER" in
    '')
      [ "$DEFAULT_ANSWER" = "y" ]
      return
      ;;
    [Yy]|[Yy][Ee][Ss])
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

pkg_name_for() {
  DEP="$1"
  DISTRO="$2"
  case "$DEP" in
    curl) printf '%s' "curl" ;;
    tar) printf '%s' "tar" ;;
    sha256sum) printf '%s' "coreutils" ;;
    git) printf '%s' "git" ;;
    rg) printf '%s' "ripgrep" ;;
    bwrap) printf '%s' "bubblewrap" ;;
    node)
      case "$DISTRO" in
        arch|alpine) printf '%s' "nodejs" ;;
        *) printf '%s' "" ;;
      esac
      ;;
    *) printf '%s' "" ;;
  esac
}

install_cmd_for_pkgs() {
  DISTRO="$1"
  shift
  PKGS="$*"
  [ -n "$PKGS" ] || return 1
  case "$DISTRO" in
    debian) printf 'apt-get update && apt-get install -y %s' "$PKGS" ;;
    fedora) printf 'dnf install -y %s' "$PKGS" ;;
    arch) printf 'pacman -S --needed --noconfirm %s' "$PKGS" ;;
    alpine) printf 'apk add %s' "$PKGS" ;;
    *) return 1 ;;
  esac
}

install_hint_for() {
  DEP="$1"
  DISTRO="$(detect_distro)"
  case "$DEP" in
    curl|tar|sha256sum|git|rg|bwrap)
      PKG="$(pkg_name_for "$DEP" "$DISTRO")"
      case "$DISTRO" in
        debian) printf 'sudo apt-get update && sudo apt-get install -y %s' "$PKG" ;;
        fedora) printf 'sudo dnf install -y %s' "$PKG" ;;
        arch) printf 'sudo pacman -S --needed %s' "$PKG" ;;
        alpine) printf 'sudo apk add %s' "$PKG" ;;
        *) printf 'install %s with your OS package manager' "$DEP" ;;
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

detect_pkg_manager() {
  if command -v apt-get >/dev/null 2>&1; then
    printf '%s' "apt-get"
  elif command -v dnf >/dev/null 2>&1; then
    printf '%s' "dnf"
  elif command -v pacman >/dev/null 2>&1; then
    printf '%s' "pacman"
  elif command -v apk >/dev/null 2>&1; then
    printf '%s' "apk"
  else
    printf '%s' "unknown"
  fi
}

prompt_retry_action() {
  ALLOW_CONTINUE="$1"
  if [ "$NON_INTERACTIVE" -eq 1 ] || ! has_tty; then
    printf '%s' "abort"
    return
  fi
  while :; do
    if [ "$ALLOW_CONTINUE" -eq 1 ]; then
      printf '[install] Choose an action: [r]etry / [c]ontinue / [a]bort (default: r): ' >&2
    else
      printf '[install] Choose an action: [r]etry / [a]bort (default: r): ' >&2
    fi
    ANSWER=""
    if [ -t 0 ]; then
      IFS= read -r ANSWER || ANSWER="a"
    else
      IFS= read -r ANSWER < /dev/tty || ANSWER="a"
    fi
    case "$ANSWER" in
      ''|[Rr]|[Rr][Ee][Tt][Rr][Yy])
        printf '%s' "retry"
        return
        ;;
      [Cc]|[Cc][Oo][Nn][Tt][Ii][Nn][Uu][Ee])
        if [ "$ALLOW_CONTINUE" -eq 1 ]; then
          printf '%s' "continue"
          return
        fi
        ;;
      [Aa]|[Aa][Bb][Oo][Rr][Tt]|[Qq]|[Qq][Uu][Ii][Tt])
        printf '%s' "abort"
        return
        ;;
    esac
  done
}

offer_install_deps() {
  FATAL_ON_MISSING="$1"
  shift
  MISSING=""
  for DEP in "$@"; do
    if ! command -v "$DEP" >/dev/null 2>&1; then
      MISSING="${MISSING:+$MISSING }$DEP"
    fi
  done
  [ -n "$MISSING" ] || return 0

  DISTRO="$(detect_distro)"
  PKGS=""
  for DEP in $MISSING; do
    PKG="$(pkg_name_for "$DEP" "$DISTRO")"
    if [ -n "$PKG" ]; then
      case " $PKGS " in
        *" $PKG "*) ;;
        *) PKGS="${PKGS:+$PKGS }$PKG" ;;
      esac
    fi
  done

  CMD=""
  if [ -n "$PKGS" ]; then
    CMD="$(install_cmd_for_pkgs "$DISTRO" $PKGS 2>/dev/null || true)"
  fi

  if [ -n "$CMD" ] && [ "$NON_INTERACTIVE" -eq 0 ] && has_tty; then
    log "missing required dependencies: ${MISSING}"
    log "command to install them (${DISTRO}):"
    log "  ${CMD}"
    if prompt_confirm "Install missing dependencies now?" "y"; then
      while :; do
        log "installing dependencies..."
        INSTALL_ERR_FILE="$(mktemp /tmp/rcm-dep-err.XXXXXX 2>/dev/null || true)"
        INSTALL_RC=0
        if [ -n "$INSTALL_ERR_FILE" ]; then
          sh -c "$CMD" 2>"$INSTALL_ERR_FILE" || INSTALL_RC=$?
        else
          sh -c "$CMD" || INSTALL_RC=$?
        fi

        if [ "$INSTALL_RC" -eq 0 ]; then
          [ -n "$INSTALL_ERR_FILE" ] && rm -f -- "$INSTALL_ERR_FILE"
          STILL_MISSING=""
          for DEP in $MISSING; do
            if ! command -v "$DEP" >/dev/null 2>&1; then
              STILL_MISSING="${STILL_MISSING:+$STILL_MISSING }$DEP"
            fi
          done
          if [ -z "$STILL_MISSING" ]; then
            log "✓ dependencies installed: ${MISSING}"
            return 0
          fi
          MISSING="$STILL_MISSING"
          REASON="command succeeded, but still missing: ${STILL_MISSING}"
        else
          REASON="exit code ${INSTALL_RC}"
          if [ -n "$INSTALL_ERR_FILE" ] && [ -s "$INSTALL_ERR_FILE" ]; then
            ERR_TAIL="$(tail -n 5 "$INSTALL_ERR_FILE" | tr '\n' ' ' | sed 's/[[:space:]]\+/ /g')"
            REASON="exit code ${INSTALL_RC}: ${ERR_TAIL}"
          fi
          [ -n "$INSTALL_ERR_FILE" ] && rm -f -- "$INSTALL_ERR_FILE"
        fi

        log "✗ dependency installation failed (${REASON})"
        ALLOW_CONT=1
        if [ "$FATAL_ON_MISSING" -eq 1 ]; then
          ALLOW_CONT=0
        fi
        ACTION="$(prompt_retry_action "$ALLOW_CONT")"
        case "$ACTION" in
          retry)
            continue
            ;;
          continue)
            log "continuing without installing: ${MISSING}"
            break
            ;;
          *)
            die "aborted after dependency installation failure (${REASON})"
            ;;
        esac
      done
    else
      log "skipped automatic dependency installation"
    fi
  fi

  if [ -n "$CMD" ]; then
    HINT="sudo ${CMD}"
  else
    HINT=""
    for DEP in $MISSING; do
      ONE_HINT="$(install_hint_for "$DEP")"
      HINT="${HINT:+$HINT ; }${ONE_HINT}"
    done
  fi

  if [ "$FATAL_ON_MISSING" -eq 1 ]; then
    die "missing required dependencies (${MISSING}). Install with: ${HINT}"
  else
    log "warning: missing runtime dependencies (${MISSING}). Install with:"
    log "  ${HINT}"
  fi
}

ensure_cli_symlink() {
  if [ -z "${RCM_BIN_DIR:-}" ] && [ "$PREFIX" != "/opt/remote-coding-mcp" ]; then
    return 0
  fi
  BIN_DIR="${RCM_BIN_DIR:-/usr/local/bin}"
  LINK_PATH="${BIN_DIR}/rcm"
  LINK_TARGET="${PREFIX}/isolated-current/bin/rcm.mjs"
  if [ -e "$LINK_PATH" ] && [ ! -L "$LINK_PATH" ]; then
    return 0
  fi
  mkdir -p "$BIN_DIR" 2>/dev/null || return 0
  ln -sfn "$LINK_TARGET" "$LINK_PATH" 2>/dev/null || true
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
      [ "$#" -ge 2 ] && [ -n "$2" ] || die "--tarball requires a value"
      TARBALL="$2"
      shift 2
      ;;
    --tarball=*)
      TARBALL="${1#*=}"
      [ -n "$TARBALL" ] || die "--tarball requires a value"
      shift
      ;;
    --sha256sums)
      [ "$#" -ge 2 ] && [ -n "$2" ] || die "--sha256sums requires a value"
      SHA256SUMS_FILE="$2"
      shift 2
      ;;
    --sha256sums=*)
      SHA256SUMS_FILE="${1#*=}"
      [ -n "$SHA256SUMS_FILE" ] || die "--sha256sums requires a value"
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
    --no-setup)
      NO_SETUP=1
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
    --full-access)
      FULL_ACCESS=1
      append_passthrough "$1"
      shift
      ;;
    --no-service|--sandboxed|--no-wait)
      append_passthrough "$1"
      shift
      ;;
    *)
      die "unknown option: $1 (run --help)"
      ;;
  esac
done

if [ "$(id -u)" -ne 0 ] && [ -n "${PREFIX:-}" ] && command -v node >/dev/null 2>&1 && [ "$(node -p 'process.platform' 2>/dev/null || true)" = android ]; then
  die "native Termux uses scripts/install-termux.sh from a source checkout; see docs/DEPLOYMENT.md (no sudo)"
fi
[ "$(id -u)" -eq 0 ] || die "installing a system service requires root; re-run with sudo"

OS_NAME="$(uname -s)"
case "$OS_NAME" in
  Linux) ;;
  Darwin)
    die "install.sh is for Linux systemd hosts. On macOS, build from source (see docs/DEPLOYMENT.md) and run 'node bin/rcm.mjs dev' (or 'node bin/rcm.mjs setup --full-access' as your normal user)."
    ;;
  *)
    die "unsupported OS: ${OS_NAME} (install.sh targets Linux; see docs/DEPLOYMENT.md for Windows/WSL2 and Docker)"
    ;;
esac

case "$(uname -m)" in
  x86_64|amd64) ARCH="x64" ;;
  aarch64|arm64) ARCH="arm64" ;;
  *) die "unsupported architecture: $(uname -m) (supported: x86_64, aarch64)" ;;
esac

PKG_MGR="$(detect_pkg_manager)"
log "detected $(detect_distro_label) (linux/${ARCH}, pkg=${PKG_MGR})"

if [ -z "$TARBALL" ]; then
  [ -z "$SHA256SUMS_FILE" ] || die "--sha256sums requires --tarball"
  offer_install_deps 1 curl tar sha256sum
else
  [ -f "$TARBALL" ] && [ -r "$TARBALL" ] || die "tarball not found or not readable: $TARBALL"
  offer_install_deps 1 tar sha256sum
fi

if [ "$FULL_ACCESS" -eq 1 ]; then
  offer_install_deps 0 git rg
else
  offer_install_deps 0 git rg bwrap
fi
[ -n "$PREFIX" ] || die "empty prefix"
case "$PREFIX" in
  /|/opt|/etc|/var|/usr) die "refusing to use $PREFIX as the install prefix" ;;
esac

# An offline install publishes root-executed files. Refuse symlinks and directories
# that a non-root user can replace. A root-owned sticky parent (e.g. /tmp) is
# acceptable only as an ancestor of another protected directory.
check_offline_prefix() {
  case "$PREFIX" in /*) ;; *) die "--prefix must be absolute for --tarball" ;; esac
  [ "$(realpath -m -- "$PREFIX/releases")" = "$PREFIX/releases" ] || die "release directories must have canonical paths without symlinks"
  directory="$PREFIX/releases"
  while [ "$directory" != / ]; do
    if [ -e "$directory" ]; then
      [ -d "$directory" ] || die "not a directory: $directory"
      [ "$(stat -c %u -- "$directory")" = 0 ] || die "offline installation requires root-owned directory: $directory"
      mode="$(stat -c %a -- "$directory")"
      if [ "$((0$mode & 0022))" -ne 0 ]; then
        case "$directory" in "$PREFIX"|"$PREFIX/releases") die "unsafe writable release directory: $directory" ;; esac
        [ "$((0$mode & 01000))" -ne 0 ] || die "unsafe writable parent directory: $directory"
      fi
    fi
    directory="$(dirname -- "$directory")"
  done
}

RELEASES_DIR="${PREFIX}/releases"
if [ -n "$TARBALL" ]; then
  check_offline_prefix
fi

umask 077
# Use a private snapshot under the system sticky directory, not a caller-writable TMPDIR.
TMP_DIR="$(mktemp -d /tmp/rcm-install.XXXXXX)"
STAGING=""
LINK_STAGE=""
# A staged path may already have been published or removed; resolve quietly so the
# trap never prints an error on a path that no longer exists.
secure_stage_path() {
  resolved="$(realpath -e -- "$1" 2>/dev/null)" || return 1
  [ "$resolved" = "$1" ]
}

cleanup() {
  if [ -n "$LINK_STAGE" ] && secure_stage_path "$LINK_STAGE"; then
    rm -rf -- "$LINK_STAGE"
  fi
  if [ -n "$STAGING" ] && secure_stage_path "$STAGING"; then
    rm -rf -- "$STAGING"
  fi
  if secure_stage_path "$TMP_DIR"; then
    rm -rf -- "$TMP_DIR"
  fi
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

mkdir -p -- "$RELEASES_DIR"
if [ -n "$TARBALL" ]; then
  check_offline_prefix
fi
chmod 0755 "$PREFIX" "$RELEASES_DIR" 2>/dev/null || true

if [ -n "$TARBALL" ]; then
  ARCHIVE_NAME="$(basename -- "$TARBALL")"
  SUMS_PATH="${SHA256SUMS_FILE:-$(dirname -- "$TARBALL")/SHA256SUMS}"
  [ -f "$SUMS_PATH" ] && [ -r "$SUMS_PATH" ] || die "checksum file not found or not readable: $SUMS_PATH"
  # The lookup treats the name literally, including spaces. Reject missing,
  # duplicate and malformed entries; a checksum from an untrusted source is not authentication.
  EXPECTED="$(ARCHIVE_NAME="$ARCHIVE_NAME" LC_ALL=C awk '
    {
      name = substr($0, 67)
      if (("x" name) == ("x" ENVIRON["ARCHIVE_NAME"]) && substr($0, 65, 1) == " " && substr($0, 66, 1) ~ /^[ *]$/) {
        count++
        digest = substr($0, 1, 64)
      }
    }
    END { if (count != 1 || digest !~ /^[[:xdigit:]]+$/ || length(digest) != 64) exit 1; print tolower(digest) }
  ' < "$SUMS_PATH")" || die "checksum file must contain one valid SHA256 entry for $ARCHIVE_NAME"
  ARCHIVE_PATH="$TMP_DIR/archive.tar.gz"
  cp -- "$TARBALL" "$ARCHIVE_PATH"
  ACTUAL="$(sha256sum < "$ARCHIVE_PATH")" || die "could not compute SHA256 for $ARCHIVE_NAME"
  [ "${ACTUAL%% *}" = "$EXPECTED" ] || die "SHA256 verification failed for $ARCHIVE_NAME"
  log "SHA256 checksum verified"

  # Release packages contain only regular files and directories. Never extract
  # links, devices or stored ownership as root. Check tar's exit status separately.
  unset TAR_OPTIONS
  LC_ALL=C tar -tzf "$ARCHIVE_PATH" --quoting-style=escape > "$TMP_DIR/entries" || die "could not list release archive"
  if grep -Eq '(^/|(^|/)\.\.(/|$)|\\)' "$TMP_DIR/entries"; then
    die "release archive contains an unsafe path; refusing to extract"
  fi
  LC_ALL=C tar -tvzf "$ARCHIVE_PATH" --quoting-style=escape > "$TMP_DIR/types" || die "could not inspect release archive"
  if grep -Eq '^[^d-]' "$TMP_DIR/types"; then
    die "release archive must contain only regular files and directories"
  fi
  STAGING="$(mktemp -d "$RELEASES_DIR/.tarball.XXXXXX")"
  tar -xzf "$ARCHIVE_PATH" --no-same-owner --no-same-permissions -C "$STAGING" || die "could not extract the release archive"
  for required in bin/rcm.mjs dist/src/index.js package.json; do
    [ -f "${STAGING}/${required}" ] || die "release archive is missing ${required}"
  done
  STAGED_VERSION="$(read_pkg_version "${STAGING}/package.json")"
  if [ -n "$VERSION" ]; then
    VERSION="${VERSION#v}"
    [ "$STAGED_VERSION" = "$VERSION" ] || die "release archive reports version ${STAGED_VERSION}, expected ${VERSION}"
  else
    VERSION="$STAGED_VERSION"
  fi
  case "$VERSION" in
    ''|[!0-9]*|*[!0-9A-Za-z.+-]*) die "invalid release version: $VERSION" ;;
  esac
  TARGET="${RELEASES_DIR}/${VERSION}"
  [ ! -e "$TARGET" ] && [ ! -L "$TARGET" ] || die "$TARGET already exists; refusing to substitute an existing release for the verified archive"
  # Keep staging private until all content has safe metadata, then make it readable.
  find "$STAGING" -exec chmod u=rwX,go=rX,a-s,a-t -- {} + || die "could not secure release file permissions"
  RELEASE_FOR_NODE="$STAGING"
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
    ''|[!0-9]*|*[!0-9A-Za-z.+-]*) die "invalid version: $VERSION" ;;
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
    STAGING=""
    chmod -R u=rwX,go=rX "$TARGET"
    log "extracted ${VERSION} to $TARGET"
  fi
  RELEASE_FOR_NODE="$TARGET"
fi

# Check the intended runtime before changing the live pointer. An invalid bundle
# cannot fall back to the host: systemd will still use the bundle if it exists.
NODE_BIN=""
BUNDLED_NODE="$RELEASE_FOR_NODE/bin/node"
if [ -e "$BUNDLED_NODE" ] || [ -L "$BUNDLED_NODE" ]; then
  node_version_ok "$BUNDLED_NODE" || die "invalid bundled Node.js runtime (requires >= 20.19): $BUNDLED_NODE"
  NODE_BIN="$TARGET/bin/node"
  log "using bundled Node runtime: ${NODE_BIN} ($("$BUNDLED_NODE" --version 2>/dev/null || echo unknown))"
else
  HOST_NODE="$(command -v node 2>/dev/null || true)"
  if ! node_version_ok "$HOST_NODE"; then
    DISTRO_FOR_NODE="$(detect_distro)"
    if [ "$NON_INTERACTIVE" -eq 0 ] && has_tty && { [ "$DISTRO_FOR_NODE" = "arch" ] || [ "$DISTRO_FOR_NODE" = "alpine" ]; }; then
      offer_install_deps 0 node
      HOST_NODE="$(command -v node 2>/dev/null || true)"
    fi
  fi
  if node_version_ok "$HOST_NODE"; then
    NODE_BIN="$HOST_NODE"
  elif [ -n "$HOST_NODE" ]; then
    die "$HOST_NODE is $("$HOST_NODE" --version 2>/dev/null || echo unknown); Node.js >= 20.19 is required. Install with: $(install_hint_for node)"
  else
    die "Node.js >= 20.19 is required (no bundled bin/node in release and node is not on PATH). Install with: $(install_hint_for node)"
  fi
fi

if [ -n "$TARBALL" ]; then
  if [ "$NODE_BIN" = "$TARGET/bin/node" ]; then
    CHECK_NODE="$BUNDLED_NODE"
  else
    CHECK_NODE="$NODE_BIN"
  fi
  # Confirm the version came from valid JSON (the initial version lookup works
  # even on a host that has no Node until its verified archive is unpacked).
  parsed_version="$("$CHECK_NODE" -e 'const p = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")); if (typeof p.version !== "string") process.exit(1); process.stdout.write(p.version)' "$STAGING/package.json" 2>/dev/null)" || die "invalid release package.json"
  [ "$parsed_version" = "$VERSION" ] || die "package.json version did not match the release version"
  # Stay on the same filesystem and refuse to clobber a concurrent installation.
  if ! mv -T --no-clobber -- "$STAGING" "$TARGET" || [ -e "$STAGING" ]; then
    die "could not publish verified release; $TARGET may already exist"
  fi
  STAGING=""
  log "extracted ${VERSION} to $TARGET"
fi

# Publish through an atomic rename; do not remove the old pointer on failure.
LINK_STAGE="$(mktemp -d "$PREFIX/.rcm-link.XXXXXX")"
ln -s "releases/${VERSION}" "$LINK_STAGE/current"
if ! mv -Tf -- "$LINK_STAGE/current" "$PREFIX/isolated-current"; then
  die "could not switch isolated-current to ${VERSION}"
fi
rmdir -- "$LINK_STAGE"
LINK_STAGE=""
log "isolated-current -> releases/${VERSION}"
ensure_cli_symlink

print_next_setup_command() {
  # The PATH launcher uses /usr/bin/env node. The verified runtime may only be
  # present in the release, so always use the exact Node selected above.
  log "next: sudo $(quote "$NODE_BIN") $(quote "$PREFIX/isolated-current/bin/rcm.mjs") setup --prefix $(quote "$PREFIX")"
}

if [ "$NO_SETUP" -eq 1 ]; then
  log "release ${VERSION} is installed at ${PREFIX}/isolated-current (--no-setup)"
  print_next_setup_command
  exit 0
fi

SETUP_TTY=0
if [ "$NON_INTERACTIVE" -eq 0 ] && [ ! -t 0 ]; then
  # Leave the shell's input intact while it is still reading the piped script.
  # Only the final exec should receive the terminal as stdin.
  if has_tty; then
    SETUP_TTY=1
  else
    log "no interactive terminal is available for the setup wizard"
    log "release ${VERSION} is installed at ${PREFIX}/isolated-current"
    print_next_setup_command
    exit 0
  fi
fi

SETUP_CMD="exec $(quote "$NODE_BIN") $(quote "$TARGET/bin/rcm.mjs") setup --prefix $(quote "$PREFIX")"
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
cleanup
trap - EXIT
if [ "$SETUP_TTY" -eq 1 ]; then
  eval "$SETUP_CMD" < /dev/tty
else
  eval "$SETUP_CMD"
fi
