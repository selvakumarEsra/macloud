/* macloud app — the VM page: live metrics + history, containers, services, ports, logs, actions.
   Loaded after app.js and uses its state (S), helpers (esc, invoke, call, startJob…) and ACT. */
'use strict';

const VM_POLL_MS = 5000;
const RANGES = [[15, '15 min'], [60, '1 hour'], [360, '6 hours'], [1440, '24 hours']];

function fmtBytes(b, digits = 1) {
  if (b == null || isNaN(b)) return '—';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0; let v = Math.abs(b);
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(i === 0 ? 0 : digits)} ${u[i]}`;
}
const fmtRate = (b) => `${fmtBytes(b)}/s`;
const nodeByName = (n) => (S.ov?.nodes || []).find((x) => x.name === n);

// ------------------------------------------------------------------ data
function vmStop() {
  if (S.vm?.timer) clearInterval(S.vm.timer);
  if (S.vm?.histTimer) clearInterval(S.vm.histTimer);
  if (S.vm?.logTimer) clearInterval(S.vm.logTimer);
}

async function vmLoadStats() {
  const v = S.vm; if (!v || v.statsBusy) return;
  v.statsBusy = true;
  try {
    const s = await invoke('vm_stats', { name: v.name, quick: false });
    if (S.vm !== v) return;
    if (s.error) { v.error = s.error; }
    else {
      v.error = null; v.stats = s;
      v.live.push({ t: s.time, cpu: s.cpu_percent, mem: s.mem_total - s.mem_available, disk: s.disk_total - s.disk_free, rx: s.net_rx_bps, tx: s.net_tx_bps });
      const keep = v.range * 60;
      v.live = v.live.filter((p) => p.t >= s.time - keep);
    }
  } catch (e) { v.error = String(e); }
  v.statsBusy = false;
  if (S.view === 'vm' && S.vm === v) vmRenderParts();
}

async function vmLoadHistory() {
  const v = S.vm; if (!v) return;
  try {
    const h = await invoke('vm_history', { name: v.name, minutes: v.range });
    if (S.vm !== v) return;
    v.hist = h.error && !(h.cpu || []).length ? null : h;
    v.histError = h.error || null;
  } catch (e) { v.hist = null; v.histError = String(e); }
  if (S.view === 'vm' && S.vm === v) vmRenderParts();
}

async function vmLoadLogs() {
  const v = S.vm; if (!v || v.logBusy) return;
  v.logBusy = true; vmRenderLogs();
  try { v.logText = await invoke('vm_logs', { name: v.name, source: v.logSrc, lines: v.logLines }); v.logError = null; }
  catch (e) { v.logError = String(e); }
  v.logBusy = false;
  if (S.view === 'vm' && S.vm === v) vmRenderLogs(true);
}

function openVM(name) {
  vmStop();
  S.menu = null;
  S.view = 'vm';
  S.vm = { name, stats: null, hist: null, live: [], range: 60, tab: 'containers', logSrc: 'system', logLines: 300, logText: '', logAuto: false };
  renderVM();
  vmLoadStats(); vmLoadHistory();
  S.vm.timer = setInterval(vmLoadStats, VM_POLL_MS);
  S.vm.histTimer = setInterval(vmLoadHistory, 60000);
}

function closeVM() {
  vmStop();
  S.vm = null; S.view = 'dashboard'; S.menu = null;
  renderDash();
}

// ------------------------------------------------------------------ charts
function series(key) {
  // history from Prometheus, then the live samples taken since
  const v = S.vm;
  const hk = { cpu: 'cpu', mem: 'mem_used', disk: 'disk_used', rx: 'net_rx', tx: 'net_tx' }[key];
  const h = (v.hist?.[hk] || []).map(([t, val]) => [t, val]);
  const last = h.length ? h[h.length - 1][0] : 0;
  for (const p of v.live) if (p.t > last) h.push([p.t, p[key]]);
  return h;
}

function chartSVG(lines, { max = null, color = 'var(--accent)' } = {}) {
  const W = 320, H = 70;
  const all = lines.flatMap((l) => l.pts);
  if (all.length < 2) return `<svg class="chart" viewBox="0 0 ${W} ${H}"><text x="${W / 2}" y="${H / 2 + 4}" text-anchor="middle" class="chart-empty">Collecting…</text></svg>`;
  const t0 = Math.min(...all.map((p) => p[0])), t1 = Math.max(...all.map((p) => p[0]));
  const top = max ?? Math.max(1e-9, ...all.map((p) => p[1])) * 1.15;
  const x = (t) => ((t - t0) / Math.max(1, t1 - t0)) * W;
  const y = (v) => H - 2 - (Math.min(v, top) / top) * (H - 6);
  let out = `<svg class="chart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">`;
  lines.forEach((l, i) => {
    if (l.pts.length < 2) return;
    const d = l.pts.map((p, j) => `${j ? 'L' : 'M'}${x(p[0]).toFixed(1)},${y(p[1]).toFixed(1)}`).join('');
    if (i === 0) out += `<path d="${d}L${x(l.pts[l.pts.length - 1][0]).toFixed(1)},${H}L${x(l.pts[0][0]).toFixed(1)},${H}Z" fill="${l.fill || 'var(--accent-soft)'}"/>`;
    out += `<path d="${d}" fill="none" stroke="${l.color || color}" stroke-width="1.6" vector-effect="non-scaling-stroke"/>`;
  });
  return out + '</svg>';
}

// ------------------------------------------------------------------ render
function renderVM() {
  const v = S.vm; const n = nodeByName(v.name);
  if (!n) { closeVM(); return; }
  $('#app').innerHTML = `<div class="dash vmpage">
    <div class="topbar" data-tauri-drag-region>
      <button class="btn ghost" data-act="vm-back">‹ All VMs</button>
      <span class="spacer" data-tauri-drag-region></span>
      <div id="vm-actions" class="row"></div>
    </div>
    <div id="vm-head"></div>
    <div id="vm-banner"></div>
    <div class="section-head" style="margin-top:22px"><h2>Resources</h2><span class="spacer"></span>
      <div class="seg" id="vm-range">${RANGES.map(([m, l]) => `<button class="${v.range === m ? 'on' : ''}" data-act="vm-range" data-min="${m}">${l}</button>`).join('')}</div></div>
    <div id="vm-tiles" class="vm-tiles"></div>
    <div id="vm-sys" class="card vm-sys"></div>
    <div class="tabs" id="vm-tabs"></div>
    <div id="vm-tab"></div>
  </div>`;
  vmRenderParts();
}

function vmRenderParts() {
  const v = S.vm; const n = nodeByName(v.name);
  if (!n || !$('#vm-head')) return;
  const s = v.stats;
  const started = n.state === 'started';
  const ctl = controlOf(S.ov);

  $('#vm-actions').innerHTML = `
    ${n.domain && n.tunnel !== 'none' ? `<button class="btn sm" data-act="open" data-url="https://${esc(n.domain)}">Open site</button>` : ''}
    ${ctl?.grafana_url ? `<button class="btn sm" data-act="open" data-url="${esc(ctl.grafana_url)}/d/macloud-vm?var-node=${encodeURIComponent(n.name)}">Grafana</button>` : ''}
    <button class="btn sm" data-act="ssh" data-vm="${esc(n.name)}" ${started ? '' : 'disabled'}>SSH</button>
    ${started ? `<button class="btn sm" data-act="vm" data-vm="${esc(n.name)}" data-action="restart">Restart</button>
                 <button class="btn sm" data-act="vm" data-vm="${esc(n.name)}" data-action="stop">Stop</button>`
              : `<button class="btn sm primary" data-act="vm" data-vm="${esc(n.name)}" data-action="start">Start</button>`}
    <div class="menu-wrap"><button class="btn ghost icon-btn" data-act="menu" data-vm="${esc(n.name)}">•••</button>${menuHTML(n)}</div>`;

  $('#vm-head').innerHTML = `<div class="vm-title">
      <h1>${esc(n.name)}</h1>${pillHTML(n)}${n.role === 'controller' ? '<span class="pill plain">control VM</span>' : ''}
    </div>
    <div class="vm-sub">${domainHTML(n)}<span class="mono selectable">${esc(n.ip || '')}</span>
      <span>${n.cpus} vCPU · ${(n.memory_mb / 1024).toFixed(0)} GB RAM · ${n.disk_gb} GB disk · <a data-act="resize-dialog" data-vm="${esc(n.name)}">resize</a></span></div>`;

  const j = runningJob(n.name);
  $('#vm-banner').innerHTML = (j ? `<div class="jobbox card" data-act="job" data-id="${esc(j.id)}" style="margin-top:14px">${progressHTML(j, true)}</div>` : setupFailedBox(n))
    + (v.error && started ? `<div class="callout warn" style="margin-top:14px">${esc(v.error)}</div>` : '')
    + (!started ? `<div class="callout" style="margin-top:14px">${esc(n.name)} is ${esc(n.state)}. Start it to see live metrics, containers and logs.</div>` : '');

  // ---- tiles
  const memTotal = s?.mem_total || n.memory_mb * 1024 * 1024;
  const diskTotal = s?.disk_total || n.disk_gb * 1024 ** 3;
  const memUsed = s ? s.mem_total - s.mem_available : null;
  const diskUsed = s ? s.disk_total - s.disk_free : null;
  $('#vm-tiles').innerHTML = `
    <div class="card tile"><div class="metric"><div class="k"><span>CPU</span><span>${s ? `${s.cores} cores` : ''}</span></div>
      <div class="v">${s ? `${s.cpu_percent.toFixed(0)}%` : '—'}<small>${s ? `load ${s.load[0]}` : ''}</small></div></div>
      ${chartSVG([{ pts: series('cpu') }], { max: 100 })}</div>
    <div class="card tile"><div class="metric"><div class="k"><span>Memory</span><span>${fmtBytes(memTotal, 0)}</span></div>
      <div class="v">${s ? fmtBytes(memUsed) : '—'}<small>${s ? `${pct(memUsed, memTotal).toFixed(0)}% used${s.swap_total ? ` · swap ${fmtBytes(s.swap_total - s.swap_free)}` : ''}` : ''}</small></div></div>
      ${chartSVG([{ pts: series('mem') }], { max: memTotal })}</div>
    <div class="card tile"><div class="metric"><div class="k"><span>Disk</span><span>${fmtBytes(diskTotal, 0)}</span></div>
      <div class="v">${s ? fmtBytes(s.disk_free) : '—'}<small>${s ? `free · ${pct(diskUsed, diskTotal).toFixed(0)}% used` : ''}</small></div></div>
      ${chartSVG([{ pts: series('disk') }], { max: diskTotal })}
      ${s ? `<div class="hint">read ${fmtRate(s.disk_read_bps)} · write ${fmtRate(s.disk_write_bps)}</div>` : ''}</div>
    <div class="card tile"><div class="metric"><div class="k"><span>Network</span><span class="legend-inline"><i class="dot-in"></i>in <i class="dot-out"></i>out</span></div>
      <div class="v">${s ? fmtRate(s.net_rx_bps) : '—'}<small>${s ? `in · ${fmtRate(s.net_tx_bps)} out` : ''}</small></div></div>
      ${chartSVG([{ pts: series('rx') }, { pts: series('tx'), color: 'var(--ok)' }])}</div>`;

  $('#vm-sys').innerHTML = s ? `<dl class="kv kv-wide">
      <dt>System</dt><dd>${esc(s.os)} · kernel ${esc(s.kernel)}</dd>
      <dt>Up for</dt><dd>${fmtUptime(s.uptime)}${s.reboot_required ? ' · <span class="warn-text">restart needed for updates</span>' : ''}</dd>
      <dt>Load</dt><dd>${s.load.join(' · ')} <span class="muted">(1, 5, 15 min)</span></dd>
      ${n.role !== 'controller' && S.ov?.coolify_connected ? `<dt>Coolify</dt><dd>${coolifyRow(n)}</dd>` : ''}
      <dt>History</dt><dd>${v.hist ? 'from Prometheus on macloud-control' : `<span class="muted">live only${v.histError ? ` (${esc(v.histError)})` : ''}</span>`}</dd>
    </dl>` : `<span class="muted">${started ? 'Reading the VM…' : 'No live data while the VM is stopped.'}</span>`;

  // ---- tabs
  const cs = s?.containers || [], sv = s?.services || [], ps = s?.ports || [];
  const failed = sv.filter((x) => x.active === 'failed').length;
  $('#vm-tabs').innerHTML = [['containers', `Containers${s ? ` (${cs.length})` : ''}`], ['services', `Services${s ? ` (${sv.length})` : ''}${failed ? ` · ${failed} failed` : ''}`],
    ['ports', 'Ports'], ['logs', 'Logs']].map(([id, l]) => `<button class="${v.tab === id ? 'on' : ''}" data-act="vm-tab" data-tab="${id}">${l}</button>`).join('');
  if (v.tab !== 'logs') $('#vm-tab').innerHTML = vmTabHTML();
  else if (!$('#vm-log')) { $('#vm-tab').innerHTML = vmLogsHTML(); }
}

function containerActions(c) {
  const running = c.state === 'running';
  return `<button class="btn sm ghost" data-act="vm-logs-for" data-src="container:${esc(c.name)}">Logs</button>
    ${running ? `<button class="btn sm ghost" data-act="vm-container" data-c="${esc(c.name)}" data-action="restart">Restart</button>
                 <button class="btn sm ghost" data-act="vm-container" data-c="${esc(c.name)}" data-action="stop">Stop</button>`
              : `<button class="btn sm ghost" data-act="vm-container" data-c="${esc(c.name)}" data-action="start">Start</button>`}`;
}

function vmTabHTML() {
  const v = S.vm; const s = v.stats;
  if (!s) return `<div class="card"><span class="muted">${v.error ? esc(v.error) : 'Reading the VM…'}</span></div>`;
  if (v.tab === 'containers') {
    if (s.containers_error) return `<div class="card"><span class="muted">Docker: ${esc(s.containers_error)}</span></div>`;
    if (!s.containers.length) return `<div class="empty"><h3>No containers yet</h3><p>Deploy an app to this VM in Coolify and its containers show up here.</p></div>`;
    const rows = [...s.containers].sort((a, b) => (a.group || '~').localeCompare(b.group || '~') || a.name.localeCompare(b.name));
    return `<div class="card table-card"><table class="tbl">
      <thead><tr><th>Container</th><th>State</th><th>CPU</th><th>Memory</th><th>Network in / out</th><th>Image</th><th></th></tr></thead>
      <tbody>${rows.map((c) => `<tr>
        <td><b class="selectable">${esc(c.name)}</b>${c.group ? `<div class="muted small">${esc(c.group)}</div>` : ''}</td>
        <td><span class="pill ${c.state === 'running' ? 'started' : c.state === 'restarting' ? 'busy' : c.state === 'exited' || c.state === 'dead' ? 'error' : 'plain'}">${esc(c.state)}</span><div class="muted small">${esc(c.status)}</div></td>
        <td>${esc(c.cpu || '—')}</td>
        <td>${esc((c.mem || '—').split(' / ')[0])}${c.mem_percent ? `<div class="muted small">${esc(c.mem_percent)}</div>` : ''}</td>
        <td>${esc(c.net || '—')}</td>
        <td class="mono small ellipsis" title="${esc(c.image)}">${esc(c.image)}</td>
        <td class="actions">${containerActions(c)}</td></tr>`).join('')}</tbody></table></div>`;
  }
  if (v.tab === 'services') {
    const rows = [...s.services].sort((a, b) => (a.active === 'failed' ? 0 : 1) - (b.active === 'failed' ? 0 : 1) || a.unit.localeCompare(b.unit));
    return `<div class="card table-card"><table class="tbl">
      <thead><tr><th>Service</th><th>State</th><th>Description</th><th></th></tr></thead>
      <tbody>${rows.map((x) => `<tr class="${x.active === 'failed' ? 'row-bad' : ''}">
        <td class="mono small selectable">${esc(x.unit)}</td>
        <td><span class="pill ${x.active === 'failed' ? 'error' : x.sub === 'running' ? 'started' : 'plain'}">${esc(x.sub)}</span></td>
        <td class="muted">${esc(x.description)}</td>
        <td class="actions"><button class="btn sm ghost" data-act="vm-logs-for" data-src="service:${esc(x.unit)}">Logs</button></td></tr>`).join('')}</tbody></table></div>`;
  }
  if (v.tab === 'ports') {
    return `<div class="card table-card"><table class="tbl">
      <thead><tr><th>Listening on</th><th>Program</th></tr></thead>
      <tbody>${s.ports.map((p) => `<tr><td class="mono small selectable">${esc(p.listen)}</td><td>${esc(p.process || '—')}</td></tr>`).join('')}</tbody></table>
      <p class="hint" style="padding:10px 14px">The firewall decides which of these other machines can reach. From the internet, only the Cloudflare Tunnel's routes are reachable.</p></div>`;
  }
  return '';
}

