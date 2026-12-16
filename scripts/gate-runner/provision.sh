#!/usr/bin/env bash
# Turns a fresh Ubuntu 24.04 host into a gate runner that meets the runner
# contract of docs/design/remote-gate-runner.md §8.5. Every step checks its
# result first, so a second run changes nothing.
#
#   ssh root@<new host> 'bash -s' -- --key "<public key>" --repository <public clone URL> \
#     --bun "$(bun -e 'console.log(require("./scripts/local-gate.ts").pinnedBunVersion(require("fs").readFileSync("Dockerfile","utf8")))')" \
#     --codex "$(codex --version | awk '{print $2}')" \
#     < scripts/gate-runner/provision.sh
#   provision.sh --print-settings   print the derived slots and MemoryHigh; change nothing
#   provision.sh --user-settings    as the runner account: write only the env file and the slice drop-in
#   provision.sh --warm --repository <URL>
#                                   as the runner account: step 4 only (mirror, warm checkout, refresh timer)
#
# LLV_PROVISION_CPUS and LLV_PROVISION_MEMTOTAL_KB replace the two readings.
set -euo pipefail

repository=""
bun_version=""
codex_version=""
runner_user=gate
key=""
mode=root
while [[ $# -gt 0 ]]; do
  case $1 in
    --print-settings) mode=print ;;
    --user-settings) mode=user ;;
    --warm) mode=warm ;;
    --key) key=$2; shift ;;
    --repository) repository=$2; shift ;;
    --bun) bun_version=$2; shift ;;
    --codex) codex_version=$2; shift ;;
    *) echo "provision.sh: unknown argument $1" >&2; exit 2 ;;
  esac
  shift
done

# Slots are the smaller of a CPU bound (six work-slice CPUs per slot: an
# engine-family pre-push holds one slot and fans its touched tests out eight
# files at a time, and three such runs on 12 work CPUs ran past their deadline
# in the rehearsal, docs/design/remote-gate-runner.md §8.12) and a memory bound
# (12 GiB per slot, since two engine-family runs at once pushed the host past
# 8 GiB of swap in the rehearsal; 4 GiB kept for sshd, the user manager and git).
settings() {
  local cpus mem_kb reserve_kb unit_kb by_cpu by_mem slots high_kb
  cpus=${LLV_PROVISION_CPUS:-$(nproc)}
  mem_kb=${LLV_PROVISION_MEMTOTAL_KB:-$(awk '/^MemTotal:/{print $2}' /proc/meminfo)}
  reserve_kb=$((4 * 1024 * 1024)); unit_kb=$((12 * 1024 * 1024))
  by_cpu=$((cpus * 3 / 4 / 6))
  by_mem=$(((mem_kb - reserve_kb) / unit_kb))
  slots=$((by_cpu < by_mem ? by_cpu : by_mem)); ((slots >= 1)) || slots=1
  high_kb=$((mem_kb - reserve_kb))
  echo "LLV_GATE_SLOTS=$slots"
  echo "MemoryHigh=${high_kb}K"
}

user_settings() {
  local slots high
  slots=$(settings | sed -n 's/^LLV_GATE_SLOTS=//p')
  high=$(settings | sed -n 's/^MemoryHigh=//p')
  local env_file="$HOME/.gate-runner.env" dropin="$HOME/.config/systemd/user/delegatus-agents-work.slice.d/50-memory.conf"
  local want_env="LLV_GATE_SLOTS=$slots" want_dropin
  want_dropin=$(printf '[Slice]\nMemoryHigh=%s\n' "$high")
  if [[ ! -f $env_file ]] || ! grep -qx "$want_env" "$env_file"; then
    { grep -v '^LLV_GATE_SLOTS=' "$env_file" 2>/dev/null || true; echo "$want_env"; } > "$env_file.next"
    mv "$env_file.next" "$env_file"
  fi
  if [[ "$(cat "$dropin" 2>/dev/null)" != "$want_dropin" ]]; then
    mkdir -p "$(dirname "$dropin")"
    printf '%s\n' "$want_dropin" > "$dropin"
    XDG_RUNTIME_DIR=${XDG_RUNTIME_DIR:-/run/user/$(id -u)} systemctl --user daemon-reload
  fi
}

