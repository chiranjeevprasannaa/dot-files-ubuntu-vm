'use strict';
const $ = id => document.getElementById(id);

function el(tag, cls = '', text = '') {
  const e = document.createElement(tag);
  e.className = cls;
  e.textContent = text;
  return e;
}
// Keep the same hue across captures, including when only a DWARF hint is available.
function sourceFile(d, c) {
  const key = c.source_key || c.name;
  const file = d.sources[key]?.file || d.debug_locations?.[key]?.replace(/:\d+$/, '') || '';
  const prefix = d.meta.repository + '/';
  return file.startsWith(prefix) ? file.slice(prefix.length) : file;
}
const hues = new Map();

function fileColor(file) {
  if (!file) return 'var(--gap)';
  if (!hues.has(file)) {
    let h = 4139;
    for (const ch of file) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
    hues.set(file, 'hsl(' + ((h >>> 0) % 360) + ' 42% var(--fileL))');
  }
  return hues.get(file);
}

function paint(e, file) {
  e.style.setProperty('--c', fileColor(file));
}

function fileLegend() {
  $('legend').replaceChildren();
  for (const file of [...new Set(groups.map(g => g.file))].sort()) {
    const item = el('span', '', file.split('/').at(-1) || 'Unknown source');
    item.title = file;
    paint(item, file);
    $('legend').append(item);
  }
}

function crossing(file, parentFile) {
  return !!file && !!parentFile && file !== parentFile;
}

function callTitle(name, select) {
  const h = el('h3'),
    b = el('button', 'name', name);
  b.onclick = select;
  h.append(b);
  return h;
}
// Mount sibling pages on demand. Direct navigation can materialize just the
// target page without first expanding thousands of preceding calls.
function siblingPages(host, items, render, limit = 80) {
  const pages = new Map();

  function mount(page) {
    if (pages.has(page)) return;
    const start = page * limit,
      box = el('div', 'batch');
    box.style.display = 'contents';
    pages.set(page, box);
    for (let i = start; i < Math.min(items.length, start + limit); i++) render(items[i], box, i);
    const ids = Array.from(pages.keys()).sort((a, b) => a - b);
    const pieces = [];
    let next = 0;
    for (const id of ids) {
      if (id > next) pieces.push(more(next, id * limit));
      pieces.push(pages.get(id));
      next = id + 1;
    }
    if (next * limit < items.length) pieces.push(more(next, items.length));
    host.replaceChildren(...pieces);
  }

  function more(page, end) {
    const button = el('button', 'more', 'Show more · ' + (end - page * limit) + ' remaining');
    button.onclick = () => mount(page);
    return button;
  }
  mount(0);
  return i => mount(Math.floor(i / limit));
}
const fmt = u => u >= 1000 ? (u / 1000).toFixed(2) + ' ms' : Number(u.toFixed(3)) + ' µs';
const locationOf = (s, hint) => s ? s.file + ' · ' + s.start + '–' + s.end :
  'Source unresolved' + (hint ? ' · recorded at ' + hint : '');
let data, notes = {},
  request, roots, groups, current, expanded = false,
  activeRow;

