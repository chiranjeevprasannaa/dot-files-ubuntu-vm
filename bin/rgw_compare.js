'use strict';

// Resolve identities jointly. Recorded source ranges can disambiguate overloaded
// names. A line move alone isn't proof that two definitions differ.
function identities(a, b, rsA, rsB) {
  const variants = new Map(),
    keys = [new Map(), new Map()];
  for (const [side, d, rs] of [
      [0, a, rsA],
      [1, b, rsB]
    ]) {
    for (const r of rs)
      for (const c of r.calls) {
        const key = c.source_key || c.name;
        if (keys[side].has(key)) continue;
        const src = d.sources[key],
          file = sourceFile(d, c);
        const line = src?.start || src?.debug_line || d.debug_locations?.[key]?.match(/:(\d+)$/)?.[1];
        const signature = src?.signature?.replace(/\s+/g, ' ').trim();
        const where = file && line ? file + ':' + line : '';
        const rec = {
          key,
          file,
          signature,
          where,
          side,
          name: c.name,
          ambiguous: false
        };
        keys[side].set(key, rec);
        if (!variants.has(c.name)) variants.set(c.name, []);
        variants.get(c.name).push(rec);
      }
  }
  for (const [name, list] of variants) {
    const signatures = new Set(list.map(x => x.signature).filter(Boolean));
    const locations = new Set(list.map(x => x.where).filter(Boolean));
    const hasOverloads = signatures.size > 1;
    const hasMultiple = list.length > new Set(list.map(x => x.side)).size;
    const sameBuild = a.meta.build_id && a.meta.build_id === b.meta.build_id;
    for (const x of list) {
      x.identity = name;
      if (hasOverloads) {
        x.identity += ' · ' + (x.signature || x.where || x.key);
        x.ambiguous = !x.signature || list.some(y => !y.signature && y.side !== x.side);
      } else if (hasMultiple || locations.size > 1) {
        x.identity += ' · ' + (x.where || x.key);
        // Across builds, an identical signature in the same file may simply
        // have shifted lines. A conflicting file/unknown overload stays unresolved.
        if (!hasMultiple && x.signature && list.every(y => y.file === x.file && y.signature === x.signature) && !sameBuild)
          x.identity = name;
        else if (!x.where || (!sameBuild && !list.some(y => x.side !== y.side && x.where === y.where)))
          x.ambiguous = true;
      } else if (list.length > 1 && list.some(y => y.key !== x.key) && !list.every(y => y.where && y.where === x.where)) {
        x.ambiguous = true;
      }
    }
  }
  return keys;
}

function paths(rs, keys) {
  const rows = [],
    roots = [];
  for (const [index, r] of rs.entries()) {
    const base = rows.length;
    for (const [call, c] of r.calls.entries()) {
      const key = c.source_key || c.name,
        def = keys.get(key);
      const parent = c.parent === null ? null : base + c.parent;
      const siblings = parent === null ? roots : (rows[parent].children ??= []);
      const id = rows.length;
      rows.push({
        id,
        parent,
        order: siblings.length + 1,
        request: index + 1,
        tid: r.tid,
        call,
        key,
        identity: def.identity,
        file: def.file,
        ambiguous: def.ambiguous,
        name: c.name,
        depth: c.depth,
        duration: c.end - c.start,
        self: c.self,
        start: c.start,
        match: null
      });
      siblings.push(id);
    }
  }
  const counts = new Map(),
    totals = new Map();
  for (const row of rows) {
    const group = row.parent + '/' + row.request + '/' + row.identity;
    row.ordinal = (counts.get(group) || 0) + 1;
    counts.set(group, row.ordinal);
    row.occurrence = (totals.get(row.identity) || 0) + 1;
    totals.set(row.identity, row.occurrence);
    row.branch = !!row.children;
  }
  return {
    rows,
    roots,
    totals
  };
}

