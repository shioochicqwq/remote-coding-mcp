# Run with bash from a trusted source checkout, not from shared Android storage.
set -euo pipefail
if [[ -z "${PREFIX:-}" || ! -x "$PREFIX/bin/pkg" || "$(id -u)" == 0 ]]; then
  echo 'Run this installer as the regular native Termux user (not root or PRoot).' >&2
  exit 1
fi
root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
[[ -f "$root/package-lock.json" && -f "$root/bin/rcm.mjs" ]] || exit 1
case "$root/" in
  "$HOME/"*) ;;
  *) echo 'Keep the source checkout under the private Termux HOME.' >&2; exit 1 ;;
esac
missing=()
command -v node >/dev/null || missing+=(nodejs-lts)
command -v npm >/dev/null || missing+=(npm)
command -v git >/dev/null || missing+=(git)
command -v rg >/dev/null || missing+=(ripgrep)
if (( ${#missing[@]} )); then
  pkg install "${missing[@]}"
fi
node -e 'const [major, minor] = process.versions.node.split(".").map(Number); if (process.platform !== "android" || major < 20 || (major === 20 && minor < 19)) { console.error("Native Android Node >= 20.19 required; use pkg install nodejs-lts npm"); process.exit(1) }'
cd "$root"
npm ci --ignore-scripts
npm run build
launcher="$PREFIX/bin/rcm"
if [[ -e "$launcher" || -L "$launcher" ]]; then
  if [[ -L "$launcher" ]] || ! grep -qx '# Managed by RCM Termux source installer' "$launcher"; then
    echo "Refusing to replace unmanaged $launcher" >&2
    exit 1
  fi
fi
stage="$(mktemp "$PREFIX/bin/.rcm.XXXXXX")"
trap 'rm -f -- "$stage"' EXIT
{
  printf '#!%s/bin/bash\n' "$PREFIX"
  printf '# Managed by RCM Termux source installer\n'
  printf 'exec %q %q "$@"\n' "$(command -v node)" "$root/bin/rcm.mjs"
} > "$stage"
chmod 700 "$stage"
mv -f -- "$stage" "$launcher"
printf '\nInstalled %s. Run rcm setup --full-access to configure, then rcm serve.\n' "$launcher"
printf 'WARNING: Termux jobs share your app UID, credentials and network. No kernel sandbox.\n'