function build() {
  const selected = scope(data, $('picker').value);
  request = windowOf(selected);
  $('position').textContent = selected.length + ' of ' + data.requests.length;
  $('evidence').textContent = selected.map(r => describe(r) + ' · ' + r.boundary + ' · ' + (r.dispatch || 'dispatch unavailable') + ' · +' + fmt(r.start - request.start) + ' · ' + (r.http ? 'Beast log match inferred by method and time' : 'HTTP path and status unavailable')).join('\n');
  roots = [];
  groups = [];
  current = null;
  activeRow = null;
  const rows = [],
    byCall = new Map(),
    file = $('file').value;
  for (const r of selected) {
    const parents = [];
    let covered = r.start;
    let previousEnd = r.start;
    for (const c of r.calls) {
      const parent = parents[c.parent],
        key = c.source_key || c.name;
      if (c.start - covered > 500) rows.push({
        name: 'Unrecorded gap',
        gap: true,
        start: covered,
        end: c.start,
        depth: 0
      });
      else if (c.start - previousEnd > 500) rows.push({
        name: 'Between observed calls',
        gap: true,
        start: previousEnd,
        end: c.start,
        depth: 0
      });
      previousEnd = c.end;
      covered = Math.max(covered, c.end);
      const g = {
        name: c.name,
        parent,
        depth: c.depth,
        children: [],
        calls: [c],
        total: c.end - c.start,
        key,
        file: sourceFile(data, c),
        src: data.sources[key],
        hint: data.debug_locations?.[key],
        note: notes[c.name],
        id: 'call' + groups.length,
        tid: r.tid
      };
      parents.push(g);
      groups.push(g);
      byCall.set(c, g);
      (parent ? parent.children : roots).push(g);
      rows.push(g);
    }
  }
  for (let i = groups.length - 1; i >= 0; i--) {
    const g = groups[i];
    g.matches = (!file || g.file === file) && ($('noise').checked || g.children.length || !/::(get_cct|get_subsys|gen_prefix|get_type|name)(::cxx11)?$/.test(g.name));
    g.visible = g.matches || g.children.some(c => c.visible);
  }
  fileLegend();
  const nThreads = new Set(selected.map(r => r.tid)).size;
  $('stats').textContent = fmt(request.duration) + ' span · ' + groups.length + ' calls · ' + nThreads + (nThreads === 1 ? ' thread' : ' threads') + '. Depth increases downward. Hatched strips mark scheduler intervals. Self time removes observed children and may include waits.';
  $('events').textContent = eventsFor(data, selected).map(e => 'T' + e.tid + ' ' + (e.value || e.name + ' ' + fmt(e.end - e.start)) + ' @ ' + (e.ts ?? e.start) + ' µs').join('\n') || 'No events captured in this interval.';
  $('tl').replaceChildren();
  $('tree').replaceChildren();
  $('details').textContent = 'Select a recorded function.';
  draw = () => lanes($('lanes'), data, selected, c => focusCall(byCall.get(c)), +$('zoom').value, c => byCall.get(c).visible);
  draw();
  const axis = el('div', 'r axis m'),
    ticks = el('span');
  for (let i = 0; i <= 4; i++) ticks.append(el('span', '', (request.duration * i / 4000).toFixed(2)));
  axis.append(el('span', '', 'Elapsed (ms)'), ticks, el('small', '', 'Duration'));
  $('tl').append(axis);
  const intervalList = el('div');
  $('tl').append(intervalList);
  let mounted = false;
  $('intervals').ontoggle = () => {
    if (!mounted && $('intervals').open) {
      mounted = true;
      siblingPages(intervalList, rows.filter(g => g.visible || g.gap), (g, box) => row(g, box), 300);
    }
  };
  $('intervals').ontoggle();
  $('ex').textContent = 'Select a call to see its timing and source.';
  summary = aggregate(data, selected);
  rootPage = mountNormal(roots, $('tree'));
  search(0);
}

function title(g) {
  return g.name + (g.calls?.length > 1 ? ' ×' + g.calls.length : '')
}

function row(g, container) {
  const r = el('button', 'r' + (g.gap ? ' gap' : '')),
    track = el('span', 'tr'),
    label = el('span', '', title(g));
  label.style.paddingLeft = Math.min(g.depth * 14, 130) + 'px';
  paint(r, g.file);
  const pct = u => 100 * u / (request.duration || 1) + '%';
  for (const c of g.calls || [g]) {
    const bar = el('i');
    bar.style.left = pct(c.start - request.start);
    bar.style.width = pct(c.end - c.start);
    track.append(bar);
    bar.onmouseenter = () => inspect(c);
    bar.onclick = e => {
      e.stopPropagation();
      inspect(c)
    };
  }
  r.append(label, track, el('small', '', fmt(g.gap ? g.end - g.start : g.total)));
  container.append(r);

  function inspect(c) {
    activeRow?.classList.remove('on');
    activeRow = r;
    r.classList.add('on');
    const panel = $('ex');
    paint(panel, g.file);
    panel.replaceChildren(el('strong', '', title(g)), document.createTextNode(
      ' · ' + fmt(c.end - c.start) + ' · start +' + fmt(c.start - request.start)));
    if (g.gap) return;
    if (g.calls.length > 1) panel.append(document.createTextNode(' · call ' + (g.calls.indexOf(c) + 1) + ' of ' + g.calls.length + ' · total ' + fmt(g.total)));
    const a = el('a', '', 'View in flow');
    a.href = '#' + g.id;
    a.onclick = e => {
      e.preventDefault();
      focusCall(g)
    };
    panel.append(el('div', 'm', locationOf(g.src, g.hint)), a);
    explain(panel, g.note);
  }
  r.onmouseenter = r.onfocus = r.onclick = () => inspect(g.calls?.[0] || g);
}