function vmLogsHTML() {
  const v = S.vm; const s = v.stats;
  const opts = [['system', 'System journal'], ['provision', 'macloud provisioning']]
    .concat((s?.containers || []).map((c) => [`container:${c.name}`, `Container: ${c.name}`]))
    .concat((s?.services || []).filter((x) => x.active === 'failed' || /docker|containerd|ssh|ufw|fail2ban|cloudflared|tailscale|node-exporter|unattended/.test(x.unit)).map((x) => [`service:${x.unit}`, `Service: ${x.unit}`]));
  if (!opts.some(([k]) => k === v.logSrc)) opts.push([v.logSrc, v.logSrc]);
  return `<div class="card logs-card">
    <div class="row wrap" style="margin-bottom:10px">
      <select id="vm-log-src" data-vmbind="logSrc">${opts.map(([k, l]) => `<option value="${esc(k)}" ${k === v.logSrc ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>
      <select id="vm-log-lines" data-vmbind="logLines">${[100, 300, 1000, 3000].map((n) => `<option value="${n}" ${n === v.logLines ? 'selected' : ''}>last ${n} lines</option>`).join('')}</select>
      <button class="btn sm" data-act="vm-logs-refresh" id="vm-log-btn">Refresh</button>
      <label class="row small"><input type="checkbox" data-vmbind="logAuto" ${v.logAuto ? 'checked' : ''}> Follow (every 5 s)</label>
      <span class="spacer"></span><span class="muted small" id="vm-log-state"></span>
    </div>
    <div class="log vm-log" id="vm-log"></div></div>`;
}

function vmRenderLogs(scroll = false) {
  const v = S.vm; const el = $('#vm-log'); if (!el) return;
  const stick = el.scrollTop + el.clientHeight >= el.scrollHeight - 30;
  $('#vm-log-state').textContent = v.logBusy ? 'Loading…' : v.logError ? '' : `${(v.logText.match(/\n/g) || []).length} lines`;
  if (v.logError) el.innerHTML = `<div class="l-bad">${esc(v.logError)}</div>`;
  else if (!v.logBusy || !el.textContent) {
    el.innerHTML = esc(v.logText || (v.logBusy ? '' : 'No log lines.')).split('\n').map((l) => {
      const c = /\b(error|fail(ed)?|fatal|panic|denied)\b/i.test(l) ? 'l-bad' : /\bwarn(ing)?\b/i.test(l) ? 'l-warn' : '';
      return `<div class="${c}">${l || '&nbsp;'}</div>`;
    }).join('');
  }
  if (scroll && (stick || !v.logShown)) { el.scrollTop = el.scrollHeight; v.logShown = true; }
}

// ------------------------------------------------------------------ actions
Object.assign(ACT, {
  'open-vm': (d) => openVM(d.vm),
  'vm-back': () => closeVM(),
  'vm-range': (d) => { S.vm.range = +d.min; S.vm.hist = null; renderVM(); vmLoadHistory(); },
  'vm-tab': (d) => {
    S.vm.tab = d.tab;
    if (d.tab === 'logs') { $('#vm-tab').innerHTML = vmLogsHTML(); vmRenderParts(); if (!S.vm.logText) vmLoadLogs(); else vmRenderLogs(true); }
    else vmRenderParts();
  },
  'vm-logs-for': (d) => {
    S.vm.tab = 'logs'; S.vm.logSrc = d.src; S.vm.logText = ''; S.vm.logShown = false;
    $('#vm-tab').innerHTML = vmLogsHTML(); vmRenderParts(); vmLoadLogs();
  },
  'vm-logs-refresh': () => vmLoadLogs(),
  'vm-container': async (d) => {
    await startJob('container', { name: S.vm.name, container: d.c, action: d.action });
    toast(`${d.action === 'stop' ? 'Stopping' : d.action === 'start' ? 'Starting' : 'Restarting'} ${d.c}…`);
  },
});

document.addEventListener('change', (e) => {
  const k = e.target.dataset?.vmbind; if (!k || !S.vm) return;
  if (k === 'logAuto') {
    S.vm.logAuto = e.target.checked;
    if (S.vm.logTimer) clearInterval(S.vm.logTimer);
    if (S.vm.logAuto) S.vm.logTimer = setInterval(vmLoadLogs, 5000);
    return;
  }
  S.vm[k] = k === 'logLines' ? +e.target.value : e.target.value;
  S.vm.logShown = false;
  vmLoadLogs();
});
