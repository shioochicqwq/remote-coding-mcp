#!/usr/bin/env bash
# Build a deterministic release archive for remote-coding-mcp.
#
#   scripts/build-release.sh [--version V] [--arch x64|arm64] [--out DIR]
#                            [--skip-install] [--with-node]
#
# Default flow is a clean dependency install in a staging tree:
#   npm ci --ignore-scripts && npm run build
# followed by npm prune --omit=dev, then a sorted tar with fixed ownership,
# mtime and gzip metadata. Emits:
#   remote-coding-mcp-<version>-linux-<arch>.tar.gz
#   SHA256SUMS
#   <artifact>.MANIFEST
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

REPOSITORY="shioochicqwq/remote-coding-mcp"
VERSION=""
ARCH=""
OUT_DIR="$ROOT/release-artifacts"
SKIP_INSTALL=0
WITH_NODE=0

usage() {
  cat <<'EOF'
Usage: build-release.sh [options]

  --version V      release version (default and normally package.json version)
  --arch A         target architecture: x64 | arm64 (default: host architecture)
  --out DIR        output directory (default: <repo>/release-artifacts)
  --skip-install   reuse the current node_modules instead of a clean npm ci
  --with-node      bundle the host Node runtime as bin/node
  --help           show this help

The script refuses to build when package.json, src/config.ts SERVICE_VERSION and
--version disagree, or when a forbidden file (.env, credentials, .git, caches,
private keys) would be packaged.
EOF
}

die() {
  printf '[build-release] error: %s\n' "$*" >&2
  exit 1
}

log() {
  printf '[build-release] %s\n' "$*"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --version)
      [[ $# -ge 2 ]] || die "--version requires a value"
      VERSION="$2"
      shift 2
      ;;
    --version=*)
      VERSION="${1#*=}"
      shift
      ;;
    --arch)
      [[ $# -ge 2 ]] || die "--arch requires a value"
      ARCH="$2"
      shift 2
      ;;
    --arch=*)
      ARCH="${1#*=}"
      shift
      ;;
    --out)
      [[ $# -ge 2 ]] || die "--out requires a value"
      OUT_DIR="$2"
      shift 2
      ;;
    --out=*)
      OUT_DIR="${1#*=}"
      shift
      ;;
    --skip-install)
      SKIP_INSTALL=1
      shift
      ;;
    --with-node)
      WITH_NODE=1
      shift
      ;;
    --help|-h)
      usage
      exit 0
      ;;
    *)
      die "unknown option: $1 (run --help)"
      ;;
  esac
done

[[ -f "$ROOT/package.json" ]] || die "package.json not found in $ROOT"
command -v node >/dev/null 2>&1 || die "node is required"
command -v npm >/dev/null 2>&1 || die "npm is required"
command -v tar >/dev/null 2>&1 || die "tar is required"
command -v gzip >/dev/null 2>&1 || die "gzip is required"

NODE_VERSION="$(node -v)"
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
NODE_MINOR="$(node -p 'process.versions.node.split(".")[1]')"
if [[ "$NODE_MAJOR" -lt 20 ]] || { [[ "$NODE_MAJOR" -eq 20 ]] && [[ "$NODE_MINOR" -lt 19 ]]; }; then
  die "Node.js >= 20.19 is required to build; found $NODE_VERSION"
fi

PKG_VERSION="$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).version' "$ROOT/package.json")"
if [[ -z "$VERSION" ]]; then
  VERSION="$PKG_VERSION"
else
  VERSION="${VERSION#v}"
fi
[[ "$VERSION" == "$PKG_VERSION" ]] || die "package.json says $PKG_VERSION but --version is $VERSION; bump package.json and src/config.ts together"

if [[ -z "$ARCH" ]]; then
  case "$(uname -m)" in
    x86_64|amd64) ARCH="x64" ;;
    aarch64|arm64) ARCH="arm64" ;;
    *) die "unsupported host architecture: $(uname -m)" ;;
  esac