// All matching passes use hash buckets, not pairwise sequence matrices.
// Children of already paired callers have priority over cross-path matches.
function matchPaths(left, right) {
  const A = left.rows,
    B = right.rows,
    queue = [];

  function pair(x, y, basis) {
    x.match = y.id;
    y.match = x.id;
    x.basis = y.basis = basis;
    if (x.children && y.children) queue.push([x.children, y.children]);
  }

  function buckets(rows, ids, key) {
    const m = new Map();
    for (const id of ids) {
      const x = rows[id];
      if (x.match !== null || x.ambiguous) continue;
      const k = key(x, rows);
      if (!m.has(k)) m.set(k, []);
      m.get(k).push(x);
    }
    return m;
  }
  const shape = (x, rows) => JSON.stringify((x.children || []).map(i => rows[i].identity));

  function align(xs, ys, key, basis, repeats) {
    const a = buckets(A, xs, key),
      b = buckets(B, ys, key);
    for (const [k, l] of a) {
      const r = b.get(k);
      if (!r || l.length !== r.length || (!repeats && l.length !== 1)) continue;
      for (let j = 0; j < l.length; j++) pair(l[j], r[j], basis);
    }
  }
  const identity = x => x.request + '|' + x.identity;
  const context = (x, rows) => identity(x) + '|' + shape(x, rows);
  // Unequal repeat counts can still leave equal runs bounded by the
  // same previously matched calls. Only use stable, two-sided anchors.
  function withinAnchors(ids, rows, leftSide) {
    let before = null,
      waiting = [];
    for (const id of ids) {
      const row = rows[id];
      if (row.match === null) {
        if (before !== null) waiting.push(row);
        continue
      }
      const anchor = leftSide ? id : row.match;
      for (const item of waiting) item.window = before + ',' + anchor;
      before = anchor;
      waiting = [];
    }
  }
  let pos = 0;

  function local() {
    while (pos < queue.length) {
      const [xs, ys] = queue[pos++];
      align(xs, ys, context, 'same caller and child sequence', true);
      align(xs, ys, identity, 'same caller and occurrence', true);
      if (xs.length > 2 && ys.length > 2) {
        withinAnchors(xs, A, true);
        withinAnchors(ys, B, false);
        align(xs, ys, (x, rows) => x.window ? x.window + '|' + context(x, rows) : Symbol(),
          'same caller, surrounding matches and occurrence', true);
      }
    }
  }
  queue.push([left.roots, right.roots]);
  local();
  const allA = A.map(x => x.id),
    allB = B.map(y => y.id);
  // Unique remaining structural matches can reconnect a moved subtree.
  align(allA, allB, (x, rows) => context(x, rows) + '|' + (rows[x.parent]?.identity || ''), 'matching caller and children on another path', false);
  local();
  align(allA, allB, context, 'single corresponding child sequence', false);
  local();
  align(allA, allB, identity, 'single remaining occurrence', false);
  local();

  // A sibling insertion alone does not change relative order. Mark both
  // endpoints of every inversion, using prefix maxima and suffix minima.
  function inversions(children) {
    let hi = -1,
      lo = Infinity;

    function partner(x) {
      if (x.match === null) return;
      const y = B[x.match];
      if ((x.parent === null && y.parent === null) || (x.parent !== null && y.parent !== null && A[x.parent].match === y.parent)) return y;
    }
    for (const id of children) {
      const x = A[id],
        y = partner(x);
      if (!y) continue;
      if (y.order < hi) x.reversed = true;
      hi = Math.max(hi, y.order);
    }
    for (let i = children.length - 1; i >= 0; i--) {
      const x = A[children[i]],
        y = partner(x);
      if (!y) continue;
      if (y.order > lo) x.reversed = true;
      lo = Math.min(lo, y.order);
    }
  }
  inversions(left.roots);
  for (const x of A)
    if (x.children) inversions(x.children);
  for (const x of A) {
    if (x.match === null) continue;
    const y = B[x.match],
      p = A[x.parent];
    const changedParent = x.parent === null ? y.parent !== null : y.parent === null || p.match !== y.parent;
    const reason = changedParent ? 'Different caller path' : x.reversed ? 'Relative sibling order changed' : p?.moved ? 'Ancestor path or order changed' : 'Same caller path and relative order';
    x.reason = y.reason = reason;
    x.moved = y.moved = !!(changedParent || x.reversed || p?.moved);
    x.kind = y.kind = x.moved ? 'moved' : 'same';
  }
  for (const [side, other] of [
      [left, right],
      [right, left]
    ])
    for (const x of side.rows) {
      if (x.match !== null) continue;
      const repeated = other.totals.has(x.identity);
      x.kind = x.ambiguous || repeated ? 'uncertain' : 'unique';
      x.reason = x.ambiguous ? 'Uncertain identity · conflicting or missing source information' :
        repeated ? 'Uncertain occurrence · no unambiguous counterpart in this request position' : 'Unique to this selection · no counterpart';
    }
}