# Writes a file only when its content differs, through a rename: a refresh
# that is running the old script keeps reading the old file. Answers 0 when it
# wrote.
put_file() {
  local file=$1 mode=$2 content=$3
  if [[ -f $file && "$(cat "$file")" == "$content" ]]; then return 1; fi
  printf '%s\n' "$content" > "$file.next"
  chmod "$mode" "$file.next"
  mv "$file.next" "$file"
}

# Step 4, as the runner account. refresh-mirror holds ~/.refresh-mirror.lock
# for its whole run, and provisioning moves ~/warm only through it, so a
# timer-started refresh and provisioning's own never write ~/warm/.git/index.lock
# at once. The timer starts only after that first refresh has checked out main
# and installed: on a host that booted more than OnBootSec ago, starting the
# timer fires it at once, which is how the two first collided.
warm_setup() {
  local repository=$1
  [[ -d ~/mirror/delegatus.git ]] || git clone --quiet --mirror "$repository" ~/mirror/delegatus.git
  mkdir -p ~/bin ~/.config/systemd/user ~/runs
  put_file ~/bin/refresh-mirror 755 "$(cat <<"EOF"
#!/bin/bash
# Written by scripts/gate-runner/provision.sh, which takes the same lock.
set -eu
exec 9>>"$HOME/.refresh-mirror.lock"
flock -w 1800 9 || { echo "refresh-mirror: ~/.refresh-mirror.lock stayed held for 30 minutes" >&2; exit 75; }
[[ -d ~/warm/.git ]] || git clone --quiet --shared ~/mirror/delegatus.git ~/warm
git --git-dir ~/mirror/delegatus.git fetch --quiet --prune origin
cd ~/warm
before=$(git rev-parse HEAD:bun.lock 2>/dev/null || true)
git fetch --quiet origin && git checkout --quiet --detach origin/main
after=$(git rev-parse HEAD:bun.lock)
if [[ $before != "$after" || ! -d node_modules ]]; then ~/.bun/bin/bun install --frozen-lockfile >/dev/null; fi
EOF
)" || true
  put_file ~/.config/systemd/user/refresh-mirror.service 644 "$(printf '[Service]\nType=oneshot\nExecStart=%%h/bin/refresh-mirror')" || true
  put_file ~/.config/systemd/user/refresh-mirror.timer 644 "$(printf '[Timer]\nOnBootSec=1min\nOnUnitActiveSec=5min\n[Install]\nWantedBy=timers.target')" || true
  ~/bin/refresh-mirror
  systemctl --user daemon-reload
  systemctl --user enable --now refresh-mirror.timer >/dev/null
}

case $mode in
  print) settings; exit 0 ;;
  user) user_settings; exit 0 ;;
  warm)
    [[ -n $repository ]] || { echo "provision.sh: --warm needs --repository" >&2; exit 2; }
    export XDG_RUNTIME_DIR=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}
    warm_setup "$repository"; exit 0 ;;
esac

