#!/usr/bin/env bash
# Prepares an Ubuntu 24.04 VM to run Code Rally: swap, Docker, Node 24, Caddy, the service and deploy
# users, the workspace network and firewall, and the systemd units. Safe to run again, and needed
# again after a change to a unit, the firewall or rally-deploy, which deploys do not install:
#   sudo bash /opt/coderally/infrastructure/vm/setup.sh
# On a new VM, optional settings are read once from the environment:
#   RALLY_APP_HOST, RALLY_SHELL_HOST, RALLY_WEBVIEW_DOMAIN  hostnames, saved to /etc/caddy/rally.env
#   DEPLOY_PUBLIC_KEY  public half of the GitHub Actions deploy key
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=/opt/coderally
[[ $EUID -eq 0 ]] || { echo "Run with sudo." >&2; exit 1; }
export DEBIAN_FRONTEND=noninteractive

echo "== Swap"
# The free VM sizes have about 1 GB of memory. Builds and workspaces need more.
if ! swapon --show=NAME --noheadings | grep -qx /swapfile; then
  if [[ ! -f /swapfile ]]; then
    fallocate -l 4G /swapfile
    chmod 600 /swapfile
    mkswap /swapfile >/dev/null
  fi
  swapon /swapfile
fi
grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >>/etc/fstab

echo "== Packages: Docker Engine, Node.js 24 and Caddy"
install -m 0755 -d /etc/apt/keyrings
key() {
  [[ -s $2 ]] || curl -fsSL "$1" | gpg --dearmor -o "$2"
  chmod a+r "$2"
}
key https://download.docker.com/linux/ubuntu/gpg /etc/apt/keyrings/docker.gpg
key https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key /etc/apt/keyrings/nodesource.gpg
key https://dl.cloudsmith.io/public/caddy/stable/gpg.key /etc/apt/keyrings/caddy.gpg
arch=$(dpkg --print-architecture)
codename=$(. /etc/os-release && echo "$VERSION_CODENAME")
echo "deb [arch=$arch signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/ubuntu $codename stable" \
  >/etc/apt/sources.list.d/docker.list
echo "deb [arch=$arch signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_24.x nodistro main" \
  >/etc/apt/sources.list.d/nodesource.list
echo "deb [signed-by=/etc/apt/keyrings/caddy.gpg] https://dl.cloudsmith.io/public/caddy/stable/deb/debian any-version main" \
  >/etc/apt/sources.list.d/caddy-stable.list
apt-get update -qq
apt-get install -y -qq docker-ce docker-ce-cli containerd.io docker-buildx-plugin nodejs caddy git >/dev/null

echo "== Docker"
# Capped container logs, and workspaces keep running while the Docker daemon restarts.
daemon='{ "log-driver": "json-file", "log-opts": { "max-size": "10m", "max-file": "3" }, "live-restore": true }'
if [[ "$(cat /etc/docker/daemon.json 2>/dev/null)" != "$daemon" ]]; then
  echo "$daemon" >/etc/docker/daemon.json
  systemctl restart docker
fi
systemctl enable --now docker >/dev/null 2>&1
# Workspaces join this network. A fixed bridge name lets the firewall match it. The API creates the
# same network without the name when it is missing, so the firewall also matches every br-* bridge.
docker network inspect rally-workspaces >/dev/null 2>&1 ||
  docker network create --driver bridge \
    --opt com.docker.network.bridge.name=br-rally \
    --opt com.docker.network.bridge.enable_icc=false \
    --label rally.managed=1 rally-workspaces >/dev/null

echo "== Users"
# rally runs the API, which needs the Docker socket. deploy owns the checkout, builds and restarts.
id rally >/dev/null 2>&1 || useradd --system --home-dir /nonexistent --shell /usr/sbin/nologin rally
id deploy >/dev/null 2>&1 || useradd --create-home --shell /bin/bash deploy
usermod -aG docker rally
usermod -aG docker,rally deploy
install -d -o deploy -g deploy /var/lib/coderally
cat >/etc/sudoers.d/rally-deploy <<'EOF'
# The deploy user may restart Code Rally and reload Caddy, and nothing else as root.
deploy ALL=(root) NOPASSWD: /usr/bin/systemctl restart rally-compiler.service rally-api.service, /usr/bin/systemctl reload caddy.service
EOF
chmod 440 /etc/sudoers.d/rally-deploy
visudo -cqf /etc/sudoers.d/rally-deploy
install -m 755 "$here/rally-deploy" /usr/local/bin/rally-deploy
if [[ -n ${DEPLOY_PUBLIC_KEY:-} ]]; then
  # The key can only run rally-deploy: no shell, forwarding or terminal.
  install -d -m 700 -o deploy -g deploy /home/deploy/.ssh
  echo "restrict,command=\"/usr/local/bin/rally-deploy\" $DEPLOY_PUBLIC_KEY" >/home/deploy/.ssh/authorized_keys
  chown deploy:deploy /home/deploy/.ssh/authorized_keys
  chmod 600 /home/deploy/.ssh/authorized_keys
fi

echo "== Firewall"
install -m 755 "$here/firewall.sh" /usr/local/sbin/rally-firewall
install -m 644 "$here/rally-firewall.service" "$here/rally-api.service" "$here/rally-compiler.service" \
  /etc/systemd/system/
systemctl daemon-reload
systemctl enable rally-firewall.service >/dev/null 2>&1
systemctl restart rally-firewall.service

echo "== Checkout"
if [[ ! -d $root/.git ]]; then
  install -d -o deploy -g deploy "$root"
  sudo -u deploy git clone --quiet https://github.com/AbhayBhan/CodeRally.git "$root"
fi

echo "== Caddy"
if [[ -n ${RALLY_APP_HOST:-} ]]; then
  printf 'RALLY_APP_HOST=%s\nRALLY_SHELL_HOST=%s\nRALLY_WEBVIEW_DOMAIN=%s\n' \
    "$RALLY_APP_HOST" "$RALLY_SHELL_HOST" "$RALLY_WEBVIEW_DOMAIN" >/etc/caddy/rally.env
fi
install -d /etc/systemd/system/caddy.service.d
printf '[Service]\nEnvironmentFile=/etc/caddy/rally.env\n' >/etc/systemd/system/caddy.service.d/rally.conf
systemctl daemon-reload
# The Caddyfile is read from the checkout, so a deploy that changes it takes effect on reload.
ln -sfn "$root/infrastructure/vm/Caddyfile" /etc/caddy/Caddyfile
if [[ -s /var/lib/coderally/preview-headers.caddy && -s /etc/caddy/rally.env ]]; then
  systemctl restart caddy
else
  echo "Caddy starts serving Code Rally after the first build writes the preview shell headers."
fi

echo "== Services"
systemctl enable rally-compiler.service rally-api.service >/dev/null 2>&1
echo "Done. Start or restart with: sudo systemctl restart rally-compiler.service rally-api.service"