fi
case "$ARCH" in
  x64|arm64) ;;
  *) die "unsupported --arch: $ARCH (x64 or arm64)" ;;
esac

HOST_ARCH="$(node -p 'process.arch')"
if [[ "$WITH_NODE" -eq 1 && "$ARCH" != "$HOST_ARCH" ]]; then
  die "--with-node cannot cross-build: host is $HOST_ARCH, target is $ARCH"
fi

WORK="$(mktemp -d "${TMPDIR:-/tmp}/rcm-build.XXXXXX")"
cleanup() {
  rm -rf "$WORK"
}
trap cleanup EXIT INT TERM

SRC="$WORK/src"
PKG="$WORK/pkg"

# Package with dependency lifecycle scripts disabled and independent of the operator's
# npm configuration. npm refuses --ignore-scripts in a project-scoped install when a
# user npmrc sets allow-scripts, and "npm run" also exports that setting to this script.
printf 'ignore-scripts=true\n' > "$WORK/npmrc"
NPM_CONFIG=("npm_config_userconfig=$WORK/npmrc" "npm_config_allow_scripts=")
mkdir -p "$SRC" "$PKG"

COMMIT=""
if git -C "$ROOT" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  COMMIT="$(git -C "$ROOT" rev-parse HEAD)"
fi

stage_sources() {
  if git -C "$ROOT" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    log "staging tracked and untracked (non-ignored) sources via git"
    while IFS= read -r -d '' file; do
      [[ -e "$ROOT/$file" || -L "$ROOT/$file" ]] || continue
      mkdir -p "$SRC/$(dirname "$file")"
      cp -a "$ROOT/$file" "$SRC/$file"
    done < <(git -C "$ROOT" ls-files -z --cached --others --exclude-standard)
  else
    log "not a git checkout; staging the build inputs only"
    for path in package.json package-lock.json tsconfig.json tsconfig.web.json scripts src tests web; do
      [[ -e "$ROOT/$path" ]] || die "missing build input: $path"
      mkdir -p "$SRC/$(dirname "$path")"
      cp -a "$ROOT/$path" "$SRC/$path"
    done
  fi
}

build_tree() {
  if [[ "$SKIP_INSTALL" -eq 1 ]]; then
    log "building in the current checkout (--skip-install)"
    ( cd "$ROOT" && npm run build )
    cp -a "$ROOT/dist" "$PKG/dist"
    cp_node_modules "$ROOT/node_modules" "$PKG/node_modules"
  else
    stage_sources
    log "clean dependency install (npm ci, install scripts disabled)"
    ( cd "$SRC" && env "${NPM_CONFIG[@]}" npm ci --no-audit --no-fund )
    log "compiling (npm run build)"
    ( cd "$SRC" && npm run build )
    cp -a "$SRC/dist" "$PKG/dist"
    cp_node_modules "$SRC/node_modules" "$PKG/node_modules"
  fi
}

# Copy node_modules contents, never a symlink: npm prune must only touch the package copy.
cp_node_modules() {
  local source="$1"
  local destination="$2"
  [[ -d "$source" ]] || die "node_modules is missing at $source"
  local resolved
  resolved="$(node -p 'require("fs").realpathSync(process.argv[1])' "$source")" || die "cannot resolve $source"
  mkdir -p "$destination"
  cp -a "$resolved/." "$destination/"
}

build_tree

[[ -f "$PKG/dist/src/index.js" ]] || die "build did not produce dist/src/index.js"
[[ -f "$PKG/dist/src/cli/index.js" ]] || die "build did not produce dist/src/cli/index.js"
[[ -f "$PKG/dist/web/index.html" ]] || die "build did not produce dist/web/index.html"
[[ -f "$PKG/dist/web/styles.css" ]] || die "build did not produce dist/web/styles.css"
[[ -f "$PKG/dist/web/assets/app.js" ]] || die "build did not produce dist/web/assets/app.js"
[[ -f "$ROOT/bin/rcm.mjs" ]] || die "bin/rcm.mjs is missing from the checkout"

