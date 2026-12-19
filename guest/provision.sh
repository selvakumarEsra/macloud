#!/usr/bin/env bash
# =============================================================================
# macloud guest provisioner — runs INSIDE the Ubuntu VM (as root).
#
# First run: started automatically by cloud-init on first boot.
# Re-run:    `./macloud reprovision` from the Mac, or
#            `sudo /usr/local/sbin/macloud-provision` inside the VM.
#
# Safe to run more than once (idempotent). Settings come from
# /etc/macloud/provision.env, which the Mac-side script generates.
# =============================================================================
set -Eeuo pipefail

ENV_FILE="${ENV_FILE:-/etc/macloud/provision.env}"
STATE_DIR="/var/lib/macloud"
export DEBIAN_FRONTEND=noninteractive

log()  { printf '\n\033[1;34m[macloud %(%H:%M:%S)T]\033[0m %s\n' -1 "$*"; }
warn() { printf '\033[1;33m[macloud WARN]\033[0m %s\n' "$*" >&2; }

[[ $EUID -eq 0 ]] || { echo "Run as root (sudo)." >&2; exit 1; }
[[ -f "$ENV_FILE" ]] || { echo "Missing $ENV_FILE" >&2; exit 1; }
# shellcheck disable=SC1090
source "$ENV_FILE"

# ---- defaults ---------------------------------------------------------------
VM_USER="${VM_USER:-ops}"
VM_HOSTNAME="${VM_HOSTNAME:-$(hostname)}"
ROLE="${ROLE:-controller}"
TIMEZONE="${TIMEZONE:-UTC}"
SWAP_GB="${SWAP_GB:-8}"
ENABLE_UFW="${ENABLE_UFW:-true}"
LAN_CIDR="${LAN_CIDR:-}"
INSTALL_COOLIFY="${INSTALL_COOLIFY:-auto}"
INSTALL_TAILSCALE="${INSTALL_TAILSCALE:-false}"
TAILSCALE_AUTHKEY="${TAILSCALE_AUTHKEY:-}"
INSTALL_CLOUDFLARED="${INSTALL_CLOUDFLARED:-false}"
CLOUDFLARE_TUNNEL_TOKEN="${CLOUDFLARE_TUNNEL_TOKEN:-}"
CLOUDFLARED_MODE="${CLOUDFLARED_MODE:-docker}"
CLOUDFLARED_IMAGE="${CLOUDFLARED_IMAGE:-cloudflare/cloudflared:latest}"
CLOUDFLARED_METRICS_PORT="${CLOUDFLARED_METRICS_PORT:-20241}"
TUNNEL_DIR="/opt/macloud-tunnel"
COOLIFY_SSH_PUBKEY="${COOLIFY_SSH_PUBKEY:-}"
EXTRA_PACKAGES="${EXTRA_PACKAGES:-}"
MACLOUD_REPORT="${MACLOUD_REPORT:-}"
COOLIFY_ADMIN_EMAIL="${COOLIFY_ADMIN_EMAIL:-}"
COOLIFY_ADMIN_NAME="${COOLIFY_ADMIN_NAME:-admin}"
COOLIFY_ADMIN_PASSWORD="${COOLIFY_ADMIN_PASSWORD:-}"
GRAFANA_ADMIN_USER="${GRAFANA_ADMIN_USER:-admin}"
GRAFANA_ADMIN_PASSWORD="${GRAFANA_ADMIN_PASSWORD:-}"
MONITORING_AGENT="${MONITORING_AGENT:-true}"
MONITORING_STACK="${MONITORING_STACK:-auto}"
GRAFANA_PORT="${GRAFANA_PORT:-3300}"
PROM_RETENTION="${PROM_RETENTION:-30d}"
MONITOR_MAC_NAME="${MONITOR_MAC_NAME:-}"
MONITOR_MAC_HOST="${MONITOR_MAC_HOST:-}"
MONITOR_URLS="${MONITOR_URLS:-}"
ALERT_SLACK_WEBHOOK_URL="${ALERT_SLACK_WEBHOOK_URL:-}"
ALERT_TELEGRAM_BOT_TOKEN="${ALERT_TELEGRAM_BOT_TOKEN:-}"
ALERT_TELEGRAM_CHAT_ID="${ALERT_TELEGRAM_CHAT_ID:-}"
CADVISOR_IMAGE="${CADVISOR_IMAGE:-gcr.io/cadvisor/cadvisor:v0.49.1}"
PROMETHEUS_IMAGE="${PROMETHEUS_IMAGE:-prom/prometheus:latest}"
ALERTMANAGER_IMAGE="${ALERTMANAGER_IMAGE:-prom/alertmanager:latest}"
GRAFANA_IMAGE="${GRAFANA_IMAGE:-grafana/grafana:latest}"
BLACKBOX_IMAGE="${BLACKBOX_IMAGE:-prom/blackbox-exporter:latest}"
ASSETS="${ASSETS:-/usr/local/share/macloud}"
MON_DIR="/opt/macloud-monitoring"

if [[ "$INSTALL_COOLIFY" == "auto" ]]; then
  [[ "$ROLE" == "controller" ]] && INSTALL_COOLIFY=true || INSTALL_COOLIFY=false
fi
if [[ "$MONITORING_STACK" == "auto" ]]; then
  [[ "$ROLE" == "controller" ]] && MONITORING_STACK=true || MONITORING_STACK=false
fi

mkdir -p "$STATE_DIR"

