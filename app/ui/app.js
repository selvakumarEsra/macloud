/* macloud app — UI. Talks to the Rust side (window.__TAURI__) which runs the macloud CLI.
   No framework: views are rendered from state into HTML strings; clicks go through data-act. */
'use strict';

const TAURI = window.__TAURI__;
const invoke = TAURI ? TAURI.core.invoke : (cmd, args) => window.__MACLOUD_MOCK__.invoke(cmd, args);
const listen = TAURI ? TAURI.event.listen : (ev, fn) => window.__MACLOUD_MOCK__.listen(ev, fn);

const GB = 1024 ** 3;
const MAC_RESERVE_GB = 8; // keep for macOS itself
const COLORS = ['#2f62f5', '#17a05d', '#c7820a', '#9b51e0', '#e0457b', '#0ea5b7', '#7a8597', '#d97706'];

const S = {
  view: 'loading',
  info: null,
  ov: null,          // macloud overview
  stats: null,       // this Mac, live
  hist: [],          // CPU % history
  jobs: {},          // id → {id,title,kind,vm,lines,events,code,finished}
  menu: null,        // open "…" menu (vm name)
  modal: null,
  wiz: null,
  ovError: null,
  vm: null,          // the VM page (vm.js)
  quick: {},         // name → quick stats from inside each VM (dashboard cards)
  coolify: null,     // Coolify's servers: {servers:[{name,ip,uuid,reachable}]} or {error}
};

// ------------------------------------------------------------------ helpers
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const $ = (sel) => document.querySelector(sel);
const fmtGB = (b, d = 0) => (b / GB).toFixed(d);
const pct = (a, b) => (b > 0 ? Math.max(0, Math.min(100, (a / b) * 100)) : 0);
function fmtUptime(s) {
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
}
function toast(msg, kind = '') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = msg;
  $('#toasts').appendChild(el);
  setTimeout(() => el.remove(), kind === 'bad' || kind === 'warn' ? 7000 : 4000);
}
async function call(cmd, args) {
  try { return await invoke(cmd, args); }
  catch (e) { toast(String(e), 'bad'); throw e; }
}
const LOGO = `<div class="logo"><svg viewBox="0 0 24 24" fill="#fff"><path d="M7 14.5a4 4 0 0 1-.4-8A5.5 5.5 0 0 1 17 7.6a3.5 3.5 0 0 1 .5 6.9H7z"/><rect x="5" y="16" width="4" height="5" rx="1"/><rect x="10" y="16" width="4" height="5" rx="1"/><rect x="15" y="16" width="4" height="5" rx="1"/></svg></div>`;
const pillHTML = (n) => n.provisioned === 'failed' && n.state === 'started'
  ? '<span class="pill error">setup failed</span>'
  : `<span class="pill ${stateClass(n.state)}">${esc(n.state)}</span>`;
const stateClass = (st) => (['started', 'stopped', 'paused', 'starting', 'stopping'].includes(st) ? st : st === 'not created' ? 'plain' : 'busy');
const controlOf = (ov) => (ov?.nodes || []).find((n) => n.role === 'controller');
const workersOf = (ov) => (ov?.nodes || []).filter((n) => n.role !== 'controller');
const runningJob = (vm) => Object.values(S.jobs).find((j) => !j.finished && (j.vm === vm || (vm === controlOf(S.ov)?.name && j.kind === 'setup')));

