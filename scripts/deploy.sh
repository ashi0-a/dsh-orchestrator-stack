#!/usr/bin/env bash
set -euo pipefail

PLUGIN_ONLY=false
for arg in "$@"; do
  case "${arg}" in
    --plugin-only) PLUGIN_ONLY=true ;;
    *) echo "Unknown argument: ${arg}" >&2; exit 2 ;;
  esac
done

REPO_ROOT="/home/ashi/.gemini/antigravity/scratch/dsh-orchestrator-stack"
PLUGIN_DIR="${REPO_ROOT}/plugins/dsh-orchestrator"
PROFILE_DIR="/home/ashi/.dsh/profiles/web"
DSH_MODE_DST="/home/ashi/.gemini/antigravity/bin/dsh-mode"
SYSTEMD_DST="/home/ashi/.config/systemd/user/dsh-web.service"

echo "[1/5] Updating ${PROFILE_DIR}/package.json to point @sshirkit/dsh-orchestrator at local repo..."
python3 - <<PY
import json
from pathlib import Path

pkg_path = Path("${PROFILE_DIR}/package.json")
pkg = json.loads(pkg_path.read_text(encoding="utf-8"))
pkg.setdefault("dependencies", {})["@sshirkit/dsh-orchestrator"] = "file:${PLUGIN_DIR}"
pkg.setdefault("dependenciesMeta", {})["@sshirkit/dsh-orchestrator"] = {"injected": True}
pkg_path.write_text(json.dumps(pkg, indent=2) + "\n", encoding="utf-8")
PY

echo "[2/5] Installing local @sshirkit/dsh-orchestrator via pnpm..."
cd "${PROFILE_DIR}"
pnpm install --offline || pnpm install

PKG_DST="${PROFILE_DIR}/node_modules/@sshirkit/dsh-orchestrator"
ls -ld "${PKG_DST}"
test -f "${PKG_DST}/lib/thinking-guard.js"
test -f "${PKG_DST}/lib/client.js"

if [[ "${PLUGIN_ONLY}" == "true" ]]; then
  echo "Plugin-only deploy complete (preserved cordis.patch*.yml, dsh-mode, and systemd unit)."
  exit 0
fi

echo "[3/5] Deploying Cordis patches to ${PROFILE_DIR}..."
install -m 0644 "${REPO_ROOT}/profile/cordis.patch.yml" "${PROFILE_DIR}/cordis.patch.yml"
install -m 0644 "${REPO_ROOT}/profile/cordis.patch.orchestrator.yml" "${PROFILE_DIR}/cordis.patch.orchestrator.yml"
install -m 0644 "${REPO_ROOT}/profile/cordis.patch.gemini.yml" "${PROFILE_DIR}/cordis.patch.gemini.yml"

echo "[4/5] Deploying dsh-mode and systemd user unit..."
mkdir -p "$(dirname "${DSH_MODE_DST}")" "$(dirname "${SYSTEMD_DST}")"
install -m 0755 "${REPO_ROOT}/bin/dsh-mode" "${DSH_MODE_DST}"
install -m 0644 "${REPO_ROOT}/systemd/dsh-web.service" "${SYSTEMD_DST}"

echo "[5/5] Reloading systemd user daemon..."
systemctl --user daemon-reload

echo "Deploy complete."
