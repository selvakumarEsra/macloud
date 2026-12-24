# macloud — Mac Studio private cloud

Turns Apple Silicon Macs into a private cloud of **Ubuntu Server VMs in UTM** (Apple
Virtualization, near-native speed): static IPs, Docker, tuning, firewall, monitoring, and
**Coolify** to deploy apps, with **Cloudflare Tunnel** for public access: every VM gets its
own domain and its own tunnel. Use the **macloud app** (a Mac app: setup wizard, dashboard,
Create VM) or the `macloud` command line — they do the same thing.

```
            Internet
               │  https://app.yourdomain.com
        Cloudflare edge ──(outbound tunnel, no open ports)──┐
                                                            │
 ┌────────────── Mac Studio #1 (macOS — you run ./macloud here) ─────────────┐
 │  macloud-control  .10   Coolify · Grafana/Prometheus · cloudflared  ◄──────┘
 │  cloud-node-01    .20   your apps, ClickHouse          ◄─ Coolify deploys ─┐
 │  cloud-node-02    .21   your apps                      ◄───────────────────┤
 └───────────────────────────────────────────────────────────────────────────┘│
 ┌────────────── Mac Studio #2 ──────────────┐                                │
 │  cloud-node-03    .22   your apps         ◄────────────────────────────────┘
 └───────────────────────────────────────────┘     (CONTROL_HOST=192.168.0.10)
```

## Files

| File | Runs on | What it does |
|---|---|---|
| `macloud` | the Mac | CLI: prepare the Mac, create/start/stop the VM, SSH, autostart, reprovision |
| `guest/provision.sh` | inside the VM | Installs and configures everything in Ubuntu (idempotent) |
| `guest/macloud-targets` | controller VM | Adds/removes what Prometheus monitors |
| `guest/monitoring/` | controller VM | Alert rules, Grafana datasources and 7 dashboards (+ `build_dashboards.py` that generates them) |
| `ci/coolify-deploy.sh` | any CI / your Mac | Trigger a Coolify deploy and wait for the result |
| `ci/github/*.yml` | GitHub Actions | Ready-to-copy pipelines (arm64 image build → GHCR → Coolify, or test → Coolify build) |
| `config.env.example` | — | Settings shared by all VMs (`config.env`); per-VM settings live in `nodes/<vm>.env` |
| `app/` | the Mac | The macloud app (Rust + Tauri): setup wizard, dashboard, Create VM. Runs the CLI above |

## The macloud app