function explain(card, note) {
  for (const text of [note?.summary, note?.details])
    if (text) card.append(el('p', '', text));
}

function code(card, src, hint, options = {}) {
  const location = el('div', options.cross ? 'm boundary' : 'm', (options.cross ? '↳ ' : '') + locationOf(src, hint));
  if (options.compare) {
    const dot = el('i', 'fileDot');
    dot.style.setProperty('--file', fileColor(options.file));
    dot.title = options.file || 'Unknown source';
    location.prepend(dot);
  }
  card.append(location);
  if (!src) return;
  const box = el('details');
  box.append(el('summary', '', 'Source'));
  box.ontoggle = () => {
    if (!box.open || box.querySelector('pre')) return;
    const pre = el('pre');
    src.code.replace(/\n$/, '').split('\n').forEach((line, i) => {
      const target = src.start + i === src.debug_line ? el('mark') : pre;
      if (target !== pre) pre.append(target);
      target.append(el('i', '', src.start + i));
      const tokens = /(\/\/.*$|"(?:\\.|[^"\\])*"|\b(?:if|else|return|int|void|const|auto|bool|while|do|for|switch|case|break|new|override|virtual|nullptr|true|false|class|struct)\b)/g;
      line.split(tokens).forEach((part, j) => {
        if (j % 2) target.append(el('b', part.startsWith('/') ? 'm' : 'w', part));
        else target.append(part);
      });
      pre.append('\n');
    });
    box.append(pre);
  };
  (options.foot || card).append(box);
  box.open = options.open ?? expanded;
}

let rootPage;

function mountNormal(items, host) {
  const visible = items.filter(g => g.visible);
  visible.forEach((g, i) => g.sibling = i);
  return siblingPages(host, visible, branch);
}

function branch(g, container) {
  if (!g.visible) return;
  const node = el('article', 'n ob'),
    card = el('div', 'card');
  const cross = crossing(g.file, g.parent?.file);
  if (cross) node.classList.add('cross');
  paint(node, g.file);
  g.node = node;
  node.id = g.id;
  node.append(card);
  container.append(node);
  card.append(callTitle(title(g) + ' · ' + fmt(g.total), () => focusCall(g)));
  card.append(el('span', 'm', 'T' + g.tid + ' · self ' + fmt(g.calls[0].self) + ' · ' + summary.get(g.name).count + (summary.get(g.name).count === 1 ? ' call' : ' calls') + ' in selection'));
  explain(card, g.note);
  code(card, g.src, g.hint, {
    cross
  });
  const extra = g.note?.source_only_calls || [];
  if (!g.children.length && !extra.length) return;
  const btn = el('button'),
    kids = el('div', 'k' + (g.depth >= 5 ? ' deep' : ''));
  card.append(btn);
  node.append(kids);
  g.open = open => {
    if (open && !g.page) {
      const host = el('div', 'batch');
      host.style.display = 'contents';
      kids.append(host);
      g.page = mountNormal(g.children, host);
      for (const s of extra) {
        const n = el('article', 'n'),
          b = el('div', 'card');
        paint(n, s.file);
        b.append(el('h3', '', s.name + ' · source only'), el('p', '', s.why));
        code(b, s);
        n.append(b);
        kids.append(n);
      }
    }
    kids.hidden = !open;
    btn.textContent = open ? 'Hide calls' : 'Show calls (' + (g.children.length + extra.length) + ')';
    btn.setAttribute('aria-expanded', String(open));
  };
  btn.onclick = () => g.open(kids.hidden);
  g.open(groups.length > 4000 ? g.depth < 1 : g.depth < 2 || !!$('file').value);
}