function overview(d, rs, rows) {
  const m = d.meta;
  return {
    name: m.name,
    id: m.id,
    profile: m.profile,
    revision: m.revision ?? null,
    dirty: m.dirty,
    tree: m.tree,
    build: m.build_id,
    instrumentation: m.command?.slice(0, m.command.indexOf('-d')),
    version: m.version,
    requests: rs.map(({
      label,
      method,
      http,
      start,
      duration,
      tid,
      boundary
    }) => ({
      label,
      method,
      http,
      start,
      duration,
      tid,
      boundary
    })),
    span: windowOf(rs).duration,
    calls: rows.length,
    depth: rows.reduce((a, c) => Math.max(a, c.depth), 0),
    warnings: d.warnings || []
  };
}

function compare(a, b, rsA, rsB) {

  const [keysA, keysB] = identities(a, b, rsA, rsB);
  const left = paths(rsA, keysA),
    right = paths(rsB, keysB);
  matchPaths(left, right);
  const pathA = left.rows,
    pathB = right.rows;
  const mapA = aggregate(a, rsA, keysA),
    mapB = aggregate(b, rsB, keysB);
  const A = overview(a, rsA, pathA),
    B = overview(b, rsB, pathB);
  const functions = [];
  for (const name of new Set([...mapA.keys(), ...mapB.keys()])) {
    const x = mapA.get(name),
      y = mapB.get(name);
    const kind = x && y ? 'shared' : x ? 'onlyA' : 'onlyB';
    const changed = key => JSON.stringify(x?.[key]) !== JSON.stringify(y?.[key]);
    functions.push({
      name,
      A: x,
      B: y,
      kind,
      count: changed('count'),
      edges: changed('callers') || changed('callees'),
      timing: Math.round(x?.total * 1000) !== Math.round(y?.total * 1000) || Math.round(x?.self * 1000) !== Math.round(y?.self * 1000),
      delta: x && y ? y.total - x.total : null,
      selfDelta: x && y ? y.self - x.self : null
    });
  }
  functions.sort((x, y) => Math.abs(y.delta || 0) - Math.abs(x.delta || 0) || x.name.localeCompare(y.name));
  const differences = ['profile', 'revision', 'tree', 'version', 'instrumentation', 'build'].filter(k => !A[k] || !B[k] || JSON.stringify(A[k]) !== JSON.stringify(B[k]));
  const result = {
    A,
    B,
    functions,
    pathA,
    pathB,
    differences,
    timeUnit: 'microseconds',
    delta: 'B minus A',
    method: 'Observed inclusive totals and self excluding direct children. Matches use recorded identity, source evidence, request position, caller, child sequence and sibling occurrence. Reordering uses relative order among matched siblings. No statistical inference.'
  };
  // Keep the export acyclic and free of viewer state.
  Object.defineProperty(result, 'views', {
    value: {
      A: {
        d: a,
        rs: rsA,
        stats: mapA,
        ...left
      },
      B: {
        d: b,
        rs: rsB,
        stats: mapB,
        ...right
      }
    }
  });
  return result;
}

