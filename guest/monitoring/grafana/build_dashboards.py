#!/usr/bin/env python3
"""
macloud Grafana dashboards, as code.

    python3 build_dashboards.py          # writes ./dashboards/*.json

Edit this file (not the JSON) and re-run, then `./macloud reprovision`.
Every dashboard shares the same top navigation (all dashboards tagged "macloud"),
tables link rows to their detail dashboard, and the time range is kept when you click.
"""
import json
import os

DS = {"type": "prometheus", "uid": "prometheus"}
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "dashboards")

# ---- shared look -------------------------------------------------------------------------
GREEN, YELLOW, ORANGE, RED, BLUE, GREY = "green", "#EAB839", "orange", "red", "blue", "text"
T_PCT = {"mode": "absolute", "steps": [{"color": GREEN, "value": None}, {"color": YELLOW, "value": 70}, {"color": RED, "value": 90}]}
T_UP = {"mode": "absolute", "steps": [{"color": RED, "value": None}, {"color": GREEN, "value": 1}]}
T_BAD = {"mode": "absolute", "steps": [{"color": GREEN, "value": None}, {"color": RED, "value": 1}]}
T_WARN = {"mode": "absolute", "steps": [{"color": GREEN, "value": None}, {"color": ORANGE, "value": 1}]}
T_FREE = {"mode": "absolute", "steps": [{"color": RED, "value": None}, {"color": ORANGE, "value": 10}, {"color": GREEN, "value": 25}]}
T_CERT = {"mode": "absolute", "steps": [{"color": RED, "value": None}, {"color": ORANGE, "value": 7}, {"color": GREEN, "value": 21}]}
T_LOAD = {"mode": "absolute", "steps": [{"color": GREEN, "value": None}, {"color": YELLOW, "value": 0.8}, {"color": RED, "value": 1.5}]}
T_AGE = {"mode": "absolute", "steps": [{"color": GREEN, "value": None}, {"color": ORANGE, "value": 120}, {"color": RED, "value": 300}]}
T_TUNNEL = {"mode": "absolute", "steps": [{"color": RED, "value": None}, {"color": ORANGE, "value": 1}, {"color": GREEN, "value": 2}]}
T_NEUTRAL = {"mode": "absolute", "steps": [{"color": BLUE, "value": None}]}

M_UP = [{"type": "value", "options": {"1": {"text": "UP", "color": GREEN, "index": 0}, "0": {"text": "DOWN", "color": RED, "index": 1}}}]
M_RUN = [{"type": "value", "options": {"1": {"text": "Running", "color": GREEN, "index": 0}, "0": {"text": "Stopped", "color": RED, "index": 1}}}]
M_YESNO_BAD = [{"type": "value", "options": {"1": {"text": "Yes", "color": ORANGE, "index": 0}, "0": {"text": "No", "color": GREEN, "index": 1}}}]
M_YESNO = [{"type": "value", "options": {"1": {"text": "Yes", "color": GREEN, "index": 0}, "0": {"text": "No", "color": GREY, "index": 1}}}]

VM_IF = 'device!~"lo|veth.*|docker.*|br-.*|cni.*|flannel.*|tailscale.*"'
MAC_IF = 'device!~"lo.*|utun.*|awdl.*|llw.*|anpi.*|ap.*|gif.*|stf.*|bridge.*|vmenet.*"'
ROOTFS = 'fstype=~"ext4|xfs|btrfs"'

def link_to(uid, var=None, value="${__value.raw}", title=None):
    url = f"/d/{uid}?${{__url_time_range}}"
    if var:
        url = f"/d/{uid}?var-{var}={value}&${{__url_time_range}}"
    return {"title": title or "Open details", "url": url}

def tgt(expr, legend="", ref="A", instant=False, fmt=None):
    t = {"refId": ref, "expr": expr, "datasource": DS, "legendFormat": legend}
    if instant:
        t["instant"] = True; t["range"] = False
    if fmt:
        t["format"] = fmt
    return t


class Dash:
    def __init__(self, uid, title, description, variables=(), extra_links=()):
        self.uid, self.title, self.description = uid, title, description
        self.panels, self.vars = [], list(variables)
        self.x = self.y = self.rowh = 0
        self.pid = 0
        self.cur_row = None
        self.links = [{"title": "macloud", "type": "dashboards", "tags": ["macloud"], "asDropdown": False,
                       "includeVars": False, "keepTime": True, "targetBlank": False, "icon": "external link"}]
        self.links += list(extra_links)

    def _id(self):
        self.pid += 1
        return self.pid

    def _newline(self):
        if self.x:
            self.y += self.rowh
        self.x, self.rowh = 0, 0

    def row(self, title, collapsed=False):
        self._newline()
        r = {"type": "row", "title": title, "id": self._id(), "collapsed": collapsed, "panels": [],
             "gridPos": {"h": 1, "w": 24, "x": 0, "y": self.y}}
        self.panels.append(r)
        self.cur_row = r if collapsed else None
        self.y += 1

    def add(self, p, w, h):
        if self.x + w > 24:
            self._newline()
        p["id"] = self._id()
        p["gridPos"] = {"h": h, "w": w, "x": self.x, "y": self.y}
        (self.cur_row["panels"] if self.cur_row else self.panels).append(p)
        self.x += w
        self.rowh = max(self.rowh, h)
        if self.x >= 24:
            self._newline()
        return p

    def json(self):
        return {"uid": self.uid, "title": self.title, "description": self.description, "tags": ["macloud"],
                "timezone": "browser", "editable": True, "graphTooltip": 1, "schemaVersion": 39, "version": 1,
                "refresh": "30s", "time": {"from": "now-6h", "to": "now"},
                "timepicker": {"refresh_intervals": ["10s", "30s", "1m", "5m", "15m"]},
                "links": self.links, "templating": {"list": self.vars}, "annotations": {"list": [
                    {"builtIn": 1, "datasource": {"type": "grafana", "uid": "-- Grafana --"}, "enable": True,
                     "hide": True, "iconColor": "rgba(0, 211, 255, 1)", "name": "Annotations & Alerts", "type": "dashboard"}]},
                "panels": self.panels}


# ---- panel builders -----------------------------------------------------------------------
def stat(title, expr, unit="short", th=T_NEUTRAL, mappings=None, desc="", links=None, color="background",
         graph="none", no_value=None, decimals=None, legend="", text_mode="value", calcs="lastNotNull", instant=True):
    d = {"unit": unit, "thresholds": th, "mappings": mappings or [], "color": {"mode": "thresholds"}}
    if no_value is not None:
        d["noValue"] = no_value
    if decimals is not None:
        d["decimals"] = decimals
    return {"type": "stat", "title": title, "description": desc, "datasource": DS,
            "targets": [tgt(expr, legend, instant=instant and graph == "none")],
            "links": links or [],
            "options": {"reduceOptions": {"calcs": [calcs], "fields": "", "values": False}, "colorMode": color,
                        "graphMode": graph, "textMode": text_mode, "justifyMode": "center", "orientation": "auto",
                        "wideLayout": True, "showPercentChange": False},
            "fieldConfig": {"defaults": d, "overrides": []}}

def ts(title, targets, unit="short", desc="", stack=False, fill=12, minv=None, maxv=None, links=None,
       legend="table", placement="bottom", calcs=("mean", "max", "lastNotNull"), overrides=None, decimals=None,
       th=None, draw="line"):
    custom = {"drawStyle": draw, "lineWidth": 1, "fillOpacity": fill, "gradientMode": "opacity", "showPoints": "never",
              "spanNulls": True, "axisSoftMin": 0, "lineInterpolation": "smooth",
              "stacking": {"mode": "normal" if stack else "none", "group": "A"}}
    d = {"unit": unit, "custom": custom, "links": links or [], "color": {"mode": "palette-classic"}}
    if minv is not None: d["min"] = minv
    if maxv is not None: d["max"] = maxv
    if decimals is not None: d["decimals"] = decimals
    if th:
        d["thresholds"] = th
        custom["thresholdsStyle"] = {"mode": "dashed"}
    return {"type": "timeseries", "title": title, "description": desc, "datasource": DS,
            "targets": [tgt(e, l, chr(65 + i)) for i, (e, l) in enumerate(targets)],
            "options": {"legend": {"displayMode": legend, "placement": placement, "calcs": list(calcs) if legend == "table" else [],
                                   "sortBy": "Max", "sortDesc": True},
                        "tooltip": {"mode": "multi", "sort": "desc"}},
            "fieldConfig": {"defaults": d, "overrides": overrides or []}}