function focusCall(g) {
  if (!g?.visible) return;
  const path = [];
  for (let p = g.parent; p; p = p.parent) path.push(p);
  let page = rootPage;
  for (const next of [...path.reverse(), g]) {
    page(next.sibling);
    if (next !== g) {
      next.open(true);
      page = next.page
    }
  }
  current?.node.classList.remove('cur');
  current = g;
  g.node.classList.add('cur');
  inspectCall(g);
  g.node.firstChild.scrollIntoView({
    block: 'center'
  });
}

function search(delta) {
  if (!groups) return;
  const q = $('q').value.toLowerCase().trim();
  const hits = groups.filter(g => g.matches && g.name.toLowerCase().includes(q));
  let index = hits.indexOf(current);
  if (delta && hits.length) {
    index = index < 0 ? (delta > 0 ? 0 : hits.length - 1) : (index + delta + hits.length) % hits.length;
    focusCall(hits[index]);
  }
  $('count').textContent = (index < 0 ? '' : index + 1 + '/') + hits.length;
}
$('q').oninput = () => search(0);
$('prev').onclick = () => search(-1);
$('next').onclick = () => search(1);
document.onkeydown = e => {
  if ($('single').hidden || e.altKey || e.ctrlKey || e.metaKey || !groups) return;
  if (e.target === $('q') && e.key === 'Enter') search(e.shiftKey ? -1 : 1);
  if (e.target.matches('input,select')) return;
  if (e.key.toLowerCase() === 'j') search(1);
  if (e.key.toLowerCase() === 'k') search(-1);
};
for (const id of ['expand', 'collapse']) $(id).onclick = () => {
  expanded = id === 'expand';
  document.querySelectorAll('#tree details').forEach(d => d.open = expanded);
};
$('topBtn').onclick = () => scrollTo(0, 0);
$('timeline').onclick = () => $('time').scrollIntoView();
$('flowBtn').onclick = () => $('flow').scrollIntoView();
let draw, summary, catalog, selection = 0;

function describe(r) {
  const h = r.http,
    query = h?.query.length ? '?' + h.query.join('&') : '';
  return r.label + ' · ' + (r.method || 'method unknown') + (h ? ' ' + h.path + query + ' → ' + h.status : '') + ' · T' + r.tid + ' · ' + fmt(r.duration);
}

function scope(d, value) {
  return value === 'all' ? d.requests : [d.requests[Number(value)]]
}

function windowOf(rs) {
  let start = Infinity,
    end = -Infinity;
  for (const r of rs) {
    start = Math.min(start, r.start);
    end = Math.max(end, r.start + r.duration)
  }
  return {
    start,
    end,
    duration: end - start
  };
}

function eventsFor(d, rs) {
  // Per-thread groups are ordered and disjoint. Find the last request
  // starting before the end of an event without scanning the recording.
  const byTid = new Map();
  for (const r of rs) {
    if (!byTid.has(r.tid)) byTid.set(r.tid, []);
    byTid.get(r.tid).push(r);
  }
  return [...d.scheduler, ...d.samples].filter(e => {
    const rows = byTid.get(e.tid);
    if (!rows) return false;
    let lo = 0,
      hi = rows.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (rows[mid].start <= (e.end ?? e.ts)) lo = mid + 1;
      else hi = mid;
    }
    return lo > 0 && rows[lo - 1].start + rows[lo - 1].duration >= (e.start ?? e.ts);
  });
}

