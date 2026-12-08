#!/usr/bin/env bash
# Explicit administrator operation; never executed by an agent tool or the HTTP service.
# Prerequisites: Ubuntu 24.04/WSL2, Python3.12, git, npm, bubblewrap, Chromium dependencies.
set -euo pipefail
[[ $(id -u) == 0 ]] || { echo 'Run this reviewed installer with sudo.' >&2; exit 1; }
revision=833cda553b343be0e486a93b0b57cac962cdd566
runtime=/opt/dsh-pptagent-833cda553b34
script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
[[ ! -e "$runtime" ]] || { echo 'Runtime already exists; refusing to overwrite it.' >&2; exit 1; }
for program in python3.12 git npm bwrap; do command -v "$program" >/dev/null; done
bwrap --help | grep -q -- --size || { echo 'bubblewrap with bounded tmpfs support is required.' >&2; exit 1; }
install -d -m 0755 "$runtime"
build_dir=$(mktemp -d /var/tmp/dsh-pptagent-build.XXXXXXXX)
# Keep the checkout on failure for diagnosis; do not recursively delete an unchecked path.
git -C "$build_dir" init -q
git -C "$build_dir" remote add origin https://github.com/icip-cas/PPTAgent.git
git -C "$build_dir" fetch --depth 1 origin "$revision"
git -C "$build_dir" checkout --detach FETCH_HEAD
[[ $(git -C "$build_dir" rev-parse HEAD) == "$revision" ]]
cp -R "$build_dir/skills/pptagent" "$runtime/skill"
if [[ -f "$build_dir/LICENSE" ]]; then install -m 0644 "$build_dir/LICENSE" "$runtime/UPSTREAM_LICENSE"; fi
python3.12 -m venv "$runtime/venv"
"$runtime/venv/bin/pip" install -r "$runtime/skill/requirements.txt"
if [[ -f "$runtime/skill/package-lock.json" ]]; then
  npm --prefix "$runtime/skill" ci --omit=dev
else
  npm --prefix "$runtime/skill" install --omit=dev
fi
PLAYWRIGHT_BROWSERS_PATH="$runtime/browsers" "$runtime/venv/bin/python" -m playwright install chromium
install -m 0644 "$script_dir/bridge.py" "$runtime/bridge.py"
install -m 0644 "$script_dir/visual_bridge.py" "$runtime/visual_bridge.py"
touch "$runtime/.visual-broker-v1"
printf '%s\n' "$revision" > "$runtime/UPSTREAM_REVISION"
"$runtime/venv/bin/pip" freeze > "$runtime/requirements.resolved.txt"
# No provider credentials/config are copied. Do not run upstream host-registration scripts.
[[ ! -e "$runtime/skill/.env" && ! -e "$runtime/skill/config.yaml" ]]
chown -R root:root "$runtime"
chmod -R go-w "$runtime"
touch "$runtime/.runtime-ready"
echo "Runtime prepared: $runtime"
echo "Preserved build checkout: $build_dir"
echo 'Still required: sandbox smoke test, systemd resource limits, workspace migration and explicit definition publication.'