def bargauge(title, targets, unit="percent", th=T_PCT, minv=0, maxv=100, desc="", links=None):
    return {"type": "bargauge", "title": title, "description": desc, "datasource": DS,
            "targets": [tgt(e, l, chr(65 + i), instant=True) for i, (e, l) in enumerate(targets)],
            "options": {"orientation": "horizontal", "displayMode": "gradient", "showUnfilled": True,
                        "valueMode": "color", "namePlacement": "left", "sizing": "auto",
                        "reduceOptions": {"calcs": ["lastNotNull"], "fields": "", "values": False}},
            "fieldConfig": {"defaults": {"unit": unit, "min": minv, "max": maxv, "thresholds": th,
                                         "color": {"mode": "thresholds"}, "links": links or []}, "overrides": []}}

def timeline(title, targets, mappings, th, desc="", links=None):
    return {"type": "state-timeline", "title": title, "description": desc, "datasource": DS,
            "targets": [tgt(e, l, chr(65 + i)) for i, (e, l) in enumerate(targets)],
            "options": {"showValue": "never", "mergeValues": True, "alignValue": "left", "rowHeight": 0.8,
                        "legend": {"displayMode": "list", "placement": "bottom"}, "tooltip": {"mode": "single"}},
            "fieldConfig": {"defaults": {"mappings": mappings, "thresholds": th, "color": {"mode": "thresholds"},
                                         "custom": {"fillOpacity": 75, "lineWidth": 0}, "links": links or []}, "overrides": []}}

def table(title, queries, key_fields, desc="", overrides=None, sort=None, hide=(), links=None):
    """queries: [(expr, column_title)], all aggregated `by (key_fields)`; merged into one table."""
    targets = [tgt(e, "", chr(65 + i), instant=True, fmt="table") for i, (e, _) in enumerate(queries)]
    rename = {f"Value #{chr(65 + i)}": c for i, (_, c) in enumerate(queries)}
    order = {k: i for i, k in enumerate(list(key_fields) + [c for _, c in queries])}
    excl = {"Time": True}
    excl.update({h: True for h in hide})
    transformations = [{"id": "merge", "options": {}},
                       {"id": "organize", "options": {"excludeByName": excl, "renameByName": rename, "indexByName": order}}]
    if sort:
        transformations.append({"id": "sortBy", "options": {"sort": [{"field": sort[0], "desc": sort[1]}]}})
    return {"type": "table", "title": title, "description": desc, "datasource": DS, "targets": targets,
            "transformations": transformations, "links": links or [],
            "options": {"showHeader": True, "cellHeight": "sm", "footer": {"show": False}},
            "fieldConfig": {"defaults": {"custom": {"align": "auto", "cellOptions": {"type": "auto"}, "filterable": False},
                                         "thresholds": T_NEUTRAL}, "overrides": overrides or []}}

def ov(name, unit=None, th=None, cell=None, mappings=None, minv=None, maxv=None, links=None, width=None, decimals=None,
       display=None):
    props = []
    if unit: props.append({"id": "unit", "value": unit})
    if th: props.append({"id": "thresholds", "value": th}); props.append({"id": "color", "value": {"mode": "thresholds"}})
    if cell: props.append({"id": "custom.cellOptions", "value": cell})
    if mappings: props.append({"id": "mappings", "value": mappings})
    if minv is not None: props.append({"id": "min", "value": minv})
    if maxv is not None: props.append({"id": "max", "value": maxv})
    if links: props.append({"id": "links", "value": links})
    if width: props.append({"id": "custom.width", "value": width})
    if decimals is not None: props.append({"id": "decimals", "value": decimals})
    if display: props.append({"id": "displayName", "value": display})
    return {"matcher": {"id": "byName", "options": name}, "properties": props}

GAUGE = {"type": "gauge", "mode": "basic", "valueDisplayMode": "text"}
BG = {"type": "color-background", "mode": "basic"}
TXT = {"type": "color-text"}

def text(content, title=""):
    return {"type": "text", "title": title, "options": {"mode": "markdown", "content": content}}

def var_query(name, label, query, multi=False, include_all=False, hide=0):
    v = {"name": name, "label": label, "type": "query", "datasource": DS,
         "query": {"query": query, "refId": f"{name}-var"}, "definition": query,
         "refresh": 2, "sort": 1, "multi": multi, "includeAll": include_all, "hide": hide, "options": []}
    if include_all:
        v["allValue"] = ".*"
        v["current"] = {"text": "All", "value": "$__all"}
    return v