**Build it once** on the Mac (needs Xcode Command Line Tools, Rust and Node; the script
checks and tells you what's missing):

```bash
cd mac-private-cloud/app
./build-mac.sh            # → /Applications/macloud.app (and a .dmg in src-tauri/target/release/bundle/dmg)
```

**First launch** walks through setup:

1. **Welcome**: start a new private cloud, or keep using an existing macloud folder (it finds
   e.g. `~/dev/mac-private-cloud` and its VMs).
2. **This Mac**: checks Homebrew, UTM, qemu and jq. Missing tools are installed during setup.
3. **Domain & Cloudflare**: your Cloudflare API token and the domain for **macloud-control**.
   *Verify with Cloudflare* checks the token's permissions, that the domain is on the account,
   and whether it already points somewhere.
4. **Logins**: the Coolify + Grafana admin email and password (skipped if macloud-control exists).
5. **Install**: creates macloud-control with Coolify, Prometheus/Grafana and its tunnel, creates
   a Coolify API token for macloud, and starts the Mac's metrics agent, with live progress.

Then the **dashboard** shows this Mac (CPU, memory, disk, what's given to VMs), macloud-control
(domain, Coolify, Grafana, live usage) and your VMs. **+ Create VM** asks for a name, a domain
(verified with Cloudflare), the Cloudflare account (the control VM's, or another token) and the
size; it creates the VM with Docker, its tunnel and monitoring, and adds it to Coolify as a
server, with the progress shown live. Each VM's menu: start/stop/restart, SSH in Terminal,
change domain, tunnel hostnames, re-run provisioning, logs, diagnose, delete.

**Click a VM card** (or **Details** on macloud-control) to open its page: CPU, memory, disk and
network charts (15 min to 24 h, history from Prometheus on macloud-control, then live every 5 s),
system info, and tabs for **Containers** (state, CPU, memory, network per container, with
Logs / Start / Stop / Restart), **Services** (systemd units, failed ones first), **Ports**
(what's listening) and **Logs** (system journal, provisioning, any container or service, with
Follow). The cards on the dashboard show small CPU / RAM / Disk bars measured inside each VM.

The app installs its copy of the CLI to `~/.macloud/cli/macloud` and keeps settings in
`~/Library/Application Support/macloud` (or the folder you chose). In Terminal:
`MACLOUD_HOME="<that folder>" ~/.macloud/cli/macloud list`.

## Website

`site/` is a one-page introduction to macloud for non-technical readers (plain HTML, CSS and
JavaScript, no build step). `.github/workflows/pages.yml` publishes it to GitHub Pages on every
push to `main` that changes `site/` (a copy lives in `ci/github/pages.yml`:
`mkdir -p .github/workflows && cp ci/github/pages.yml .github/workflows/`). Turn it on once:
repository **Settings → Pages → Source: GitHub Actions**. Preview locally: `cd site && python3 -m http.server`, then open
http://localhost:8000.

## Quick start (command line)

```bash
cd mac-private-cloud
./macloud host-setup                  # UTM + qemu via Homebrew, no sleep, auto-restart
cp config.env.example config.env
nano config.env                       # COOLIFY_ADMIN_EMAIL + _PASSWORD, CLOUDFLARE_API_TOKEN
echo mycloud.com | ./macloud set-config --node macloud-control TUNNEL_DOMAIN
./macloud setup                       # macloud-control: Coolify, Grafana, its tunnel, Coolify API
./macloud new-node cloud-node-01 --domain app1.com --cpus 8 --memory 32 --disk 500
```

That's it. `setup` creates **macloud-control** (Coolify, Grafana, its own Cloudflare Tunnel on
its own domain) and connects macloud to Coolify's API. Every `new-node` gets the next static IP
and its own domain + tunnel, starts with the Mac, and is added to monitoring and Coolify.

Logins (your `COOLIFY_ADMIN_*` / `GRAFANA_ADMIN_*`; derived from the VM name if unset):

| | URL | Login |
|---|---|---|
| Coolify | `http://192.168.0.10:8000` | your `COOLIFY_ADMIN_EMAIL` / `./macloud coolify admin` |
| Grafana | `http://192.168.0.10:3300` | `./macloud monitor password` |

`new-node` shows live progress while each VM sets itself up:

```
  ✓ VM is up at 192.168.1.50 (00:41)
  ✓ [1/12] Updating Ubuntu & installing base tools (03:12)
  ✓ [2/12] Kernel & limits tuning (00:02)
⠼ ████████░░░░░░░░░░░░ 6/12 Docker Engine · 00:48 · total 05:10  │ Setting up docker-ce …
```
The VM reports its IP and each stage to the Mac (port `REPORT_PORT`, default 47123). If the
macOS firewall blocks that, macloud finds the VM on the network and follows along over SSH.
Ctrl-C only stops watching — the VM keeps going; reattach any time with `./macloud wait <name>`.

When it finishes it prints the VM's IP and the Coolify URL
(`http://<vm-ip>:8000`). With `COOLIFY_ADMIN_EMAIL` set, the admin account already exists
(`./macloud coolify admin`). Without it, **open Coolify right away**: the first visitor becomes admin.

Then do the manual steps `host-setup` printed (automatic login, Ethernet, UPS).

### What gets installed in the VM
- Ubuntu Server 26.04 LTS (arm64) by default (`UBUNTU_VERSION`), fully updated, hostname reachable as `<hostname>.local`
- Docker Engine + Compose + Buildx (official Docker repo), log rotation
- Tuning for Docker/ClickHouse: `vm.max_map_count`, file limits, THP=madvise, swap
- SSH: keys only, root by key only (needed by Coolify), fail2ban
- UFW firewall: SSH/80/443/8000 from your LAN only
- Unattended **security** updates (no auto-reboot; Docker updates held back)
- Tools: git, jq, yq, htop, btop, tmux, ncdu, mtr, dnsutils, …
- Optional: Coolify (controller), Tailscale, cloudflared service

## Daily commands

```bash
./macloud list                         # every node: role, state, IP
./macloud new-node cloud-node-02       # add a node
./macloud ssh cloud-node-01            # shell (./macloud ssh cloud-node-01 docker ps)
./macloud status cloud-node-01         # IP, MAC, URLs
./macloud wait cloud-node-01           # watch setup progress (reattach after Ctrl-C)
./macloud doctor cloud-node-01         # why isn't it reachable?
./macloud stop | start | restart cloud-node-01
./macloud stop cloud-node-01 --force   # power off without waiting for the guest (unsaved data in the VM is lost)
./macloud resize cloud-node-01 --cpus 12 --memory 64 --disk 750   # any of the three; shuts down, resizes, starts again (disk only grows)
./macloud logs cloud-node-01           # provisioning log
./macloud vm-stats cloud-node-01       # live usage, containers, services, ports (JSON)
./macloud vm-logs cloud-node-01 container:web 200   # also system | provision | service:<unit>
./macloud container cloud-node-01 web restart        # start | stop | restart a container
./macloud reprovision cloud-node-01    # after editing config.env / nodes/*.env / provision.sh
./macloud destroy cloud-node-02        # delete one node (type its name to confirm)
./macloud destroy --all                # delete all worker nodes (control VM kept)
./macloud destroy --all --include-control   # everything
```
`destroy` also removes the node from Coolify and monitoring. Its `nodes/<name>.env` is kept,
so `./macloud new-node <name>` brings it back with the same IP and settings.

## Nodes and static IPs

| VM | IP | |
|---|---|---|
| `macloud-control` | 192.168.0.10 | created automatically |
| `cloud-node-01` | 192.168.0.20 | |
| `cloud-node-02` | 192.168.0.21 | |

The number at the end of a node's name picks its slot (`<network>.20 + n − 1`), so it's the
same on every Mac. An IP that's recorded for another VM or answers on your network is skipped.
`./macloud ips` lists them. Change the start with `STATIC_IP_BASE` (keep it outside your router's
DHCP range), or pin one in a node file with `STATIC_IP_CIDR="192.168.0.50/24"`.

Each node has a tiny `nodes/<name>.env`; everything else comes from `config.env`:
```bash
# cloud-node-02 — only what differs from ../config.env (everything else is inherited)
VM_NAME="cloud-node-02"
ROLE="worker"
```
Add a line to change one node only, e.g. `VM_MEMORY_MB=65536` for a ClickHouse node, then
create it (or `reprovision` for settings that don't need a new VM). Hostname, IP, MAC, role
and the tunnel connector are never inherited.

### Another Mac Studio

1. Copy this folder (with `config.env`) and `~/.macloud/ssh/` (the key macloud uses for all
   VMs) to the new Mac.
2. In its `config.env`: `CONTROL_HOST="192.168.0.10"` (the control VM on the first Mac).
3. `./macloud host-setup`, `./macloud monitor host-agent enable`, then
   `./macloud new-node cloud-node-03`. It joins the same Coolify and Grafana.
4. Register that Mac's metrics on the first Mac: `./macloud monitor add mac mac-studio-02 <its-ip>`.

Keep every node **arm64** (all Mac Studios are) so images run everywhere.

## Public access: every VM has its own domain and Cloudflare Tunnel

Each VM runs its own `cloudflared` connector (Docker Compose, `/opt/macloud-tunnel`) with its
**own tunnel** and its **own domain** (`TUNNEL_DOMAIN` in `nodes/<vm>.env`). No ports are
opened on your network:

| VM | Domain | Routed to |
|---|---|---|
| macloud-control | `mycloud.com` + `*.mycloud.com` | its Coolify proxy (:80) |
| cloud-node-01 | `app1.com` + `*.app1.com` | that VM's Coolify proxy (:80) |
| cloud-node-02 | `apps.example.org` (a name inside a zone) | that VM's Coolify proxy (:80) |

Because the whole `*.app1.com` goes to cloud-node-01, **any app Coolify deploys there under
`app1.com` is online immediately**: `shop.app1.com`, `api.app1.com` and so on, with no extra
step. macloud also sets the server's *Wildcard Domain* in Coolify, so new apps get
`https://<app>.app1.com` URLs by default.

**Setup (once):**
1. Add each domain to your Cloudflare account (free plan is fine).
2. Create an API token (My Profile → API Tokens → Custom token) with
   *Account › Cloudflare One Connector: cloudflared › Edit* (older name: Cloudflare Tunnel) and *Zone › DNS › Edit* for those zones.
3. Give it to macloud: the app asks during setup (stored in `nodes/macloud-control.env`), or put
   `CLOUDFLARE_API_TOKEN="…"` in `config.env`. A VM uses, in order: the token in its own
   `nodes/<vm>.env`, the one in `config.env`, the control VM's. A domain in **another Cloudflare
   account** just needs that account's token in the VM's node file (the app's *Another account*;
   CLI: `MACLOUD_CF_TOKEN=… ./macloud new-node …`).
4. **Account ID** is optional: macloud reads it from your domain's zone (a token with only
   Tunnel + DNS permissions can't list accounts). To set it anyway, use the app's *Cloudflare
   Account ID* field or `CLOUDFLARE_ACCOUNT_ID` (Cloudflare dashboard → your domain →
   Overview → API → Account ID).

**Give a VM its domain:**
```bash
./macloud new-node cloud-node-01 --domain app1.com    # new VM
./macloud domain cloud-node-01 app3.com              # change it later (VM keeps running)
./macloud domain cloud-node-01                       # show it
```
This writes `TUNNEL_DOMAIN="app1.com"` into `nodes/cloud-node-01.env` (macloud 1.x's
`VM_DOMAIN` still works). One domain belongs to one VM; macloud refuses to give the same domain
to two VMs. A whole domain (a Cloudflare zone, like `app1.com`) gets the domain and `*.app1.com`;
a name inside a zone (`apps.example.org`) gets just that name, because Cloudflare's free
certificates only cover one level of wildcard. A VM without a domain has no public address
until you give it one. Check a domain first: `./macloud cf-check app1.com`.

**Existing DNS records are safe.** If the domain already points somewhere (e.g. a current website),
macloud routes what it can (usually `*.app2.com`) and reports what it left alone. Use `--force` to
take it over: `./macloud domain cloud-node-02 app2.com --force`. Only address records (A, AAAA,
CNAME) are replaced; mail (MX) and TXT records stay.

**Extra hostnames** (another domain, a different port, or SSH):
```bash
./macloud expose cloud-node-01 shop.otherdomain.com                     # DNS + route
./macloud expose cloud-node-01 api.app1.com http://localhost:3000       # bypass the proxy
./macloud tunnel cloud-node-01                                           # all hostnames + status
./macloud unexpose cloud-node-01 shop.otherdomain.com
```
`destroy` deletes the VM's tunnel and only the DNS records that point at it.

Notes:
- In Coolify, turn off an app's HTTP→HTTPS redirect: the tunnel already serves HTTPS.
- `TUNNEL_SSH=true` adds `ssh.<domain>`. Put it behind **Cloudflare Access** first.
- Protect admin UIs (Coolify, Grafana) with Cloudflare Access before exposing them.
- Every connector is monitored (Grafana → *5 · Public access*; alerts `CloudflareTunnelDown`,
  `CloudflareTunnelDegraded`).
- No API token? Create a tunnel per VM in the dashboard and set `CLOUDFLARE_TUNNEL_TOKEN` in that
  VM's `nodes/<vm>.env`. Never share one token between VMs: Cloudflare would split traffic
  between them at random.

Manage a VM's connector (`./macloud ssh <vm>`):
```bash
cd /opt/macloud-tunnel && sudo docker compose ps        # status
sudo docker compose logs -f                              # logs
sudo docker compose pull && sudo docker compose up -d    # update
```
Monitoring scrapes the connector automatically: the overview dashboard shows its edge
connections and request rate, and alerts fire if it goes down (`CloudflareTunnelDown`) or drops
below 2 of its usual 4 connections (`CloudflareTunnelDegraded`).
Prefer apt + systemd instead? Set `CLOUDFLARED_MODE="service"`.

**Never publish ClickHouse/Postgres ports to the internet.** Note that Docker-published
ports bypass UFW, so keep databases unpublished (apps reach them over the Docker network),
or bind them to `127.0.0.1`.

## CI/CD with Coolify

Coolify runs on **macloud-control**, created by `./macloud setup` (or the app's setup). Set `COOLIFY_ADMIN_EMAIL`
in `config.env` first so the admin account is created at install time (nobody can claim the
dashboard before you do).

### One-time setup
```bash
./macloud coolify admin      # URL + generated admin password
./macloud coolify login --auto   # done by setup/the app; or: ./macloud coolify login (paste a token)
./macloud coolify status     # servers + apps
```
In Coolify: **Sources → + Add → GitHub App** (connects your org/repos; gives push webhooks
and PR previews), and **Registries → Log in → GHCR** on every server if you deploy images.

### Pick a pipeline per app

| | A. CI builds the image (recommended) | B. Coolify builds from Git |
|---|---|---|
| Template | `ci/github/build-and-deploy.yml` | `ci/github/test-then-coolify-build.yml` |
| Where builds run | GitHub's **arm64** runners (`ubuntu-24.04-arm`, native, cached) | Your Mac Studio VMs |
| Coolify app type | Docker Image `ghcr.io/<org>/<repo>:latest` | Private repo via GitHub App (Nixpacks / Dockerfile / Compose) |
| Deploys | after tests pass; optionally pinned to the commit (`sha-…`) | after tests pass (turn *Auto Deploy* off) |
| PR previews | yes (`pr-<n>` image → preview URL) | yes, via the GitHub App |
| Rollback | redeploy an older `sha-…` tag | Coolify → Deployments → redeploy |

For the simplest flow (no CI at all) just leave *Auto Deploy* on in a GitHub-App app:
every push to the branch deploys.

### Wire a repo (pipeline A)
1. Copy `ci/github/build-and-deploy.yml` → `.github/workflows/deploy.yml` and
   `ci/coolify-deploy.sh` → `ci/coolify-deploy.sh` in the app repo. Fill in the test step.
2. Push once so the image exists, then in Coolify: **+ New → Docker Image** →
   `ghcr.io/<org>/<repo>:latest`, set the domain, deploy.
3. Coolify app → **Webhooks** → copy *Deploy Webhook*. Create an API token with `deploy`
   (+ `write` if you'll pin tags).
4. Repo → Settings → Secrets: `COOLIFY_WEBHOOK`, `COOLIFY_TOKEN`
   (+ `CF_ACCESS_CLIENT_ID`/`CF_ACCESS_CLIENT_SECRET`, see below).
   Optional repo variable `PIN_IMAGE_TAG=true` for exact-commit deploys.
5. Optional: protect the `production` environment (Settings → Environments) to require approval.

`ci/coolify-deploy.sh` works from any CI (GitLab, Gitea/Forgejo, Jenkins) with the same env vars,
waits for the deployment and fails the job (printing the build log tail) if it fails.

From your Mac:
```bash
./macloud coolify apps
./macloud coolify deploy <app-uuid>                    # redeploy
./macloud coolify deploy <app-uuid> --image-tag sha-…  # roll back / pin a version
./macloud coolify deploy --tag api                     # everything tagged "api"
```

### Let CI reach Coolify through the Cloudflare Tunnel (safely)
GitHub's runners are on the internet, so Coolify needs a public hostname:

1. Coolify → **Settings → General → Instance's Domain** = `https://coolify.example.com`
   (Coolify's proxy then serves the dashboard on that host).
2. Tunnel → public hostname `coolify.example.com` → `http://localhost:80`
   (or rely on your `*.example.com` wildcard route).
3. Cloudflare **Zero Trust → Access → Applications**, three self-hosted apps:
   | Application | Policy |
   |---|---|
   | `coolify.example.com` | **Allow** — your team's emails (login page for humans) |
   | `coolify.example.com/api` | **Service Auth** — a service token for CI (`CF_ACCESS_CLIENT_ID/SECRET`) |
   | `coolify.example.com/webhooks` | **Bypass** — GitHub push webhooks (Coolify checks the webhook secret) |
4. Put the service token in the repo secrets, and in `config.env`
   (`COOLIFY_URL=https://coolify.example.com`, `CF_ACCESS_*`) if you want macloud to use it too.

No-public-Coolify alternative: run a **self-hosted GitHub Actions runner** on a worker VM
(it reaches Coolify on the LAN and builds natively on the Mac). Use it only for private repos.

## ClickHouse on Coolify

- Coolify → Project → **+ New → Database/Service → ClickHouse** (or a Docker Compose
  resource using `clickhouse/clickhouse-server`, which has arm64 images).
- Give the VM enough RAM (≥16 GB; 32 GB+ for real workloads).
- Turn on scheduled **S3 backups** in Coolify (Cloudflare R2 works) from day one.
- Data with persistent volumes stays on one node. If you need replicas across Macs,
  run ClickHouse Keeper + replicated tables; that's a separate project.

## Monitoring

Three layers, all feeding one Prometheus + Grafana on the controller VM:

```
 Mac Studio (macOS)                          Controller VM
 ├─ node_exporter :9100  ◄──────────────┐    ├─ Prometheus (127.0.0.1:9090, 30d)
 │   └─ UTM collector (every 30s):      │    ├─ Alertmanager → Slack / Telegram
 │      VM state, VM process CPU/RAM,   ├────┤─ Grafana :3300  (dashboards)
 │      VM disk size, memory pressure   │    └─ blackbox: public URL uptime + TLS
 └─ UTM ─ Ubuntu VM                     │
           ├─ node_exporter :9100  ◄────┤   (OS: CPU, RAM, disk, IO, network,
           └─ cAdvisor      :9280  ◄────┘    pending updates, reboot needed;
                                              per-container CPU/RAM/net/disk)
```

**Set up (per Mac):**
```bash
./macloud monitor host-agent enable     # Mac metrics + UTM collector (LaunchAgents)
```
The VM agents and (on the controller) the stack are installed by `create` /
`reprovision` automatically (`MONITORING_AGENT`, `MONITORING_STACK` in config.env).
The controller's own VM and Mac are registered automatically.

**Use it:**
```bash
./macloud monitor open          # Grafana in your browser
./macloud monitor password      # Grafana login
./macloud monitor status        # every target UP/DOWN + firing alerts, in the terminal
./macloud monitor tunnel        # Prometheus (localhost:9090) + Alertmanager (localhost:9093)
```

Nodes are added and removed automatically by `new-node` / `destroy`. By hand you can add
other machines and public URLs to watch:
```bash
./macloud monitor add mac mac-studio-02 192.168.0.6     # another Mac's host agent
./macloud monitor add url app https://app.example.com   # uptime + TLS check
./macloud monitor list
./macloud monitor remove url app
```

**Dashboards** (Grafana → *macloud* folder). Every dashboard has the same navigation bar at the
top, keeps your time range when you switch, and tables link each row to its detail page:

| Dashboard | What it shows |
|---|---|
| **1 · Overview** (home) | Health tiles (VMs/Macs up, containers, alerts, tunnel, URLs) · VM fleet table · Mac table · public URLs · firing alerts |
| **2 · Virtual machines** | Pick a VM: status, uptime, OS/kernel · CPU by mode, load, PSI pressure · memory, swap · filesystems, disk IO/IOPS/busy · network, errors, TCP · top containers · systemd failures, NTP, apt updates |
| **3 · Containers** | Filter by VM / container: sortable table (CPU, memory, % of limit, network, uptime) · CPU, memory, network, disk over time · throttling, OOM kills, restarts |
| **4 · Mac hosts & UTM** | Pick a Mac: CPU, memory pressure, swap, disk · UTM VM state timeline + exact state · what each VM costs the Mac (CPU, RAM, disk) · memory breakdown, disk, network |
| **5 · Public access** | Cloudflare Tunnel connectors, requests, errors, status codes · per-URL uptime %, response time by phase, TLS days left |
| **6 · Alerts** | Firing and pending alerts, alert timeline, alerts by severity, links to rules and silences |
| **7 · Monitoring health** | Every scrape target, Prometheus series/storage, rule failures, notification delivery, UTM collector freshness |
| *Node Exporter Full* | Every node_exporter metric for one VM (linked from dashboard 2 as "Deep dive") |

Dashboards are generated from `guest/monitoring/grafana/build_dashboards.py`: edit that file,
run `python3 build_dashboards.py`, then `./macloud reprovision macloud-control`. (Edits made in the Grafana UI
work too but are replaced on the next reprovision; use *Save as* to keep a personal copy.)

**Alerts included** (`guest/monitoring/rules/macloud-alerts.yml`): target down, UTM VM stopped,
UTM not running, collector stale, public URL down, TLS expiring, CPU/memory/swap high,
disk low / critical / filling within 24h, reboot required, container near memory limit,
Mac memory pressure, Mac disk low, Mac rebooted. Edit the file and run `./macloud reprovision macloud-control`.
Notifications go to Slack and/or Telegram if `ALERT_*` is set; otherwise view them in Grafana.

**Notes**
- Docker-published ports bypass UFW; that's why all monitoring services use host networking
  (UFW applies) and Prometheus/Alertmanager listen on localhost only.
- For Apple Virtualization VMs, macOS doesn't expose which process belongs to which VM.
  With one VM running per Mac, the collector matches them automatically; with several,
  per-process metrics are labelled `vm="unknown"` (VM state and disk metrics stay per VM).
- To reach Grafana from outside the office, add it as a Cloudflare Tunnel hostname
  (`grafana.example.com → http://localhost:3300`) **behind Cloudflare Access**.
- ClickHouse: its built-in dashboard is at `http://<clickhouse>:8123/dashboard`. To pull its
  metrics into Grafana, enable ClickHouse's Prometheus endpoint (port 9363) and add it as a
  scrape job in `/opt/macloud-monitoring/prometheus/prometheus.yml`.

## Manual VM creation (fallback)

If `create` stops at "UTM refused to create the VM" (UTM's scripting names differ
between versions), the disk and seed ISO are already built in
`~/.macloud/vms/<name>/`. In UTM:

1. **+ → Virtualize → Linux**, check **Use Apple Virtualization**,
   choose "Import existing disk"/boot from **disk.raw**.
2. Set CPU and RAM. **Network: Bridged → en0** (or Shared).
3. Add a **removable drive** with **seed.iso**. Save, name it exactly `VM_NAME`.
4. Run `./macloud start <name>`, then `./macloud wait <name>` to see it come up.

## Troubleshooting

| Problem | Fix |
|---|---|
| No IP / not reachable | `./macloud doctor`. Static IP clashing with another device? `./macloud ips`, then set `STATIC_IP_BASE` outside your router's DHCP range. |
| `ssh` asks for password / denied | Use `./macloud ssh <name>` (it uses `~/.macloud/ssh/id_ed25519`). |
| VM didn't start after reboot | Automatic login must be on; run `./macloud autostart <name> enable`; check `~/.macloud/logs/`. |
| Provisioning failed | `./macloud logs <name>`, fix, `./macloud reprovision <name>` (safe to re-run). |
| Want to see the console | Open UTM and double-click the VM. |
| Remove secrets from the seed ISO | UTM → Edit VM → remove the removable drive; delete `~/.macloud/vms/<name>/seed.iso`. |

## Mac host checklist (production)
- [ ] Ethernet, static/DHCP-reserved IP for the VM
- [ ] Automatic login on (FileVault off), or accept manual login after reboot
- [ ] `pmset`: no sleep, autorestart on (done by `host-setup`)
- [ ] macOS auto-updates off; update on your own schedule and restart the VM afterwards
- [ ] UPS
- [ ] Off-site backups (Coolify S3 backups + snapshots of `~/Library/Containers/com.utmapp.UTM`)
