#!/usr/bin/env bash
# CI-only: install bubblewrap on a GitHub-hosted ubuntu runner and make sure it can create the
# user, PID, IPC, UTS and network namespaces the sandbox adapter needs (TBX-R35). On Ubuntu 24.04+
# AppArmor restricts unprivileged user namespaces, so this loads a bwrap profile when the smoke
# probe fails. Used by the engine and operator-recipe jobs of ci.yml and release.yml. Needs sudo.
set -euo pipefail
sudo apt-get update
sudo apt-get install -y --no-install-recommends bubblewrap
bwrap --version
run_bwrap_smoke() {
  bwrap --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 --proc /proc --dev /dev --unshare-user --unshare-pid --unshare-ipc --unshare-uts --unshare-net --new-session --die-with-parent -- "$(command -v true)"
}
if ! run_bwrap_smoke; then
  if [ -f /proc/sys/kernel/apparmor_restrict_unprivileged_userns ] && [ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns)" = "1" ]; then
    if [ -f /usr/share/apparmor/extra-profiles/bwrap-userns-restrict ]; then
      sudo cp /usr/share/apparmor/extra-profiles/bwrap-userns-restrict /etc/apparmor.d/bwrap
    elif [ ! -f /etc/apparmor.d/bwrap ]; then
      sudo tee /etc/apparmor.d/bwrap >/dev/null <<'APPARMOR'
abi <abi/4.0>,
include <tunables/global>

profile bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,
}
APPARMOR
    fi
    sudo apparmor_parser -r /etc/apparmor.d/bwrap
  fi
  run_bwrap_smoke
fi