function panel(side, info, rs) {
  const box = el('section', 'panel');
  box.append(el('h3', '', side + ' · ' + info.name + ' · ' + info.profile),
    el('p', 'm', (info.revision || 'Unknown revision') + (info.dirty ? ' · dirty' : '')),
    el('b', '', info.calls + ' calls · depth ' + info.depth + ' · ' + fmt(info.span) + ' span'),
    el('p', '', rs.map(describe).join('\n')), el('p', 'm', info.warnings.join('\n')));
  return box;
}

function delta(value, base) {
  const cell = el('td', '', value === null ? '—' : (value > 0 ? '+' : '') + fmtSigned(value));
  if (value !== null && Math.abs(value) > Math.max(100, base * .20)) cell.className = 'hot';
  return cell;
}

function fmtSigned(n) {
  return (n < 0 ? '−' : '') + fmt(Math.abs(n))
}

function metrics(x) {
  return x ? [x.count, fmt(x.total), fmt(x.self), fmt(x.average), fmt(x.min), fmt(x.max)] : Array(6).fill('—');
}

function functionTable(title, rows) {
  const box = el('details');
  box.open = true;
  box.append(el('summary', '', title + ' · ' + rows.length));
  const scroll = el('div', 'scroll'),
    table = el('table'),
    header = el('tr');
  for (const name of ['Function / relations', 'Calls A / B', 'Inclusive A / B', 'Δ incl.', 'Self A / B', 'Δ self', 'Mean A / B', 'Min A / B', 'Max A / B']) header.append(el('th', '', name));
  table.append(header);
  let shown = 0;
  const body = el('tbody');
  table.append(body);
  const more = action('Show more functions', append);

  function append() {
    const end = Math.min(shown + 150, rows.length);
    while (shown < end) {
      const f = rows[shown++];
      const row = el('tr'),
        info = el('td'),
        detail = el('details');
      detail.append(el('summary', '', f.name));
      for (const side of ['A', 'B']) {
        const x = f[side];
        if (!x) continue;
        detail.append(el('p', 'm', side + ' · ' + x.locations.join(', ') + '\nCallers · ' + (x.callers.join(', ') || 'root') + '\nCallees · ' + (x.callees.join(', ') || 'none recorded')));
      }
      info.append(detail);
      row.append(info);
      const left = metrics(f.A),
        right = metrics(f.B);
      left.forEach((v, i) => {
        row.append(el('td', '', v + ' / ' + right[i]));
        if (i === 1) row.append(delta(f.delta, f.A?.total));
        if (i === 2) row.append(delta(f.selfDelta, f.A?.self));
      });
      body.append(row);
    }
    more.hidden = shown >= rows.length;
  }
  append();
  scroll.append(table, more);
  box.append(scroll);
  return box;
}


const sides = ['A', 'B'],
  other = side => side === 'A' ? 'B' : 'A';
let comparison, inputs = {},
  compareId = 0,
  currentSide = 'A',
  selectedRow = null,
  highlight = '',
  searchIndex = -1;
const view = side => comparison.views[side];
const stateLabel = {
  same: 'Same order',
  moved: 'Different order',
  unique: 'Unique',
  uncertain: '? Uncertain'
};
const sourceOf = (v, r) => v.d.sources[r.key],
  hintOf = (v, r) => v.d.debug_locations?.[r.key];

function action(label, handler) {
  const button = el('button', '', label);
  button.onclick = handler;
  return button;
}

function changeBranch(side, row, open) {
  const v = view(side);
  v.nodes.get(row.id)?.open?.(open);
  if ($('sync').checked && row.match !== null) {
    const peer = view(other(side));
    peer.nodes.get(row.match)?.open?.(open);
    peer.sync.set(row.match, open);
  }
}