# ===========================================================================================
# 1 · Overview (home)
# ===========================================================================================
def overview():
    d = Dash("macloud-overview", "1 · Overview",
             "Fleet health at a glance. Click any VM, Mac or URL to drill down.")
    d.row("Health at a glance")
    d.add(stat("VMs up", 'count(up{job="vm-node"} == 1) or vector(0)', th=T_UP, links=[link_to("macloud-vm", title="Virtual machines")]), 3, 4)
    d.add(stat("VMs down", 'count(up{job="vm-node"} == 0) or vector(0)', th=T_BAD, links=[link_to("macloud-vm", title="Virtual machines")]), 3, 4)
    d.add(stat("Macs up", 'count(up{job="mac-host"} == 1) or vector(0)', th=T_UP, no_value="agent not set up",
               links=[link_to("macloud-mac", title="Mac hosts & UTM")]), 3, 4)
    d.add(stat("Containers running", 'count(container_last_seen{job="vm-cadvisor",name!=""}) or vector(0)',
               links=[link_to("macloud-containers", title="Containers")]), 3, 4)
    d.add(stat("Critical alerts", 'count(ALERTS{alertstate="firing",severity="critical"}) or vector(0)', th=T_BAD,
               links=[link_to("macloud-alerts", title="Alerts")]), 3, 4)
    d.add(stat("Warnings", 'count(ALERTS{alertstate="firing",severity="warning"}) or vector(0)', th=T_WARN,
               links=[link_to("macloud-alerts", title="Alerts")]), 3, 4)
    d.add(stat("Tunnel edge connections", 'sum(cloudflared_tunnel_ha_connections{job="cloudflared"})', th=T_TUNNEL,
               no_value="not configured", desc="Cloudflare Tunnel connections (normally 4)",
               links=[link_to("macloud-public", title="Public access")]), 3, 4)
    d.add(stat("Public URLs failing", 'count(probe_success{job="blackbox"} == 0) or vector(0)', th=T_BAD,
               desc="Uptime probes of MONITOR_URLS", links=[link_to("macloud-public", title="Public access")]), 3, 4)

    d.row("Virtual machines")
    vm_link = [link_to("macloud-vm", "node", title="Open VM details")]
    d.add(table("VM fleet — click a VM for details", [
        ('max by (node) (up{job="vm-node"})', "Status"),
        ('100 - avg by (node) (rate(node_cpu_seconds_total{job="vm-node",mode="idle"}[5m])) * 100', "CPU"),
        ('max by (node) ((1 - node_memory_MemAvailable_bytes{job="vm-node"} / node_memory_MemTotal_bytes{job="vm-node"}) * 100)', "Memory"),
        ('max by (node) (100 - 100 * node_filesystem_avail_bytes{job="vm-node",mountpoint="/"} / node_filesystem_size_bytes{job="vm-node",mountpoint="/"})', "Disk /"),
        ('max by (node) (node_load5{job="vm-node"}) / count by (node) (node_cpu_seconds_total{job="vm-node",mode="idle"})', "Load / core"),
        ('max by (node) (node_time_seconds{job="vm-node"} - node_boot_time_seconds{job="vm-node"})', "Uptime"),
        ('count by (node) (container_last_seen{job="vm-cadvisor",name!=""})', "Containers"),
        ('sum by (node) (apt_upgrades_pending{job="vm-node"})', "Updates"),
        ('max by (node) (node_reboot_required{job="vm-node"})', "Reboot needed"),
    ], ["node"], overrides=[
        ov("node", links=vm_link, display="VM", width=170),
        ov("Status", mappings=M_UP, cell=BG, width=80),
        ov("CPU", unit="percent", th=T_PCT, cell=GAUGE, minv=0, maxv=100),
        ov("Memory", unit="percent", th=T_PCT, cell=GAUGE, minv=0, maxv=100),
        ov("Disk /", unit="percent", th=T_PCT, cell=GAUGE, minv=0, maxv=100),
        ov("Load / core", th=T_LOAD, cell=TXT, decimals=2, width=100),
        ov("Uptime", unit="dtdurations", width=150),
        ov("Containers", width=100),
        ov("Updates", th=T_WARN, cell=TXT, width=90),
        ov("Reboot needed", mappings=M_YESNO_BAD, cell=TXT, width=120),
    ], sort=("node", False)), 24, 7)
    d.add(ts("CPU used % by VM", [('100 - avg by (node) (rate(node_cpu_seconds_total{job="vm-node",mode="idle"}[$__rate_interval])) * 100', "{{node}}")],
             unit="percent", minv=0, maxv=100, links=[link_to("macloud-vm", "node", "${__field.labels.node}", "Open ${__field.labels.node}")],
             legend="list", th=T_PCT), 8, 7)
    d.add(ts("Memory used % by VM", [('(1 - node_memory_MemAvailable_bytes{job="vm-node"} / node_memory_MemTotal_bytes{job="vm-node"}) * 100', "{{node}}")],
             unit="percent", minv=0, maxv=100, links=[link_to("macloud-vm", "node", "${__field.labels.node}", "Open ${__field.labels.node}")],
             legend="list", th=T_PCT), 8, 7)
    d.add(ts("Network by VM (in + / out −)", [
        (f'sum by (node) (rate(node_network_receive_bytes_total{{job="vm-node",{VM_IF}}}[$__rate_interval]))', "{{node}} in"),
        (f'-sum by (node) (rate(node_network_transmit_bytes_total{{job="vm-node",{VM_IF}}}[$__rate_interval]))', "{{node}} out")],
        unit="Bps", legend="list", links=[link_to("macloud-vm", "node", "${__field.labels.node}", "Open ${__field.labels.node}")]), 8, 7)

    d.row("Mac hosts")
    d.add(table("Macs — click a Mac for host + UTM details", [
        ('max by (mac) (up{job="mac-host"})', "Agent"),
        ('100 - avg by (mac) (rate(node_cpu_seconds_total{job="mac-host",mode="idle"}[5m])) * 100', "CPU"),
        ('max by (mac) (macloud_mac_memory_free_percent)', "Memory free"),
        ('max by (mac) (macloud_mac_swap_used_bytes)', "Swap used"),
        ('max by (mac) (100 * node_filesystem_avail_bytes{job="mac-host",mountpoint="/System/Volumes/Data"} / node_filesystem_size_bytes{job="mac-host",mountpoint="/System/Volumes/Data"})', "Disk free"),
        ('max by (mac) (node_time_seconds{job="mac-host"} - node_boot_time_seconds{job="mac-host"})', "Uptime"),
        ('max by (mac) (macloud_utm_app_running)', "UTM"),
        ('sum by (mac) (utm_vm_up)', "VMs running"),
    ], ["mac"], overrides=[
        ov("mac", links=[link_to("macloud-mac", "mac", title="Open Mac details")], display="Mac", width=170),
        ov("Agent", mappings=M_UP, cell=BG, width=80),
        ov("CPU", unit="percent", th=T_PCT, cell=GAUGE, minv=0, maxv=100),
        ov("Memory free", unit="percent", th=T_FREE, cell=GAUGE, minv=0, maxv=100),
        ov("Swap used", unit="bytes", width=110),
        ov("Disk free", unit="percent", th=T_FREE, cell=GAUGE, minv=0, maxv=100),
        ov("Uptime", unit="dtdurations", width=150),
        ov("UTM", mappings=M_RUN, cell=BG, width=90),
        ov("VMs running", width=110),
    ], sort=("mac", False)), 24, 5)

    d.row("Public access")
    d.add(table("Public URLs (uptime probes) — click for details", [
        ('max by (instance) (probe_success{job="blackbox"})', "Status"),
        ('max by (instance) (probe_http_status_code{job="blackbox"})', "HTTP"),
        ('max by (instance) (probe_duration_seconds{job="blackbox"})', "Response"),
        ('100 * avg by (instance) (avg_over_time(probe_success{job="blackbox"}[$__range]))', "Uptime (range)"),
        ('min by (instance) ((probe_ssl_earliest_cert_expiry{job="blackbox"} - time()) / 86400)', "Cert days left"),
    ], ["instance"], overrides=[
        ov("instance", links=[link_to("macloud-public", "probe", title="Open probe details")], display="URL"),
        ov("Status", mappings=M_UP, cell=BG, width=80),
        ov("HTTP", width=70),
        ov("Response", unit="s", width=100),
        ov("Uptime (range)", unit="percent", decimals=2, th={"mode": "absolute", "steps": [{"color": RED, "value": None}, {"color": ORANGE, "value": 99}, {"color": GREEN, "value": 99.9}]}, cell=TXT, width=130),
        ov("Cert days left", th=T_CERT, cell=TXT, decimals=0, width=120),
    ]), 16, 6)
    d.add(ts("Requests through Cloudflare Tunnel", [
        ('sum(rate(cloudflared_tunnel_total_requests{job="cloudflared"}[$__rate_interval]))', "requests/s"),
        ('sum(rate(cloudflared_tunnel_request_errors{job="cloudflared"}[$__rate_interval]))', "errors/s")],
        unit="reqps", legend="list", links=[link_to("macloud-public", title="Public access")],
        overrides=[{"matcher": {"id": "byName", "options": "errors/s"}, "properties": [{"id": "color", "value": {"mode": "fixed", "fixedColor": RED}}]}]), 8, 6)

    d.row("Firing alerts")
    d.add(alerts_table("Firing now — see 6 · Alerts for history", 'ALERTS{alertstate="firing"}'), 24, 5)
    return d


def alerts_table(title, expr):
    return {"type": "table", "title": title, "datasource": DS,
            "targets": [tgt(expr, "", "A", instant=True, fmt="table")],
            "transformations": [{"id": "organize", "options": {
                "excludeByName": {"Time": True, "Value": True, "__name__": True, "alertstate": True, "job": True, "cluster": True},
                "indexByName": {"severity": 0, "alertname": 1, "node": 2, "mac": 3, "vm": 4, "instance": 5},
                "renameByName": {"alertname": "Alert", "severity": "Severity", "node": "VM", "mac": "Mac", "vm": "UTM VM", "instance": "Target"}}},
                {"id": "sortBy", "options": {"sort": [{"field": "Severity"}]}}],
            "links": [link_to("macloud-alerts", title="Alerts")],
            "options": {"showHeader": True, "cellHeight": "sm", "footer": {"show": False}},
            "fieldConfig": {"defaults": {"custom": {"align": "auto", "cellOptions": {"type": "auto"}}, "noValue": "No alerts firing 🎉"},
                            "overrides": [ov("Severity", cell=BG, width=100, mappings=[{"type": "value", "options": {
                                "critical": {"text": "critical", "color": RED, "index": 0},
                                "warning": {"text": "warning", "color": ORANGE, "index": 1},
                                "info": {"text": "info", "color": BLUE, "index": 2}}}])]}}