function lanes(box, d, rs, click, zoom = 1, show = () => true, color = c => fileColor(sourceFile(d, c))) {
  box.replaceChildren();
  const w = windowOf(rs),
    pct = x => 100 * x / (w.duration || 1) + '%';
  const area = el('div');
  area.style.width = zoom * 100 + '%';
  box.append(area);
  const axis = el('div', 'bar m');
  axis.style.justifyContent = 'space-between';
  for (let i = 0; i <= 4; i++) axis.append(el('span', '', fmt(w.duration * i / 4)));
  area.append(axis);
  const lanesByTid = new Map();
  for (const r of rs) {
    if (!lanesByTid.has(r.tid)) lanesByTid.set(r.tid, []);
    lanesByTid.get(r.tid).push(r);
  }
  for (const [tid, requests] of lanesByTid) {
    const lane = el('div', 'lane');
    let depth = 0;
    area.append(el('b', 'm', 'T' + tid), lane);

    function place(e, start, end) {
      e.style.left = pct(start - w.start);
      e.style.width = pct(end - start);
      lane.append(e);
    }
    // Thin intervals below the display resolution share pixels. Keep the
    // widest representative per pixel and depth in large timelines.
    const pixels = requests.reduce((n, r) => n + r.calls.length, 0) > 5000 ? new Map() : null;
    const scale = (box.clientWidth || 1200) * zoom / (w.duration || 1);
    for (const r of requests) {
      const edge = el('div', 'slice', r.label);
      edge.title = describe(r);
      edge.style.background = 'var(--wash)';
      place(edge, r.start, r.start + r.duration);
      for (const c of r.calls) {
        if (!show(c)) continue;
        if (pixels) {
          const bin = c.depth + ':' + Math.floor((c.start - w.start) * scale);
          const prev = pixels.get(bin);
          if (prev && prev.end - prev.start >= c.end - c.start) continue;
          pixels.set(bin, c);
        } else addBar(c);
      }
    }
    if (pixels) {
      area.append(el('span', 'm', 'Dense view · longest call per pixel at each depth. The tree retains every call.'));
      for (const c of pixels.values()) addBar(c);
    }

    function addBar(c) {
      const bar = el('button', 'slice', c.name);
      bar.title = c.name + ' · ' + fmt(c.end - c.start) + ' · self ' + fmt(c.self) + ' · +' + fmt(c.start - w.start);
      bar.onclick = () => click(c);
      bar.style.setProperty('--c', color(c));
      bar.style.top = (c.depth + 1) * 18 + 'px';
      depth = Math.max(depth, c.depth);
      place(bar, c.start, c.end);
    }
    lane.style.height = (depth + 2) * 18 + 10 + 'px';
    for (const e of d.scheduler)
      if (e.tid === tid && e.end >= w.start && e.start < w.end) {
        const a = el('div', 'sched');
        a.title = e.name + ' ' + fmt(e.end - e.start);
        place(a, Math.max(w.start, e.start), Math.min(w.end, e.end));
      }
  }
}

function aggregate(d, rs, keys) {
  const identity = c => keys?.get(c.source_key || c.name)?.identity || c.name;
  const map = new Map();
  for (const r of rs)
    for (const c of r.calls) {
      const key = c.source_key || c.name,
        src = d.sources[key];
      if (!map.has(identity(c))) map.set(identity(c), {
        count: 0,
        total: 0,
        self: 0,
        min: Infinity,
        max: 0,
        first: c.start,
        last: c.end,
        callers: new Set(),
        callees: new Set(),
        locations: new Set()
      });
      const x = map.get(identity(c)),
        duration = c.end - c.start;
      x.count++;
      x.total += duration;
      x.self += c.self;
      x.min = Math.min(x.min, duration);
      x.max = Math.max(x.max, duration);
      x.first = Math.min(x.first, c.start);
      x.last = Math.max(x.last, c.end);
      x.locations.add(locationOf(src, d.debug_locations[key]));
      if (c.parent !== null) {
        const parent = identity(r.calls[c.parent]);
        x.callers.add(parent);
        map.get(parent).callees.add(identity(c));
      }
    }
  for (const x of map.values()) {
    for (const k of ['callers', 'callees', 'locations']) x[k] = Array.from(x[k]).sort();
    x.average = x.total / x.count;
  }
  return map;
}