function mountSide(side) {
  const v = view(side),
    host = $('tree' + side);
  host.replaceChildren();
  host.scrollTop = 0;
  v.nodes = new Map();
  v.sync = new Map();
  let budget = 110;

  function mount(ids, container) {
    return siblingPages(container, ids, (id, box) => {
      const row = v.rows[id],
        parent = v.rows[row.parent],
        cross = crossing(row.file, parent?.file);
      if (!parent && v.rs.length > 1 && (!id || v.rows[id - 1].request !== row.request)) {
        box.append(el('div', 'requestLabel', '#' + row.request + ' · ' + describe(v.rs[row.request - 1])));
      }
      const node = el('article', 'n ob ' + row.kind + (cross ? ' cross' : ''));
      const card = el('div', 'card'),
        title = el('div', 'cardtitle'),
        foot = el('div', 'cardfoot');
      const entry = {
        node,
        card
      };
      v.nodes.set(id, entry);
      node.dataset.id = id;
      node.dataset.kind = row.kind;
      node.classList.toggle('cur', v.selected === id);
      card.title = row.reason + (row.basis ? ' · ' + row.basis : '');
      title.append(callTitle(row.name, () => selectCall(side, id)), el('time', '', fmt(row.duration)));
      card.append(title);
      code(card, sourceOf(v, row), hintOf(v, row), {
        cross,
        compare: true,
        foot,
        file: row.file,
        open: false
      });
      const count = v.totals.get(row.identity);
      const num = el('span', 'm', count > 1 ? 'Call ' + row.occurrence + ' of ' + count : '1 call');
      num.title = 'T' + row.tid + ' · depth ' + row.depth + ' · sibling ' + row.order + ' · self ' + fmt(row.self);
      const status = el('span', 'status', stateLabel[row.kind]);
      foot.append(num, status);
      card.append(foot);
      card.onclick = e => {
        if (!e.target.closest('button,details,pre') && !window.getSelection().toString()) selectCall(side, id);
      };
      node.append(card);
      box.append(node);
      budget--;
      if (!row.children) return;
      const kids = el('div', 'k' + (row.depth >= 5 ? ' deep' : ''));
      const toggle = action('', () => changeBranch(side, row, kids.hidden));
      foot.prepend(toggle);
      node.append(kids);
      entry.open = open => {
        if (open && !entry.page) entry.page = mount(row.children, kids);
        kids.hidden = !open;
        toggle.textContent = open ? '▾ Hide calls' : '▸ Show calls (' + row.children.length + ')';
        toggle.setAttribute('aria-expanded', String(open));
      };
      // Show the first divergence without opening every descendant.
      const show = budget > 0 && row.children.length < 65 && (row.depth === 0 ||
        (row.depth === 1 && row.kind === 'same' && row.children.length <= 4 && row.children.every(i => v.rows[i].kind === 'unique')));
      entry.open(v.sync.get(id) ?? show);
    }, 60);
  }
  v.rootPage = mount(v.roots, host);
}

function reveal(side, id, scroll) {
  const v = view(side),
    path = [],
    pane = $('tree' + side);
  for (let r = v.rows[id]; r; r = v.rows[r.parent]) path.push(r);
  let page = v.rootPage;
  for (const r of path.reverse()) {
    page(r.order - 1);
    const entry = v.nodes.get(r.id);
    if (r.id !== id) {
      entry.open(true);
      page = entry.page
    }
  }
  const entry = v.nodes.get(id);
  entry.node.classList.add('cur');
  if (scroll) {
    const card = entry.card.getBoundingClientRect(),
      outer = pane.getBoundingClientRect();
    pane.scrollTop += card.top - outer.top - Math.max(6, (pane.clientHeight - card.height) / 2);
    if (outer.bottom < 80 || outer.top > innerHeight - 100 || matchMedia('(max-width:900px)').matches)
      pane.scrollIntoView({
        block: 'center'
      });
  }
}