# ===========================================================================================
# 2 · Virtual machines
# ===========================================================================================
def vm():
    n = 'node="$node"'
    d = Dash("macloud-vm", "2 · Virtual machines", "Everything about one Ubuntu VM. Pick the VM at the top.",
             variables=[var_query("node", "VM", 'label_values(up{job="vm-node"}, node)')],
             extra_links=[{"title": "Deep dive: Node Exporter Full", "type": "link", "url": "/d/node-exporter-full",
                           "keepTime": True, "targetBlank": False, "icon": "dashboard", "tooltip": "Every node_exporter metric"}])
    d.row("Summary")
    d.add(stat("Status", f'up{{job="vm-node",{n}}}', mappings=M_UP, th=T_UP), 3, 4)
    d.add(stat("Uptime", f'node_time_seconds{{job="vm-node",{n}}} - node_boot_time_seconds{{job="vm-node",{n}}}', unit="dtdurations", color="value"), 3, 4)
    d.add(stat("CPU used", f'100 - avg(rate(node_cpu_seconds_total{{job="vm-node",{n},mode="idle"}}[5m])) * 100', unit="percent", th=T_PCT, graph="area", instant=False), 3, 4)
    d.add(stat("Memory used", f'(1 - node_memory_MemAvailable_bytes{{job="vm-node",{n}}} / node_memory_MemTotal_bytes{{job="vm-node",{n}}}) * 100', unit="percent", th=T_PCT, graph="area", instant=False), 3, 4)
    d.add(stat("Root disk used", f'100 - 100 * node_filesystem_avail_bytes{{job="vm-node",{n},mountpoint="/"}} / node_filesystem_size_bytes{{job="vm-node",{n},mountpoint="/"}}', unit="percent", th=T_PCT), 3, 4)
    d.add(stat("Load / core (5m)", f'node_load5{{job="vm-node",{n}}} / count(node_cpu_seconds_total{{job="vm-node",{n},mode="idle"}})', th=T_LOAD, decimals=2, graph="area", instant=False), 3, 4)
    d.add(stat("Updates pending", f'sum(apt_upgrades_pending{{job="vm-node",{n}}}) or vector(0)', th=T_WARN), 3, 4)
    d.add(stat("Reboot needed", f'max(node_reboot_required{{job="vm-node",{n}}}) or vector(0)', mappings=M_YESNO_BAD, th=T_WARN), 3, 4)
    d.add(stat("OS", f'node_os_info{{job="vm-node",{n}}}', legend="{{pretty_name}}", text_mode="name", color="none", no_value="-"), 6, 3)
    d.add(stat("Kernel", f'node_uname_info{{job="vm-node",{n}}}', legend="{{release}}", text_mode="name", color="none"), 6, 3)
    d.add(stat("CPU cores", f'count(node_cpu_seconds_total{{job="vm-node",{n},mode="idle"}})', color="none"), 4, 3)
    d.add(stat("RAM", f'node_memory_MemTotal_bytes{{job="vm-node",{n}}}', unit="bytes", color="none"), 4, 3)
    d.add(stat("Failed systemd units", f'count(node_systemd_unit_state{{job="vm-node",{n},state="failed"}} == 1) or vector(0)', th=T_BAD), 4, 3)

    d.row("CPU")
    d.add(ts("CPU by mode (% of all cores)", [(
        f'sum by (mode) (rate(node_cpu_seconds_total{{job="vm-node",{n},mode!="idle"}}[$__rate_interval])) / scalar(count(node_cpu_seconds_total{{job="vm-node",{n},mode="idle"}})) * 100', "{{mode}}")],
        unit="percent", stack=True, fill=40, minv=0, maxv=100,
        desc="iowait = waiting on disk; steal = the Mac gave CPU time to something else"), 12, 8)
    d.add(ts("Load average", [
        (f'node_load1{{job="vm-node",{n}}}', "1m"), (f'node_load5{{job="vm-node",{n}}}', "5m"), (f'node_load15{{job="vm-node",{n}}}', "15m"),
        (f'count(node_cpu_seconds_total{{job="vm-node",{n},mode="idle"}})', "cores")], decimals=2,
        overrides=[{"matcher": {"id": "byName", "options": "cores"}, "properties": [
            {"id": "custom.lineStyle", "value": {"fill": "dash", "dash": [10, 10]}}, {"id": "custom.fillOpacity", "value": 0},
            {"id": "color", "value": {"mode": "fixed", "fixedColor": RED}}]}]), 12, 8)
    d.add(ts("Pressure stall (PSI) — % of time tasks waited", [
        (f'rate(node_pressure_cpu_waiting_seconds_total{{job="vm-node",{n}}}[$__rate_interval]) * 100', "CPU"),
        (f'rate(node_pressure_memory_waiting_seconds_total{{job="vm-node",{n}}}[$__rate_interval]) * 100', "memory"),
        (f'rate(node_pressure_io_waiting_seconds_total{{job="vm-node",{n}}}[$__rate_interval]) * 100', "IO")],
        unit="percent", minv=0, desc="Best single signal of a VM that is too small: sustained values above ~10% mean contention"), 12, 7)
    d.add(ts("Processes", [
        (f'node_procs_running{{job="vm-node",{n}}}', "running"), (f'node_procs_blocked{{job="vm-node",{n}}}', "blocked on IO"),
        (f'rate(node_context_switches_total{{job="vm-node",{n}}}[$__rate_interval])', "context switches/s")],
        overrides=[{"matcher": {"id": "byName", "options": "context switches/s"}, "properties": [{"id": "custom.axisPlacement", "value": "right"}]}]), 12, 7)

    d.row("Memory")
    d.add(ts("Memory", [
        (f'node_memory_MemTotal_bytes{{job="vm-node",{n}}} - node_memory_MemAvailable_bytes{{job="vm-node",{n}}}', "used"),
        (f'node_memory_Buffers_bytes{{job="vm-node",{n}}} + node_memory_Cached_bytes{{job="vm-node",{n}}}', "cache + buffers"),
        (f'node_memory_MemFree_bytes{{job="vm-node",{n}}}', "free"),
        (f'node_memory_MemTotal_bytes{{job="vm-node",{n}}}', "total")], unit="bytes",
        overrides=[{"matcher": {"id": "byName", "options": "total"}, "properties": [
            {"id": "custom.lineStyle", "value": {"fill": "dash", "dash": [10, 10]}}, {"id": "custom.fillOpacity", "value": 0}]}],
        desc="Cache is reclaimable; 'used' is what apps really hold"), 12, 8)
    d.add(ts("Swap", [
        (f'node_memory_SwapTotal_bytes{{job="vm-node",{n}}} - node_memory_SwapFree_bytes{{job="vm-node",{n}}}', "swap used"),
        (f'rate(node_vmstat_pswpin{{job="vm-node",{n}}}[$__rate_interval]) * 4096', "swapped in/s"),
        (f'-rate(node_vmstat_pswpout{{job="vm-node",{n}}}[$__rate_interval]) * 4096', "swapped out/s")], unit="bytes",
        overrides=[{"matcher": {"id": "byRegexp", "options": "swapped.*"}, "properties": [
            {"id": "unit", "value": "Bps"}, {"id": "custom.axisPlacement", "value": "right"}]}]), 12, 8)

    d.row("Disk")
    d.add(bargauge("Filesystem used", [(f'100 - 100 * node_filesystem_avail_bytes{{job="vm-node",{n},{ROOTFS}}} / node_filesystem_size_bytes{{job="vm-node",{n},{ROOTFS}}}', "{{mountpoint}}")]), 8, 7)
    d.add(ts("Disk throughput (read + / write −)", [
        (f'sum by (device) (rate(node_disk_read_bytes_total{{job="vm-node",{n}}}[$__rate_interval]))', "{{device}} read"),
        (f'-sum by (device) (rate(node_disk_written_bytes_total{{job="vm-node",{n}}}[$__rate_interval]))', "{{device}} write")], unit="Bps", legend="list"), 8, 7)
    d.add(ts("Disk IOPS (read + / write −)", [
        (f'sum by (device) (rate(node_disk_reads_completed_total{{job="vm-node",{n}}}[$__rate_interval]))', "{{device}} read"),
        (f'-sum by (device) (rate(node_disk_writes_completed_total{{job="vm-node",{n}}}[$__rate_interval]))', "{{device}} write")], unit="iops", legend="list"), 8, 7)
    d.add(ts("Disk busy %", [(f'rate(node_disk_io_time_seconds_total{{job="vm-node",{n}}}[$__rate_interval]) * 100', "{{device}}")],
             unit="percent", minv=0, maxv=100, legend="list", th=T_PCT), 12, 7)
    d.add(ts("Free space by mount", [(f'node_filesystem_avail_bytes{{job="vm-node",{n},{ROOTFS}}}', "{{mountpoint}}")], unit="bytes", legend="list"), 12, 7)

    d.row("Network")
    d.add(ts("Throughput by interface (in + / out −)", [
        (f'rate(node_network_receive_bytes_total{{job="vm-node",{n},{VM_IF}}}[$__rate_interval])', "{{device}} in"),
        (f'-rate(node_network_transmit_bytes_total{{job="vm-node",{n},{VM_IF}}}[$__rate_interval])', "{{device}} out")], unit="Bps"), 12, 7)
    d.add(ts("Errors & drops", [
        (f'rate(node_network_receive_errs_total{{job="vm-node",{n},{VM_IF}}}[$__rate_interval])', "{{device}} rx errors"),
        (f'rate(node_network_transmit_errs_total{{job="vm-node",{n},{VM_IF}}}[$__rate_interval])', "{{device}} tx errors"),
        (f'rate(node_network_receive_drop_total{{job="vm-node",{n},{VM_IF}}}[$__rate_interval])', "{{device}} rx drops"),
        (f'rate(node_network_transmit_drop_total{{job="vm-node",{n},{VM_IF}}}[$__rate_interval])', "{{device}} tx drops")], unit="pps", legend="list"), 12, 7)
    d.add(ts("TCP connections", [
        (f'node_netstat_Tcp_CurrEstab{{job="vm-node",{n}}}', "established"),
        (f'node_sockstat_TCP_tw{{job="vm-node",{n}}}', "time-wait"),
        (f'node_sockstat_TCP_inuse{{job="vm-node",{n}}}', "in use")]), 12, 7)
    d.add(ts("File descriptors", [
        (f'node_filefd_allocated{{job="vm-node",{n}}}', "allocated"),
        (f'node_filefd_maximum{{job="vm-node",{n}}}', "maximum")], overrides=[{"matcher": {"id": "byName", "options": "maximum"}, "properties": [{"id": "custom.hideFrom", "value": {"viz": True, "legend": False, "tooltip": False}}]}]), 12, 7)

    d.row("Containers on this VM")
    c_link = [link_to("macloud-containers", "node", "$node", "All containers on $node")]
    d.add(ts("Top containers by CPU (% of one core)", [(f'topk(10, sum by (name) (rate(container_cpu_usage_seconds_total{{job="vm-cadvisor",{n},name!=""}}[$__rate_interval]))) * 100', "{{name}}")],
             unit="percent", legend="table", placement="right", calcs=("mean", "max"), links=c_link), 12, 8)
    d.add(ts("Top containers by memory", [(f'topk(10, container_memory_working_set_bytes{{job="vm-cadvisor",{n},name!=""}})', "{{name}}")],
             unit="bytes", legend="table", placement="right", calcs=("mean", "max"), links=c_link), 12, 8)

    d.row("System", collapsed=True)
    d.add({"type": "table", "title": "Failed systemd units", "datasource": DS,
           "targets": [tgt(f'node_systemd_unit_state{{job="vm-node",{n},state="failed"}} == 1', "", "A", instant=True, fmt="table")],
           "transformations": [{"id": "organize", "options": {"excludeByName": {"Time": True, "Value": True, "__name__": True, "job": True,
                                                                                  "instance": True, "cluster": True, "node": True, "state": True},
                                                               "renameByName": {"name": "Unit", "type": "Type"}}}],
           "options": {"showHeader": True, "cellHeight": "sm"},
           "fieldConfig": {"defaults": {"noValue": "No failed units ✓"}, "overrides": []}}, 8, 6)
    d.add(ts("Clock offset (NTP)", [(f'node_timex_offset_seconds{{job="vm-node",{n}}}', "offset")], unit="s", legend="list",
             desc="Should stay within a few ms; large offsets break TLS and logs"), 8, 6)
    d.add(ts("Apt updates pending", [(f'apt_upgrades_pending{{job="vm-node",{n}}}', "{{origin}}")], legend="list", draw="bars", fill=60), 8, 6)
    return d


