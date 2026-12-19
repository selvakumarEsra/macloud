// macloud site: the building in the hero (each room is a VM) and the link to the code.
(() => {
  'use strict';
  const NS = 'http://www.w3.org/2000/svg';
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const rooms = document.getElementById('rooms');
  const button = document.getElementById('add-room');
  const status = document.getElementById('room-status');
  if (!rooms || !button) return;

  const VMS = [
    ['cloud-node-01', 'shop.com'],
    ['cloud-node-02', 'crm.shop.com'],
    ['cloud-node-03', 'wiki.team'],
    ['cloud-node-04', 'stats.app'],
    ['cloud-node-05', 'beta.shop.com'],
    ['cloud-node-06', 'demo.studio'],
  ];
  const el = (tag, attrs, parent) => {
    const n = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
    if (parent) parent.appendChild(n);
    return n;
  };

  // the control room: the whole top floor
  const ctl = el('g', { class: 'room' }, rooms);
  el('rect', { x: 128, y: 182, width: 304, height: 54, rx: 8, fill: '#243044' }, ctl);
  el('rect', { class: 'win', x: 138, y: 192, width: 34, height: 34, rx: 5, fill: '#2F62F5' }, ctl);
  el('text', { x: 186, y: 206, class: 'room-label' }, ctl).textContent = 'macloud-control';
  el('text', { x: 186, y: 224, class: 'room-label dim' }, ctl).textContent = 'Coolify and Grafana';

  // six apartments for VMs, two floors of three
  const slots = [];
  const W = 96, H = 72, X0 = 128, Y0 = 248, GAP = 8;
  for (let r = 0; r < 2; r++) {
    for (let c = 0; c < 3; c++) {
      const x = X0 + c * (W + GAP), y = Y0 + r * (H + GAP);
      const g = el('g', { class: 'room' }, rooms);
      el('rect', { x, y, width: W, height: H, rx: 8, fill: '#243044' }, g);
      const win = el('rect', { class: 'win', x: x + 10, y: y + 10, width: W - 20, height: 26, rx: 4, fill: '#2C374A' }, g);
      const name = el('text', { x: x + 10, y: y + 52, class: 'room-label dim' }, g);
      const dom = el('text', { x: x + 10, y: y + 66, class: 'room-label dim' }, g);
      name.textContent = 'empty';
      slots.push({ win, name, dom });
    }
  }

  let used = 0;
  function light(i) {
    const s = slots[i], [vm, domain] = VMS[i];
    s.win.setAttribute('fill', 'url(#glow)');
    s.name.textContent = vm;
    s.name.setAttribute('class', 'room-label');
    s.dom.textContent = domain;
    s.dom.setAttribute('class', 'room-label dim');
  }
  function sendPacket() {
    if (reduceMotion) return;
    const dot = el('circle', { r: 5, class: 'packet' }, document.getElementById('building'));
    const anim = el('animateMotion', { dur: '1.1s', fill: 'freeze', path: 'M280 150 C 280 110, 330 104, 372 104 S 396 106, 398 106' }, dot);
    anim.addEventListener('endEvent', () => dot.remove());
    anim.beginElement();
    setTimeout(() => dot.remove(), 1400);
  }
  function reset() {
    slots.forEach((s) => {
      s.win.setAttribute('fill', '#2C374A');
      s.name.textContent = 'empty';
      s.name.setAttribute('class', 'room-label dim');
      s.dom.textContent = '';
    });
    used = 0;
    button.textContent = 'Create a VM';
    status.textContent = 'Back to just the control room. Try creating a VM.';
  }

  button.addEventListener('click', () => {
    if (used >= slots.length) { reset(); return; }
    light(used);
    sendPacket();
    const [vm, domain] = VMS[used];
    used += 1;
    if (used === slots.length) {
      status.textContent = 'This drawing is full. A real Mac holds as many VMs as its memory allows.';
      button.textContent = 'Start over';
    } else {
      status.textContent = `${vm} is online at ${domain}, through its own private entrance.`;
    }
  });

  // Downloads: on GitHub Pages (owner.github.io/repo) point at that repository's releases.
  // The static hrefs in index.html are the no-JavaScript fallback.
  const m = location.hostname.match(/^([a-z0-9-]+)\.github\.io$/i);
  if (m) {
    const name = location.pathname.split('/').filter(Boolean)[0];
    const repo = name ? `https://github.com/${m[1]}/${name}` : `https://github.com/${m[1]}`;
    const set = (id, href) => { const a = document.getElementById(id); if (a) a.href = href; };
    const dl = document.getElementById('download-link');
    set('download-link', `${repo}/releases/latest/download/${dl ? dl.dataset.asset : ''}`);
    set('releases-link', `${repo}/releases`);
    set('repo-link', repo);
  }
})();