function detail(side, id) {
  const v = view(side),
    panel = $('detail' + side);
  if (id === null) {
    panel.textContent = 'No paired occurrence in ' + side + '.';
    return;
  }
  const r = v.rows[id],
    request = v.rs[r.request - 1];
  const ref = x => ({
    id: x.id,
    name: x.name,
    total: x.duration,
    visible: true
  });
  const g = {
    ...ref(r),
    identity: r.identity,
    calls: [request.calls[r.call]],
    tid: r.tid,
    depth: r.depth,
    parent: r.parent === null ? null : ref(v.rows[r.parent]),
    children: (r.children || []).map(i => ref(v.rows[i])),
    src: sourceOf(v, r),
    hint: hintOf(v, r)
  };
  inspectCall(g, panel, v.d, v.stats, h => selectCall(side, h.id, true), false);
  const path = [];
  for (let x = v.rows[r.parent]; x; x = v.rows[x.parent]) path.push(x.name);
  panel.prepend(el('b', '', side + ' · ' + v.d.trace), el('p', 'm', path.reverse().join(' → ') || 'Request root'));
}

function selectCall(side, id, scroll = false) {
  if (!comparison) return;
  currentSide = side;
  selectedRow = view(side).rows[id];
  const r = selectedRow;
  for (const key of sides) {
    const v = view(key),
      index = side === key ? id : r.match;
    v.nodes.get(v.selected)?.node.classList.remove('cur');
    v.selected = index;
    if (index !== null) reveal(key, index, key === side ? scroll : $('follow').checked);
    detail(key, index);
  }
  $('inspect').hidden = false;
  $('detailsBtn').disabled = false;
  $('counterpart').disabled = r.match === null;
  $('counterpart').textContent = r.match === null ? (r.kind === 'unique' ? 'No match' : 'Uncertain') : 'Go to ' + other(side);
  $('reason').textContent = r.reason + (r.basis ? ' · ' + r.basis : '');
  const x = view('A').rows[view('A').selected],
    y = view('B').rows[view('B').selected];
  $('difference').textContent = x && y ? 'B − A · inclusive ' + fmtSigned(y.duration - x.duration) + ' · self ' + fmtSigned(y.self - x.self) +
    ' · sibling ' + x.order + ' → ' + y.order + ' · depth ' + x.depth + ' → ' + y.depth +
    (comparison.differences.length ? ' · Different capture conditions, compare timings with care.' : '') : '';
}

function showHit(side, id) {
  selectCall(side, id, true);
  if (!matchMedia('(max-width:900px)').matches) $('paths').scrollIntoView({
    block: 'center'
  });
}

function resetSide(side) {
  mountSide(side);
  const v = view(side);
  if (v.selected != null) v.nodes.get(v.selected)?.node.classList.add('cur');
}

function setHighlight(kind) {
  highlight = kind;
  $('paths').dataset.focus = kind;
  for (const b of $('key').querySelectorAll('button')) b.setAttribute('aria-pressed', String(kind === b.className));
  searchComparison(0);
  // A highlighted category may only occur inside collapsed branches.
  if (kind && hits.length && !Array.from($('paths').querySelectorAll('article.' + kind)).some(node => !node.closest('[hidden]'))) {
    searchComparison(1);
  }
}
for (const b of $('key').querySelectorAll('button')) b.onclick = () => setHighlight(b.className === highlight ? '' : b.className);
let hits = [];

