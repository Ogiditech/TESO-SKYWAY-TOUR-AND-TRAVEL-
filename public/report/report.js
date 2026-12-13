// OWNED BY AGENT 10 — Screen 10: hard-rules test report. Reads /report/results.json written by scripts/loadtest/*.
// No framework, no innerHTML with data (everything goes through textContent) so test names can never inject markup.

const $ = (s) => document.querySelector(s);
const el = (tag, attrs = {}, ...kids) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') n.className = v; else if (k === 'text') n.textContent = v; else n.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat()) if (c != null) n.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return n;
};

const STATUS = {
  PASS: { cls: 'pass', badge: 'badge-pass', label: 'PASS', icon: '✔' },
  FAIL: { cls: 'fail', badge: 'badge-fail', label: 'FAIL', icon: '✖' },
  'NOT RUN': { cls: 'warn', badge: 'badge-warn', label: 'NOT RUN', icon: '●' },
};
const statusOf = (s) => STATUS[s] || STATUS['NOT RUN'];
const fmtTime = (iso) => { if (!iso) return '—'; const d = new Date(iso); return Number.isNaN(+d) ? String(iso) : d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium' }); };
const fmtMs = (ms) => (ms == null ? '—' : ms < 1000 ? `${Math.round(ms)} ms` : ms < 120_000 ? `${(ms / 1000).toFixed(1)} s` : `${(ms / 60_000).toFixed(1)} min`);
const badge = (s, big = false) => { const st = statusOf(s); return el('span', { class: `badge ${st.badge}${big ? ' badge-lg' : ''}` }, el('span', { 'aria-hidden': 'true' }, st.icon), st.label); };

let data = null;

async function load() {
  $('#error').hidden = true;
  $('#rules').setAttribute('aria-busy', 'true');
  try {
    const r = await fetch(`/report/results.json?t=${Date.now()}`, { cache: 'no-store' });
    if (r.status === 404) throw new Error('No results yet. Run: node scripts/loadtest/run-all.js');
    if (!r.ok) throw new Error(`Could not load results (${r.status})`);
    data = await r.json();
    render();
  } catch (e) {
    const box = $('#error');
    box.textContent = e.message;
    box.hidden = false;
    $('#overall').replaceChildren(badge('NOT RUN', true));
  } finally {
    $('#rules').setAttribute('aria-busy', 'false');
  }
}

function render() {
  const latest = data.latest || {};
  const rules = latest.rules || [];
  $('#last-run').textContent = fmtTime(latest.finishedAt || data.generatedAt);
  $('#run-time').textContent = fmtMs(latest.durationMs);
  const tests = latest.tests || [];
  const passed = tests.filter((t) => t.status === 'pass').length;
  $('#test-count').textContent = tests.length ? `${passed}/${tests.length} passed` : '—';
  const overall = rules.length && rules.every((r) => r.status === 'PASS') ? 'PASS' : rules.some((r) => r.status === 'FAIL') ? 'FAIL' : 'NOT RUN';
  $('#overall').replaceChildren(el('span', { class: 'sr-only' }, 'Overall: '), badge(overall, true));

  $('#rules').replaceChildren(...rules.map(ruleCard));
  renderLoad(latest);
  renderTests();
  renderHistory();
}

function ruleCard(r, i) {
  const st = statusOf(r.status);
  const id = `rule-${i + 1}`;
  const evidence = Object.entries(r.evidence || {}).filter(([, v]) => v != null && typeof v !== 'object');
  const tests = r.tests || [];
  return el('li', { class: `card rule ${st.cls}`, 'aria-labelledby': `${id}-t` },
    el('div', { class: 'rule-head' },
      el('h3', { id: `${id}-t` }, el('span', { class: 'rule-num' }, `Rule ${i + 1} · `), r.title || r.id),
      badge(r.status)),
    el('p', { class: 'rule-statement' }, r.statement || ''),
    el('div', { class: 'rule-grid' },
      el('div', {}, el('h4', {}, 'What the test did'), el('p', {}, r.whatTestDid || '—')),
      el('div', {}, el('h4', {}, 'Measured result'), el('p', {}, r.measured || '—'))),
    evidence.length ? el('ul', { class: 'kv', 'aria-label': 'Key numbers' }, evidence.map(([k, v]) => el('li', {}, `${k}: `, el('b', {}, String(v))))) : null,
    el('p', { class: 'muted', style: 'margin:.6em 0 0;font-size:.88rem' }, `Proved by ${(r.files || []).join(', ') || '—'} · measured ${fmtTime(r.at)}`),
    tests.length ? el('details', {},
      el('summary', {}, `${tests.length} test case${tests.length === 1 ? '' : 's'} (${tests.filter((t) => t.status === 'pass').length} passed)`),
      el('ul', { class: 'tests' }, tests.map((t) => el('li', {}, el('span', { class: `st st-${t.status}` }, t.status === 'pass' ? '✔ PASS' : t.status === 'fail' ? '✖ FAIL' : '● SKIP'), ' ', t.name, ' ', el('span', { class: 'muted' }, `(${fmtMs(t.durationMs)})`))))) : null);
}

function stat(k, v) { return el('div', { class: 'stat' }, el('span', { class: 'v' }, v == null ? '—' : String(v)), el('span', { class: 'k' }, k)); }

function renderLoad(latest) {
  const lt = latest.loadtest; const fc = latest.flightCancel;
  const box = $('#load');
  const parts = [];
  if (lt) {
    parts.push(el('div', {},
      el('h3', {}, 'Holiday sale ', badge(lt.pass ? 'PASS' : 'FAIL')),
      el('p', { class: 'muted' }, `${lt.searches?.total ?? '—'} searches + ${lt.bookings?.total ?? '—'} bookings in ${fmtMs(lt.wallMs)} · ${lt.supplier || ''}`),
      el('div', { class: 'stat-grid' },
        stat('search p50', fmtMs(lt.searches?.p50)), stat('search p95', fmtMs(lt.searches?.p95)), stat('search p99', fmtMs(lt.searches?.p99)),
        stat('search errors', lt.searches?.errors), stat('bookings completed', lt.bookings?.completed), stat('sold out (refused)', lt.bookings?.soldOut),
        stat('oversold units', lt.oversold), stat('double charges', lt.doubleCharges)),
      el('p', { class: 'muted', style: 'font-size:.85rem' }, `Run ${fmtTime(lt.at)}`)));
  }
  if (fc) {
    parts.push(el('div', {},
      el('h3', {}, 'Cancel a full flight ', badge(fc.pass ? 'PASS' : 'FAIL')),
      el('p', { class: 'muted' }, `${fc.passengers} passengers · ${fc.bookings} bookings with linked hotels and cars`),
      el('div', { class: 'stat-grid' },
        stat('rebooked', fc.rebooked), stat('refund offered', fc.refundOffered), stat('needs a person', fc.needsHuman),
        stat('alerts sent', fc.notified), stat('slowest alert', fmtMs(fc.maxNotifyLatencyMs)), stat('linked items shifted', fc.linkedShifted)),
      el('p', { class: 'muted', style: 'font-size:.85rem' }, `Run ${fmtTime(fc.at)}`)));
  }
  box.replaceChildren(...parts);
  $('#load-section').hidden = parts.length === 0;
}

function renderTests() {
  const tests = data?.latest?.tests || [];
  const q = $('#filter-text').value.trim().toLowerCase();
  const s = $('#filter-status').value;
  const rows = tests.filter((t) => (!s || t.status === s) && (!q || `${t.name} ${t.file}`.toLowerCase().includes(q)));
  $('#tests tbody').replaceChildren(...rows.map((t) => el('tr', {},
    el('td', {}, el('span', { class: `st st-${t.status}` }, t.status === 'pass' ? '✔ PASS' : t.status === 'fail' ? '✖ FAIL' : '● SKIP')),
    el('td', {}, t.name, t.error ? el('div', { class: 'err' }, t.error) : null),
    el('td', { class: 'col-file' }, t.file || ''),
    el('td', { class: 'num' }, fmtMs(t.durationMs)))));
  $('#tests-empty').hidden = rows.length > 0;
}

function renderHistory() {
  const h = [...(data?.history || [])].reverse().slice(0, 30);
  $('#history tbody').replaceChildren(...h.map((r) => el('tr', {},
    el('td', {}, fmtTime(r.at)),
    el('td', {}, r.kind || ''),
    el('td', {}, ...(r.rules ? Object.entries(r.rules).map(([k, v]) => el('span', { style: 'margin-inline-end:6px', title: k }, `${k.replace('rule', 'R')} `, badge(v))) : [])),
    el('td', {}, r.summary || ''))));
}

$('#reload').addEventListener('click', load);
$('#filter-text').addEventListener('input', renderTests);
$('#filter-status').addEventListener('change', renderTests);
load();