function inspectCall(g, panel = $('details'), d = data, stats = summary, focus = focusCall, openCode = true) {
  const
    c = g.calls[0],
    a = stats.get(g.identity || g.name);
  panel.replaceChildren(el('h3', '', g.name), el('p', 'm', 'T' + g.tid + ' · depth ' + g.depth + ' · ' + c.start + '–' + c.end + ' µs (monotonic)'),
    el('p', '', 'This call · ' + fmt(g.total) + ' inclusive · ' + fmt(c.self) + ' self'),
    el('p', '', 'Arguments · ' + (c.arguments ?? 'unavailable') + '\nReturn · ' + (c.retval ?? 'unavailable')),
    el('p', 'm', a.count + (a.count === 1 ? ' call' : ' calls') + ' in selection · ' + fmt(a.total) + ' inclusive · ' + fmt(a.self) + ' self\nMean ' + fmt(a.average) + ' · min ' + fmt(a.min) + ' · max ' + fmt(a.max) + '\nFirst ' + a.first + ' · last ' + a.last + ' µs'));
  const links = el('div', 'bar');
  panel.append(links);

  function link(h, label) {
    const b = el('button', '', label + ' ' + h.name);
    b.disabled = !h.visible;
    b.onclick = () => focus(h);
    links.append(b);
  }
  if (g.parent) link(g.parent, '↑');
  const children = el('details');
  if (g.children.length) {
    children.append(el('summary', '', g.children.length + ' observed child calls'));
    panel.append(children);
    const list = el('div');
    children.append(list);
    children.ontoggle = () => {
      if (children.open && !list.childElementCount) siblingPages(list, g.children, (h, container) => {
        const b = el('button', '', h.name + ' · ' + fmt(h.total));
        b.disabled = !h.visible;
        b.onclick = () => focus(h);
        container.append(b);
      })
    }
  }
  const ev = eventsFor(d, [{
    tid: g.tid,
    start: c.start,
    duration: g.total
  }]);
  if (ev.length) panel.append(el('p', 'm', ev.map(e => e.value || e.name + ' ' + fmt(e.end - e.start)).join('\n')));
  if (g.src) {
    const path = d.meta.repository + '/' + g.src.file + ':' + g.src.debug_line;
    const copy = el('button', '', 'Copy file and line');
    copy.onclick = async () => {
      try {
        await navigator.clipboard.writeText(path);
        copy.textContent = 'Copied'
      } catch {
        copy.textContent = 'Select the path above to copy'
      }
    };
    panel.append(el('pre', '', g.src.signature), el('p', 'm', path), copy);
  }
  code(panel, g.src, g.hint, {
    open: openCode
  });
  panel.scrollTop = 0;
}

function fillScope(picker, d) {
  picker.replaceChildren(new Option('Entire recording · ' + d.requests.length + ' groups', 'all'));
  d.requests.forEach((r, i) => picker.add(new Option((i + 1) + ' · ' + describe(r), i)));
  picker.value = d.requests.length === 1 ? '0' : 'all';
  for (const opt of picker.options) opt.title = opt.text;
  picker.onfocus = () => picker.title = picker.selectedOptions[0]?.text || '';
  picker.onmouseenter = picker.onfocus;
}
async function fetchJSON(url) {
  const r = await fetch(url);
  if (!r.ok) throw Error(r.statusText + ' (' + url + ')');
  return r.json();
}

function fail(e) {
  $('problem').textContent = e.message
}
const recordingCache = new Map();