function searchComparison(step) {
  if (!comparison) return;
  if (!step) {
    const q = $('query').value.toLowerCase().trim();
    hits = [];
    searchIndex = -1;
    for (const side of sides)
      for (const r of view(side).rows) {
        if ((!highlight || highlight === r.kind) && (!q || r.name.toLowerCase().includes(q) || r.file.toLowerCase().includes(q)))
          hits.push(side === 'A' ? r.id : ~r.id);
      }
  } else if (hits.length) {
    searchIndex = searchIndex === -1 ? (step > 0 ? 0 : hits.length - 1) : (searchIndex + step + hits.length) % hits.length;
    const i = hits[searchIndex];
    showHit(i < 0 ? 'B' : 'A', i < 0 ? ~i : i);
  }
  $('hits').textContent = (searchIndex < 0 ? '' : (searchIndex + 1) + '/') + hits.length;
}
$('query').oninput = () => searchComparison(0);
document.addEventListener('keydown', e => {
  if ($('comparison').hidden || !comparison || e.altKey || e.ctrlKey || e.metaKey || e.target.matches('input,select,textarea')) return;
  if (e.key.toLowerCase() === 'j') searchComparison(1);
  if (e.key.toLowerCase() === 'k') searchComparison(-1);
});
$('query').onkeydown = e => {
  if (e.key === 'Enter') searchComparison(e.shiftKey ? -1 : 1)
};
$('prior').onclick = () => searchComparison(-1);
$('after').onclick = () => searchComparison(1);
$('counterpart').onclick = () => showHit(other(currentSide), selectedRow.match);
$('detailsBtn').onclick = () => $('inspect').scrollIntoView({
  block: 'start'
});
$('backFlow').onclick = $('flowTop').onclick = () => $('paths').scrollIntoView({
  block: 'center'
});
$('reportBtn').onclick = () => {
  $('analytics').open = true;
  $('analytics').scrollIntoView()
};
for (const side of sides) $('reset' + side).onclick = () => resetSide(side);

function renderDiff() {
  if (!comparison || !$('analytics').open) return;
  const filter = $('kind').value,
    q = $('find').value.trim().toLowerCase();
  const rows = comparison.functions.filter(f => (!q || [f.name, ...f.A?.locations || [], ...f.B?.locations || []].some(x => x.toLowerCase().includes(q))) &&
    (!filter || filter === f.kind || f[filter] && f.kind === 'shared'));
  $('tables').replaceChildren();
  for (const [kind, label] of [
      ['shared', 'Common functions'],
      ['onlyA', 'Only in A'],
      ['onlyB', 'Only in B']
    ]) {
    const subset = rows.filter(f => f.kind === kind);
    if (subset.length) $('tables').append(functionTable(label, subset));
  }
  if (!rows.length) $('tables').textContent = 'No functions match.';
}

function drawTimes() {
  if (!comparison || !$('timeCompare').open) return;
  for (const side of sides) {
    const v = view(side);
    const byCall = new Map(v.rows.map(r => [v.rs[r.request - 1].calls[r.call], r]));
    lanes($('lane' + side), v.d, v.rs, c => showHit(side, byCall.get(c).id), 1, () => true, c => {
      const kind = byCall.get(c).kind;
      return kind === 'uncertain' ? 'transparent' : 'var(--' + kind + ')';
    });
  }
}

function drawMoves() {
  if (!comparison || !$('moves').open) return;
  const host = $('moveRows');
  host.replaceChildren();
  const moved = comparison.pathA.filter(x => x.moved);
  siblingPages(host, moved, (x, box) => {
    const y = comparison.pathB[x.match];
    const row = el('div', 'bar');
    row.append(action(x.name + ' · #' + x.occurrence, () => showHit('A', x.id)),
      el('span', 'm', x.reason + ' · ' + (comparison.pathA[x.parent]?.name || 'root') + ' [' + x.order + '] → ' + (comparison.pathB[y.parent]?.name || 'root') + ' [' + y.order + ']'));
    box.append(row);
  });
}
$('timeCompare').ontoggle = drawTimes;
$('analytics').ontoggle = renderDiff;
$('moves').ontoggle = drawMoves;
$('find').oninput = $('kind').onchange = renderDiff;