SERVICE_VERSION="$(
  node -e "const fs=require('fs');const m=/SERVICE_VERSION\\s*=\\s*['\"]([^'\"]+)['\"]/.exec(fs.readFileSync(process.argv[1],'utf8'));if(!m)process.exit(1);process.stdout.write(m[1])" "$PKG/dist/src/config.js"
)" || die "could not read SERVICE_VERSION from dist/src/config.js"
[[ "$SERVICE_VERSION" == "$VERSION" ]] || die "dist/src/config.js has SERVICE_VERSION=$SERVICE_VERSION but the release version is $VERSION; bump src/config.ts with package.json"

log "pruning development dependencies"
(
  cd "$PKG"
  cp "$ROOT/package.json" package.json
  cp "$ROOT/package-lock.json" package-lock.json
  env "${NPM_CONFIG[@]}" npm prune --omit=dev --no-audit --no-fund >/dev/null
)
rm -rf "$PKG/node_modules/.cache" "$PKG/node_modules/.bin"
cp "$ROOT/package.json" "$PKG/package.json"
cp "$ROOT/package-lock.json" "$PKG/package-lock.json"
[[ -d "$PKG/node_modules/@modelcontextprotocol/sdk" ]] || die "production dependency @modelcontextprotocol/sdk is missing after prune"
[[ -d "$PKG/node_modules/zod" ]] || die "production dependency zod is missing after prune"

cp -a "$ROOT/bin" "$PKG/bin"
chmod 0755 "$PKG/bin/rcm.mjs"
for path in deploy docs LICENSE SECURITY.md; do
  [[ -e "$ROOT/$path" ]] || die "required release input is missing: $path"
  cp -a "$ROOT/$path" "$PKG/$path"
done
shopt -s nullglob
for readme in "$ROOT"/README*; do
  [[ -f "$readme" ]] || continue
  cp -a "$readme" "$PKG/$(basename "$readme")"
done
shopt -u nullglob

BUNDLED_NODE=false
if [[ "$WITH_NODE" -eq 1 ]]; then
  NODE_REAL="$(node -p 'require("fs").realpathSync(process.execPath)')"
  cp "$NODE_REAL" "$PKG/bin/node"
  chmod 0755 "$PKG/bin/node"
  BUNDLED_NODE=true
fi

MANIFEST="$WORK/MANIFEST"
cat > "$MANIFEST" <<EOF
name=remote-coding-mcp
version=$VERSION
platform=linux
arch=$ARCH
node=$NODE_VERSION
node_bundled=$BUNDLED_NODE
source_commit=${COMMIT:-unknown}
format=tar.gz
EOF
cp "$MANIFEST" "$PKG/MANIFEST"

# Preserve executable bits, drop group/other write bits so the release is not
# service-writable when ownership is normalized to root.
chmod -R go-w "$PKG"

log "checking for forbidden release content"
FORBIDDEN=0
while IFS= read -r -d '' entry; do
  rel="${entry#"$PKG"/}"
  case "$rel" in
    .git|.git/*|node_modules/.cache|node_modules/.cache/*|*.log|.env|*/.env|*.env|*.pem|*.key|*/github-token|github-token|*/isolated-owner-password|isolated-owner-password|.npmrc|.*/id_rsa*|*/id_rsa*|*/id_ed25519*)
      printf '[build-release] error: forbidden path in package: %s\n' "$rel" >&2
      FORBIDDEN=1
      ;;
  esac
done < <(find "$PKG" -print0)
[[ "$FORBIDDEN" -eq 0 ]] || die "refusing to package forbidden files"