# ===========================================================================================
# 3 · Containers
# ===========================================================================================
def containers():
    sel = 'job="vm-cadvisor",node=~"$node",name=~"$container",name!=""'
    d = Dash("macloud-containers", "3 · Containers", "Docker containers on every VM (apps, databases, Coolify itself). Filter by VM and container.",
             variables=[var_query("node", "VM", 'label_values(up{job="vm-cadvisor"}, node)', multi=True, include_all=True),
                        var_query("container", "Container", 'label_values(container_last_seen{job="vm-cadvisor",node=~"$node",name!=""}, name)', multi=True, include_all=True)])
    d.row("Summary")
    d.add(stat("Containers", f'count(container_last_seen{{{sel}}}) or vector(0)'), 4, 4)
    d.add(stat("CPU in use (cores)", f'sum(rate(container_cpu_usage_seconds_total{{{sel}}}[5m]))', decimals=2, graph="area", instant=False), 4, 4)
    d.add(stat("Memory in use", f'sum(container_memory_working_set_bytes{{{sel}}})', unit="bytes", graph="area", instant=False), 4, 4)
    d.add(stat("Network in", f'sum(rate(container_network_receive_bytes_total{{{sel}}}[5m]))', unit="Bps", graph="area", instant=False), 4, 4)
    d.add(stat("Started in the last hour", f'count(container_start_time_seconds{{{sel}}} > time() - 3600) or vector(0)', th=T_WARN,
               desc="Deploys or restarts. A number that keeps growing means a crash loop."), 4, 4)
    d.add(stat("OOM kills (time range)", f'sum(increase(container_oom_events_total{{{sel}}}[$__range])) or vector(0)', th=T_BAD, decimals=0), 4, 4)

    d.add(table("Containers", [
        ('sum by (node, name) (rate(container_cpu_usage_seconds_total{%s}[5m])) * 100' % sel, "CPU %"),
        ('max by (node, name) (container_memory_working_set_bytes{%s})' % sel, "Memory"),
        ('max by (node, name) (container_memory_working_set_bytes{%s} / (container_spec_memory_limit_bytes{%s} > 0)) * 100' % (sel, sel), "of limit"),
        ('sum by (node, name) (rate(container_network_receive_bytes_total{%s}[5m]))' % sel, "Net in"),
        ('sum by (node, name) (rate(container_network_transmit_bytes_total{%s}[5m]))' % sel, "Net out"),
        ('max by (node, name) (time() - container_start_time_seconds{%s})' % sel, "Up for"),
    ], ["node", "name"], overrides=[
        ov("node", display="VM", width=150, links=[link_to("macloud-vm", "node", title="Open VM details")]),
        ov("name", display="Container", links=[{"title": "Show only this container",
                                                "url": "/d/macloud-containers?var-node=${__data.fields.node}&var-container=${__value.raw}&${__url_time_range}"}]),
        ov("CPU %", unit="percent", th=T_PCT, cell=GAUGE, minv=0, maxv=100, width=170),
        ov("Memory", unit="bytes", width=110),
        ov("of limit", unit="percent", th=T_PCT, cell=GAUGE, minv=0, maxv=100, width=150),
        ov("Net in", unit="Bps", width=100), ov("Net out", unit="Bps", width=100),
        ov("Up for", unit="dtdurations", width=150),
    ], sort=("CPU %", True)), 24, 9)

    leg = "{{node}} / {{name}}"
    d.row("Resources over time")
    d.add(ts("CPU (% of one core)", [(f'sum by (node, name) (rate(container_cpu_usage_seconds_total{{{sel}}}[$__rate_interval])) * 100', leg)],
             unit="percent", legend="table", placement="right", calcs=("mean", "max")), 12, 8)
    d.add(ts("Memory (working set)", [(f'container_memory_working_set_bytes{{{sel}}}', leg)],
             unit="bytes", legend="table", placement="right", calcs=("mean", "max")), 12, 8)
    d.add(ts("Network in", [(f'sum by (node, name) (rate(container_network_receive_bytes_total{{{sel}}}[$__rate_interval]))', leg)],
             unit="Bps", legend="table", placement="right", calcs=("mean", "max")), 12, 7)
    d.add(ts("Network out", [(f'sum by (node, name) (rate(container_network_transmit_bytes_total{{{sel}}}[$__rate_interval]))', leg)],
             unit="Bps", legend="table", placement="right", calcs=("mean", "max")), 12, 7)
    d.add(ts("Disk read", [(f'sum by (node, name) (rate(container_fs_reads_bytes_total{{{sel}}}[$__rate_interval]))', leg)],
             unit="Bps", legend="table", placement="right", calcs=("mean", "max")), 12, 7)
    d.add(ts("Disk write", [(f'sum by (node, name) (rate(container_fs_writes_bytes_total{{{sel}}}[$__rate_interval]))', leg)],
             unit="Bps", legend="table", placement="right", calcs=("mean", "max")), 12, 7)

    d.row("Limits & stability", collapsed=True)
    d.add(ts("Memory as % of limit", [(f'container_memory_working_set_bytes{{{sel}}} / (container_spec_memory_limit_bytes{{{sel}}} > 0) * 100', leg)],
             unit="percent", minv=0, maxv=100, th=T_PCT, desc="Only containers with a memory limit"), 12, 7)
    d.add(ts("CPU throttling", [(f'sum by (node, name) (rate(container_cpu_cfs_throttled_seconds_total{{{sel}}}[$__rate_interval]))', leg)],
             unit="s", desc="Seconds per second the container wanted CPU but hit its CPU limit"), 12, 7)
    d.add(ts("Container (re)starts", [(f'changes(container_start_time_seconds{{{sel}}}[$__rate_interval])', leg)],
             draw="bars", fill=60, desc="Each bar is a deploy or a restart"), 24, 6)
    return d