apt_install_available() {
  local p have=() missing=()
  for p in "$@"; do
    if [[ -n "$(apt-cache policy "$p" 2>/dev/null | awk '/Candidate:/ && $2 != "(none)" {print $2}')" ]]; then have+=("$p"); else missing+=("$p"); fi
  done
  [[ ${#have[@]} -gt 0 ]] && apt_retry install -y --no-install-recommends "${have[@]}"
  [[ ${#missing[@]} -gt 0 ]] && warn "Not available on this Ubuntu release (skipped): ${missing[*]}"
  return 0
}

# ---- network: ride out short outages (Wi-Fi bridging, a router restarting, slow DNS) ----
net_wait() {   # net_wait <host> — wait up to 3 minutes for <host> to resolve
  local h="$1" i
  for i in $(seq 1 36); do
    getent ahosts "$h" >/dev/null 2>&1 && return 0
    [[ "$i" == 1 ]] && warn "Can't resolve $h yet (DNS: $(awk '/^nameserver/ {printf "%s ", $2}' /etc/resolv.conf 2>/dev/null; resolvectl dns 2>/dev/null | awk '{for (i=2;i<=NF;i++) printf "%s ", $i}')) — waiting up to 3 minutes"
    sleep 5
  done
  warn "$h still doesn't resolve: check the VM's network/DNS (DNS_SERVERS in config.env)"
  return 1
}
fetch() {   # fetch <url> <file> — download with retries (DNS and connection errors included)
  local url="$1" out="$2" host
  host="${url#*://}"; host="${host%%/*}"
  net_wait "$host" || true
  curl -fsSL --retry 8 --retry-delay 5 --retry-all-errors --connect-timeout 20 -o "$out" "$url"
}

apt_retry() {
  # apt can be locked briefly by cloud-init / unattended-upgrades on first boot
  local i
  for i in {1..30}; do
    if apt-get -o DPkg::Lock::Timeout=120 "$@"; then return 0; fi
    warn "apt-get $* failed (attempt $i), retrying in 10s..."; sleep 10
  done
  return 1
}

# ---- 1. base system ---------------------------------------------------------
step_base() {
  printf 'Acquire::Retries "5";\nAcquire::http::Timeout "30";\n' > /etc/apt/apt.conf.d/80-macloud-retries
  log "Setting hostname ($VM_HOSTNAME) and timezone ($TIMEZONE)"
  hostnamectl set-hostname "$VM_HOSTNAME"
  timedatectl set-timezone "$TIMEZONE" || warn "could not set timezone"

  log "Updating packages"
  apt_retry update
  apt_retry -y full-upgrade

  log "Installing base tools ($(. /etc/os-release && echo "$PRETTY_NAME"))"
  # required: provisioning depends on these
  apt_retry install -y --no-install-recommends \
    ca-certificates curl wget gnupg git jq tar rsync openssl iproute2 \
    avahi-daemon libnss-mdns chrony ufw fail2ban unattended-upgrades
  # nice-to-have admin tools: names change between Ubuntu releases, so install
  # whichever exist on this release and report the rest instead of failing
  # shellcheck disable=SC2086
  apt_install_available yq unzip zip vim nano tmux htop btop iotop ncdu tree \
    net-tools iputils-ping bind9-dnsutils dnsutils traceroute mtr-tiny socat netcat-openbsd \
    sysstat smartmontools nfs-common lsb-release $EXTRA_PACKAGES

  systemctl enable --now avahi-daemon chrony sysstat >/dev/null 2>&1 || true
}

# ---- 2. kernel / limits tuning (Docker + ClickHouse friendly) ---------------
step_tuning() {
  log "Applying sysctl and limits tuning"
  cat > /etc/sysctl.d/90-macloud.conf <<'EOF'
# Managed by macloud
vm.max_map_count = 262144
vm.swappiness = 10
vm.overcommit_memory = 1
fs.file-max = 2097152
fs.inotify.max_user_watches = 1048576
fs.inotify.max_user_instances = 8192
net.core.somaxconn = 65535
net.core.netdev_max_backlog = 16384
net.ipv4.tcp_max_syn_backlog = 8192
net.ipv4.ip_local_port_range = 1024 65000
net.ipv4.tcp_tw_reuse = 1
net.ipv4.ip_forward = 1
EOF
  sysctl --system >/dev/null

  cat > /etc/security/limits.d/90-macloud.conf <<'EOF'
*    soft nofile 1048576
*    hard nofile 1048576
root soft nofile 1048576
root hard nofile 1048576
EOF

  # ClickHouse recommends THP = madvise (not always)
  cat > /etc/systemd/system/macloud-thp.service <<'EOF'
[Unit]
Description=Set transparent hugepages to madvise (macloud)
After=sysinit.target local-fs.target

[Service]
Type=oneshot
ExecStart=/bin/sh -c 'echo madvise > /sys/kernel/mm/transparent_hugepage/enabled; echo madvise > /sys/kernel/mm/transparent_hugepage/defrag'
RemainAfterExit=yes

[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload
  systemctl enable --now macloud-thp.service >/dev/null 2>&1 || warn "THP tweak not applied"
}

# ---- 3. swap ----------------------------------------------------------------
step_swap() {
  if [[ "$SWAP_GB" -le 0 ]]; then log "Swap disabled by config"; return; fi
  if swapon --show=NAME --noheadings | grep '^/swapfile$' >/dev/null; then
    log "Swap already present"; return
  fi
  log "Creating ${SWAP_GB}G swapfile"
  fallocate -l "${SWAP_GB}G" /swapfile
  chmod 600 /swapfile
  mkswap /swapfile >/dev/null
  swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
}

# ---- 4. SSH hardening -------------------------------------------------------
step_ssh() {
  log "Hardening SSH (keys only; root by key only, needed by Coolify)"
  cat > /etc/ssh/sshd_config.d/10-macloud.conf <<'EOF'
# Managed by macloud
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin prohibit-password
PubkeyAuthentication yes
MaxAuthTries 4
ClientAliveInterval 60
ClientAliveCountMax 5
EOF
  install -d -m 700 /root/.ssh
  touch /root/.ssh/authorized_keys && chmod 600 /root/.ssh/authorized_keys
  if [[ -n "$COOLIFY_SSH_PUBKEY" ]] && ! grep -qF "$COOLIFY_SSH_PUBKEY" /root/.ssh/authorized_keys; then
    log "Adding Coolify controller SSH key for root"
    echo "$COOLIFY_SSH_PUBKEY" >> /root/.ssh/authorized_keys
  fi
  # ssh is socket-activated on recent Ubuntu; try-reload-or-restart works either way
  sshd -t && systemctl try-reload-or-restart ssh.service || warn "sshd config test failed — not reloaded"

  cat > /etc/fail2ban/jail.d/macloud.conf <<'EOF'
[sshd]
enabled = true
maxretry = 5
bantime = 1h
EOF
  systemctl enable --now fail2ban >/dev/null 2>&1 || true
}

# ---- 5. automatic security updates (no auto reboot) -------------------------
step_updates() {
  log "Enabling unattended security updates (no automatic reboot)"
  cat > /etc/apt/apt.conf.d/20auto-upgrades <<'EOF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
APT::Periodic::AutocleanInterval "7";
EOF
  cat > /etc/apt/apt.conf.d/52macloud-unattended <<'EOF'
Unattended-Upgrade::Automatic-Reboot "false";
Unattended-Upgrade::Remove-Unused-Dependencies "true";
// Don't let unattended-upgrades restart Docker under running workloads
Unattended-Upgrade::Package-Blacklist { "docker-ce"; "docker-ce-cli"; "containerd.io"; };
EOF
}

# ---- 6. Docker Engine -------------------------------------------------------
step_docker() {
  if command -v docker >/dev/null && docker compose version >/dev/null 2>&1; then
    log "Docker already installed: $(docker --version)"
  else
    log "Installing Docker Engine from the official Docker repository"
    for p in docker.io docker-doc docker-compose podman-docker containerd runc; do
      apt-get remove -y "$p" >/dev/null 2>&1 || true
    done
    install -m 0755 -d /etc/apt/keyrings
    fetch https://download.docker.com/linux/ubuntu/gpg /etc/apt/keyrings/docker.asc
    chmod a+r /etc/apt/keyrings/docker.asc
    # shellcheck disable=SC1091
    . /etc/os-release
    echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu ${UBUNTU_CODENAME:-$VERSION_CODENAME} stable" \
      > /etc/apt/sources.list.d/docker.list
    apt_retry update
    apt_retry install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
  fi

  local restart_docker=false
  if [[ ! -f /etc/docker/daemon.json ]]; then
    log "Writing Docker daemon.json (log rotation)"
    restart_docker=true
    install -d /etc/docker
    cat > /etc/docker/daemon.json <<'EOF'
{
  "log-driver": "json-file",
  "log-opts": { "max-size": "10m", "max-file": "3" }
}
EOF
  fi
  systemctl enable --now docker containerd >/dev/null
  # only restart when we changed the config, so re-runs don't bounce running apps
  $restart_docker && systemctl restart docker
  id -nG "$VM_USER" | grep -w docker >/dev/null || usermod -aG docker "$VM_USER"
}

# ---- 7. firewall ------------------------------------------------------------
step_firewall() {
  if [[ "$ENABLE_UFW" != "true" ]]; then log "UFW disabled by config"; return; fi
  log "Configuring UFW firewall"
  # rules are added (not reset), so custom rules you add later survive re-runs
  ufw default deny incoming >/dev/null
  ufw default allow outgoing >/dev/null
  local src="any"; [[ -n "$LAN_CIDR" && "$LAN_CIDR" != "auto" ]] && src="$LAN_CIDR"
  # the Mac that runs macloud must always get in (SSH, Grafana, metrics), whatever LAN_CIDR says
  if [[ -n "$MONITOR_MAC_HOST" ]]; then
    ufw allow from "$MONITOR_MAC_HOST" comment 'macloud host Mac' >/dev/null
  fi
  ufw allow from "$src" to any port 22  proto tcp comment 'ssh'        >/dev/null
  # Coolify manages this machine over SSH from its own container (host.docker.internal):
  # allow SSH from Docker's private networks (Coolify's is 10.0.0.0/24; default bridges are 172.16/12)
  ufw allow from 10.0.0.0/8    to any port 22 proto tcp comment 'ssh from docker (coolify)' >/dev/null
  ufw allow from 172.16.0.0/12 to any port 22 proto tcp comment 'ssh from docker'           >/dev/null
  ufw allow from "$src" to any port 80  proto tcp comment 'http'       >/dev/null
  ufw allow from "$src" to any port 443 proto tcp comment 'https'      >/dev/null
  ufw allow from "$src" to any port 8000 proto tcp comment 'coolify'   >/dev/null
  ufw allow from "$src" to any port 6001:6002 proto tcp comment 'coolify realtime' >/dev/null
  if [[ "$MONITORING_AGENT" == "true" ]]; then
    ufw allow from "$src" to any port 9100 proto tcp comment 'node_exporter' >/dev/null
    ufw allow from "$src" to any port 9280 proto tcp comment 'cadvisor'      >/dev/null
  fi
  if [[ "$MONITORING_STACK" == "true" ]]; then
    ufw allow from "$src" to any port "$GRAFANA_PORT" proto tcp comment 'grafana' >/dev/null
  fi
  if [[ "$INSTALL_CLOUDFLARED" == "true" ]]; then
    ufw allow from "$src" to any port "$CLOUDFLARED_METRICS_PORT" proto tcp comment 'cloudflared metrics' >/dev/null
  fi
  ufw allow 5353/udp comment 'mdns' >/dev/null
  ufw allow in on tailscale0 comment 'tailscale' >/dev/null 2>&1 || true
  ufw --force enable >/dev/null
  # NOTE: ports published by Docker containers bypass UFW (Docker writes its own
  # iptables rules). Keep databases unpublished, or bind them to 127.0.0.1.
}

# ---- 8. optional: Tailscale -------------------------------------------------
step_tailscale() {
  [[ "$INSTALL_TAILSCALE" == "true" ]] || return 0
  if ! command -v tailscale >/dev/null; then
    log "Installing Tailscale"
    fetch https://tailscale.com/install.sh /tmp/tailscale-install.sh && sh /tmp/tailscale-install.sh
  fi
  if [[ -n "$TAILSCALE_AUTHKEY" ]] && ! tailscale status >/dev/null 2>&1; then
    log "Joining tailnet as $VM_HOSTNAME"
    tailscale up --authkey="$TAILSCALE_AUTHKEY" --hostname="$VM_HOSTNAME" --ssh
  else
    log "Tailscale installed (run 'sudo tailscale up' to join if not joined)"
  fi
}

# ---- 9. optional: cloudflared as a system service ---------------------------
step_cloudflared() {
  [[ "$INSTALL_CLOUDFLARED" == "true" ]] || return 0
  if [[ -z "$CLOUDFLARE_TUNNEL_TOKEN" ]]; then
    warn "INSTALL_CLOUDFLARED=true but CLOUDFLARE_TUNNEL_TOKEN is empty — skipping tunnel"; return 0
  fi

  if [[ "$CLOUDFLARED_MODE" == "service" ]]; then
    if ! command -v cloudflared >/dev/null; then
      log "Installing cloudflared (system service mode)"
      install -d -m 0755 /usr/share/keyrings
      fetch https://pkg.cloudflare.com/cloudflare-main.gpg /usr/share/keyrings/cloudflare-main.gpg
      echo 'deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared any main' \
        > /etc/apt/sources.list.d/cloudflared.list
      apt_retry update
      apt_retry install -y cloudflared
    fi
    if ! systemctl is-enabled cloudflared >/dev/null 2>&1; then
      log "Installing Cloudflare Tunnel connector as a systemd service"
      cloudflared service install "$CLOUDFLARE_TUNNEL_TOKEN"
    fi
    return 0
  fi

  # ---- docker mode (default): cloudflared as a Compose service ----
  local dir="$TUNNEL_DIR"
  log "Running Cloudflare Tunnel connector in Docker Compose ($dir)"
  if systemctl list-unit-files cloudflared.service >/dev/null 2>&1 && systemctl is-enabled cloudflared >/dev/null 2>&1; then
    log "Removing the old systemd cloudflared service (switching to Docker)"
    cloudflared service uninstall >/dev/null 2>&1 || { systemctl disable --now cloudflared >/dev/null 2>&1 || true; }
  fi
  install -d -m 750 "$dir"

  # The token lives only in .env (root-only), never in the compose file.
  ( umask 077; printf 'TUNNEL_TOKEN=%s\n' "$CLOUDFLARE_TUNNEL_TOKEN" > "$dir/.env" )

  cat > "$dir/docker-compose.yml" <<EOF
# Managed by macloud. Token: $dir/.env (set CLOUDFLARE_TUNNEL_TOKEN in config.env)
# Host networking so public hostnames can point at http://localhost:<port>
# (e.g. Coolify's proxy on :80). Metrics/readiness on :${CLOUDFLARED_METRICS_PORT} (LAN only, via UFW).
name: macloud-tunnel
services:
  cloudflared:
    image: ${CLOUDFLARED_IMAGE}
    restart: unless-stopped
    network_mode: host
    env_file: .env
    command:
      - tunnel
      - --no-autoupdate
      - --metrics
      - 0.0.0.0:${CLOUDFLARED_METRICS_PORT}
      - run
    logging:
      driver: json-file
      options: { max-size: "10m", max-file: "3" }
    labels:
      macloud: tunnel
EOF
  (cd "$dir" && docker compose pull -q && docker compose up -d --remove-orphans)

  # wait briefly for the connector to register with Cloudflare's edge

  for _ in $(seq 1 20); do
    if curl -fsS "http://127.0.0.1:${CLOUDFLARED_METRICS_PORT}/ready" >/dev/null 2>&1; then
      log "Tunnel connected to Cloudflare"; return 0
    fi
    sleep 3
  done
  warn "Tunnel not ready yet — check: sudo docker logs macloud-tunnel-cloudflared-1  (wrong token?)"
}

# ---- 10. optional: Coolify (controller node) --------------------------------
step_coolify() {
  [[ "$INSTALL_COOLIFY" == "true" ]] || { log "Skipping Coolify (role: $ROLE)"; return 0; }
  if [[ -d /data/coolify/source ]] && docker ps --format '{{.Names}}' | grep '^coolify$' >/dev/null; then
    log "Coolify already installed (its admin login is only set at first install — change it in Coolify → Profile)"
    return 0
  fi

  local creds=/etc/macloud/coolify-admin
  if [[ -n "$COOLIFY_ADMIN_EMAIL" ]]; then
    # Pre-create the admin so the dashboard is never open for "first visitor" sign-up.
    # Password rules: upper + lower + digit + symbol; random hex can't be in a breach list.
    install -d -m 700 /etc/macloud
    printf 'email=%s\nname=%s\npassword=%s\n' "$COOLIFY_ADMIN_EMAIL" "$COOLIFY_ADMIN_NAME" \
      "${COOLIFY_ADMIN_PASSWORD:-Mc-$(openssl rand -hex 12)-Aa9!}" > "$creds"
    chmod 600 "$creds"
    local pw; pw="$(sed -n 's/^password=//p' "$creds")"
    log "Installing Coolify with pre-created admin ($COOLIFY_ADMIN_EMAIL) — takes a few minutes"
    fetch https://cdn.coollabs.io/coolify/install.sh /tmp/coolify-install.sh
    env ROOT_USERNAME="$COOLIFY_ADMIN_NAME" ROOT_USER_EMAIL="$COOLIFY_ADMIN_EMAIL" ROOT_USER_PASSWORD="$pw" \
      bash /tmp/coolify-install.sh
  else
    warn "COOLIFY_ADMIN_EMAIL not set: the FIRST person to open Coolify becomes admin. Open it right away."
    log "Installing Coolify (this takes a few minutes)"
    fetch https://cdn.coollabs.io/coolify/install.sh /tmp/coolify-install.sh
    bash /tmp/coolify-install.sh
  fi
}

# ---- 11. monitoring agent (every node) ---------------------------------------
step_monitoring_agent() {
  [[ "$MONITORING_AGENT" == "true" ]] || { log "Monitoring agent disabled by config"; return 0; }
  log "Installing node_exporter (+ apt/reboot collectors)"
  apt_retry install -y --no-install-recommends prometheus-node-exporter prometheus-node-exporter-collectors
  # Listen on all interfaces (UFW limits who can reach it); skip Docker overlay mounts
  cat > /etc/default/prometheus-node-exporter <<'EOF'
# Managed by macloud
ARGS="--web.listen-address=:9100 --collector.systemd --collector.processes --collector.filesystem.mount-points-exclude=^/(dev|proc|run/credentials/.+|sys|var/lib/docker/.+|var/lib/containers/storage/.+)($|/)"
EOF
  systemctl enable prometheus-node-exporter >/dev/null 2>&1 || true
  systemctl restart prometheus-node-exporter
  # timers shipped by -collectors: apt updates pending, reboot required
  systemctl enable --now prometheus-node-exporter-apt.timer >/dev/null 2>&1 || true

  log "Starting cAdvisor (per-container metrics on :9280)"
  local args="-port=9280 -docker_only=true -housekeeping_interval=15s -store_container_labels=false -whitelisted_container_labels=com.docker.compose.project,com.docker.compose.service,coolify.name,coolify.resourceName -disable_metrics=advtcp,cpu_topology,hugetlb,memory_numa,percpu,process,referenced_memory,resctrl,sched,tcp,udp"
  local cur_img=""
  cur_img="$(docker inspect -f '{{.Config.Image}}' macloud-cadvisor 2>/dev/null || true)"
  if [[ "$cur_img" != "$CADVISOR_IMAGE" ]]; then
    docker rm -f macloud-cadvisor >/dev/null 2>&1 || true
    # shellcheck disable=SC2086
    docker run -d --name macloud-cadvisor --restart unless-stopped \
      --network host --privileged --device /dev/kmsg \
      -v /:/rootfs:ro -v /var/run:/var/run:ro -v /sys:/sys:ro \
      -v /var/lib/docker/:/var/lib/docker:ro -v /dev/disk/:/dev/disk:ro \
      --label macloud=monitoring \
      "$CADVISOR_IMAGE" $args >/dev/null
  fi
}

# ---- 12. monitoring stack (controller): Prometheus, Alertmanager, Grafana ----
write_alertmanager_config() {
  local f="$MON_DIR/alertmanager/alertmanager.yml"
  {
    cat <<'EOF'
# Managed by macloud — set ALERT_* in config.env and run ./macloud reprovision
route:
  receiver: default
  group_by: [alertname, node, mac]
  group_wait: 30s
  group_interval: 5m
  repeat_interval: 4h
  routes:
    - matchers: [ 'severity="info"' ]
      receiver: default
      repeat_interval: 24h
inhibit_rules:
  - source_matchers: [ 'alertname="UTMAppNotRunning"' ]
    target_matchers: [ 'alertname=~"UTMVirtualMachineStopped|TargetDown"' ]
    equal: [ mac ]
receivers:
  - name: default
EOF
    if [[ -n "$ALERT_SLACK_WEBHOOK_URL" ]]; then
      cat <<EOF
    slack_configs:
      - api_url: '${ALERT_SLACK_WEBHOOK_URL}'
        send_resolved: true
EOF
      cat <<'EOF'
        title: '{{ if eq .Status "firing" }}[FIRING]{{ else }}[RESOLVED]{{ end }} {{ .CommonLabels.alertname }} ({{ .Alerts | len }})'
        text: '{{ range .Alerts }}- {{ .Annotations.summary }}{{ "\n" }}{{ end }}'
EOF
    fi
    if [[ -n "$ALERT_TELEGRAM_BOT_TOKEN" && -n "$ALERT_TELEGRAM_CHAT_ID" ]]; then
      cat <<EOF
    telegram_configs:
      - bot_token: '${ALERT_TELEGRAM_BOT_TOKEN}'
        chat_id: ${ALERT_TELEGRAM_CHAT_ID}
        send_resolved: true
        parse_mode: ''
EOF
      cat <<'EOF'
        message: '{{ if eq .Status "firing" }}[FIRING]{{ else }}[RESOLVED]{{ end }} {{ .CommonLabels.alertname }}{{ range .Alerts }}{{ "\n" }}- {{ .Annotations.summary }}{{ end }}'
EOF
    fi
  } > "$f"
  chmod 644 "$f"   # read by the non-root alertmanager container user
}

write_prometheus_config() {
  cat > "$MON_DIR/prometheus/prometheus.yml" <<'EOF'
# Managed by macloud. Targets live in /opt/macloud-monitoring/targets/*.json
# (edit with: sudo macloud-targets add|remove|list — no restart needed)
global:
  scrape_interval: 30s
  evaluation_interval: 30s
  external_labels:
    cluster: macloud

rule_files:
  - /etc/prometheus/rules/*.yml

alerting:
  alertmanagers:
    - static_configs:
        - targets: ['127.0.0.1:9093']

scrape_configs:
  - job_name: prometheus
    static_configs: [{ targets: ['127.0.0.1:9090'] }]

  - job_name: alertmanager
    static_configs: [{ targets: ['127.0.0.1:9093'] }]

  - job_name: vm-node
    file_sd_configs: [{ files: ['/etc/prometheus/targets/vm-node.json'] }]

  - job_name: vm-cadvisor
    file_sd_configs: [{ files: ['/etc/prometheus/targets/vm-cadvisor.json'] }]
    metric_relabel_configs:
      # drop cgroup series that aren't named containers (systemd slices etc.)
      - source_labels: [__name__, name]
        regex: 'container_.+;'
        action: drop

  - job_name: mac-host
    file_sd_configs: [{ files: ['/etc/prometheus/targets/mac-host.json'] }]

  - job_name: cloudflared
    file_sd_configs: [{ files: ['/etc/prometheus/targets/cloudflared.json'] }]

  - job_name: blackbox
    metrics_path: /probe
    params: { module: [http_2xx] }
    scrape_interval: 60s
    file_sd_configs: [{ files: ['/etc/prometheus/targets/probes.json'] }]
    relabel_configs:
      - source_labels: [__address__]
        target_label: __param_target
      - source_labels: [__param_target]
        target_label: instance
      - target_label: __address__
        replacement: 127.0.0.1:9115
EOF
}

write_compose() {
  cat > "$MON_DIR/docker-compose.yml" <<EOF
# Managed by macloud. All services use host networking so UFW applies and
# Prometheus can scrape LAN targets directly. Only Grafana listens beyond localhost.
name: macloud-monitoring
services:
  prometheus:
    image: ${PROMETHEUS_IMAGE}
    restart: unless-stopped
    network_mode: host
    command:
      - --config.file=/etc/prometheus/prometheus.yml
      - --storage.tsdb.path=/prometheus
      - --storage.tsdb.retention.time=${PROM_RETENTION}
      - --web.listen-address=127.0.0.1:9090
      - --web.enable-lifecycle
    volumes:
      - ./prometheus/prometheus.yml:/etc/prometheus/prometheus.yml:ro
      - ./prometheus/rules:/etc/prometheus/rules:ro
      - ./targets:/etc/prometheus/targets:ro
      - prometheus-data:/prometheus

  alertmanager:
    image: ${ALERTMANAGER_IMAGE}
    restart: unless-stopped
    network_mode: host
    command:
      - --config.file=/etc/alertmanager/alertmanager.yml
      - --storage.path=/alertmanager
      - --web.listen-address=127.0.0.1:9093
      - --cluster.listen-address=
    volumes:
      - ./alertmanager/alertmanager.yml:/etc/alertmanager/alertmanager.yml:ro
      - alertmanager-data:/alertmanager

  blackbox:
    image: ${BLACKBOX_IMAGE}
    restart: unless-stopped
    network_mode: host
    command:
      - --config.file=/etc/blackbox_exporter/config.yml
      - --web.listen-address=127.0.0.1:9115

  grafana:
    image: ${GRAFANA_IMAGE}
    restart: unless-stopped
    network_mode: host
    env_file: .env
    environment:
      GF_SERVER_HTTP_PORT: "${GRAFANA_PORT}"
      GF_USERS_ALLOW_SIGN_UP: "false"
      GF_ANALYTICS_REPORTING_ENABLED: "false"
      GF_ANALYTICS_CHECK_FOR_UPDATES: "false"
      GF_DASHBOARDS_DEFAULT_HOME_DASHBOARD_PATH: /var/lib/grafana/dashboards/macloud-overview.json
    volumes:
      - ./grafana/provisioning:/etc/grafana/provisioning:ro
      - ./grafana/dashboards:/var/lib/grafana/dashboards:ro
      - grafana-data:/var/lib/grafana

volumes:
  prometheus-data:
  alertmanager-data:
  grafana-data:
EOF
}

step_monitoring_stack() {
  [[ "$MONITORING_STACK" == "true" ]] || { log "Skipping monitoring stack (role: $ROLE)"; return 0; }
  [[ -d "$ASSETS/monitoring" ]] || { warn "Monitoring assets missing in $ASSETS — skipping stack"; return 0; }
  log "Setting up monitoring stack in $MON_DIR (Prometheus, Alertmanager, Grafana, blackbox)"
  install -d -m 755 "$MON_DIR" "$MON_DIR/prometheus/rules" "$MON_DIR/alertmanager" \
    "$MON_DIR/targets" "$MON_DIR/grafana/provisioning" "$MON_DIR/grafana/dashboards"
  install -m 755 "$ASSETS/macloud-targets" /usr/local/sbin/macloud-targets

  # static assets (refreshed on every run — edit the copies in the repo)
  cp -f "$ASSETS"/monitoring/rules/*.yml "$MON_DIR/prometheus/rules/"
  cp -Rf "$ASSETS"/monitoring/grafana/provisioning/. "$MON_DIR/grafana/provisioning/"
  # replace macloud dashboards wholesale so renamed/removed ones don't linger
  find "$MON_DIR/grafana/dashboards" -maxdepth 1 -name 'macloud-*.json' -delete
  cp -f "$ASSETS"/monitoring/grafana/dashboards/*.json "$MON_DIR/grafana/dashboards/"
  chmod -R a+rX "$MON_DIR/prometheus" "$MON_DIR/grafana" "$MON_DIR/targets"

  # community "Node Exporter Full" dashboard for deep per-VM drill-down
  local nef="$MON_DIR/grafana/dashboards/node-exporter-full.json"
  if [[ ! -s "$nef" ]] || ! jq -e '.uid == "node-exporter-full"' "$nef" >/dev/null 2>&1; then
    if curl -fsSL --retry 3 https://grafana.com/api/dashboards/1860/revisions/latest/download -o "$nef.tmp"; then
      sed -i 's/\${DS_PROMETHEUS}/prometheus/g' "$nef.tmp"
      # fixed uid so "2 · Virtual machines" can link to it; drop grafana.com import metadata
      jq '.uid = "node-exporter-full" | .id = null | del(.__inputs, .__requires) | .tags = ((.tags // []) + ["deep-dive"] | unique)' \
        "$nef.tmp" > "$nef.tmp2" && mv "$nef.tmp2" "$nef.tmp"
      chmod 644 "$nef.tmp"; mv "$nef.tmp" "$nef"
    else
      warn "Could not download the Node Exporter Full dashboard (optional)"; rm -f "$nef.tmp"
    fi
  fi

  write_prometheus_config
  write_alertmanager_config
  write_compose

  # Grafana admin login: from config (default: VM name); random password if none given.
  local old_user="" gf_user="$GRAFANA_ADMIN_USER" gf_pw="$GRAFANA_ADMIN_PASSWORD"
  [[ -f "$MON_DIR/.env" ]] && old_user="$(sed -n 's/^GF_SECURITY_ADMIN_USER=//p' "$MON_DIR/.env")"
  if [[ -z "$gf_pw" ]]; then
    gf_pw="$(sed -n 's/^GF_SECURITY_ADMIN_PASSWORD=//p' "$MON_DIR/.env" 2>/dev/null)"
    [[ -n "$gf_pw" ]] || gf_pw="$(openssl rand -base64 24 | tr -d '/+=' | cut -c1-20)"
  fi
  printf 'GF_SECURITY_ADMIN_USER=%s\nGF_SECURITY_ADMIN_PASSWORD=%s\n' "$gf_user" "$gf_pw" > "$MON_DIR/.env"
  chmod 600 "$MON_DIR/.env"

  # default targets (only ever added, so your own edits survive re-runs)
  export TARGETS_DIR="$MON_DIR/targets"
  macloud-targets list >/dev/null
  if ! jq -e --arg n "$VM_HOSTNAME" 'any(.[]; .labels.node == $n)' "$TARGETS_DIR/vm-node.json" >/dev/null; then
    macloud-targets add vm "$VM_HOSTNAME" 127.0.0.1
  fi
  if [[ -n "$MONITOR_MAC_HOST" && -n "$MONITOR_MAC_NAME" ]] && \
     ! jq -e --arg n "$MONITOR_MAC_NAME" 'any(.[]; .labels.mac == $n)' "$TARGETS_DIR/mac-host.json" >/dev/null; then
    macloud-targets add mac "$MONITOR_MAC_NAME" "$MONITOR_MAC_HOST"
  fi
  local u pname
  for u in $MONITOR_URLS; do
    pname="$(echo "$u" | sed -E 's#^https?://##; s#[/:?].*$##')"
    macloud-targets add url "$pname" "$u" >/dev/null
  done
  # this VM's own tunnel connector (other VMs' connectors are added by macloud new-node)
  if [[ "$INSTALL_CLOUDFLARED" == "true" && "$CLOUDFLARED_MODE" == "docker" && -n "$CLOUDFLARE_TUNNEL_TOKEN" ]]; then
    macloud-targets add tunnel "$VM_HOSTNAME" 127.0.0.1 >/dev/null
  else
    macloud-targets remove tunnel "$VM_HOSTNAME" >/dev/null 2>&1 || true
  fi
  unset TARGETS_DIR

  (cd "$MON_DIR" && docker compose pull -q && docker compose up -d --remove-orphans)
  # pick up rule/config changes in already-running containers
  sleep 3
  curl -fsS -X POST http://127.0.0.1:9090/-/reload >/dev/null 2>&1 || true
  curl -fsS -X POST http://127.0.0.1:9093/-/reload >/dev/null 2>&1 || true
  grafana_sync_admin "$gf_user" "$gf_pw" "${old_user:-admin}"
}

# Grafana reads GF_SECURITY_ADMIN_* only when its database is first created. On an
# existing instance, make the admin account match: reset its password, rename its login.
grafana_sync_admin() {
  local user="$1" pw="$2" old="$3" base="http://127.0.0.1:${GRAFANA_PORT}" i
  for i in $(seq 1 30); do curl -fsS "$base/api/health" >/dev/null 2>&1 && break; sleep 2; done
  if curl -fsS -u "$user:$pw" "$base/api/user" >/dev/null 2>&1; then return 0; fi
  log "Updating Grafana admin login to '$user'"
  (cd "$MON_DIR" && { docker compose exec -T grafana grafana cli admin reset-admin-password "$pw" \
      || docker compose exec -T grafana grafana-cli admin reset-admin-password "$pw"; }) >/dev/null 2>&1 || true
  local cur
  for cur in "$old" admin; do
    if curl -fsS -u "$cur:$pw" "$base/api/users/1" -o /tmp/macloud-gf-admin.json 2>/dev/null; then
      jq --arg u "$user" '{login: $u, name: $u, email: (.email // "admin@localhost"), theme: (.theme // "")}' /tmp/macloud-gf-admin.json \
        | curl -fsS -u "$cur:$pw" -X PUT -H 'Content-Type: application/json' --data @- "$base/api/users/1" >/dev/null 2>&1 || true
      rm -f /tmp/macloud-gf-admin.json
      break
    fi
  done
  curl -fsS -u "$user:$pw" "$base/api/user" >/dev/null 2>&1 \
    || warn "Couldn't set Grafana's admin login to '$user' — log in with the previous one and change it under Profile."
}

# ---- summary ----------------------------------------------------------------
step_summary() {
  local ip; ip="$(hostname -I | awk '{print $1}')"
  date -Is > "$STATE_DIR/provisioned"
  log "Provisioning complete"
  cat <<EOF

  Host:     $VM_HOSTNAME  ($ip)   role: $ROLE
  Docker:   $(docker --version 2>/dev/null || echo 'not installed')
  Compose:  $(docker compose version --short 2>/dev/null || echo '-')
  Coolify:  $([[ "$INSTALL_COOLIFY" == "true" ]] && echo "http://$ip:8000  (login: ./macloud coolify admin)" || echo 'not on this node')
  Grafana:  $([[ "$MONITORING_STACK" == "true" ]] && echo "http://$ip:${GRAFANA_PORT}  (user $GRAFANA_ADMIN_USER; password: ./macloud monitor password)" || echo 'not on this node')
  Tunnel:   $([[ "$INSTALL_CLOUDFLARED" == "true" ]] && { [[ "$CLOUDFLARED_MODE" == "docker" ]] && (curl -fsS "http://127.0.0.1:${CLOUDFLARED_METRICS_PORT}/ready" >/dev/null 2>&1 && echo "connected (docker: $TUNNEL_DIR)" || echo "NOT connected (docker: $TUNNEL_DIR)") || echo "systemd service"; } || echo 'not on this node')
  Metrics:  $([[ "$MONITORING_AGENT" == "true" ]] && echo "node_exporter :9100, cAdvisor :9280" || echo 'agent disabled')
  Swap:     $(swapon --show=SIZE --noheadings | head -1 || echo none)
  Reboot needed: $([[ -f /var/run/reboot-required ]] && echo yes || echo no)

EOF
}

# ---- progress reporting to the Mac (live progress bar in ./macloud create|wait) ----
PROGRESS_FILE="$STATE_DIR/progress"
LOG_FILE="/var/log/macloud-provision.log"
report() {   # one line to the Mac's listener; never blocks provisioning
  [[ -n "${MACLOUD_REPORT:-}" ]] || return 0
  timeout 3 bash -c 'printf "%s\n" "$0" > "/dev/tcp/$1/$2"' "$*" "${MACLOUD_REPORT%:*}" "${MACLOUD_REPORT##*:}" 2>/dev/null || true
}
STEPS=(
  "base|Updating Ubuntu & installing base tools"
  "tuning|Kernel & limits tuning"
  "swap|Swap"
  "ssh|SSH hardening"
  "updates|Automatic security updates"
  "docker|Docker Engine"
  "firewall|Firewall"
  "tailscale|Tailscale"
  "cloudflared|Cloudflare Tunnel"
  "coolify|Coolify"
  "monitoring_agent|Monitoring agents"
  "monitoring_stack|Prometheus, Grafana & Alertmanager"
)
CUR_STEP=""

main() {
  log "Starting macloud provisioning (role: $ROLE)"
  report "IP $(hostname -I | awk '{print $1}')"
  # heartbeat: latest log line every 5 s, so the Mac shows live activity
  ( trap - ERR; set +eE +o pipefail
    while sleep 5; do report "LOG $(tail -n 1 "$LOG_FILE" 2>/dev/null | tr -cd '[:print:]' | cut -c1-160)"; done ) &
  HB_PID=$!
  trap 'kill "${HB_PID:-}" 2>/dev/null || true' EXIT
  # shellcheck disable=SC2154  # rc is assigned inside the trap string
  trap 'rc=$?; warn "Failed at line $LINENO: $BASH_COMMAND"; echo "FAIL ${CUR_STEP}: $BASH_COMMAND (exit $rc)" > "$PROGRESS_FILE"; report "FAIL ${CUR_STEP}: $BASH_COMMAND (exit $rc)"' ERR

  local total=${#STEPS[@]} i=0 entry fn
  for entry in "${STEPS[@]}"; do
    i=$((i + 1)); fn="${entry%%|*}"; CUR_STEP="${entry#*|}"
    echo "$i $total $CUR_STEP" > "$PROGRESS_FILE"
    report "STAGE $i $total $CUR_STEP"
    log "[$i/$total] $CUR_STEP"
    "step_$fn"
  done
  step_summary
  echo "DONE" > "$PROGRESS_FILE"
  report "DONE"
}
main "$@"
