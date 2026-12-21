#!/usr/bin/env bash
# Keeps workspace containers away from the VM itself and from Azure's host endpoints, while they keep
# normal internet access for npm and APIs. rally-firewall.service runs this after Docker starts and
# again whenever Docker restarts. Installed as /usr/local/sbin/rally-firewall by setup.sh.
set -euo pipefail
ipt() { iptables -w "$@"; }
chain() { ipt -N "$1" 2>/dev/null || ipt -F "$1"; }
hook() { ipt -C "$@" 2>/dev/null || ipt -I "$1" 1 "${@:2}"; }

# Containers can answer connections the host opens to them, such as the API reaching a runner, but
# cannot open one to any port on the VM: the API on 3000, the unauthenticated compiler on 4000, the
# webview proxy on 4500, SSH, or anything else.
chain RALLY-HOST
ipt -A RALLY-HOST -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
ipt -A RALLY-HOST -j DROP

# Forwarded traffic from containers reaches the internet, but not the Instance Metadata Service
# (169.254.169.254), the WireServer beyond Azure DNS (168.63.129.16), or private address ranges.
chain RALLY-EGRESS
ipt -A RALLY-EGRESS -d 168.63.129.16 -p udp --dport 53 -j RETURN
ipt -A RALLY-EGRESS -d 168.63.129.16 -p tcp --dport 53 -j RETURN
for range in 169.254.0.0/16 168.63.129.16/32 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10; do
  ipt -A RALLY-EGRESS -d "$range" -j DROP
done

for bridge in docker0 br-+; do
  hook INPUT -i "$bridge" -j RALLY-HOST
  hook DOCKER-USER -i "$bridge" -j RALLY-EGRESS
done

# The internal ports also stay closed from outside the VM if the Azure network security group
# changes. Caddy reaches them over loopback.
hook INPUT ! -i lo -p tcp -m multiport --dports 3000,4000,4500 -j DROP