function runCompare() {
  const {
    A: a,
    B: b
  } = inputs;
  const rsA = scope(a, $('scopeA').value),
    rsB = scope(b, $('scopeB').value);
  comparison = compare(a, b, rsA, rsB);
  Object.defineProperty(comparison, 'origin', {
    value: data
  });
  const {
    A,
    B,
    functions,
    differences,
    pathA,
    pathB
  } = comparison;
  const moved = pathA.filter(r => r.moved).length;
  const unpaired = pathA.filter(r => r.kind === 'uncertain').length + pathB.filter(r => r.kind === 'uncertain').length;
  $('results').hidden = false;
  $('export').disabled = false;
  $('inspect').hidden = true;
  $('detailsBtn').disabled = $('counterpart').disabled = true;
  $('counterpart').textContent = 'Go to match';
  selectedRow = null;
  for (const side of sides) {
    const v = view(side);
    $('head' + side).textContent = v.rs.length === 1 ? v.rs[0].label : v.rs.length + ' groups';
    $('totals' + side).textContent = v.rows.length + ' calls · ' + fmt(comparison[side].span);
    mountSide(side);
    $('detail' + side).replaceChildren();
  }
  $('overview').replaceChildren(panel('A', A, rsA), panel('B', B, rsB));
  $('caution').textContent = (differences.length ? 'Different or unknown ' + differences.join(', ') + '. Timing is not directly comparable. ' : '') +
    (unpaired ? unpaired + ' dashed calls have uncertain matches. ' : '') + 'File dots show source. HTTP paths use inferred log matches.';
  $('counts').textContent = ['shared', 'onlyA', 'onlyB'].map((k, i) => functions.filter(f => f.kind === k).length + [' common', ' A only', ' B only'][i]).join(' · ') + ' · ' + moved + ' moved pairs';
  $('matchNotes').textContent = comparison.method + ' Insertions by themselves do not change relative order. Concurrent requests are grouped by observed start position. Unresolved overloads may share a recorded name. Dashed calls are excluded from paired differences.';
  $('moveCount').textContent = 'Execution-order and path differences · ' + moved + ' pairs';
  $('find').value = $('kind').value = $('query').value = '';
  for (const id of ['laneA', 'laneB', 'moveRows', 'tables']) $(id).replaceChildren();
  setHighlight('');
  renderDiff();
  drawMoves();
  drawTimes();
}
async function prepareCompare() {
  const id = ++compareId;
  $('results').hidden = true;
  $('problem').textContent = 'Loading recordings…';
  for (const side of sides) $('scope' + side).disabled = true;
  try {
    const loaded = await Promise.all(sides.map(side => loadRecording($(side).value)));
    if (id !== compareId) return;
    for (const [i, side] of sides.entries()) {
      const d = loaded[i],
        picker = $('scope' + side),
        old = picker.value;
      fillScope(picker, d);
      if (inputs[side]?.id === d.id && old) picker.value = old;
      else if (side === 'A' && d === data) picker.value = $('picker').value;
      inputs[side] = d;
      picker.disabled = false;
    }
    $('problem').textContent = '';
    runCompare();
  } catch (e) {
    if (id === compareId) fail(e)
  }
}

function openComparison(params = new URLSearchParams()) {
  if (!catalog || !data) return;
  $('single').hidden = true;
  $('comparison').hidden = false;
  $('diff').className = 'primary';
  $('browse').className = '';
  if (!params.has('A') && comparison && comparison.origin === data && !$('results').hidden) return;
  const a = params.get('A') || $('record').value;
  const b = params.get('B') || ($('B').value !== a ? $('B').value : catalog.items.find(m => m.state === 'complete' && m.name !== a)?.name || a);
  if (![a, b].every(n => catalog.items.some(m => m.state === 'complete' && m.name === n))) {
    $('results').hidden = true;
    fail(Error('Compare requires two available recordings.'));
    return;
  }
  if (comparison && inputs.A.trace === a && inputs.B.trace === b && $('results').hidden === false) return;
  $('A').value = a;
  $('B').value = b;
  prepareCompare();
}
$('export').onclick = () => {
  const url = URL.createObjectURL(new Blob([JSON.stringify(comparison, null, 2)], {
    type: 'application/json'
  }));
  const link = el('a');
  link.href = url;
  link.download = comparison.A.name + '-vs-' + comparison.B.name + '.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
};
$('diff').onclick = () => openComparison();
$('browse').onclick = () => {
  compareId++;
  $('problem').textContent = '';
  $('single').hidden = false;
  $('comparison').hidden = true;
  $('browse').className = 'primary';
  $('diff').className = '';
};
$('A').onchange = $('B').onchange = prepareCompare;
$('scopeA').onchange = $('scopeB').onchange = runCompare;