[[ $(id -u) == 0 ]] || { echo "provision.sh: run as root (or use --user-settings as $runner_user)" >&2; exit 2; }
[[ -n $repository && $bun_version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && $codex_version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "provision.sh: --repository, --bun <pinned version> and --codex <version> are required" >&2; exit 2; }
as_runner() { runuser -u "$runner_user" -- env HOME="/home/$runner_user" XDG_RUNTIME_DIR="/run/user/$(id -u "$runner_user")" bash -c "$1"; }

# 1. The account, its key, lingering and swap.
id "$runner_user" >/dev/null 2>&1 || useradd --create-home --shell /bin/bash "$runner_user"
install -d -m 700 -o "$runner_user" -g "$runner_user" "/home/$runner_user/.ssh"
if [[ -n $key ]] && ! grep -qxF "$key" "/home/$runner_user/.ssh/authorized_keys" 2>/dev/null; then
  echo "$key" >> "/home/$runner_user/.ssh/authorized_keys"
  chown "$runner_user:$runner_user" "/home/$runner_user/.ssh/authorized_keys"; chmod 600 "/home/$runner_user/.ssh/authorized_keys"
fi
loginctl enable-linger "$runner_user"
if ! swapon --show=NAME --noheadings | grep -q .; then
  fallocate -l 16G /swapfile && chmod 600 /swapfile && mkswap /swapfile >/dev/null && swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

# 2. Packages and Node 22 from a checksum-verified official tarball.
export DEBIAN_FRONTEND=noninteractive
missing=()
for package in git curl unzip build-essential rsync zstd unattended-upgrades; do dpkg -s "$package" >/dev/null 2>&1 || missing+=("$package"); done
if ((${#missing[@]})); then apt-get update -q && apt-get install -yq "${missing[@]}"; fi
if ! command -v node >/dev/null || [[ $(node --version) != v22.* ]]; then
  base=https://nodejs.org/dist/latest-v22.x
  tarball=$(curl -fsSL "$base/SHASUMS256.txt" | awk '/linux-x64.tar.xz$/{print $2}')
  work=$(mktemp -d)
  curl -fsSL -o "$work/$tarball" "$base/$tarball"
  (cd "$work" && curl -fsSL "$base/SHASUMS256.txt" | grep " $tarball\$" | sha256sum -c -)
  tar -xJf "$work/$tarball" -C /usr/local --strip-components=1
  rm -rf -- "$work"
fi

# 3. The Bun the Dockerfile pins, as the runner account.
as_runner "[[ \$(~/.bun/bin/bun --version 2>/dev/null) == $bun_version ]] || curl -fsSL https://bun.sh/install | bash -s bun-v$bun_version"
# The Codex CLI agents run here, on the same PATH: tests that ask it for its
# MCP configuration (src/lib/agent/cli.ts) fail without one.
as_runner "[[ \$(~/.bun/bin/codex --version 2>/dev/null) == 'codex-cli $codex_version' ]] || ~/.bun/bin/bun add -g @openai/codex@$codex_version >/dev/null"

# 4. The mirror, the warm checkout and their refresh timer.
as_runner "set -euo pipefail; $(declare -f put_file warm_setup); warm_setup $(printf %q "$repository")"

# 5. Chromium from the lockfile's playwright-core, with its system libraries.
# Both read ~/warm/node_modules, which a refresh may be reinstalling: they
# hold the refresh's lock.
as_runner 'ls -d ~/.cache/ms-playwright/chromium-*/chrome-linux64/chrome >/dev/null 2>&1 || (cd ~/warm && flock -w 1800 ~/.refresh-mirror.lock ~/.bun/bin/bun node_modules/playwright-core/cli.js install chromium)'
(cd "/home/$runner_user/warm" && PLAYWRIGHT_BROWSERS_PATH="/home/$runner_user/.cache/ms-playwright" flock -w 1800 "/home/$runner_user/.refresh-mirror.lock" node node_modules/playwright-core/cli.js install-deps chromium >/dev/null)

# 6. Concurrency from nproc and MemTotal.
as_runner "$(declare -f settings user_settings); user_settings"

# 7. SSH: keys only; root keeps key login so this script can run again.
conf=/etc/ssh/sshd_config.d/50-gate-runner.conf
want=$'PasswordAuthentication no\nPermitRootLogin prohibit-password\nClientAliveInterval 15\nClientAliveCountMax 3'
if [[ "$(cat "$conf" 2>/dev/null)" != "$want" ]]; then printf '%s\n' "$want" > "$conf"; systemctl reload ssh; fi

# 8. A command cannot read the memory of the process that holds the run's nonce.
if [[ $(cat /proc/sys/kernel/yama/ptrace_scope) == 0 ]]; then
  echo 'kernel.yama.ptrace_scope = 1' > /etc/sysctl.d/60-gate-runner-ptrace.conf
  sysctl -q -p /etc/sysctl.d/60-gate-runner-ptrace.conf
fi
echo "provision.sh: the host meets the runner contract"