function loadRecording(name) {
  if (!recordingCache.has(name)) {
    const promise = fetchJSON('/trace/' + name).catch(e => {
      recordingCache.delete(name);
      throw e
    });
    recordingCache.set(name, promise);
    if (recordingCache.size > 3) recordingCache.delete(recordingCache.keys().next().value);
  }
  return recordingCache.get(name);
}
async function choose() {
  const token = ++selection;
  $('diff').disabled = !data;
  $('problem').textContent = 'Loading…';
  for (const id of ['tree', 'tl', 'lanes', 'details', 'picker', 'meta', 'stats', 'evidence', 'events', 'warning', 'position', 'file', 'recordInfo', 'ex', 'count']) $(id).replaceChildren();
  groups = null;
  draw = null;
  const d = await loadRecording($('record').value);
  if (token !== selection) return;
  data = d;
  notes = d.notes;
  $('problem').textContent = '';
  $('meta').textContent = d.trace + ' · ' + d.meta.profile + ' · ' + (d.revision || 'revision unavailable') + ' · ' + (d.dirty ? 'dirty checkout' : 'checkout status ' + (d.dirty === false ? 'clean' : 'unknown')) + ' · PID ' + (d.meta.pid || 'unknown') + ' · ' + d.scheduler.length + ' scheduler intervals';
  $('recordInfo').textContent = JSON.stringify({
    id: d.id,
    endpoint: d.meta.endpoint,
    executable: d.meta.executable,
    recordedRevision: d.meta.revision || 'unknown',
    snapshotRevision: d.revision,
    profile: d.meta.profile,
    created: d.meta.created,
    completed: d.meta.completed,
    taskPids: d.meta.threads,
    unmatched: d.meta.unmatched_by_name,
    native: d.meta.native_info,
    command: d.meta.command
  }, null, 2);
  const warnings = d.warnings.slice();
  if (d.dirty) warnings.push('Local changes at snapshot. Source may differ from the built binary.');
  if (d.newer.length) warnings.push('Files newer than recording: ' + d.newer.join(', '));
  $('warning').textContent = warnings.join('\n');
  fillScope($('picker'), d);
  $('zoom').value = 1;
  $('file').add(new Option('All files', ''));
  for (const file of [...new Set(d.requests.flatMap(r => r.calls.map(c => sourceFile(d, c))).filter(Boolean))].sort()) $('file').add(new Option(file, file));
  build();
  $('diff').disabled = false;
}
async function refresh() {
  recordingCache.clear();
  catalog = await fetchJSON('/catalog');
  for (const id of ['record', 'A', 'B']) {
    const select = $(id),
      prev = select.value;
    select.replaceChildren();
    for (const m of catalog.items) {
      const item = new Option([m.name, m.created, m.profile, m.duration != null ? m.duration + ' s' : '—', (m.count ?? '?') + (m.count === 1 ? ' request' : ' requests'), ((m.size || 0) / 1048576).toFixed(1) + ' MiB', m.state].join(' · '), m.name);
      if (id !== 'record') item.text = [m.name, (m.operations || []).join(' / '), m.profile, m.created?.replace('T', ' ').slice(0, 19), m.duration != null ? Number(m.duration.toFixed(3)) + ' s' : '—', m.state === 'complete' ? '' : m.state].filter(Boolean).join(' · ');
      item.disabled = m.state !== 'complete';
      select.add(item);
    }
    const wanted = prev || catalog.selected;
    if (Array.from(select.options).some(o => o.value === wanted && !o.disabled)) select.value = wanted;
    if (id === 'B' && !prev) select.value = catalog.items.find(m => m.state === 'complete' && m.name !== $('A').value)?.name || wanted;
  }
  if (!$('record').value) throw Error('No completed traces available');
  await choose();
}
$('record').onchange = () => choose().catch(fail);
$('file').onchange = $('picker').onchange = $('noise').onchange = () => {
  if (groups) build()
};
$('zoom').oninput = () => draw?.();
$('all').onclick = () => groups?.forEach(g => g.open?.(true));
$('none').onclick = () => groups?.forEach(g => g.open?.(false));
$('refresh').onclick = () => refresh().then(() => {
  if (!$('comparison').hidden) prepareCompare()
}).catch(fail);
refresh().then(() => {
  if (location.hash.startsWith('#compare')) openComparison(new URLSearchParams(location.hash.split('?')[1] || ''))
}).catch(fail);