// ------------------------------------------------------------------ job progress model
const MILESTONES = {
  setup: [
    ['mac', 'Prepare this Mac', /This Mac needs|Installing UTM|Generating SSH key|control VM/i],
    ['tunnel', 'Domain and Cloudflare Tunnel', /Cloudflare Tunnel|Public:|no Cloudflare Tunnel|has no domain/i],
    ['image', 'Ubuntu Server image', /Downloading Ubuntu|Using cached image/i],
    ['vm', 'Create the VM in UTM', /Creating VM '|VM created/i],
    ['provision', 'Install Docker, Coolify and monitoring', /Setting up the VM|VM is up/i],
    ['coolify', 'Connect Coolify', /Connecting macloud to Coolify|Connected to Coolify/i],
    ['proxy', "Start Coolify's proxy (web traffic)", /Coolify is validating|Waiting for Coolify to validate|Starting Coolify's proxy|Coolify proxy is running/i],
    ['agent', 'Mac metrics agent', /metrics agent|Mac agent running|macloud is ready/i],
  ],
  'new-node': [
    ['tunnel', 'Domain and Cloudflare Tunnel', /Created nodes|Static IP|Cloudflare Tunnel|Public:|has no domain/i],
    ['image', 'Ubuntu Server image', /Downloading Ubuntu|Using cached image/i],
    ['vm', 'Create the VM in UTM', /Creating VM '|VM created/i],
    ['provision', 'Install Docker and monitoring agent', /Setting up the VM|VM is up/i],
    ['coolify', 'Add to Coolify and Grafana', /to monitoring|to Coolify|isn't in Coolify/i],
    ['proxy', "Start Coolify's proxy (web traffic)", /Waiting for Coolify to validate|Starting Coolify's proxy|Coolify proxy is running/i],
  ],
};

function jobModel(job) {
  let ms = MILESTONES[job.kind];
  if (ms && job.noTunnel) ms = ms.filter(([id]) => id !== 'tunnel');   // public access skipped
  let cur = -1;
  const lines = job.lines || [];
  if (ms) {
    for (const line of lines) {
      ms.forEach(([, , re], i) => { if (i > cur && re.test(line)) cur = i; });
    }
  }
  let stage = null, download = null, boot = null;
  for (const l of lines) {
    const mm = /\[(\d+)\/(\d+)\]\s+(.+)$/.exec(l);
    if (mm && !/✓|✗/.test(l)) stage = { i: +mm[1], n: +mm[2], label: mm[3] };
  }
  for (const e of job.events || []) {
    if (e.t === 'stage') stage = e;
    if (e.t === 'download') download = e.pct;
    if (e.t === 'boot') boot = e.ip;
  }
  const lastStep = [...lines].reverse().find((l) => l.startsWith('==>'));
  const lastLog = [...(job.events || [])].reverse().find((e) => e.t === 'log');
  const err = [...lines].reverse().find((l) => /^\s*xx /.test(l));
  const failed = job.finished && job.code !== 0;
  // overall percent: milestones, with the provisioning stage / download filling in between
  let p = 0;
  if (ms) {
    const n = ms.length;
    p = (Math.max(cur, 0) / n) * 100;
    const id = ms[cur]?.[0];
    if (id === 'provision' && stage) p += ((stage.i - 1) / stage.n) * (100 / n);
    if (id === 'image' && download != null && download < 100) p += (download / 100) * (100 / n);
  }
  if (!ms && stage) p = ((stage.i - 1) / stage.n) * 100;
  if (job.finished && !failed) p = 100;
  let now = lastStep ? lastStep.replace(/^==>\s*/, '') : 'Starting…';
  if ((ms?.[cur]?.[0] === 'provision' || !ms) && stage && !job.finished) now = `Provisioning ${stage.i}/${stage.n}: ${stage.label}`;
  if (ms?.[cur]?.[0] === 'image' && download != null && download < 100) now = `Downloading Ubuntu… ${download}%`;
  if (job.finished) now = failed ? (err ? err.replace(/^\s*xx\s*/, '') : `Failed (exit ${job.code})`) : 'Done';
  return { ms, cur, stage, download, boot, p, now, detail: lastLog?.line || '', failed, err };
}

function progressHTML(job, compact = false) {
  const m = jobModel(job);
  const cls = m.failed ? 'bad' : job.finished ? 'ok' : (!m.ms && !m.stage) ? 'indet' : '';
  let h = `<div class="progress"><div class="bar ${cls}"><i style="width:${m.p.toFixed(1)}%"></i></div>
    <div class="now"><b>${esc(m.now)}</b>${!compact && m.detail && !job.finished ? `<span class="last mono">${esc(m.detail)}</span>` : ''}</div></div>`;
  if (!compact && m.ms) {
    h += `<ul class="checklist" style="margin-top:14px">` + m.ms.map(([, label], i) => {
      let ic = 'todo', mark = '';
      if (job.finished && !m.failed) { ic = 'ok'; mark = '✓'; }
      else if (i < m.cur) { ic = 'ok'; mark = '✓'; }
      else if (i === m.cur) { ic = m.failed ? 'bad' : 'run'; mark = m.failed ? '!' : ''; }
      else if (i === 0 && m.cur < 0 && !job.finished) { ic = 'run'; }
      const extra = i === m.cur && m.ms[i][0] === 'provision' && m.stage && !job.finished ? ` <span class="muted">· ${esc(m.stage.label)} (${m.stage.i}/${m.stage.n})</span>` : '';
      return `<li><span class="ic ${ic}">${mark}</span><span>${esc(label)}${extra}</span></li>`;
    }).join('') + `</ul>`;
  }
  return h;
}

function logHTML(job) {
  return (job.lines || []).slice(-600).map((l) => {
    const c = /^\s*✓/.test(l) ? 'l-ok' : /^\s*!!/.test(l) ? 'l-warn' : /^\s*(xx|✗)/.test(l) ? 'l-bad' : /^==>/.test(l) ? 'l-step' : '';
    return `<div class="${c}">${esc(l)}</div>`;
  }).join('');
}

// ------------------------------------------------------------------ data
async function refreshOverview() {
  try {
    S.ov = await invoke('overview');
    S.ovError = null;
  } catch (e) {
    S.ovError = String(e);
  }
}
async function refreshCoolify() {
  // which VMs are servers in Coolify (for "✓ Added to Coolify")
  if (!S.ov?.coolify_connected) { S.coolify = null; return; }
  try { S.coolify = await invoke('coolify_servers'); } catch (e) { S.coolify = { error: String(e) }; }
}
// Coolify status of a VM: 'ok' (added and validated), 'validating', 'unvalidated', 'none',
// or null when unknown (Coolify not connected or not reachable)
function coolifyState(n) {
  const list = S.coolify?.servers;
  if (!list || !n?.ip) return null;
  const sv = list.find((x) => x.ip === n.ip || x.name === n.name);
  if (!sv) return 'none';
  if (sv.validating) return 'validating';
  // older macloud CLIs don't report "usable": fall back to reachable
  return sv.reachable && sv.usable !== false ? 'ok' : 'unvalidated';
}
function coolifyAdding(n) {
  return Object.values(S.jobs).some((j) => !j.finished && j.vm === n.name && (j.kind === 'coolify-add' || j.kind === 'new-node'))
    || Object.values(S.jobs).some((j) => !j.finished && j.kind === 'coolify-sync');
}
function coolifyMenuItem(n) {
  if (n.role === 'controller' || !S.ov?.coolify_connected) return '';
  const st = coolifyState(n);
  if (st === 'ok') return `<div class="menu-note"><span class="ok-text">✓</span> Added to Coolify</div>`;
  if (coolifyAdding(n) || st === 'validating') return `<div class="menu-note muted">${st === 'none' ? 'Adding to' : 'Validating in'} Coolify…</div>`;
  const label = st === 'unvalidated' ? 'Validate in Coolify…' : 'Add to Coolify…';
  if (n.state !== 'started') return `<button disabled title="Start the VM first">${label}</button>`;
  return `<button data-act="coolify-add-dialog" data-vm="${esc(n.name)}">${label}</button>`;
}
// the VM page's Coolify row
function coolifyRow(n) {
  const st = coolifyState(n);
  const act = (label) => n.state === 'started' ? ` · <a data-act="coolify-add-dialog" data-vm="${esc(n.name)}">${label}</a>` : '';
  if (st === 'ok') return '<span class="ok-text">✓ Added to Coolify</span>';
  if (coolifyAdding(n) || st === 'validating') return '<span class="muted">Validating…</span>';
  if (st === 'unvalidated') return `<span class="warn-text">Added, not validated</span>${act('Validate in Coolify…')}`;
  if (st === 'none') return `<span class="muted">Not added</span>${act('Add to Coolify…')}`;
  return '<span class="muted">unknown (Coolify not reachable)</span>';
}

async function refreshQuick() {
  // real usage from inside each running VM, for the dashboard cards
  if (S.view !== 'dashboard') return;
  const nodes = (S.ov?.nodes || []).filter((n) => n.state === 'started');
  await Promise.all(nodes.map(async (n) => {
    try { const q = await invoke('vm_stats', { name: n.name, quick: true }); if (!q.error) S.quick[n.name] = q; } catch { /* keep last */ }
  }));
  if (S.view === 'dashboard') renderDash(true);
}

async function refreshStats() {
  try {
    S.stats = await invoke('mac_stats');
    S.hist.push(S.stats.cpu_percent);
    if (S.hist.length > 60) S.hist.shift();
  } catch (e) { /* keep last */ }
}

// a Cloudflare account ID found during the check (32 hex), else nothing: macloud then finds it itself
const validAccount = (a) => (/^[0-9a-f]{32}$/i.test(a || '') ? a : '');

async function startJob(kind, params) {
  const id = await call('start_job', { kind, params: params || null });
  S.jobs[id] = { id, kind, title: '', vm: params?.name || null, lines: [], events: [], finished: null, code: null };
  const full = await invoke('job', { id });
  if (full) Object.assign(S.jobs[id], full);
  render();
  return id;
}

// ------------------------------------------------------------------ boot
async function boot() {
  await listen('job-line', ({ payload }) => {
    const j = S.jobs[payload.id]; if (!j) return;
    j.lines.push(payload.line); if (j.lines.length > 4000) j.lines.shift();
    scheduleJobRender(payload.id);
  });
  await listen('job-event', ({ payload }) => {
    const j = S.jobs[payload.id]; if (!j) return;
    j.events.push(payload.event); scheduleJobRender(payload.id);
  });
  await listen('job-started', ({ payload }) => {
    if (!S.jobs[payload.id]) S.jobs[payload.id] = { ...payload, lines: [], events: [], finished: null, code: null };
    else Object.assign(S.jobs[payload.id], { title: payload.title });
  });
  await listen('job-done', async ({ payload }) => {
    const j = S.jobs[payload.id]; if (!j) return;
    j.finished = Date.now(); j.code = payload.code;
    onJobDone(j);
  });

  S.info = await invoke('app_info');
  for (const j of await invoke('jobs')) {
    const full = await invoke('job', { id: j.id });
    if (full) S.jobs[j.id] = full;
  }
  await Promise.all([refreshOverview(), refreshStats()]);
  await refreshCoolify();
  S.view = needsSetup() ? 'wizard' : 'dashboard';
  if (S.view === 'wizard') initWizard();
  render();
  setInterval(async () => { await refreshStats(); if (S.view === 'dashboard') renderDash(true); }, 2000);
  setInterval(async () => { if (S.view === 'dashboard' && !S.modal) { await refreshOverview(); renderDash(true); } }, 10000);
  refreshQuick(); setInterval(refreshQuick, 20000);
  setInterval(async () => { if (!S.modal) { await refreshCoolify(); render(); } }, 30000);
}

function needsSetup() {
  if (!S.info?.home_chosen) return true;
  if (!S.ov || !S.ov.configured) return true;
  const c = controlOf(S.ov);
  return !c || c.state === 'not created';
}

let jobRenderTimer = null;
function scheduleJobRender() {
  if (jobRenderTimer) return;
  jobRenderTimer = setTimeout(() => { jobRenderTimer = null; renderJobsLive(); }, 150);
}

async function onJobDone(j) {
  await refreshOverview();
  if (/^(coolify|new-node|destroy)/.test(j.kind)) await refreshCoolify();
  if (S.view === 'vm' && S.vm && (j.vm === S.vm.name || j.kind === 'setup')) { vmLoadStats(); }
  if (j.kind === 'setup') {
    if (j.code === 0) toast('macloud is ready', 'ok');
  } else if (j.kind === 'new-node') {
    toast(j.code === 0 ? `${j.vm} is ready and added to Coolify` : `Creating ${j.vm} failed`, j.code === 0 ? 'ok' : 'bad');
  } else if (j.code !== 0) {
    toast(`${j.title} failed`, 'bad');
  } else if (j.kind === 'destroy') {
    toast(`${j.vm} deleted`, 'ok');
    if (S.view === 'vm' && S.vm?.name === j.vm) { closeVM(); return; }
  } else if (j.kind === 'public-admin') {
    const c = controlOf(S.ov);
    if (j.code !== 0) toast('Public dashboards: see the log for what stopped it', 'bad');
    else if (c?.public_admin && c.admin_urls) toast(`Public: ${c.admin_urls.coolify.replace('https://', '')} and ${c.admin_urls.grafana.replace('https://', '')}. New DNS names can take a minute.`, 'ok');
    else toast('Coolify and Grafana are private again', 'ok');
  } else if (j.kind === 'coolify-add') {
    const ok = coolifyState((S.ov?.nodes || []).find((x) => x.name === j.vm)) === 'ok';
    toast(ok ? `${j.vm} is added to Coolify and validated` : `${j.vm} isn't validated in Coolify yet: see the log`, ok ? 'ok' : 'warn');
  } else if (j.kind === 'container') {
    toast(j.title.replace(/^(Starting|Stopping|Restarting)/, (m) => ({ Starting: 'Started', Stopping: 'Stopped', Restarting: 'Restarted' }[m])), 'ok');
  }
  render();
}

// ------------------------------------------------------------------ render root
function render() {
  if (S.view === 'wizard') renderWizard();
  else if (S.view === 'dashboard') renderDash();
  else if (S.view === 'vm') vmRenderParts();
  renderModal();
}

function renderJobsLive() {
  // cheap updates while jobs stream output
  if (S.view === 'wizard' && S.wiz?.step === 'install') renderWizard();
  if (S.view === 'dashboard') renderDash(true);
  if (S.view === 'vm' && document.activeElement?.tagName !== 'SELECT') vmRenderParts();
  if (S.modal?.type === 'job' || (S.modal?.type === 'create' && S.modal.jobId)) renderModal(true);
}

// ================================================================== WIZARD
const WIZ_STEPS = [
  ['welcome', 'Welcome'],
  ['mac', 'This Mac'],
  ['cloudflare', 'Domain & Cloudflare'],
  ['logins', 'Logins'],
  ['review', 'Review'],
  ['install', 'Install'],
];

function initWizard() {
  const c = controlOf(S.ov);
  S.wiz = {
    step: 'welcome',
    mode: S.info?.home_chosen ? 'existing' : 'new',
    homes: [],
    home: S.info?.home_chosen ? S.info.macloud_home : '',
    customHome: '',
    token: '',
    accountId: c?.cloudflare_account || '',
    useSavedToken: !!c?.cloudflare_token,
    domain: c?.domain || '',
    cf: null,
    cfBusy: false,
    skipCf: false,
    email: S.ov?.coolify_admin_email || '',
    password: '',
    password2: '',
    cpus: 2, memory: 6, disk: 100,
    jobId: Object.values(S.jobs).find((j) => j.kind === 'setup' && !j.finished)?.id || null,
    skipLogins: !!existingControl(),
  };
  if (S.wiz.jobId) S.wiz.step = 'install';
  invoke('detect_homes').then((h) => { S.wiz.homes = h; if (S.wiz.step === 'welcome') renderWizard(); });
}

const existingControl = () => { const c = controlOf(S.ov); return c && c.state !== 'not created' ? c : null; };
function wizSteps() {
  // an existing control VM already has its Coolify admin: skip "Logins" (decided before installing)
  return WIZ_STEPS.filter(([id]) => !(id === 'logins' && S.wiz.skipLogins));
}

function renderWizard() {
  const w = S.wiz;
  const steps = wizSteps();
  let idx = steps.findIndex(([id]) => id === w.step);
  const sj = S.jobs[w.jobId];
  if (w.step === 'install' && sj?.finished && sj.code === 0) idx = steps.length;
  const aside = `<aside>
      <div class="brand">${LOGO}<div><h2>macloud</h2><div class="muted" style="font-size:12px">Private cloud on your Mac</div></div></div>
      <ul class="steps">${steps.map(([id, label], i) => `<li class="${i < idx ? 'done' : i === idx ? 'on' : ''}"><span class="dot">${i < idx ? '✓' : i + 1}</span>${esc(label)}</li>`).join('')}</ul>
    </aside>`;
  const body = {
    welcome: wizWelcome, mac: wizMac, cloudflare: wizCloudflare, logins: wizLogins, review: wizReview, install: wizInstall,
  }[w.step]();
  const keepLogScroll = $('#setup-log') && $('#setup-log').scrollTop + $('#setup-log').clientHeight >= $('#setup-log').scrollHeight - 20;
  $('#app').innerHTML = `<div class="wizard">${aside}<section>${body}</section></div>`;
  const log = $('#setup-log'); if (log && (keepLogScroll || !log.dataset.seen)) { log.scrollTop = log.scrollHeight; log.dataset.seen = 1; }
}

function wizWelcome() {
  const w = S.wiz;
  const homes = w.homes.map((h) => `<label class="radio-card ${w.mode === 'existing' && w.home === h.path ? 'on' : ''}" data-act="wiz-pick-home" data-path="${esc(h.path)}">
      <h3 class="mono">${esc(h.path)}</h3><p class="muted">${h.nodes.length ? 'VMs: ' + esc(h.nodes.join(', ')) : 'macloud settings, no VMs yet'}</p></label>`).join('');
  return `<h1>Turn this Mac into a private cloud</h1>
    <p class="lead">macloud runs Ubuntu VMs in UTM, deploys your apps with Coolify, publishes each VM on its own domain through Cloudflare Tunnel, and watches everything with Grafana.</p>
    <label class="radio-card ${w.mode === 'new' ? 'on' : ''}" data-act="wiz-mode" data-mode="new">
      <h3>Set up a new private cloud</h3>
      <p class="muted">Creates <b>macloud-control</b> (Coolify, Grafana) on this Mac. Settings are kept in <span class="mono">${esc(S.info.default_home)}</span>.</p>
    </label>
    ${homes ? `<h3 style="margin:22px 0 10px">Or keep using an existing macloud folder</h3>${homes}` : ''}
    <details class="adv" ${w.mode === 'custom' ? 'open' : ''}><summary>Use another folder…</summary>
      <label class="field"><span>Folder with config.env and nodes/</span><input type="text" data-bind="customHome" placeholder="/Users/you/dev/mac-private-cloud" value="${esc(w.customHome)}"></label>
    </details>
    <div class="actions"><button class="btn primary lg" data-act="wiz-welcome-next">Continue</button></div>`;
}

function wizMac() {
  const host = S.ov?.host || { brew: false, missing: [] };
  const names = { utm: 'UTM (virtual machines)', qemu: 'qemu-img (disk images)', jq: 'jq (JSON tool)' };
  const items = [
    ['ok', `${esc(S.info.chip || 'Apple Silicon')} · ${esc(S.info.os_version || 'macOS')}`, `${S.stats ? fmtGB(S.stats.mem_total) : '?'} GB memory, ${S.stats?.cores || '?'} cores`],
    [host.brew ? 'ok' : 'bad', 'Homebrew', host.brew ? 'Installed' : 'Needed to install UTM and tools. Install it from brew.sh, then check again.'],
    ...['utm', 'qemu', 'jq'].map((k) => [host.missing.includes(k) ? 'warn' : 'ok', names[k], host.missing.includes(k) ? 'Will be installed during setup' : 'Installed']),
  ];
  return `<h1>Check this Mac</h1>
    <p class="lead">macloud needs a few tools. Anything missing is installed with Homebrew when setup starts.</p>
    <ul class="checklist">${items.map(([k, t, d]) => `<li><span class="ic ${k}">${k === 'ok' ? '✓' : k === 'bad' ? '✕' : '↓'}</span><div><b>${t}</b><div class="muted">${d}</div></div></li>`).join('')}</ul>
    ${host.missing.length ? `<div class="callout" style="margin-top:14px">Setup will also ask for your Mac password once, to keep the Mac awake and restart it after a power cut (so your VMs keep running).</div>` : ''}
    <div class="actions">
      <button class="btn" data-act="wiz-back">Back</button>
      ${host.brew ? `<button class="btn primary lg" data-act="wiz-next">Continue</button>` : `<button class="btn" data-act="open" data-url="https://brew.sh">Open brew.sh</button><button class="btn primary" data-act="wiz-recheck">Check again</button>`}
    </div>`;
}

function cfResultHTML(r, compact = false) {
  if (!r) return '';
  if (compact && r.ok) {
    return (r.apex
      ? `<div class="callout ok" style="margin-top:10px">✓ Routes <b>${esc(r.domain)}</b> and <b>*.${esc(r.domain)}</b> to this VM.</div>`
      : `<div class="callout ok" style="margin-top:10px">✓ Routes <b>${esc(r.domain)}</b> to this VM.</div>`)
      + (r.existing ? `<div class="callout warn">${esc(r.domain)} currently points to <span class="mono">${esc(r.existing)}</span>; that record is left alone.</div>` : '');
  }
  if (!r.ok && !r.zone) return `<div class="callout bad" style="margin-top:12px">${esc(r.error)}</div>`;
  const rows = [
    [r.tunnels ? 'ok' : 'bad', 'Token can manage Cloudflare Tunnels', r.tunnels ? '' : 'Add: Account › Cloudflare One Connector: cloudflared › Edit (older name: Cloudflare Tunnel)'],
    [r.zone ? 'ok' : 'bad', r.zone ? `${esc(r.zone)} is on your Cloudflare account` : 'Domain not found on this account', ''],
    [r.dns ? 'ok' : 'bad', 'Token can edit DNS', r.dns ? '' : `Add: Zone › DNS › Edit for ${esc(r.zone || 'the zone')}`],
  ];
  let h = `<ul class="checklist" style="margin-top:10px">${rows.map(([k, t, d]) => `<li><span class="ic ${k}">${k === 'ok' ? '✓' : '✕'}</span><div>${t}${d ? `<div class="muted">${d}</div>` : ''}</div></li>`).join('')}</ul>`;
  if (r.ok) {
    h += r.apex
      ? `<div class="callout ok" style="margin-top:8px">Routes <b>${esc(r.domain)}</b> and <b>*.${esc(r.domain)}</b> to this VM: every app you deploy as <span class="mono">name.${esc(r.domain)}</span> is online at once.</div>`
      : `<div class="callout ok" style="margin-top:8px">Routes <b>${esc(r.domain)}</b> to this VM (a name inside ${esc(r.zone)}, so no wildcard).</div>`;
    if (r.existing) h += `<div class="callout warn">${esc(r.domain)} currently points to <span class="mono">${esc(r.existing)}</span>. macloud leaves that record alone and routes <b>*.${esc(r.domain)}</b>; take over the domain later from the VM's menu.</div>`;
  } else if (r.error) h += `<div class="callout bad" style="margin-top:8px">${esc(r.error)}</div>`;
  return h;
}

function wizCloudflare() {
  const w = S.wiz;
  const c = controlOf(S.ov);
  const saved = c?.cloudflare_token;
  return `<h1>Domain for macloud-control</h1>
    <p class="lead">Every VM gets its own domain and its own Cloudflare Tunnel, so it's reachable from the internet without opening ports. Start with the control VM's domain.</p>
    ${saved ? `<label class="radio-card ${w.useSavedToken ? 'on' : ''}" data-act="wiz-token-mode" data-saved="1"><h3>Use the saved Cloudflare API token</h3><p class="muted">Found in your macloud settings.</p></label>
      <label class="radio-card ${!w.useSavedToken ? 'on' : ''}" data-act="wiz-token-mode" data-saved="0"><h3>Use a different token</h3></label>` : ''}
    ${!saved || !w.useSavedToken ? `<label class="field"><span>Cloudflare API token</span>
      <input type="password" data-bind="token" value="${esc(w.token)}" placeholder="Paste the token" autocomplete="off">
      <small>Cloudflare → My Profile → API Tokens → Create Custom Token with <b>Account › Cloudflare One Connector: cloudflared › Edit</b> (older name: Cloudflare Tunnel) and <b>Zone › DNS › Edit</b>. <a data-act="open" data-url="https://dash.cloudflare.com/profile/api-tokens">Open Cloudflare</a></small></label>` : ''}
    <label class="field"><span>Cloudflare Account ID</span>
      <input type="text" data-bind="accountId" value="${esc(w.accountId)}" placeholder="32 letters and digits, e.g. 9a7806061c88ada191ed06f989cc3dac" autocomplete="off" spellcheck="false">
      <small>Optional: macloud finds it from your domain. To enter it: Cloudflare dashboard → your domain → <b>Overview</b> → <b>API</b> → Account ID.</small></label>
    <label class="field"><span>Domain for macloud-control</span>
      <input type="text" data-bind="domain" value="${esc(w.domain)}" placeholder="e.g. mycloud.com">
      <small>A domain on your Cloudflare account. A whole domain (mycloud.com) also gets <b>*.mycloud.com</b> for apps; a subdomain (cloud.example.com) gets just that name.</small></label>
    <div class="row"><button class="btn" data-act="wiz-verify" ${w.cfBusy ? 'disabled' : ''}>${w.cfBusy ? '<span class="spinner" style="width:14px;height:14px;border-width:2px"></span> Checking…' : 'Verify with Cloudflare'}</button></div>
    ${cfResultHTML(w.cf)}
    <div class="actions">
      <button class="btn" data-act="wiz-back">Back</button>
      <button class="btn primary lg" data-act="wiz-cf-next" ${w.cf?.ok ? '' : 'disabled'}>Continue</button>
      <span class="spacer"></span>
      <a data-act="wiz-skip-cf" class="muted">Skip: no public access for now</a>
    </div>`;
}

function pwProblems(p) {
  const out = [];
  if (p.length < 8) out.push('8+ characters');
  if (!/[A-Z]/.test(p)) out.push('an uppercase letter');
  if (!/[a-z]/.test(p)) out.push('a lowercase letter');
  if (!/[0-9]/.test(p)) out.push('a digit');
  if (!/[^A-Za-z0-9]/.test(p)) out.push('a symbol');
  return out;
}

function wizLogins() {
  const w = S.wiz;
  const probs = pwProblems(w.password);
  const cores = S.stats?.cores || 8;
  const memGB = S.stats ? Math.floor(S.stats.mem_total / GB) : 16;
  return `<h1>Logins for Coolify and Grafana</h1>
    <p class="lead">Coolify (app deployments) and Grafana (monitoring) run on macloud-control. Both use this admin login.</p>
    <label class="field"><span>Admin email</span><input type="email" data-bind="email" value="${esc(w.email)}" placeholder="you@company.com"></label>
    <div class="grid3" style="grid-template-columns:1fr 1fr">
      <label class="field"><span>Password</span><input type="password" data-bind="password" value="${esc(w.password)}" autocomplete="new-password"></label>
      <label class="field"><span>Repeat password</span><input type="password" data-bind="password2" value="${esc(w.password2)}" autocomplete="new-password"></label>
    </div>
    <p class="hint" id="pw-hint">${w.password ? (probs.length ? `Needs ${probs.join(', ')} (Coolify's rule).` : (w.password !== w.password2 ? 'Passwords don’t match.' : '<span class="ok-text">✓ Strong enough</span>')) : 'Coolify needs 8+ characters with upper and lower case, a digit and a symbol.'}</p>
    <details class="adv"><summary>Control VM size</summary>
      <div class="grid3">
        <label class="field"><span>CPU cores</span><input type="number" min="1" max="${cores}" data-bind="cpus" value="${w.cpus}"></label>
        <label class="field"><span>Memory (GB)</span><input type="number" min="4" max="${memGB}" data-bind="memory" value="${w.memory}"></label>
        <label class="field"><span>Disk (GB)</span><input type="number" min="40" data-bind="disk" value="${w.disk}"></label>
      </div><p class="hint">2 cores, 6 GB and 100 GB are plenty for Coolify, Prometheus and Grafana. Your apps run on the VMs you create next.</p>
    </details>
    <div class="actions"><button class="btn" data-act="wiz-back">Back</button>
      <button class="btn primary lg" data-act="wiz-logins-next">Continue</button></div>`;
}

function wizReview() {
  const w = S.wiz;
  const ex = existingControl();
  const rows = [
    ['Settings folder', `<span class="mono">${esc(w.home || S.info.macloud_home)}</span>`],
    ['Control VM', ex ? `macloud-control (exists, ${esc(ex.ip || ex.state)})` : `macloud-control · ${w.cpus} cores · ${w.memory} GB · ${w.disk} GB disk · Ubuntu 26.04`],
    ['Domain', w.skipCf ? '<span class="muted">none for now</span>' : `${esc(w.domain)}${w.cf?.apex ? ` and *.${esc(w.domain)}` : ''}`],
    ['Coolify + Grafana login', ex ? '<span class="muted">unchanged</span>' : esc(w.email)],
    ['Installs', ex ? 'Cloudflare Tunnel connector, Coolify API access' : 'Docker, Coolify, Prometheus, Grafana, Alertmanager, cloudflared'],
  ];
  return `<h1>Ready to install</h1>
    <p class="lead">${ex ? 'macloud will connect to your existing control VM.' : 'This takes about 10–20 minutes, mostly downloading and installing inside the VM. You can leave it running.'}</p>
    <dl class="summary">${rows.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join('')}</dl>
    <div class="actions"><button class="btn" data-act="wiz-back">Back</button>
      <button class="btn primary lg" data-act="wiz-install">${ex ? 'Connect' : 'Install'}</button></div>`;
}

function wizInstall() {
  const j = S.jobs[S.wiz.jobId];
  if (!j) return `<div class="spinner"></div>`;
  const m = jobModel(j);
  const done = j.finished && j.code === 0;
  return `<h1>${done ? 'macloud is ready' : m.failed ? 'Setup stopped' : 'Setting up macloud'}</h1>
    <p class="lead">${done ? (j.noTunnel ? 'Coolify and Grafana are running on macloud-control. Add a domain for public access any time from its menu.' : 'Coolify, Grafana and the tunnel are running on macloud-control.') : m.failed ? 'Fix the problem below and try again: setup continues where it stopped.' : 'Live progress below. The VM keeps installing even if you close this window.'}</p>
    <div class="card">${progressHTML(j)}<div class="log" id="setup-log">${logHTML(j)}</div></div>
    <div class="actions">
      ${done ? `<button class="btn primary lg" data-act="wiz-finish">Open dashboard</button>` : ''}
      ${m.failed ? `<button class="btn" data-act="wiz-back-from-install">Change settings</button><button class="btn primary" data-act="wiz-install">Try again</button>` : ''}
    </div>`;
}

function wizGo(delta) {
  const steps = wizSteps().map(([id]) => id);
  const i = steps.indexOf(S.wiz.step);
  S.wiz.step = steps[Math.max(0, Math.min(steps.length - 1, i + delta))];
  renderWizard();
}

// ================================================================== DASHBOARD
function sparkSVG(vals) {
  if (vals.length < 2) return `<svg class="spark"></svg>`;
  const w = 300, h = 34, n = vals.length;
  const pts = vals.map((v, i) => [(i / (n - 1)) * w, h - (Math.min(100, v) / 100) * (h - 3) - 1.5]);
  const d = pts.map((p, i) => `${i ? 'L' : 'M'}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join('');
  return `<svg class="spark" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none">
    <path d="${d}L${w},${h}L0,${h}Z" fill="var(--accent-soft)"/><path d="${d}" fill="none" stroke="var(--accent)" stroke-width="1.6" vector-effect="non-scaling-stroke"/></svg>`;
}

function macCard() {
  const st = S.stats, info = S.info;
  if (!st) return `<div class="card"><div class="spinner"></div></div>`;
  const nodes = (S.ov?.nodes || []).filter((n) => n.state !== 'not created');
  const allocMem = nodes.reduce((a, n) => a + n.memory_mb * 1024 * 1024, 0);
  const allocCpu = nodes.reduce((a, n) => a + n.cpus, 0);
  const memSegs = nodes.map((n, i) => `<i style="width:${pct(n.memory_mb * 1024 * 1024, st.mem_total)}%;background:${COLORS[i % COLORS.length]}" title="${esc(n.name)}"></i>`).join('');
  const diskUsed = st.disk_total - st.disk_available;
  return `<div class="card">
    <div class="card-head"><div><h2>This Mac</h2><div class="sub">${[info.chip, info.model, info.os_version, `up ${fmtUptime(st.uptime)}`].filter(Boolean).map(esc).join(' · ')}</div></div></div>
    <div class="metrics">
      <div class="metric"><div class="k"><span>CPU</span><span>${st.cores} cores</span></div><div class="v">${st.cpu_percent.toFixed(0)}%<small>load ${st.load[0].toFixed(2)}</small></div>${sparkSVG(S.hist)}</div>
      <div class="metric"><div class="k"><span>Memory</span><span>${fmtGB(st.mem_total)} GB</span></div><div class="v">${fmtGB(st.mem_used, 1)} GB<small>used · ${fmtGB(st.mem_available, 1)} GB available</small></div>
        <div class="bar ${pct(st.mem_used, st.mem_total) > 90 ? 'bad' : pct(st.mem_used, st.mem_total) > 75 ? 'warn' : ''}"><i style="width:${pct(st.mem_used, st.mem_total)}%"></i></div>
        <div class="hint">Swap ${fmtGB(st.swap_used, 1)} GB</div></div>
      <div class="metric"><div class="k"><span>Disk</span><span>${fmtGB(st.disk_total)} GB</span></div><div class="v">${fmtGB(st.disk_available)} GB<small>free</small></div>
        <div class="bar ${pct(diskUsed, st.disk_total) > 90 ? 'bad' : pct(diskUsed, st.disk_total) > 80 ? 'warn' : ''}"><i style="width:${pct(diskUsed, st.disk_total)}%"></i></div></div>
      <div class="metric"><div class="k"><span>Given to VMs</span><span>${nodes.length} VM${nodes.length === 1 ? '' : 's'}</span></div><div class="v">${fmtGB(allocMem)} GB<small>RAM · ${allocCpu} vCPU of ${st.cores}</small></div>
        <div class="stack">${memSegs}</div>
        <div class="legend">${nodes.map((n, i) => `<span style="--c:${COLORS[i % COLORS.length]}">${esc(n.name)}</span>`).join('')}</div></div>
    </div></div>`;
}

function domainHTML(n, short = false) {
  if (!n.domain) return `<span class="muted">No domain · </span><a data-act="domain-dialog" data-vm="${esc(n.name)}">set one</a>`;
  if (n.tunnel === 'none' && n.state !== 'not created') {
    return `<span class="mono">${esc(n.domain)}</span> <span class="warn-text">· not public yet</span> · <a data-act="domain-dialog" data-vm="${esc(n.name)}">fix</a>`;
  }
  const wild = n.wildcard ? (short ? ` <span class="muted">+ *.${esc(n.domain)}</span>` : `<span class="muted"> · apps: *.${esc(n.domain)}</span>`) : '';
  return `<a data-act="open" data-url="https://${esc(n.domain)}">${esc(n.domain)}</a>${wild}`;
}

function menuHTML(n) {
  if (S.menu !== n.name) return '';
  const started = n.state === 'started';
  const isCtl = n.role === 'controller';
  return `<div class="menu">
    ${started ? `<button data-act="vm" data-vm="${esc(n.name)}" data-action="restart">Restart</button><button data-act="vm" data-vm="${esc(n.name)}" data-action="stop">Stop</button>`
      : `<button data-act="vm" data-vm="${esc(n.name)}" data-action="start">Start</button>`}
    ${['stopped', 'not created'].includes(n.state) ? '' : `<button class="danger" data-act="force-stop-dialog" data-vm="${esc(n.name)}">Force stop…</button>`}
    <button data-act="ssh" data-vm="${esc(n.name)}">Open SSH in Terminal</button>
    <hr>
    <button data-act="domain-dialog" data-vm="${esc(n.name)}">${n.domain ? 'Change domain…' : 'Set domain…'}</button>
    <button data-act="resize-dialog" data-vm="${esc(n.name)}">Resize…</button>
    <button data-act="capture" data-what="tunnel" data-vm="${esc(n.name)}">Tunnel and hostnames</button>
    ${isCtl && n.domain ? '<button data-act="public-dialog">Public dashboards…</button>' : ''}
    <button data-act="vm" data-vm="${esc(n.name)}" data-action="reprovision">Re-run provisioning</button>
    ${coolifyMenuItem(n)}
    <button data-act="capture" data-what="logs" data-vm="${esc(n.name)}">Provisioning log</button>
    <button data-act="capture" data-what="doctor" data-vm="${esc(n.name)}">Diagnose</button>
    ${isCtl ? '' : `<hr><button class="danger" data-act="destroy-dialog" data-vm="${esc(n.name)}">Delete VM…</button>`}
  </div>`;
}

function setupFailedBox(n) {
  if (n.provisioned !== 'failed' || runningJob(n.name)) return '';
  const act = n.role === 'controller' ? 'data-act="retry-setup"' : `data-act="vm" data-vm="${esc(n.name)}" data-action="reprovision"`;
  const detail = (n.provision_detail || '').replace(/^failed:\s*/, '');
  const dns = /\(exit 6\)|resolve|Temporary failure in name resolution/i.test(detail);
  const hint = dns ? ` <div style="margin-top:4px">The VM couldn't reach the internet (DNS lookup failed), usually a short network hiccup. On Wi-Fi bridging, Ethernet is more reliable.</div>` : '';
  return `<div class="callout bad" style="margin-top:12px"><b>Setup didn't finish.</b> <span class="mono" style="font-size:11.5px">${esc(detail)}</span>${hint}
    <div class="row" style="margin-top:8px"><button class="btn sm primary" ${act}>Retry setup</button>
    <button class="btn sm ghost" data-act="capture" data-what="logs" data-vm="${esc(n.name)}">Show log</button></div></div>`;
}

function jobBox(n) {
  const j = runningJob(n.name);
  if (!j) return setupFailedBox(n);
  return `<div class="jobbox" data-act="job" data-id="${esc(j.id)}">${progressHTML(j, true)}</div>`;
}

function controlCard() {
  const c = controlOf(S.ov);
  if (!c) return `<div class="card"><h2>macloud-control</h2><p class="muted" style="margin-top:8px">Not set up yet.</p></div>`;
  const ov = S.ov;
  return `<div class="card">
    <div class="card-head"><div class="grow"><div class="row"><h2>${esc(c.name)}</h2>${pillHTML(c)}</div>
      <div class="sub">Coolify · Grafana · Prometheus</div></div>
      <div class="menu-wrap"><button class="btn ghost icon-btn" data-act="menu" data-vm="${esc(c.name)}">•••</button>${menuHTML(c)}</div></div>
    <dl class="kv">
      <dt>Domain</dt><dd>${domainHTML(c, true)}</dd>
      <dt>LAN address</dt><dd class="mono selectable">${esc(c.ip || '—')}</dd>
      <dt>Coolify API</dt><dd>${ov.coolify_connected ? '<span class="ok-text">Connected</span> <span class="muted">· new VMs are added automatically</span>' : `<span class="warn-text">Not connected</span> · <a data-act="coolify-dialog">Connect</a>`}</dd>
      <dt>Resources</dt><dd>${c.cpus} vCPU · ${(c.memory_mb / 1024).toFixed(0)} GB · ${c.disk_gb} GB disk</dd>
      ${c.domain ? `<dt>Dashboards</dt><dd>${c.public_admin && c.admin_urls
        ? `<a data-act="open" data-url="${esc(c.admin_urls.coolify)}">${esc(c.admin_urls.coolify.replace('https://', ''))}</a> · <a data-act="open" data-url="${esc(c.admin_urls.grafana)}">${esc(c.admin_urls.grafana.replace('https://', ''))}</a> <a class="muted" data-act="public-dialog">change</a>`
        : `<span class="muted">Only on your network</span> · <a data-act="public-dialog">Make public…</a>`}</dd>` : ''}
    </dl>
    ${quickHTML(c)}
    <div class="links">
      <button class="btn primary sm" data-act="open" data-url="${esc(c.coolify_url)}" ${c.coolify_url && c.provisioned !== 'failed' ? '' : 'disabled'}>Open Coolify</button>
      <button class="btn sm" data-act="open" data-url="${esc(c.grafana_url)}" ${c.grafana_url && c.provisioned !== 'failed' ? '' : 'disabled'}>Open Grafana</button>
      <button class="btn ghost sm" data-act="capture" data-what="coolify-admin">Show login</button>
      <button class="btn ghost sm" data-act="open-vm" data-vm="${esc(c.name)}">Details</button>
    </div>
    ${jobBox(c)}
  </div>`;
}

function quickHTML(n) {
  const q = S.quick[n.name];
  if (!q || n.state !== 'started') return '';
  const mem = q.mem_total - q.mem_available, disk = q.disk_total - q.disk_free;
  const bar = (v, t) => `<span class="mini"><i style="width:${pct(v, t).toFixed(0)}%"></i></span>`;
  return `<div class="quick">
    <span>CPU ${bar(q.cpu_percent, 100)} ${q.cpu_percent.toFixed(0)}%</span>
    <span>RAM ${bar(mem, q.mem_total)} ${fmtGB(mem, 1)} GB</span>
    <span>Disk ${bar(disk, q.disk_total)} ${pct(disk, q.disk_total).toFixed(0)}%</span></div>`;
}

function vmCard(n, i) {
  return `<div class="card vm clickable" data-act="open-vm" data-vm="${esc(n.name)}" tabindex="0" role="button" aria-label="Open ${esc(n.name)}">
    <div class="card-head" style="margin-bottom:0"><div class="grow" style="min-width:0">
      <div class="row"><span style="width:9px;height:9px;border-radius:3px;background:${COLORS[(i + 1) % COLORS.length]}"></span><span class="name">${esc(n.name)}</span>${pillHTML(n)}</div>
      <div class="domain">${domainHTML(n)}</div></div>
      <div class="menu-wrap"><button class="btn ghost icon-btn" data-act="menu" data-vm="${esc(n.name)}">•••</button>${menuHTML(n)}</div></div>
    <div class="specs"><span><b>${n.cpus}</b> vCPU</span><span><b>${(n.memory_mb / 1024).toFixed(0)}</b> GB RAM</span><span><b>${n.disk_gb}</b> GB disk</span><span class="mono">${esc(n.ip || '')}</span></div>
    ${quickHTML(n)}
    ${jobBox(n)}
  </div>`;
}

function ghostCards() {
  // VMs being created (not in the overview yet)
  const known = new Set((S.ov?.nodes || []).filter((n) => n.state !== 'not created').map((n) => n.name));
  return Object.values(S.jobs).filter((j) => j.kind === 'new-node' && !j.finished && !known.has(j.vm)).map((j) => `
    <div class="card vm ghost"><div class="row"><span class="name">${esc(j.vm)}</span><span class="pill busy">creating</span></div>
      <div class="jobbox" data-act="job" data-id="${esc(j.id)}">${progressHTML(j, true)}</div></div>`).join('');
}

function renderDash(soft = false) {
  if (soft && (document.activeElement?.tagName === 'INPUT')) return;
  const ov = S.ov;
  const running = Object.values(S.jobs).filter((j) => !j.finished).length;
  const workers = workersOf(ov).filter((n) => n.state !== 'not created');
  const html = `<div class="dash">
    <div class="topbar" data-tauri-drag-region>
      <div class="title">${LOGO}<div><h1>macloud</h1></div><small>${esc(S.info.host_name)}</small></div>
      <span class="spacer" data-tauri-drag-region></span>
      <button class="btn ghost jobs-btn" data-act="jobs-dialog">Activity ${running ? `<span class="count">${running}</span>` : ''}</button>
      <button class="btn ghost" data-act="settings-dialog">Settings</button>
      <button class="btn primary" data-act="create-dialog">+ Create VM</button>
    </div>
    ${S.ovError ? `<div class="callout bad" style="margin-bottom:16px">${esc(S.ovError)}</div>` : ''}
    <div class="top-grid">${macCard()}${controlCard()}</div>
    <div class="section-head"><h2>Virtual machines</h2><span class="muted">${workers.length ? `${workers.length} running your apps` : ''}</span><span class="spacer"></span></div>
    ${workers.length || ghostCards() ? `<div class="vm-grid">${workers.map(vmCard).join('')}${ghostCards()}</div>`
      : `<div class="empty"><h3>No VMs yet</h3><p>Create a VM for your apps. It gets its own domain, Cloudflare Tunnel and is added to Coolify.</p>
         <button class="btn primary" style="margin-top:14px" data-act="create-dialog">+ Create VM</button></div>`}
  </div>`;
  $('#app').innerHTML = html;
}

// ================================================================== MODALS
function openModal(m) { S.modal = m; S.menu = null; renderModal(); }
function closeModal() { S.modal = null; renderModal(); if (S.view === 'dashboard') renderDash(true); }

function renderModal(soft = false) {
  const m = S.modal;
  const root = $('#modal');
  if (!m) { root.innerHTML = ''; return; }
  if (soft && m.type === 'create' && !m.jobId) return;
  const logEl = $('#job-log');
  const stick = !logEl || logEl.scrollTop + logEl.clientHeight >= logEl.scrollHeight - 20;
  const html = {
    create: modalCreate, job: modalJob, text: modalText, destroy: modalDestroy, 'coolify-add': modalCoolifyAdd, public: modalPublic, domain: modalDomain,
    coolify: modalCoolify, jobs: modalJobs, settings: modalSettings, resize: modalResize, 'force-stop': modalForceStop,
  }[m.type]();
  if (soft && root.firstChild && m.type !== 'job' && !(m.type === 'create' && m.jobId)) return;
  root.innerHTML = `<div class="overlay" data-act="overlay">${html}</div>`;
  const l2 = $('#job-log'); if (l2 && stick) l2.scrollTop = l2.scrollHeight;
}

function nextName() {
  const names = new Set((S.ov?.nodes || []).map((n) => n.name));
  for (let i = 1; i < 100; i++) { const n = `cloud-node-${String(i).padStart(2, '0')}`; if (!names.has(n)) return n; }
  return 'cloud-node';
}

function capacity() {
  const st = S.stats;
  const nodes = (S.ov?.nodes || []).filter((n) => n.state !== 'not created');
  const usedMB = nodes.reduce((a, n) => a + n.memory_mb, 0);
  const totalGB = st ? Math.floor(st.mem_total / GB) : 32;
  return { totalGB, freeGB: Math.max(0, totalGB - MAC_RESERVE_GB - Math.ceil(usedMB / 1024)), cores: st?.cores || 8, diskFreeGB: st ? Math.floor(st.disk_available / GB) : 500 };
}

function modalCreate() {
  const m = S.modal;
  if (m.jobId) {
    const j = S.jobs[m.jobId];
    const done = j?.finished && j.code === 0;
    return `<div class="dialog wide"><header><h2>${done ? `${esc(m.name)} is ready` : `Creating ${esc(m.name)}`}</h2><span class="spacer"></span></header>
      <div class="body">${j ? progressHTML(j) : ''}<div class="log" id="job-log">${j ? logHTML(j) : ''}</div>
      ${done ? `<div class="callout ok" style="margin-top:12px">${m.domain ? `Deploy apps in Coolify on server <b>${esc(m.name)}</b> with domains like <b>https://app.${esc(m.domain)}</b>.` : `Deploy apps in Coolify on server <b>${esc(m.name)}</b>.`}</div>` : ''}</div>
      <footer>${done ? `<button class="btn" data-act="open" data-url="${esc(controlOf(S.ov)?.coolify_url || '')}">Open Coolify</button>` : j?.finished ? `<button class="btn" data-act="capture" data-what="doctor" data-vm="${esc(m.name)}">Diagnose</button>` : '<span class="muted">You can close this: the VM keeps installing.</span>'}<span class="spacer"></span><button class="btn ${done ? 'primary' : ''}" data-act="close">${done ? 'Done' : 'Close'}</button></footer></div>`;
  }
  const cap = capacity();
  const ctl = controlOf(S.ov);
  const memWarn = m.memory > cap.freeGB;
  return `<div class="dialog"><header><h2>Create a VM</h2></header><div class="body">
    <label class="field"><span>Name</span><input type="text" data-mbind="name" value="${esc(m.name)}" placeholder="cloud-node-01"><small>Letters, digits and dashes. Also the server's name in Coolify.</small></label>
    <label class="field"><span>Domain</span><input type="text" data-mbind="domain" value="${esc(m.domain)}" placeholder="app1.com"><small>This VM's own domain on Cloudflare. A whole domain also gets <b>*.domain</b> for its apps.</small></label>
    <div class="field"><span style="font-weight:600;display:block;margin-bottom:6px">Cloudflare account</span>
      <div class="seg"><button class="${m.tokenMode === 'same' ? 'on' : ''}" data-act="m-token" data-mode="same">Same as ${esc(ctl?.name || 'macloud-control')}</button><button class="${m.tokenMode === 'own' ? 'on' : ''}" data-act="m-token" data-mode="own">Another account</button></div>
      ${m.tokenMode === 'own' ? `<input type="password" style="margin-top:8px" data-mbind="token" value="${esc(m.token)}" placeholder="Cloudflare API token for this domain" autocomplete="off">
        <input type="text" style="margin-top:8px" data-mbind="account" value="${esc(m.account)}" placeholder="Account ID (optional, 32 letters and digits)" autocomplete="off" spellcheck="false">
        <small class="hint">Optional: macloud finds it from your domain. To enter it: Cloudflare dashboard → your domain → <b>Overview</b> → <b>API</b> → Account ID.</small>` : ''}
    </div>
    <div class="row" style="margin-bottom:6px"><button class="btn sm" data-act="m-verify" ${m.cfBusy || !m.domain ? 'disabled' : ''}>${m.cfBusy ? 'Checking…' : 'Verify domain'}</button></div>
    ${m.cf ? cfResultHTML(m.cf, true) : ''}
    <h3 style="margin:18px 0 10px">Size</h3>
    <div class="size-row"><span>CPU</span><input type="range" min="1" max="${cap.cores}" data-mbind="cpus" value="${m.cpus}"><output>${m.cpus} vCPU</output></div>
    <div class="size-row"><span>Memory</span><input type="range" min="2" max="${Math.max(2, cap.totalGB - MAC_RESERVE_GB)}" data-mbind="memory" value="${m.memory}"><output>${m.memory} GB</output></div>
    <div class="size-row"><span>Disk</span><input type="range" min="40" max="${Math.max(40, Math.min(4000, cap.diskFreeGB))}" step="10" data-mbind="disk" value="${m.disk}"><output>${m.disk} GB</output></div>
    <p class="hint">${cap.freeGB} GB of memory is not yet given to a VM (keeping ${MAC_RESERVE_GB} GB for macOS). Disks are sparse: they only use what's written.</p>
    ${memWarn ? `<div class="callout warn" style="margin-top:8px">That's more memory than is free. The Mac will swap and every VM slows down.</div>` : ''}
    <div class="callout" style="margin-top:12px">Installs Ubuntu 26.04, Docker, the Cloudflare Tunnel connector and monitoring agents, then adds the VM to Coolify and Grafana. About 5–10 minutes.</div>
  </div><footer><button class="btn" data-act="close">Cancel</button><button class="btn primary" data-act="m-create">Create VM</button></footer></div>`;
}

function modalForceStop() {
  const m = S.modal;
  const n = (S.ov?.nodes || []).find((x) => x.name === m.vm);
  return `<div class="dialog"><header><h2>Force stop ${esc(m.vm)}?</h2></header><div class="body">
    <p>This powers the VM off at once, like pulling the plug. <b>Anything its apps haven't saved is lost</b>, and databases may need to recover. Use it only if Stop doesn't work.</p>
    ${n?.autostart ? `<div class="callout" style="margin-top:12px">Autostart is on, so ${esc(m.vm)} starts again within 5 minutes.</div>` : ''}
  </div><footer><button class="btn" data-act="close">Cancel</button><button class="btn danger solid" data-act="m-force-stop">Force stop</button></footer></div>`;
}

function modalResize() {
  const m = S.modal; const cap = capacity();
  if (m.busy) return `<div class="dialog"><header><h2>Resize ${esc(m.vm)}</h2></header><div class="body"><div class="spinner"></div><p class="hint">Reading the VM's current size from UTM…</p></div>
    <footer><button class="btn" data-act="close">Cancel</button></footer></div>`;
  const n = (S.ov?.nodes || []).find((x) => x.name === m.vm);
  const running = n && n.state !== 'stopped';
  const changed = m.cpus !== m.cpus0 || m.memory !== m.memory0 || m.disk !== m.disk0;
  const memMax = Math.max(m.memory0, 2, cap.totalGB - MAC_RESERVE_GB);
  const diskMax = Math.max(m.disk0, Math.min(4000, m.disk0 + cap.diskFreeGB));
  const memWarn = m.memory - m.memory0 > cap.freeGB;
  return `<div class="dialog"><header><h2>Resize ${esc(m.vm)}</h2></header><div class="body">
    <div class="size-row"><span>CPU</span><input type="range" min="1" max="${Math.max(cap.cores, m.cpus0)}" data-mbind="cpus" value="${m.cpus}"><output>${m.cpus} vCPU</output></div>
    <div class="size-row"><span>Memory</span><input type="range" min="1" max="${memMax}" data-mbind="memory" value="${m.memory}"><output>${m.memory} GB</output></div>
    <div class="size-row"><span>Disk</span><input type="range" min="${m.disk0}" max="${diskMax}" step="10" data-mbind="disk" value="${m.disk}"><output>${m.disk} GB</output></div>
    <p class="hint">Now: ${m.cpus0} vCPU · ${m.memory0} GB RAM · ${m.disk0} GB disk. A disk can only grow, and it can't be made smaller again.</p>
    ${m.unread ? `<div class="callout warn" style="margin-top:8px">Couldn't read ${esc(m.unread)} from UTM. Showing the size macloud has saved, which may be out of date.</div>` : ''}
    ${memWarn ? `<div class="callout warn" style="margin-top:8px">That's more memory than is free. The Mac will swap and every VM slows down.</div>` : ''}
    ${running ? `<div class="callout" style="margin-top:12px">${esc(m.vm)} is shut down for the resize and started again. Its apps are offline for a few minutes.</div>
      <label class="check" style="display:flex;gap:8px;align-items:center;margin-top:12px"><input type="checkbox" data-mbind="force" ${m.force ? 'checked' : ''}><span>If it doesn't shut down within 2 minutes, power it off (unsaved data in the VM is lost)</span></label>`
      : `<div class="callout" style="margin-top:12px">${esc(m.vm)} is stopped: the new size applies when it starts.</div>`}
  </div><footer><button class="btn" data-act="close">Cancel</button><button class="btn primary" data-act="m-resize" ${changed ? '' : 'disabled'}>Resize</button></footer></div>`;
}

function modalJob() {
  const j = S.jobs[S.modal.id];
  if (!j) return `<div class="dialog"><div class="body">Job not found.</div><footer><button class="btn" data-act="close">Close</button></footer></div>`;
  return `<div class="dialog wide"><header><h2>${esc(j.title)}</h2><span class="spacer"></span>${j.finished ? `<span class="pill ${j.code === 0 ? 'started' : 'error'}">${j.code === 0 ? 'done' : 'failed'}</span>` : '<span class="pill busy">running</span>'}</header>
    <div class="body">${progressHTML(j)}<div class="log" id="job-log">${logHTML(j)}</div></div>
    <footer><button class="btn" data-act="close">Close</button></footer></div>`;
}

function modalText() {
  const m = S.modal;
  return `<div class="dialog wide"><header><h2>${esc(m.title)}</h2></header><div class="body">${m.busy ? '<div class="spinner"></div>' : `<pre class="selectable">${esc(m.text)}</pre>`}</div>
    <footer><button class="btn" data-act="close">Close</button></footer></div>`;
}

function modalDestroy() {
  const m = S.modal;
  return `<div class="dialog"><header><h2>Delete ${esc(m.vm)}?</h2></header><div class="body">
    <p>This deletes the VM and <b>everything on its disk</b>, including app databases. It's removed from Coolify and Grafana, and its Cloudflare Tunnel and DNS records are deleted.</p>
    <label class="field" style="margin-top:14px"><span>Type <span class="mono">${esc(m.vm)}</span> to confirm</span><input type="text" data-mbind="confirm" value="${esc(m.confirm)}" autocomplete="off"></label>
  </div><footer><button class="btn" data-act="close">Cancel</button><button class="btn danger solid" data-act="m-destroy" ${m.confirm === m.vm ? '' : 'disabled'}>Delete VM</button></footer></div>`;
}

function modalCoolifyAdd() {
  const m = S.modal;
  const n = (S.ov?.nodes || []).find((x) => x.name === m.vm) || {};
  if (coolifyState(n) === 'unvalidated') {
    return `<div class="dialog"><header><h2>Validate ${esc(m.vm)} in Coolify?</h2></header><div class="body">
    <p><b>${esc(m.vm)}</b> is already a server in Coolify, but Coolify hasn't validated it, so you can't deploy to it yet.</p>
    <p>Coolify will check its SSH connection and Docker on the VM, then start its proxy (Traefik) on ports 80 and 443.
      If the first check fails, macloud tries again up to 3 times.</p>
    <p class="muted">Nothing already running on the VM is removed.</p>
  </div><footer><button class="btn" data-act="close">Cancel</button><button class="btn primary" data-act="m-coolify-add">Validate in Coolify</button></footer></div>`;
  }
  return `<div class="dialog"><header><h2>Add ${esc(m.vm)} to Coolify?</h2></header><div class="body">
    <p>Coolify on macloud-control will manage <b>${esc(m.vm)}</b>${n.ip ? ` (<span class="mono">${esc(n.ip)}</span>)` : ''} as a server, so you can deploy apps to it.</p>
    <ul class="plain-list">
      <li>Coolify's SSH key is added for <span class="mono">root</span> on the VM.</li>
      <li>Coolify starts its proxy (Traefik) on ports 80 and 443. Anything else already listening on those ports on this VM will stop working.</li>
      ${n.domain ? `<li>New apps get addresses like <b>https://app.${esc(n.domain)}</b>.</li>` : ''}
    </ul>
    <p class="muted">Nothing already running on the VM is removed.</p>
  </div><footer><button class="btn" data-act="close">Cancel</button><button class="btn primary" data-act="m-coolify-add">Add to Coolify</button></footer></div>`;
}

// ---- public dashboards (Coolify + Grafana through macloud-control's domain)
const ADMIN_PW_RULE = '12+ characters with upper and lower case, a digit and a symbol. No spaces, quotes, $, \\ or #.';
function adminPwProblem(pw, again, vm) {
  if (!pw) return 'Enter a new password';
  if (pw.length < 12) return 'At least 12 characters';
  if (!/[A-Z]/.test(pw) || !/[a-z]/.test(pw) || !/[0-9]/.test(pw) || !/[^A-Za-z0-9]/.test(pw)) return 'Use upper and lower case, a digit and a symbol';
  if (/[\s'"$\\`#]/.test(pw)) return 'No spaces, quotes, $, \\ or #';
  if (vm && pw.toLowerCase().includes(vm.toLowerCase())) return 'Don’t use the VM name';
  if (pw !== again) return 'The two passwords don’t match';
  return '';
}
function modalPublic() {
  const m = S.modal; const st = m.status; const c = controlOf(S.ov) || {};
  const foot = (btn) => `</div><footer><button class="btn" data-act="close">${btn ? 'Cancel' : 'Close'}</button>${btn || ''}</footer></div>`;
  let body = `<div class="dialog"><header><h2>Public dashboards</h2></header><div class="body">`;
  if (!st) return body + '<p class="muted">Checking the Grafana and Coolify logins…</p>' + foot();
  if (st.error) return body + `<div class="callout bad">${esc(st.error)}</div>` + foot();
  if (!st.tunnel) return body + `<p>${esc(c.name)} needs a domain with a working Cloudflare Tunnel first.</p>` + foot();
  if (st.public) {
    return body + `<p>Coolify and Grafana are on the internet:</p>
      <dl class="kv"><dt>Coolify</dt><dd><a data-act="open" data-url="${esc(st.coolify_url)}">${esc(st.coolify_url)}</a></dd>
      <dt>Grafana</dt><dd><a data-act="open" data-url="${esc(st.grafana_url)}">${esc(st.grafana_url)}</a> <span class="muted">(user ${esc(st.grafana_user)})</span></dd></dl>
      <p class="muted" style="margin-top:10px">Making them private removes both addresses. They stay available on your network.</p>`
      + foot('<button class="btn danger" data-act="p-off">Make private</button>');
  }
  const need = (k) => st[k] === 'default';
  const field = (k, label) => `<div class="field" style="margin-top:14px"><span style="font-weight:600;display:block;margin-bottom:6px">${label}</span>
      ${need(k) ? `<p class="hint" style="margin:0 0 6px"><span class="warn-text">Still the default password.</span> Set a new one:</p>` : `<p class="hint" style="margin:0 0 6px"><span class="ok-text">✓ Not the default password.</span> ${m['ch_' + k] ? '' : `<a data-act="p-change" data-k="${k}">Change it too</a>`}</p>`}
      ${need(k) || m['ch_' + k] ? `<input type="password" data-mbind="${k}_pw" value="${esc(m[k + '_pw'] || '')}" placeholder="New password" autocomplete="new-password">
        <input type="password" style="margin-top:8px" data-mbind="${k}_again" value="${esc(m[k + '_again'] || '')}" placeholder="Repeat it" autocomplete="new-password">` : ''}
    </div>`;
  const problems = ['grafana', 'coolify'].filter((k) => need(k) || m['ch_' + k]).map((k) => adminPwProblem(m[k + '_pw'], m[k + '_again'], c.name)).filter(Boolean);
  return body + `<p>Publishes <b>${esc(st.coolify_url)}</b> and <b>${esc(st.grafana_url)}</b> through ${esc(c.name)}'s Cloudflare Tunnel.
      Anyone on the internet can reach their login pages, so both need strong passwords.</p>
    ${field('grafana', `Grafana <span class="muted" style="font-weight:400">(user ${esc(st.grafana_user)})</span>`)}
    ${field('coolify', 'Coolify admin')}
    <p class="hint" style="margin-top:10px">${ADMIN_PW_RULE} Save the new passwords in your password manager.</p>
    <p class="hint" id="p-problem">${problems.length ? esc(problems[0]) : ''}</p>`
    + foot(`<button class="btn primary" data-act="p-on" ${problems.length ? 'disabled' : ''}>Publish</button>`);
}

function modalDomain() {
  const m = S.modal;
  const n = (S.ov?.nodes || []).find((x) => x.name === m.vm);
  return `<div class="dialog"><header><h2>Domain for ${esc(m.vm)}</h2></header><div class="body">
    ${n?.domain && n.tunnel === 'none' ? `<p class="muted" style="margin-bottom:12px"><b>${esc(n.domain)}</b> has no Cloudflare Tunnel yet (setting it up failed earlier). Verify, then save: macloud creates the tunnel and installs it on the running VM.</p>`
      : n?.domain ? `<p class="muted" style="margin-bottom:12px">Now: <b>${esc(n.domain)}</b>. Changing it moves the tunnel's routes and DNS records; the VM keeps running.</p>` : '<p class="muted" style="margin-bottom:12px">Gives this VM its own Cloudflare Tunnel and public address.</p>'}
    <label class="field"><span>Domain</span><input type="text" data-mbind="domain" value="${esc(m.domain)}" placeholder="app1.com"><small>This VM's own domain on Cloudflare. A whole domain also gets <b>*.domain</b> for its apps.</small></label>
    <div class="field"><span style="font-weight:600;display:block;margin-bottom:6px">Cloudflare account</span>
      ${n?.cloudflare_token ? `<div class="seg"><button class="${m.tokenMode === 'same' ? 'on' : ''}" data-act="d-token" data-mode="same">Current account</button><button class="${m.tokenMode === 'own' ? 'on' : ''}" data-act="d-token" data-mode="own">Another account</button></div>`
        : `<p class="hint" style="margin:0 0 2px">${esc(m.vm)} has no Cloudflare API token yet. Add one for this domain's account:</p>`}
      ${m.tokenMode === 'own' ? `<input type="password" style="margin-top:8px" data-mbind="token" value="${esc(m.token)}" placeholder="Cloudflare API token for this domain" autocomplete="off">
        <input type="text" style="margin-top:8px" data-mbind="account" value="${esc(m.account)}" placeholder="Account ID (optional, 32 letters and digits)" autocomplete="off" spellcheck="false">
        <small class="hint">Optional: macloud finds it from your domain. To enter it: Cloudflare dashboard → your domain → <b>Overview</b> → <b>API</b> → Account ID.</small>
        ${n?.tunnel === 'api' ? `<div class="callout warn" style="margin-top:8px">${esc(m.vm)}'s tunnel is in its current account. macloud deletes it there and creates a new one in the other account; public addresses are down for about a minute.</div>` : ''}` : ''}
    </div>
    <div class="row" style="margin-top:10px"><button class="btn sm" data-act="d-verify" ${m.cfBusy || !m.domain || (m.tokenMode === 'own' && !m.token.trim()) ? 'disabled' : ''}>${m.cfBusy ? 'Checking…' : 'Verify domain'}</button></div>
    ${cfResultHTML(m.cf, true)}
    ${m.cf?.existing ? `<label class="row" style="margin-top:10px"><input type="checkbox" data-mbind="force" ${m.force ? 'checked' : ''}> Point ${esc(m.domain)} at this VM (replaces the existing record)</label>` : ''}
  </div><footer><button class="btn" data-act="close">Cancel</button><button class="btn primary" data-act="d-save" ${m.cf?.ok ? '' : 'disabled'}>Save domain</button></footer></div>`;
}

function modalCoolify() {
  const m = S.modal;
  return `<div class="dialog"><header><h2>Connect Coolify</h2></header><div class="body">
    <p>macloud uses Coolify's API to add every new VM as a server. It can create its own API token inside Coolify, or use one you paste.</p>
    <div class="row" style="margin:14px 0"><button class="btn primary" data-act="c-auto">Connect automatically</button></div>
    <details class="adv"><summary>Paste a token instead</summary>
      <p class="hint" style="margin-bottom:8px">Coolify → Keys &amp; Tokens → API Tokens → create one with permission <b>root</b>. Also turn on Settings → Advanced → API Access.</p>
      <input type="password" data-mbind="token" value="${esc(m.token)}" placeholder="1|abc…" autocomplete="off">
      <div class="row" style="margin-top:10px"><button class="btn" data-act="c-token" ${m.token ? '' : 'disabled'}>Use this token</button></div>
    </details>
  </div><footer><button class="btn" data-act="close">Close</button></footer></div>`;
}

function modalJobs() {
  const list = Object.values(S.jobs).sort((a, b) => (b.started || 0) - (a.started || 0));
  return `<div class="dialog"><header><h2>Activity</h2></header><div class="body">
    ${list.length ? list.map((j) => `<div class="jobbox" style="margin-bottom:8px;padding:10px;border:1px solid var(--line);border-radius:9px;cursor:pointer" data-act="job" data-id="${esc(j.id)}">
      <div class="row"><b>${esc(j.title)}</b><span class="spacer"></span>${j.finished ? `<span class="pill ${j.code === 0 ? 'started' : 'error'}">${j.code === 0 ? 'done' : 'failed'}</span>` : '<span class="pill busy">running</span>'}</div>
      ${progressHTML(j, true)}</div>`).join('') : '<p class="muted">Nothing yet. Long tasks (creating VMs, setup) show up here.</p>'}
  </div><footer><button class="btn" data-act="close">Close</button></footer></div>`;
}

function modalSettings() {
  const ov = S.ov || {};
  return `<div class="dialog"><header><h2>Settings</h2></header><div class="body">
    <dl class="summary">
      <div><dt>Settings folder</dt><dd class="mono selectable">${esc(S.info.macloud_home)} <a data-act="reveal">Show</a></dd></div>
      <div><dt>macloud CLI</dt><dd class="mono selectable">${esc(S.info.cli)}</dd></div>
      <div><dt>Version</dt><dd>${esc(ov.version || S.info.version)}</dd></div>
      <div><dt>Coolify API</dt><dd>${ov.coolify_connected ? 'Connected' : '<a data-act="coolify-dialog">Connect</a>'}</dd></div>
      <div><dt>Mac metrics agent</dt><dd>${ov.mac_agent ? 'Running' : '<a data-act="job-start" data-kind="mac-agent">Enable</a>'}</dd></div>
    </dl>
    <p class="hint" style="margin-top:12px">The CLI works in Terminal too: <span class="mono selectable">MACLOUD_HOME="${esc(S.info.macloud_home)}" ${esc(S.info.cli)} list</span></p>
  </div><footer><button class="btn" data-act="job-start" data-kind="coolify-sync">Add all VMs to Coolify</button><button class="btn" data-act="rerun-setup">Re-run setup</button><span class="spacer"></span><button class="btn" data-act="close">Close</button></footer></div>`;
}

// ================================================================== ACTIONS
const ACT = {
  // ---- wizard
  'wiz-mode': (d) => { S.wiz.mode = d.mode; renderWizard(); },
  'wiz-pick-home': (d) => { S.wiz.mode = 'existing'; S.wiz.home = d.path; renderWizard(); },
  'wiz-welcome-next': async () => {
    const w = S.wiz;
    let path = null;
    if (w.customHome.trim()) path = w.customHome.trim();
    else if (w.mode === 'existing' && w.home) path = w.home;
    const home = await call('use_home', { path });
    w.home = home;
    S.info = await invoke('app_info');
    await refreshOverview();
    if (S.ovError) { toast(S.ovError, 'bad'); return; }
    const c = controlOf(S.ov);
    w.domain = w.domain || c?.domain || '';
    w.useSavedToken = !!c?.cloudflare_token;
    w.accountId = w.accountId || c?.cloudflare_account || '';
    w.email = w.email || S.ov.coolify_admin_email || '';
    w.skipLogins = !!existingControl();
    // an existing, fully set-up fleet goes straight to the dashboard
    if (existingControl() && c.domain && S.ov.coolify_connected) { S.view = 'dashboard'; render(); return; }
    wizGo(1);
  },
  'wiz-recheck': async () => { await refreshOverview(); renderWizard(); },
  'wiz-next': () => wizGo(1),
  'wiz-back': () => wizGo(-1),
  'wiz-token-mode': (d) => { S.wiz.useSavedToken = d.saved === '1'; S.wiz.cf = null; renderWizard(); },
  'wiz-verify': async () => {
    const w = S.wiz;
    w.domain = w.domain.trim().toLowerCase();
    if (!w.domain) { toast('Enter a domain', 'bad'); return; }
    if (!(w.useSavedToken && controlOf(S.ov)?.cloudflare_token) && !w.token.trim()) { toast('Paste the Cloudflare API token', 'bad'); return; }
    w.cfBusy = true; renderWizard();
    try {
      w.accountId = w.accountId.trim();
      w.cf = await invoke('cf_check', { domain: w.domain, token: w.useSavedToken ? null : w.token, node: controlOf(S.ov)?.name || 'macloud-control', account: w.accountId || null });
      // the account ID Cloudflare confirmed (found from the domain if left empty)
      if (w.cf?.ok && w.cf.account_id && !w.accountId) w.accountId = w.cf.account_id;
    } catch (e) { w.cf = { ok: false, error: String(e) }; }
    w.cfBusy = false; renderWizard();
  },
  'wiz-cf-next': () => { S.wiz.skipCf = false; wizGo(1); },
  'wiz-skip-cf': () => { S.wiz.skipCf = true; S.wiz.cf = null; wizGo(1); },
  'wiz-logins-next': () => {
    const w = S.wiz;
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(w.email)) { toast('Enter a valid email', 'bad'); return; }
    const p = pwProblems(w.password);
    if (p.length) { toast(`Password needs ${p.join(', ')}`, 'bad'); return; }
    if (w.password !== w.password2) { toast('Passwords don’t match', 'bad'); return; }
    wizGo(1);
  },
  'wiz-install': async () => {
    const w = S.wiz;
    const ctl = controlOf(S.ov)?.name || 'macloud-control';
    const items = [];
    if (!existingControl()) {
      items.push({ key: 'COOLIFY_ADMIN_EMAIL', value: w.email.trim() });
      items.push({ key: 'COOLIFY_ADMIN_PASSWORD', value: w.password });
      items.push({ key: 'GRAFANA_ADMIN_USER', value: 'admin' });
      items.push({ key: 'GRAFANA_ADMIN_PASSWORD', value: w.password });
      items.push({ key: 'CONTROL_CPUS', value: String(w.cpus) });
      items.push({ key: 'CONTROL_MEMORY_MB', value: String(w.memory * 1024) });
      items.push({ key: 'CONTROL_DISK_GB', value: String(w.disk) });
    }
    if (w.skipCf) {
      items.push({ key: 'TUNNEL_DOMAIN', value: null, node: ctl });   // no public access: no tunnel
    } else {
      if (!w.useSavedToken && w.token.trim()) items.push({ key: 'CLOUDFLARE_API_TOKEN', value: w.token.trim(), node: ctl });
      items.push({ key: 'TUNNEL_DOMAIN', value: w.domain, node: ctl });
      const acct = (w.accountId || w.cf?.account_id || '').trim();
      if (acct) items.push({ key: 'CLOUDFLARE_ACCOUNT_ID', value: acct, node: ctl });
    }
    try { await call('save_config', { items }); } catch { return; }
    w.password = ''; w.password2 = ''; w.token = '';
    w.jobId = await startJob('setup');
    if (w.skipCf && S.jobs[w.jobId]) S.jobs[w.jobId].noTunnel = true;
    w.step = 'install';
    renderWizard();
  },
  'wiz-back-from-install': () => { S.wiz.step = 'cloudflare'; renderWizard(); },
  'wiz-finish': async () => { await refreshOverview(); S.view = 'dashboard'; render(); },

  // ---- dashboard
  open: (d) => { if (d.url) call('open_url', { url: d.url }); },
  menu: (d, el, e) => { e.stopPropagation(); S.menu = S.menu === d.vm ? null : d.vm; if (S.view === 'vm') vmRenderParts(); else renderDash(); },
  vm: async (d) => { S.menu = null; await startJob('vm', { name: d.vm, action: d.action }); if (S.view === 'vm') vmRenderParts(); },
  ssh: (d) => { S.menu = null; call('open_ssh', { name: d.vm }); if (S.view === 'vm') vmRenderParts(); else renderDash(); },
  capture: async (d) => {
    const titles = { 'coolify-admin': 'Coolify login', tunnel: `${d.vm} · tunnel`, logs: `${d.vm} · provisioning log`, doctor: `${d.vm} · diagnosis` };
    openModal({ type: 'text', title: titles[d.what] || d.what, busy: true, text: '' });
    try { S.modal.text = await invoke('capture', { what: d.what, name: d.vm || null }); }
    catch (e) { S.modal.text = String(e); }
    S.modal.busy = false; renderModal();
  },
  job: (d) => openModal({ type: 'job', id: d.id }),
  'job-start': async (d) => { closeModal(); await startJob(d.kind); },
  'retry-setup': async () => { const id = await startJob('setup'); openModal({ type: 'job', id }); },
  'jobs-dialog': () => openModal({ type: 'jobs' }),
  'settings-dialog': () => openModal({ type: 'settings' }),
  reveal: () => call('reveal_config'),
  'rerun-setup': () => { closeModal(); S.view = 'wizard'; initWizard(); S.wiz.step = 'cloudflare'; render(); },
  'coolify-dialog': () => openModal({ type: 'coolify', token: '' }),
  'c-auto': async () => { closeModal(); const id = await startJob('coolify-auto'); openModal({ type: 'job', id }); },
  'c-token': async () => { const token = S.modal.token; closeModal(); const id = await startJob('coolify-token', { token }); openModal({ type: 'job', id }); },
  'public-dialog': async () => {
    openModal({ type: 'public', status: null });
    let st; try { st = await invoke('public_admin_status'); } catch (e) { st = { error: String(e) }; }
    if (S.modal?.type === 'public') { S.modal.status = st; renderModal(); }
  },
  'p-change': (d) => { S.modal['ch_' + d.k] = true; renderModal(); },
  'p-on': async () => {
    const m = S.modal; const st = m.status;
    const pick = (k) => (st[k] === 'default' || m['ch_' + k] ? m[k + '_pw'] : null);
    let id;
    try { id = await startJob('public-admin', { action: 'on', grafana_password: pick('grafana'), coolify_password: pick('coolify') }); } catch { return; }
    closeModal(); openModal({ type: 'job', id });
  },
  'p-off': async () => {
    let id; try { id = await startJob('public-admin', { action: 'off' }); } catch { return; }
    closeModal(); openModal({ type: 'job', id });
  },
  'coolify-add-dialog': async (d) => {
    openModal({ type: 'coolify-add', vm: d.vm });
    await refreshCoolify();   // it may have been added meanwhile
    if (coolifyState((S.ov?.nodes || []).find((x) => x.name === d.vm)) === 'ok') { closeModal(); toast(`${d.vm} is already in Coolify and validated`, 'ok'); render(); }
    else if (S.modal?.type === 'coolify-add') render();   // the dialog's wording depends on the state
  },
  'm-coolify-add': async () => { const vm = S.modal.vm; closeModal(); const id = await startJob('coolify-add', { name: vm }); openModal({ type: 'job', id }); },
  'destroy-dialog': (d) => openModal({ type: 'destroy', vm: d.vm, confirm: '' }),
  'm-destroy': async () => { const { vm, confirm } = S.modal; closeModal(); const id = await startJob('destroy', { name: vm, confirm }); openModal({ type: 'job', id }); },
  'domain-dialog': (d) => {
    const n = (S.ov?.nodes || []).find((x) => x.name === d.vm);
    openModal({ type: 'domain', vm: d.vm, domain: n?.domain || '', cf: null, force: false,
      tokenMode: n?.cloudflare_token ? 'same' : 'own', token: '', account: '', cfBusy: false });
  },
  'd-token': (d) => { S.modal.tokenMode = d.mode; S.modal.cf = null; renderModal(); },
  'd-verify': async () => {
    const m = S.modal; m.domain = m.domain.trim().toLowerCase(); m.cfBusy = true; renderModal();
    const own = m.tokenMode === 'own';
    try {
      m.cf = await invoke('cf_check', { domain: m.domain, token: own ? m.token : null, node: own ? null : m.vm, account: own ? (m.account.trim() || null) : null });
    } catch (e) { m.cf = { ok: false, error: String(e) }; }
    m.cfBusy = false; renderModal();
  },
  'd-save': async () => {
    const m = S.modal; const own = m.tokenMode === 'own';
    const p = { name: m.vm, domain: m.domain, force: m.force,
      token: own ? m.token.trim() : null, account: own ? (m.account.trim() || validAccount(m.cf?.account_id) || null) : null };
    let id;
    try { id = await startJob('domain', p); } catch { return; }   // the error is shown; the dialog keeps what was typed
    closeModal(); openModal({ type: 'job', id });
  },

  // ---- resize VM
  'force-stop-dialog': (d) => openModal({ type: 'force-stop', vm: d.vm }),
  'm-force-stop': async () => {
    const { vm } = S.modal; closeModal();
    let id; try { id = await startJob('vm', { name: vm, action: 'force-stop' }); } catch { return; }
    openModal({ type: 'job', id });
  },
  'resize-dialog': async (d) => {
    const n = (S.ov?.nodes || []).find((x) => x.name === d.vm); if (!n) return;
    const m = { type: 'resize', vm: n.name, busy: true, force: false };
    openModal(m);
    // start from the VM's real size in UTM; the saved one can be out of date
    let r = {}; try { r = await invoke('vm_size', { name: n.name }) || {}; } catch { /* use the saved size */ }
    if (S.modal !== m) return;   // closed meanwhile
    m.cpus = m.cpus0 = r.cpus || n.cpus;
    m.memory = m.memory0 = Math.round((r.memory_mb || n.memory_mb) / 1024);
    m.disk = m.disk0 = r.disk_gb || n.disk_gb;
    m.unread = [!r.cpus && 'CPU', !r.memory_mb && 'memory', !r.disk_gb && 'disk'].filter(Boolean).join(', ');
    m.busy = false; renderModal();
  },
  'm-resize': async () => {
    const m = S.modal;
    if (m.cpus === m.cpus0 && m.memory === m.memory0 && m.disk === m.disk0) return;
    closeModal();
    // send only what was changed: the recorded sizes can differ from the VM's real ones
    const p = { name: m.vm, force: !!m.force };
    if (m.cpus !== m.cpus0) p.cpus = +m.cpus;
    if (m.memory !== m.memory0) p.memory_gb = +m.memory;
    if (m.disk !== m.disk0) p.disk_gb = +m.disk;
    let id; try { id = await startJob('resize', p); } catch { return; }
    openModal({ type: 'job', id });
  },

  // ---- create VM
  'create-dialog': () => {
    const cap = capacity();
    const def = S.ov?.defaults || { cpus: 4, memory_mb: 8192, disk_gb: 200 };
    openModal({
      type: 'create', name: nextName(), domain: '', tokenMode: 'same', token: '', account: '', cf: null, cfBusy: false,
      cpus: Math.min(def.cpus, cap.cores), memory: Math.max(2, Math.min(def.memory_mb / 1024, Math.max(2, cap.freeGB))), disk: Math.min(def.disk_gb, Math.max(40, cap.diskFreeGB)),
    });
  },
  'm-token': (d) => { S.modal.tokenMode = d.mode; S.modal.cf = null; renderModal(); },
  'm-verify': async () => {
    const m = S.modal; m.domain = m.domain.trim().toLowerCase(); m.cfBusy = true; renderModal();
    try {
      m.cf = await invoke('cf_check', { domain: m.domain, token: m.tokenMode === 'own' ? m.token : null, node: null, account: m.tokenMode === 'own' ? (m.account.trim() || null) : null });
    } catch (e) { m.cf = { ok: false, error: String(e) }; }
    m.cfBusy = false; renderModal();
  },
  'm-create': async () => {
    if (S.modal.jobId) return;
    const m = S.modal;
    m.name = m.name.trim(); m.domain = m.domain.trim().toLowerCase();
    if (!/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(m.name)) { toast('Name: letters, digits and dashes', 'bad'); return; }
    if ((S.ov?.nodes || []).some((n) => n.name === m.name && n.state !== 'not created')) { toast(`${m.name} already exists`, 'bad'); return; }
    if (m.domain && !(m.cf && m.cf.ok && m.cf.domain === m.domain)) {
      m.cfBusy = true; renderModal();
      try { m.cf = await invoke('cf_check', { domain: m.domain, token: m.tokenMode === 'own' ? m.token : null, node: null, account: m.tokenMode === 'own' ? (m.account.trim() || null) : null }); }
      catch (e) { m.cf = { ok: false, error: String(e) }; }
      m.cfBusy = false; renderModal();
      if (!m.cf.ok) { toast(m.cf.error || 'Domain check failed', 'bad'); return; }
    }
    if (!m.domain && !m.noDomainOk) {
      m.noDomainOk = true; renderModal();
      toast('No domain: the VM won’t be reachable from the internet until you set one. Click Create VM again to continue.');
      return;
    }
    try {
      m.jobId = await startJob('new-node', {
        name: m.name, domain: m.domain || null, cpus: +m.cpus, memory_gb: +m.memory, disk_gb: +m.disk,
        token: m.tokenMode === 'own' ? m.token : null,
        account: m.tokenMode === 'own' ? (m.account.trim() || validAccount(m.cf?.account_id) || null) : null,
      });
      m.token = '';
      renderModal();
    } catch { /* toast shown */ }
  },
  close: () => closeModal(),
  overlay: (d, el, e) => { if (e.target === el && !(S.modal?.type === 'create' && !S.modal.jobId)) closeModal(); },
};

document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-act]');
  if (!el) {
    if (S.menu) { S.menu = null; if (S.view === 'vm') vmRenderParts(); else renderDash(); }
    return;
  }
  const fn = ACT[el.dataset.act];
  if (fn) { if (el.dataset.act !== 'overlay') e.preventDefault(); fn(el.dataset, el, e); }
});

document.addEventListener('input', (e) => {
  const el = e.target;
  if (el.dataset.bind && S.wiz) {
    S.wiz[el.dataset.bind] = el.type === 'number' ? +el.value : el.value;
    if (['domain', 'token', 'accountId'].includes(el.dataset.bind)) { S.wiz.cf = null; const b = document.querySelector('[data-act="wiz-cf-next"]'); if (b) b.disabled = true; }
    if (el.dataset.bind.startsWith('password')) {
      const h = $('#pw-hint'); const p = pwProblems(S.wiz.password);
      if (h) h.innerHTML = p.length ? `Needs ${p.join(', ')} (Coolify's rule).` : S.wiz.password !== S.wiz.password2 ? 'Passwords don’t match.' : '<span class="ok-text">✓ Strong enough</span>';
    }
  }
  if (el.dataset.mbind && S.modal) {
    const k = el.dataset.mbind;
    S.modal[k] = el.type === 'checkbox' ? el.checked : el.type === 'range' ? +el.value : el.value;
    if (el.type === 'range') {
      const out = el.parentElement.querySelector('output');
      if (out) out.textContent = k === 'cpus' ? `${el.value} vCPU` : `${el.value} GB`;
    }
    if (k === 'domain' || k === 'token' || k === 'account') S.modal.cf = null;
    if (S.modal.type === 'destroy') { const b = document.querySelector('[data-act="m-destroy"]'); if (b) b.disabled = S.modal.confirm !== S.modal.vm; }
    if (S.modal.type === 'public' && /_(pw|again)$/.test(k)) {
      const m = S.modal; const st = m.status || {}; const c = controlOf(S.ov) || {};
      const probs = ['grafana', 'coolify'].filter((x) => st[x] === 'default' || m['ch_' + x]).map((x) => adminPwProblem(m[x + '_pw'], m[x + '_again'], c.name)).filter(Boolean);
      const b = document.querySelector('[data-act="p-on"]'); if (b) b.disabled = probs.length > 0;
      const t = document.getElementById('p-problem'); if (t) t.textContent = probs[0] || '';
    }
    if (S.modal.type === 'coolify') { const b = document.querySelector('[data-act="c-token"]'); if (b) b.disabled = !S.modal.token; }
    if ((S.modal.type === 'create' || S.modal.type === 'domain') && (k === 'domain' || k === 'token')) {
      const b = document.querySelector(S.modal.type === 'create' ? '[data-act="m-verify"]' : '[data-act="d-verify"]'); if (b) b.disabled = !S.modal.domain || (S.modal.type === 'domain' && S.modal.tokenMode === 'own' && !String(S.modal.token || '').trim());
      const ok = document.querySelector('[data-act="d-save"]'); if (ok) ok.disabled = true;
    }
  }
});
document.addEventListener('change', (e) => {
  // re-render after a range drag ends (memory warning)
  if (e.target.type === 'range' && (S.modal?.type === 'create' || S.modal?.type === 'resize')) renderModal();
});
document.addEventListener('keydown', (e) => {
  if ((e.key === 'Enter' || e.key === ' ') && e.target.classList?.contains('clickable') && e.target.dataset.act) {
    e.preventDefault(); ACT[e.target.dataset.act]?.(e.target.dataset, e.target, e); return;
  }
  if (e.key === 'Escape' && S.modal && !(S.modal.type === 'create' && !S.modal.jobId)) closeModal();
});

boot().catch((e) => { $('#app').innerHTML = `<div class="boot"><div class="callout bad">${esc(String(e))}</div></div>`; });