# ===========================================================================================
# 4 · Mac hosts & UTM
# ===========================================================================================
def mac():
    m = 'mac="$mac"'
    d = Dash("macloud-mac", "4 · Mac hosts & UTM", "The Mac Studio itself and the UTM VMs it runs. Pick the Mac at the top.",
             variables=[var_query("mac", "Mac", 'label_values(up{job="mac-host"}, mac)')])
    d.row("Summary")
    d.add(stat("Agent", f'up{{job="mac-host",{m}}}', mappings=M_UP, th=T_UP), 3, 4)
    d.add(stat("Uptime", f'node_time_seconds{{job="mac-host",{m}}} - node_boot_time_seconds{{job="mac-host",{m}}}', unit="dtdurations", color="value"), 3, 4)
    d.add(stat("CPU used", f'100 - avg(rate(node_cpu_seconds_total{{job="mac-host",{m},mode="idle"}}[5m])) * 100', unit="percent", th=T_PCT, graph="area", instant=False), 3, 4)
    d.add(stat("Memory free (pressure)", f'macloud_mac_memory_free_percent{{{m}}}', unit="percent", th=T_FREE, graph="area", instant=False,
               desc="macOS memory pressure level. Below 10% = the Mac is short of RAM"), 3, 4)
    d.add(stat("Swap used", f'macloud_mac_swap_used_bytes{{{m}}}', unit="bytes", th={"mode": "absolute", "steps": [{"color": GREEN, "value": None}, {"color": ORANGE, "value": 2e9}, {"color": RED, "value": 8e9}]}), 3, 4)
    d.add(stat("Disk free", f'100 * node_filesystem_avail_bytes{{job="mac-host",{m},mountpoint="/System/Volumes/Data"}} / node_filesystem_size_bytes{{job="mac-host",{m},mountpoint="/System/Volumes/Data"}}', unit="percent", th=T_FREE), 3, 4)
    d.add(stat("UTM app", f'macloud_utm_app_running{{{m}}}', mappings=M_RUN, th=T_UP), 3, 4)
    d.add(stat("VMs running", f'sum(utm_vm_up{{{m}}}) or vector(0)', th=T_UP), 3, 4)

    d.row("UTM virtual machines")
    d.add(timeline("VM state", [(f'max by (vm) (utm_vm_up{{{m}}})', "{{vm}}")], M_RUN, T_UP), 16, 5)
    d.add({"type": "table", "title": "UTM state (exact)", "datasource": DS,
           "description": "State as UTM reports it: started, stopped, paused, starting…",
           "targets": [tgt(f'utm_vm_status{{{m}}}', "", "A", instant=True, fmt="table")],
           "transformations": [{"id": "organize", "options": {
               "excludeByName": {"Time": True, "Value": True, "__name__": True, "job": True, "instance": True, "cluster": True, "mac": True},
               "indexByName": {"vm": 0, "status": 1}, "renameByName": {"vm": "VM", "status": "UTM state"}}}],
           "options": {"showHeader": True, "cellHeight": "sm"},
           "fieldConfig": {"defaults": {"noValue": "UTM not running"}, "overrides": [ov("UTM state", cell=BG, mappings=[{"type": "value", "options": {
               "started": {"text": "started", "color": GREEN, "index": 0}, "stopped": {"text": "stopped", "color": RED, "index": 1},
               "paused": {"text": "paused", "color": ORANGE, "index": 2}}},
               {"type": "regex", "options": {"pattern": ".*ing$", "result": {"color": YELLOW, "index": 3}}}])]}}, 8, 5)
    d.add(table("VMs on this Mac", [
        (f'max by (vm) (utm_vm_up{{{m}}})', "State"),
        (f'max by (vm) (utm_vm_expected{{{m}}})', "Autostart"),
        (f'max by (vm) (utm_vm_disk_bytes{{{m}}})', "Disk on Mac"),
        (f'sum by (vm) (utm_vm_process_cpu_percent{{{m}}})', "CPU on Mac"),
        (f'sum by (vm) (utm_vm_process_rss_bytes{{{m}}})', "RAM on Mac"),
    ], ["vm"], overrides=[
        ov("vm", display="VM", links=[link_to("macloud-vm", "node", title="Open VM details (if the VM name matches its hostname)")]),
        ov("State", mappings=M_RUN, cell=BG, width=100),
        ov("Autostart", mappings=M_YESNO, cell=TXT, width=100),
        ov("Disk on Mac", unit="bytes", width=130),
        ov("CPU on Mac", unit="percent", width=120),
        ov("RAM on Mac", unit="bytes", width=120),
    ], desc="CPU/RAM come from the VM's macOS process. With several Apple-Virtualization VMs running, they show under 'unknown'"), 24, 5)
    d.add(ts("VM process CPU on the Mac (% of one core)", [(f'utm_vm_process_cpu_percent{{{m}}}', "{{vm}}")], unit="percent", legend="list"), 8, 7)
    d.add(ts("VM process memory on the Mac", [(f'utm_vm_process_rss_bytes{{{m}}}', "{{vm}}")], unit="bytes", legend="list"), 8, 7)
    d.add(ts("VM disk size on the Mac", [(f'utm_vm_disk_bytes{{{m}}}', "{{vm}}")], unit="bytes", legend="list",
             desc="Sparse disks grow as data is written; watch this against the Mac's free disk"), 8, 7)

    d.row("CPU & memory")
    d.add(ts("CPU by mode", [(
        f'sum by (mode) (rate(node_cpu_seconds_total{{job="mac-host",{m},mode!="idle"}}[$__rate_interval])) / scalar(count(node_cpu_seconds_total{{job="mac-host",{m},mode="idle"}})) * 100', "{{mode}}")],
        unit="percent", stack=True, fill=40, minv=0, maxv=100), 8, 7)
    d.add(ts("Load average", [(f'node_load1{{job="mac-host",{m}}}', "1m"), (f'node_load5{{job="mac-host",{m}}}', "5m"), (f'node_load15{{job="mac-host",{m}}}', "15m")], decimals=2, legend="list"), 8, 7)
    d.add(ts("Memory pressure & swap", [(f'macloud_mac_memory_free_percent{{{m}}}', "memory free %"), (f'macloud_mac_swap_used_bytes{{{m}}}', "swap used")],
             legend="list", overrides=[
                 {"matcher": {"id": "byName", "options": "memory free %"}, "properties": [{"id": "unit", "value": "percent"}, {"id": "min", "value": 0}, {"id": "max", "value": 100}]},
                 {"matcher": {"id": "byName", "options": "swap used"}, "properties": [{"id": "unit", "value": "bytes"}, {"id": "custom.axisPlacement", "value": "right"}]}]), 8, 7)
    d.add(ts("Memory breakdown", [
        (f'node_memory_wired_bytes{{job="mac-host",{m}}}', "wired (incl. VMs)"),
        (f'node_memory_active_bytes{{job="mac-host",{m}}}', "active"),
        (f'node_memory_compressed_bytes{{job="mac-host",{m}}}', "compressed"),
        (f'node_memory_inactive_bytes{{job="mac-host",{m}}}', "inactive"),
        (f'node_memory_free_bytes{{job="mac-host",{m}}}', "free")], unit="bytes", stack=True, fill=40,
        desc="Apple Virtualization VM memory shows up as wired memory"), 24, 7)

    d.row("Disk & network")
    d.add(ts("Free disk space", [(f'node_filesystem_avail_bytes{{job="mac-host",{m},mountpoint="/System/Volumes/Data"}}', "Data volume")], unit="bytes", legend="list"), 8, 7)
    d.add(ts("Disk throughput (read + / write −)", [
        (f'sum(rate(node_disk_read_bytes_total{{job="mac-host",{m}}}[$__rate_interval]))', "read"),
        (f'-sum(rate(node_disk_written_bytes_total{{job="mac-host",{m}}}[$__rate_interval]))', "write")], unit="Bps", legend="list"), 8, 7)
    d.add(ts("Network (in + / out −)", [
        (f'rate(node_network_receive_bytes_total{{job="mac-host",{m},{MAC_IF}}}[$__rate_interval])', "{{device}} in"),
        (f'-rate(node_network_transmit_bytes_total{{job="mac-host",{m},{MAC_IF}}}[$__rate_interval])', "{{device}} out")], unit="Bps", legend="list"), 8, 7)

    d.row("Collector", collapsed=True)
    d.add(stat("UTM metrics age", f'time() - macloud_utm_scrape_timestamp_seconds{{{m}}}', unit="s", th=T_AGE,
               desc="Seconds since the macloud UTM collector last ran (every 30 s)"), 6, 4)
    d.add(ts("Agent scrape duration", [(f'scrape_duration_seconds{{job="mac-host",{m}}}', "scrape")], unit="s", legend="list"), 18, 4)
    return d


