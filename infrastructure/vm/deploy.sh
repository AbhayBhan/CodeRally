#!/usr/bin/env bash
# Deploys a commit of main on the VM: update the checkout, install, build, restart, check health.
# GitHub Actions runs it through the deploy key's forced command, /usr/local/bin/rally-deploy, and
# sends the editor it built from the same commit: bundling Monaco needs more memory than the VM has.
# Its output appears in a public Actions log, so it never prints settings or service logs.
#   deploy.sh <commit SHA> <editor .tar.gz>
set -euo pipefail

main() {
  local target=$1 editor=$2 root=/opt/coderally
  cd "$root"

  # First pass: move the checkout to the commit, then hand over to that commit's copy of this script.
  if [[ -z ${RALLY_DEPLOY_FROM:-} ]]; then
    local from
    from=$(git rev-parse HEAD)
    git fetch --quiet origin +refs/heads/main:refs/remotes/origin/main
    if ! git merge-base --is-ancestor "$target" origin/main 2>/dev/null; then
      echo "Commit $target is not on main." >&2
      exit 1
    fi
    git reset --quiet --hard "$target"
    echo "Deploying $target, previously $from"
    RALLY_DEPLOY_FROM=$from exec "$root/infrastructure/vm/deploy.sh" "$target" "$editor"
  fi
  local from=$RALLY_DEPLOY_FROM

  echo "== Installing dependencies"
  npm ci --no-audit --no-fund --loglevel=error

  echo "== Unpacking the editor and building the preview shell"
  # New builds go beside the live ones, so the running app serves complete files until the restart.
  # The preview shell is built here because it embeds APP_ORIGIN from this VM's .env.
  rm -rf frontend/dist.next preview/dist.next
  mkdir frontend/dist.next
  tar -xzf "$editor" -C frontend/dist.next
  if [[ ! -s frontend/dist.next/index.html ]]; then
    echo "No editor build was received." >&2
    exit 1
  fi
  npm run build -w preview -- --outDir dist.next --logLevel error
  node infrastructure/vm/preview-headers.mjs preview/dist.next/staticwebapp.config.json \
    >/var/lib/coderally/preview-headers.caddy
  for app in frontend preview; do
    rm -rf "$app/dist.old"
    if [[ -d $app/dist ]]; then mv "$app/dist" "$app/dist.old"; fi
    mv "$app/dist.next" "$app/dist"
    rm -rf "$app/dist.old"
  done

  if ! docker image inspect rally-workspace:dev >/dev/null 2>&1 ||
    ! git diff --quiet "$from" "$target" -- runner Dockerfile; then
    echo "== Building the workspace image"
    # Running workspaces keep their container until next use, then restart on the new image.
    docker build --quiet --target workspace -t rally-workspace:dev . >/dev/null
    docker image prune --force >/dev/null
  fi

  echo "== Restarting"
  sudo systemctl restart rally-compiler.service rally-api.service
  sudo systemctl reload caddy.service

  # Deploys cannot install system files. Point out the ones that need setup.sh again.
  local file
  for file in rally-api.service rally-compiler.service rally-firewall.service; do
    cmp -s "infrastructure/vm/$file" "/etc/systemd/system/$file" ||
      echo "::warning::$file changed. Run sudo bash $root/infrastructure/vm/setup.sh on the VM."
  done
  cmp -s infrastructure/vm/firewall.sh /usr/local/sbin/rally-firewall ||
    echo "::warning::firewall.sh changed. Run sudo bash $root/infrastructure/vm/setup.sh on the VM."
  cmp -s infrastructure/vm/rally-deploy /usr/local/bin/rally-deploy ||
    echo "::warning::rally-deploy changed. Run sudo bash $root/infrastructure/vm/setup.sh on the VM."

  echo "== Checking health"
  local host attempt
  host=$(sed -n 's|^APP_ORIGIN=https://||p' .env)
  for attempt in $(seq 1 60); do
    if curl -fs -o /dev/null http://127.0.0.1:4000/health &&
      curl -fs -o /dev/null http://127.0.0.1:3000/health &&
      curl -fs -o /dev/null --resolve "$host:443:127.0.0.1" "https://$host/health"; then
      echo "Deployed $target. https://$host/health answers."
      return 0
    fi
    sleep 2
  done
  echo "Code Rally did not answer /health within two minutes." >&2
  echo "On the VM: journalctl -u rally-api -u rally-compiler -n 100" >&2
  exit 1
}

main "$@"
exit