# Vendored libraries legitimately parse PEM key headers, so scan only our own files.
SECRET_SCAN="$(
  grep -RIlE --exclude-dir=node_modules 'ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|-----BEGIN (RSA |OPENSSH |EC )?PRIVATE KEY-----' "$PKG" 2>/dev/null || true
)"
if [[ -n "$SECRET_SCAN" ]]; then
  printf '%s\n' "$SECRET_SCAN" >&2
  die "refusing to package files that look like they contain credentials"
fi

mkdir -p "$OUT_DIR"
OUT_DIR="$(cd "$OUT_DIR" && pwd)"
ARTIFACT="remote-coding-mcp-${VERSION}-linux-${ARCH}.tar.gz"
FILELIST="$WORK/filelist"
( cd "$PKG" && find . -mindepth 1 -print | LC_ALL=C sort ) > "$FILELIST"

EPOCH="${SOURCE_DATE_EPOCH:-0}"
if [[ "$EPOCH" == "0" && -n "$COMMIT" ]]; then
  EPOCH="$(git -C "$ROOT" log -1 --format=%ct)"
fi
TAR_FLAGS=(--numeric-owner --owner=0 --group=0 --mtime="@$EPOCH" --no-recursion --format=gnu)
if tar --sort=name -cf /dev/null --files-from /dev/null 2>/dev/null; then
  TAR_FLAGS+=(--sort=name)
fi
tar -C "$PKG" "${TAR_FLAGS[@]}" -cf - -T "$FILELIST" | gzip -n -9 > "$OUT_DIR/$ARTIFACT"

ARCHIVE_LIST="$WORK/archive-list"
tar -tzf "$OUT_DIR/$ARTIFACT" > "$ARCHIVE_LIST"
grep -qx './bin/rcm.mjs' "$ARCHIVE_LIST" || die "packaged archive is missing ./bin/rcm.mjs"
grep -qx './dist/src/cli/index.js' "$ARCHIVE_LIST" || die "packaged archive is missing ./dist/src/cli/index.js"
grep -qx './dist/web/index.html' "$ARCHIVE_LIST" || die "packaged archive is missing ./dist/web/index.html"
grep -qx './dist/web/styles.css' "$ARCHIVE_LIST" || die "packaged archive is missing ./dist/web/styles.css"
grep -qx './dist/web/assets/app.js' "$ARCHIVE_LIST" || die "packaged archive is missing ./dist/web/assets/app.js"
grep -qx './MANIFEST' "$ARCHIVE_LIST" || die "packaged archive is missing ./MANIFEST"

CHECK_DIR="$WORK/verify"
mkdir -p "$CHECK_DIR"
tar -xzf "$OUT_DIR/$ARTIFACT" -C "$CHECK_DIR"
VERSION_OUTPUT="$(node "$CHECK_DIR/bin/rcm.mjs" version --json)"
PACKAGED_VERSION="$(printf '%s' "$VERSION_OUTPUT" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).version))')"
[[ "$PACKAGED_VERSION" == "$VERSION" ]] || die "packaged CLI reports version $PACKAGED_VERSION, expected $VERSION"

SHA256="$(sha256sum "$OUT_DIR/$ARTIFACT" | awk '{print $1}')"
SUMS="$OUT_DIR/SHA256SUMS"
TMP_SUMS="$WORK/SHA256SUMS"
{
  if [[ -f "$SUMS" ]]; then
    grep -v -F "  $ARTIFACT" "$SUMS" 2>/dev/null || true
  fi
  printf '%s  %s\n' "$SHA256" "$ARTIFACT"
} | LC_ALL=C sort -k2 > "$TMP_SUMS"
mv "$TMP_SUMS" "$SUMS"

cp "$MANIFEST" "$OUT_DIR/${ARTIFACT%.tar.gz}.MANIFEST"

SIZE="$(du -h "$OUT_DIR/$ARTIFACT" | awk '{print $1}')"
log "artifact:  $OUT_DIR/$ARTIFACT ($SIZE)"
log "sha256:    $SHA256"
log "manifest:  $OUT_DIR/${ARTIFACT%.tar.gz}.MANIFEST"
log "checksums: $SUMS"