# ===========================================================================================
# 5 · Public access (Cloudflare Tunnel + uptime probes)
# ===========================================================================================
def public():
    p = 'job="blackbox",instance=~"$probe"'
    c = 'job="cloudflared"'
    d = Dash("macloud-public", "5 · Public access", "What the internet sees: Cloudflare Tunnel traffic and uptime/TLS checks of your public URLs.",
             variables=[var_query("probe", "URL", 'label_values(probe_success{job="blackbox"}, instance)', multi=True, include_all=True)])
    d.row("Cloudflare Tunnel")
    d.add(stat("Connectors up", f'count(up{{{c}}} == 1)', th=T_UP, no_value="not configured"), 4, 4)
    d.add(stat("Edge connections", f'sum(cloudflared_tunnel_ha_connections{{{c}}})', th=T_TUNNEL, no_value="-", desc="Normally 4 per connector"), 4, 4)
    d.add(stat("Requests / s", f'sum(rate(cloudflared_tunnel_total_requests{{{c}}}[5m]))', unit="reqps", graph="area", instant=False, no_value="-"), 4, 4)
    d.add(stat("Error rate", f'100 * sum(rate(cloudflared_tunnel_request_errors{{{c}}}[5m])) / clamp_min(sum(rate(cloudflared_tunnel_total_requests{{{c}}}[5m])), 0.001)',
               unit="percent", th={"mode": "absolute", "steps": [{"color": GREEN, "value": None}, {"color": ORANGE, "value": 1}, {"color": RED, "value": 5}]},
               no_value="-", desc="Requests cloudflared couldn't deliver to the origin (e.g. Coolify proxy down)"), 4, 4)
    d.add(stat("Concurrent requests", f'sum(cloudflared_tunnel_concurrent_requests_per_tunnel{{{c}}})', no_value="-"), 4, 4)
    d.add(stat("Active streams", f'sum(cloudflared_tunnel_active_streams{{{c}}})', no_value="-"), 4, 4)
    d.add(ts("Requests & errors", [
        (f'sum(rate(cloudflared_tunnel_total_requests{{{c}}}[$__rate_interval]))', "requests/s"),
        (f'sum(rate(cloudflared_tunnel_request_errors{{{c}}}[$__rate_interval]))', "errors/s")], unit="reqps", legend="list",
        overrides=[{"matcher": {"id": "byName", "options": "errors/s"}, "properties": [{"id": "color", "value": {"mode": "fixed", "fixedColor": RED}}]}]), 8, 7)
    d.add(ts("Responses by status code", [(f'sum by (status_code) (rate(cloudflared_tunnel_response_by_code{{{c}}}[$__rate_interval]))', "{{status_code}}")],
             unit="reqps", stack=True, fill=40, legend="list"), 8, 7)
    d.add(ts("Edge connections", [(f'cloudflared_tunnel_ha_connections{{{c}}}', "{{node}}")], legend="list", minv=0, th=T_TUNNEL), 8, 7)

    d.row("Uptime probes")
    d.add(table("Public URLs", [
        (f'max by (instance) (probe_success{{{p}}})', "Status"),
        (f'max by (instance) (probe_http_status_code{{{p}}})', "HTTP"),
        (f'100 * avg by (instance) (avg_over_time(probe_success{{{p}}}[$__range]))', "Uptime (range)"),
        (f'avg by (instance) (avg_over_time(probe_duration_seconds{{{p}}}[$__range]))', "Avg response"),
        (f'max by (instance) (probe_duration_seconds{{{p}}})', "Last response"),
        (f'min by (instance) ((probe_ssl_earliest_cert_expiry{{{p}}} - time()) / 86400)', "Cert days left"),
    ], ["instance"], overrides=[
        ov("instance", display="URL", links=[{"title": "Open URL", "url": "${__value.raw}", "targetBlank": True}]),
        ov("Status", mappings=M_UP, cell=BG, width=80), ov("HTTP", width=70),
        ov("Uptime (range)", unit="percent", decimals=3, cell=TXT, width=130,
           th={"mode": "absolute", "steps": [{"color": RED, "value": None}, {"color": ORANGE, "value": 99}, {"color": GREEN, "value": 99.9}]}),
        ov("Avg response", unit="s", width=120), ov("Last response", unit="s", width=120),
        ov("Cert days left", th=T_CERT, cell=TXT, decimals=0, width=120),
    ]), 24, 6)
    d.add(timeline("Up / down history", [(f'probe_success{{{p}}}', "{{instance}}")], M_UP, T_UP), 24, 5)
    d.add(ts("Response time by phase", [(f'sum by (phase) (avg by (instance, phase) (probe_http_duration_seconds{{{p}}}))', "{{phase}}")],
             unit="s", stack=True, fill=40, legend="list", desc="dns → connect → tls → processing (your app) → transfer, averaged over selected URLs"), 12, 7)
    d.add(bargauge("TLS certificate days left", [(f'(probe_ssl_earliest_cert_expiry{{{p}}} - time()) / 86400', "{{instance}}")],
                   unit="d", th=T_CERT, minv=0, maxv=90), 12, 7)
    return d


