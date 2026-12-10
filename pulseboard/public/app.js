'use strict';

const REFRESH_MS = 10_000;
const PENDING_REFRESH_MS = 2_000;
const HISTORY_KEY = 'pulseboard:history:v1';
const HISTORY_SIZE = 30;

const $ = (selector) => document.querySelector(selector);

const state = {
  targets: [],
  stats: null,
  history: loadHistory(),
  cards: new Map(),
  online: null,
  refreshing: false,
  queued: false,
  pendingTimer: null,
};

/* ---------- helpers ---------- */

function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? '' : value);
  }
  node.append(...children.filter(Boolean));
  return node;
}

const setText = (id, value) => {
  document.getElementById(id).textContent = String(value);
};

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function fmtMs(ms) {
  if (ms === null || ms === undefined) return '—';
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)} s`;
  return `${ms >= 100 ? Math.round(ms) : ms.toFixed(1)} ms`;
}

const fmtPct = (n) => (n === null || n === undefined ? '—' : `${n}%`);

function fmtDateTime(value) {
  return new Date(value).toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function fmtDuration(ms) {
  const s = Math.floor(ms / 1000);
  if (s < 1) return '<1s';
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const hrs = Math.floor(m / 60);
  if (hrs < 48) return `${hrs}h ${m % 60}m`;
  return `${Math.floor(hrs / 24)}d ${hrs % 24}h`;
}

function timeAgo(iso) {
  if (!iso) return 'never';
  const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (s < 5) return 'just now';
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const hrs = Math.floor(m / 60);
  if (hrs < 48) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

function toast(message, kind = 'info') {
  const node = h('div', {
    class: `toast toast-${kind}`,
    role: kind === 'error' ? 'alert' : 'status',
    text: message,
  });
  $('#toasts').append(node);
  setTimeout(() => node.remove(), kind === 'error' ? 6000 : 3500);
}

/* ---------- API ---------- */

async function api(path, options = {}) {
  let res;
  try {
    res = await fetch(path, {
      ...options,
      headers: options.body ? { 'content-type': 'application/json' } : undefined,
    });
  } catch {
    throw new Error('Cannot reach the pulseboard server');
  }

  if (res.status === 204) return null;

  let payload = null;
  try {
    payload = await res.json();
  } catch {
    /* non-JSON body */
  }
  if (!res.ok) throw new Error(payload?.error ?? `Request failed (${res.status})`);
  return payload;
}

/* ---------- latency history (kept in this browser) ---------- */

function loadHistory() {
  try {
    const parsed = JSON.parse(localStorage.getItem(HISTORY_KEY) ?? '{}');
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function saveHistory() {
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(state.history));
  } catch {
    /* storage unavailable or full */
  }
}

function recordHistory(targets) {
  const live = new Set();
  let changed = false;

  for (const target of targets) {
    live.add(target.id);
    if (!target.lastCheckedAt || target.lastLatencyMs === null) continue;

    if (!Array.isArray(state.history[target.id])) state.history[target.id] = [];
    const list = state.history[target.id];
    if (list.at(-1)?.t === target.lastCheckedAt) continue;

    list.push({ t: target.lastCheckedAt, ms: target.lastLatencyMs, s: target.status });
    if (list.length > HISTORY_SIZE) list.splice(0, list.length - HISTORY_SIZE);
    changed = true;
  }

  for (const id of Object.keys(state.history)) {
    if (!live.has(id)) {
      delete state.history[id];
      changed = true;
    }
  }

  if (changed) saveHistory();
}

/* ---------- rendering ---------- */

function renderSummary() {
  const { totals, targets } = state.stats;
  const averages = targets.map((t) => t.avgLatencyMs).filter((n) => n !== null);
  const avg = averages.length ? averages.reduce((a, b) => a + b, 0) / averages.length : null;

  setText('stat-total', totals.targets);
  setText('stat-total-sub', totals.unknown ? `${totals.unknown} pending` : 'monitored');

  setText('stat-up', totals.up);
  setText(
    'stat-up-sub',
    totals.targets ? `${Math.round((totals.up / totals.targets) * 100)}% of targets` : '—',
  );

  setText('stat-down', totals.down);
  setText(
    'stat-down-sub',
    totals.openIncidents ? plural(totals.openIncidents, 'open incident') : 'all clear',
  );
  $('#stat-down-card').classList.toggle('is-alert', totals.down > 0);

  setText('stat-latency', fmtMs(avg));
  setText(
    'stat-latency-sub',
    averages.length ? `across ${plural(averages.length, 'target')}` : 'no data yet',
  );
}

function createCard(id) {
  const refs = {
    name: h('h3', { class: 'card-name' }),
    url: h('a', { class: 'card-url', target: '_blank', rel: 'noopener noreferrer' }),
    badge: h('span', { class: 'badge' }),
    bars: h('div', { class: 'bars', role: 'img' }),
    uptime: h('dd'),
    last: h('dd'),
    avg: h('dd'),
    p95: h('dd'),
    note: h('p', { class: 'incident-note', hidden: true }),
    meta: h('span', { class: 'card-meta' }),
    check: h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: () => checkOne(id) }, 'Check'),
    remove: h('button', { class: 'btn btn-danger btn-sm', type: 'button', onclick: () => removeTarget(id) }, 'Delete'),
  };

  const metric = (label, value) => h('div', { class: 'metric' }, h('dt', { text: label }), value);

  const root = h(
    'article',
    { class: 'card' },
    h(
      'header',
      { class: 'card-head' },
      h('span', { class: 'dot', 'aria-hidden': 'true' }),
      h('div', { class: 'card-title' }, refs.name, refs.url),
      refs.badge,
    ),
    h('div', { class: 'bars-wrap' }, refs.bars, h('span', { class: 'bars-label', text: 'Latency · recent checks' })),
    h(
      'dl',
      { class: 'metrics' },
      metric('Uptime', refs.uptime),
      metric('Last', refs.last),
      metric('Avg', refs.avg),
      metric('P95', refs.p95),
    ),
    refs.note,
    h('footer', { class: 'card-foot' }, refs.meta, h('div', { class: 'actions' }, refs.check, refs.remove)),
  );

  return { root, refs };
}

function renderBars(container, entries) {
  const nodes = [];
  const max = Math.max(1, ...entries.map((e) => e.ms));

  for (let i = entries.length; i < HISTORY_SIZE; i++) {
    nodes.push(h('span', { class: 'bar bar-empty' }));
  }
  for (const entry of entries) {
    const bar = h('span', {
      class: `bar bar-${entry.s === 'DOWN' ? 'down' : 'up'}`,
      title: `${fmtDateTime(entry.t)} · ${entry.s} · ${fmtMs(entry.ms)}`,
    });
    bar.style.height = `${Math.max(10, (entry.ms / max) * 100)}%`;
    nodes.push(bar);
  }

  container.replaceChildren(...nodes);
  container.setAttribute(
    'aria-label',
    entries.length ? `Latency of the last ${plural(entries.length, 'observed check')}` : 'No latency history yet',
  );
}

function updateCard(card, target, stat) {
  const { refs, root } = card;
  const history = Array.isArray(state.history[target.id]) ? state.history[target.id] : [];

  root.dataset.status = target.status;
  refs.name.textContent = target.name;
  refs.name.title = target.name;
  refs.url.textContent = target.url;
  if (/^https?:\/\//i.test(target.url)) refs.url.href = target.url;
  refs.badge.textContent = target.status === 'UNKNOWN' ? 'PENDING' : target.status;

  refs.uptime.textContent = fmtPct(stat?.uptimePct);
  refs.last.textContent = fmtMs(target.lastLatencyMs);
  refs.avg.textContent = fmtMs(stat?.avgLatencyMs);
  refs.p95.textContent = fmtMs(stat?.p95LatencyMs);

  renderBars(refs.bars, history);

  const open = stat?.openIncident
    ? state.stats.recentIncidents.find((i) => i.targetId === target.id && i.resolvedAt === null)
    : null;
  if (stat?.openIncident) {
    refs.note.textContent = open
      ? `Down since ${fmtDateTime(open.startedAt)}${open.reason ? ` — ${open.reason}` : ''}`
      : 'Open incident';
  }
  refs.note.hidden = !stat?.openIncident;

  const checks = stat?.checks ?? 0;
  refs.meta.textContent = `${timeAgo(target.lastCheckedAt) === 'never' ? 'Not checked yet' : `Checked ${timeAgo(target.lastCheckedAt)}`} · ${plural(checks, 'check')} · ${target.timeoutMs} ms timeout · ${plural(target.retries, 'retry').replace('retrys', 'retries')}`;

  refs.check.setAttribute('aria-label', `Check ${target.name} now`);
  refs.remove.setAttribute('aria-label', `Delete ${target.name}`);
}

function renderTargets() {
  const list = $('#targets');
  const statsById = new Map(state.stats.targets.map((s) => [s.id, s]));
  const seen = new Set();

  for (const target of state.targets) {
    seen.add(target.id);
    let card = state.cards.get(target.id);
    if (!card) {
      card = createCard(target.id);
      state.cards.set(target.id, card);
      list.append(card.root);
    }
    updateCard(card, target, statsById.get(target.id));
  }

  for (const [id, card] of state.cards) {
    if (!seen.has(id)) {
      card.root.remove();
      state.cards.delete(id);
    }
  }

  const empty = $('#targets-empty');
  empty.textContent = 'No endpoints yet. Add one above to start monitoring.';
  empty.hidden = state.targets.length > 0;
}

function renderIncidents() {
  const names = new Map(state.targets.map((t) => [t.id, t.name]));
  const incidents = state.stats.recentIncidents;

  const items = incidents.map((incident) => {
    const open = incident.resolvedAt === null;
    const start = Date.parse(incident.startedAt);
    const end = open ? Date.now() : Date.parse(incident.resolvedAt);

    return h(
      'li',
      { class: 'incident', 'data-open': String(open) },
      h('span', { class: 'mark', 'aria-hidden': 'true' }),
      h(
        'div',
        { class: 'incident-body' },
        h(
          'p',
          { class: 'incident-title' },
          h('strong', { text: names.get(incident.targetId) ?? 'Unknown target' }),
          h('span', { class: 'tag', text: open ? 'Ongoing' : 'Resolved' }),
        ),
        h('p', { class: 'incident-reason', text: incident.reason ?? 'No details recorded' }),
      ),
      h(
        'div',
        { class: 'incident-time' },
        h('time', { datetime: incident.startedAt, text: fmtDateTime(start) }),
        h('span', { text: `${open ? 'ongoing for' : 'lasted'} ${fmtDuration(end - start)}` }),
      ),
    );
  });

  $('#incidents').replaceChildren(...items);
  const empty = $('#incidents-empty');
  empty.textContent = 'No incidents recorded. Everything has been quiet.';
  empty.hidden = items.length > 0;
}

function render() {
  renderSummary();
  renderTargets();
  renderIncidents();
}

/* ---------- connection state & refresh ---------- */

function setOnline(ok, message) {
  $('#conn').dataset.state = ok ? 'online' : 'offline';
  setText('conn-text', ok ? `Live · updated ${new Date().toLocaleTimeString()}` : 'Offline · retrying');

  if (!ok && state.online !== false) toast(message, 'error');
  if (ok && state.online === false) toast('Connection restored', 'success');
  state.online = ok;

  if (!ok && !state.stats) {
    $('#targets-empty').textContent = 'Could not load endpoints. Retrying…';
    $('#incidents-empty').textContent = 'Could not load incidents. Retrying…';
  }
}

function schedulePendingRefresh() {
  if (state.pendingTimer || !state.targets.some((t) => t.status === 'UNKNOWN')) return;
  state.pendingTimer = setTimeout(() => {
    state.pendingTimer = null;
    refresh();
  }, PENDING_REFRESH_MS);
}

async function refresh() {
  if (state.refreshing) {
    state.queued = true;
    return;
  }
  state.refreshing = true;

  let loaded = false;
  try {
    const [targets, stats] = await Promise.all([api('/api/targets'), api('/api/stats')]);
    state.targets = targets;
    state.stats = stats;
    loaded = true;
  } catch (err) {
    setOnline(false, err.message);
  } finally {
    state.refreshing = false;
  }

  if (loaded) {
    recordHistory(state.targets);
    render();
    setOnline(true);
  }

  if (state.queued) {
    state.queued = false;
    return refresh();
  }
  schedulePendingRefresh();
}

/* ---------- actions ---------- */

async function addTarget(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const errorBox = $('#form-error');
  const submit = $('#add-submit');
  const data = new FormData(form);

  const body = {
    name: String(data.get('name')).trim() || undefined,
    url: String(data.get('url')).trim(),
    timeoutMs: Number(data.get('timeoutMs')),
    retries: Number(data.get('retries')),
  };

  errorBox.textContent = '';
  submit.disabled = true;
  try {
    const target = await api('/api/targets', { method: 'POST', body: JSON.stringify(body) });
    form.reset();
    toast(`Added ${target.name}`, 'success');
    await refresh();
  } catch (err) {
    errorBox.textContent = err.message;
  } finally {
    submit.disabled = false;
  }
}

async function removeTarget(id) {
  const target = state.targets.find((t) => t.id === id);
  const name = target?.name ?? 'this endpoint';
  if (!confirm(`Delete "${name}"? Its history and incidents will be removed too.`)) return;

  const card = state.cards.get(id);
  if (card) card.refs.remove.disabled = true;
  try {
    await api(`/api/targets/${encodeURIComponent(id)}`, { method: 'DELETE' });
    delete state.history[id];
    saveHistory();
    toast(`Deleted ${name}`, 'success');
    await refresh();
  } catch (err) {
    if (card) card.refs.remove.disabled = false;
    toast(err.message, 'error');
  }
}

async function checkOne(id) {
  const card = state.cards.get(id);
  if (!card) return;
  const button = card.refs.check;
  button.disabled = true;
  button.textContent = 'Checking…';

  try {
    const data = await api(`/api/check-now?id=${encodeURIComponent(id)}`, { method: 'POST' });
    const outcome = data.results[0];
    if (outcome) {
      const { status, error } = outcome.result;
      toast(
        status === 'UP' ? `${outcome.name} is UP` : `${outcome.name} is DOWN${error ? ` — ${error}` : ''}`,
        status === 'UP' ? 'success' : 'error',
      );
    }
    await refresh();
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    button.disabled = false;
    button.textContent = 'Check';
  }
}

async function checkAll() {
  const button = $('#check-all');
  button.disabled = true;
  button.textContent = 'Checking…';

  try {
    const { checked, results } = await api('/api/check-now', { method: 'POST' });
    if (!checked) {
      toast('No endpoints to check yet', 'info');
    } else {
      const down = results.filter((r) => r.result.status === 'DOWN').length;
      toast(
        `Checked ${plural(checked, 'endpoint')} — ${checked - down} up, ${down} down`,
        down ? 'error' : 'success',
      );
    }
    await refresh();
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    button.disabled = false;
    button.textContent = 'Check All Now';
  }
}

/* ---------- boot ---------- */

$('#add-form').addEventListener('submit', addTarget);
$('#check-all').addEventListener('click', checkAll);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) refresh();
});

refresh();
setInterval(refresh, REFRESH_MS);