# ===========================================================================================
# 6 · Alerts
# ===========================================================================================
def alerts():
    d = Dash("macloud-alerts", "6 · Alerts", "What's firing now and what fired recently. Rules: guest/monitoring/rules/macloud-alerts.yml",
             extra_links=[{"title": "Alert rules & silences", "type": "link", "url": "/alerting/list", "icon": "bolt", "targetBlank": False}])
    d.row("Now")
    d.add(stat("Critical", 'count(ALERTS{alertstate="firing",severity="critical"}) or vector(0)', th=T_BAD), 6, 4)
    d.add(stat("Warning", 'count(ALERTS{alertstate="firing",severity="warning"}) or vector(0)', th=T_WARN), 6, 4)
    d.add(stat("Info", 'count(ALERTS{alertstate="firing",severity="info"}) or vector(0)', th={"mode": "absolute", "steps": [{"color": GREEN, "value": None}, {"color": BLUE, "value": 1}]}), 6, 4)
    d.add(stat("Pending (about to fire)", 'count(ALERTS{alertstate="pending"}) or vector(0)', th=T_WARN), 6, 4)
    d.add(alerts_table("Firing", 'ALERTS{alertstate="firing"}'), 24, 7)
    d.add(alerts_table("Pending — condition true, waiting for its 'for' duration", 'ALERTS{alertstate="pending"}'), 24, 5)
    d.row("History")
    d.add(timeline("Alert timeline", [('max by (alertname, node, mac, vm, instance) (ALERTS{alertstate="firing"})', "{{alertname}} {{node}}{{mac}} {{vm}} {{instance}}")],
                   [{"type": "value", "options": {"1": {"text": "firing", "color": RED, "index": 0}}}],
                   {"mode": "absolute", "steps": [{"color": "transparent", "value": None}, {"color": RED, "value": 1}]}), 24, 9)
    d.add(ts("Firing alerts by severity", [('count by (severity) (ALERTS{alertstate="firing"})', "{{severity}}")], draw="bars", fill=70, stack=True, legend="list",
             overrides=[{"matcher": {"id": "byName", "options": n}, "properties": [{"id": "color", "value": {"mode": "fixed", "fixedColor": col}}]}
                        for n, col in (("critical", RED), ("warning", ORANGE), ("info", BLUE))]), 24, 6)
    d.add(text("Summaries and descriptions of each alert, plus **silences**, are in Grafana's "
               "[Alerting → Alert rules](/alerting/list) (data source *Prometheus*) and "
               "[Silences](/alerting/silences?alertmanager=alertmanager). Notifications go to Slack/Telegram "
               "when `ALERT_*` is set in `config.env`."), 24, 3)
    return d


# ===========================================================================================
# 7 · Monitoring health (the monitoring system itself)
# ===========================================================================================
def health():
    d = Dash("macloud-monitoring", "7 · Monitoring health", "Is the monitoring itself working? Targets, Prometheus storage and alert delivery.")
    d.row("Scrape targets")
    d.add(stat("Targets up", 'count(up == 1)', th=T_UP), 4, 4)
    d.add(stat("Targets down", 'count(up == 0) or vector(0)', th=T_BAD), 4, 4)
    d.add(stat("Active series", 'prometheus_tsdb_head_series', color="value"), 4, 4)
    d.add(stat("Samples / s", 'rate(prometheus_tsdb_head_samples_appended_total[5m])', decimals=0, color="value", graph="area", instant=False), 4, 4)
    d.add(stat("Storage used", 'prometheus_tsdb_storage_blocks_bytes + prometheus_tsdb_wal_storage_size_bytes', unit="bytes", color="value"), 4, 4)
    d.add(stat("Config reload OK", 'prometheus_config_last_reload_successful', mappings=M_YESNO, th=T_UP), 4, 4)
    d.add(table("Targets", [
        ('max by (job, instance) (up)', "Up"),
        ('max by (job, instance) (scrape_duration_seconds)', "Scrape time"),
        ('max by (job, instance) (scrape_samples_scraped)', "Samples"),
    ], ["job", "instance"], overrides=[
        ov("job", display="Job", width=140), ov("instance", display="Target"),
        ov("Up", mappings=M_UP, cell=BG, width=80), ov("Scrape time", unit="s", width=120), ov("Samples", width=100),
    ], sort=("Up", False)), 24, 8)
    d.add(ts("Scrape duration by job", [('max by (job) (scrape_duration_seconds)', "{{job}}")], unit="s", legend="list"), 12, 7)
    d.add(ts("Series & ingestion", [('prometheus_tsdb_head_series', "series"), ('rate(prometheus_tsdb_head_samples_appended_total[$__rate_interval])', "samples/s")], legend="list",
             overrides=[{"matcher": {"id": "byName", "options": "samples/s"}, "properties": [{"id": "custom.axisPlacement", "value": "right"}]}]), 12, 7)
    d.row("Rules & notifications")
    d.add(ts("Rule evaluation failures", [('sum(increase(prometheus_rule_evaluation_failures_total[$__rate_interval]))', "failures")], legend="list", draw="bars", fill=60), 8, 6)
    d.add(ts("Notifications sent by channel", [('sum by (integration) (increase(alertmanager_notifications_total[$__rate_interval]))', "{{integration}}")], legend="list", draw="bars", fill=60), 8, 6)
    d.add(ts("Notification failures", [('sum by (integration) (increase(alertmanager_notifications_failed_total[$__rate_interval]))', "{{integration}}")], legend="list", draw="bars", fill=60,
             desc="Non-zero = Slack/Telegram settings are wrong or unreachable"), 8, 6)
    d.add(ts("UTM collector age by Mac", [('time() - macloud_utm_scrape_timestamp_seconds', "{{mac}}")], unit="s", legend="list", th=T_AGE), 12, 6)
    d.add(ts("Storage", [('prometheus_tsdb_storage_blocks_bytes', "blocks"), ('prometheus_tsdb_wal_storage_size_bytes', "WAL")], unit="bytes", stack=True, legend="list"), 12, 6)
    return d


DASHBOARDS = {
    "macloud-overview.json": overview,
    "macloud-vm.json": vm,
    "macloud-containers.json": containers,
    "macloud-mac.json": mac,
    "macloud-public.json": public,
    "macloud-alerts.json": alerts,
    "macloud-monitoring.json": health,
}

if __name__ == "__main__":
    os.makedirs(OUT, exist_ok=True)
    for fname, fn in DASHBOARDS.items():
        dash = fn().json()
        with open(os.path.join(OUT, fname), "w") as f:
            json.dump(dash, f, indent=1, ensure_ascii=False)
        n = sum(1 + len(p.get("panels", [])) for p in dash["panels"])
        print(f"  {fname:28s} {dash['title']:24s} {n} panels")
