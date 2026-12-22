"""Local, offline RGW trace viewer shared by both recorder entry points."""
import argparse
from collections import defaultdict
import errno
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import shutil
import socket
import subprocess as sp
import sys
import tempfile
import threading
import webbrowser

CEPH = Path.home() / 'ceph'


def select_run(history, uf):
    parser = argparse.ArgumentParser(prog=Path(sys.argv[0]).name + ' web')
    parser.add_argument('trace_dir', metavar='TRACE_DIR', nargs='?', type=Path)
    parser.add_argument('--port', default=8080, type=int)
    parser.add_argument('--host', default='127.0.0.1')
    parser.add_argument('--no-open', action='store_true')
    opts = parser.parse_args(sys.argv[2:])
    if not 0 <= opts.port <= 65535:
        parser.error('port must be between 0 and 65535')
    runs = ([opts.trace_dir.expanduser()] if opts.trace_dir else
            sorted((p.parent for p in history.glob('*/process.json')), reverse=True))
    for run in runs:
        data = run / 'data'
        if (data/'info').is_file() and sp.run([uf, 'info', '-d', data],
                stdout=sp.DEVNULL, stderr=sp.DEVNULL).returncode == 0:
            return run.resolve(), opts
    parser.error('No readable finished recording in ' + str(opts.trace_dir or history))


def intervals(events):
    # Pair independently by name. Recover nesting from completed intervals only.
    pending = defaultdict(list)
    threads = defaultdict(list)
    scheduler = []
    stray = 0
    for seq, event in enumerate(events):
        if event['ph'] not in ('B', 'E'):
            continue
        tid = event.get('tid', event.get('pid'))
        name, ts = event['name'], event['ts']
        stack = pending[tid, name]
        if event['ph'] == 'B':
            stack.append((ts, seq))
        elif stack and stack[-1][0] <= ts:
            start, order = stack.pop()
            if name.startswith('linux:'):
                scheduler.append(dict(tid=tid, name=name, start=start, end=ts))
            else:
                threads[tid].append((start, order, ts, name))
        else:
            stray += 1
    return threads, scheduler, stray + sum(map(len, pending.values()))


def requests(tid, spans):
    calls, parents = [], []
    op = None
    finished = header_seen = False

    def pack():
        start = calls[0]['start']
        end = max(c['end'] for c in calls)
        label = op or 'Unidentified operation'
        if any(c['name'].startswith('RGWListBuckets::') for c in calls):
            label += ' · ListBuckets'
        elif op and '_Obj_' in op and op.endswith('::op_put'):
            label += ' · Object PUT'
        return dict(tid=tid, label=label, start=start, duration=round(end-start, 3), calls=calls)

    for start, _, end, name in sorted(spans):
        while parents and (calls[parents[-1]]['end'] < end or
                           calls[parents[-1]]['end'] <= start):
            parents.pop()
        method = name.split('::')[-1]
        handler = name.startswith('RGWHandler')
        dispatch = handler and method.startswith('op_') and method != 'op_mask'
        header = handler and method == 'init_from_header'
        entering = handler and (dispatch or method in (
            'validate_bucket_name', 'init_from_header', 'init', 'get_op'))
        if not parents and calls and (method == 'process_request' or
                                      (header and header_seen) or
                                      (entering and (op or finished))):
            yield pack()
            calls, op = [], None
            finished = header_seen = False
        header_seen |= header
        if dispatch and not op:
            op = name
        finished |= handler and method.startswith('~')
        calls.append(dict(name=name, start=start, end=end,
                          parent=parents[-1] if parents else None))
        parents.append(len(calls)-1)
    if calls:
        yield pack()


def canonical(name):
    return re.sub(r'(::cxx11|\[abi:cxx11\])$', '', name)


def locations(path, names):
    found = defaultdict(set)
    if path.is_file():
        with path.open(errors='replace') as stream:
            key = None
            for line in stream:
                if line.startswith('F:'):
                    key = canonical(line.strip().split(maxsplit=2)[-1])
                elif key in names and line.startswith('L:'):
                    parts = line.strip().split(maxsplit=2)
                    if len(parts) == 3 and parts[1].isdigit():
                        found[key].add((parts[2], int(parts[1])))
    return found


# Preserve offsets and newlines while masking comments and literals.
LITERAL = re.compile(r"""//[^\n]*|/\*.*?\*/|R"([^\s()]{0,16})\(.*?\)\1"|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\\n])*'""", re.S)


def masked(text):
    return LITERAL.sub(lambda m: re.sub('[^\n]', ' ', m[0]), text)


def closing_line(text, brace):
    depth = 0
    for token in re.finditer('[{}]', text[brace:]):
        depth += 1 if token[0] == '{' else -1
        if depth == 0:
            return text.count('\n', 0, brace+token.start())


def excerpt(lines, key, line):
    if not 1 <= line <= len(lines):
        return
    outer, _, suffix = key.partition('::$_')
    short = outer.split('::')[-1]
    pattern = re.compile(r'(?<![\w:~])(' + re.escape(outer) + '|' +
                         re.escape(short) + r')\s*\(')
    matches = []
    # A lambda may be hundreds of lines into its enclosing function.
    for idx in range(max(0, line-(3000 if suffix else 32)), min(len(lines), line+5)):
        match = pattern.search(lines[idx])
        if not match:
            continue
        if match[1] != outer:
            # Require the correct enclosing class for unqualified methods.
            owner = outer.split('::')[-2]
            prefix = masked(''.join(lines[max(0, idx-1500):idx]))
            classes = re.findall(r'\b(?:class|struct)\s+(\w+)\s*(?:final\s*)?(?::[^;{}]*)?\{', prefix)
            if not classes or classes[-1] != owner or idx >= line:
                continue
        if re.search(r'[.=(]|\breturn\b', lines[idx][:match.start()]):
            continue
        clean = masked(''.join(lines[idx:idx+3000]))
        if not pattern.match(clean, match.start()):
            continue
        brace = clean.find('{', match.end())
        if brace < 0 or re.search(r'[;}]', clean[match.end():brace]):
            continue
        offset = closing_line(clean, brace)
        if offset is not None and idx+offset+1 >= line:
            matches.append((idx, idx+offset+1))
    if len(matches) != 1:
        return
    idx, end = matches[0]
    if suffix:
        # A macro expansion may lack a literal lambda at the debug line.
        if not idx < line <= end:
            return
        clean = masked(''.join(lines[idx:end]))
        lambdas = []
        for match in re.finditer(r'\[[^\]\n]*\]\s*(?:\([^)]*\)\s*)?(?:mutable\s*)?\{', clean):
            offset = closing_line(clean, match.end()-1)
            start = clean.count('\n', 0, match.start())
            if offset is not None and idx+start < line <= idx+offset+1:
                lambdas.append((idx+start, idx+offset+1))
        if len(lambdas) != 1:
            return
        idx, end = lambdas[0]
    return dict(start=idx+1, end=end, code=''.join(lines[idx:end]))


def distinguish(data, uf, groups, entries):
    # Demangling can give distinct lambdas the same name. Only accept an
    # exact replay entry timestamp and a location confirmed by the dbg file.
    ambiguous = {(r['tid'], round(c['start']*1000), c['name']): c
                 for r in groups for c in r['calls']
                 if len(entries[canonical(c['name'])]) > 1}
    if not ambiguous:
        return {}
    pattern = re.compile(r'\s*\[(\d+)\]\s+(\d+)\.(\d{9}) \|\s+(.+?)\(\)(?:;| \{) /\* (.+):(\d+) \*/')
    extra = {}
    with sp.Popen([uf, 'replay', '--srcline', '-f', 'time,tid', '-d', data],
                  stdout=sp.PIPE, text=True, errors='replace') as proc:
        for row in proc.stdout:
            m = pattern.match(row)
            if not m:
                continue
            tid, sec, ns, name, file, line = m.groups()
            c = ambiguous.get((int(tid), int(sec+ns), name))
            location = (file, int(line))
            if c and location in entries[canonical(name)]:
                key = f'{name} @ {file}:{line}'
                c['source_key'] = key
                extra[key] = (name, {location})
    return extra


def sources(data, uf, groups):
    names = {c['name'] for r in groups for c in r['calls']}
    entries = locations(data/'radosgw.dbg', {canonical(n) for n in names})
    targets = {n: (n, entries[canonical(n)]) for n in sorted(names)}
    targets.update(distinguish(data, uf, groups, entries))
    files, result, hashes = {}, {}, {}
    newer = []
    for name, (function, choices) in targets.items():
        key = canonical(function)
        result[name] = None
        if len(choices) != 1:
            continue
        file, line = next(iter(choices))
        path = (CEPH/file).resolve()
        if not path.is_relative_to(CEPH.resolve()) or not path.is_file():
            continue
        rel = str(path.relative_to(CEPH.resolve()))
        if path not in files:
            raw = path.read_bytes()
            hashes[rel] = hashlib.sha256(raw).hexdigest()
            files[path] = raw.decode(errors='replace').splitlines(True)
            if path.stat().st_mtime > (data/'info').stat().st_mtime:
                newer.append(rel)
        snippet = excerpt(files[path], key, line)
        if snippet:
            result[name] = dict(file=rel, debug_line=line, **snippet)
    hints = {n: f'{file}:{line}' for n, (_, places) in targets.items()
             if len(places) == 1 and not result[n] for file, line in places}
    return result, hashes, newer, hints


def generate(run, uf):
    data = run/'data'
    events = json.loads(sp.check_output([uf, 'dump', '--chrome', '-d', data]))['traceEvents']
    threads, scheduler, unmatched = intervals(events)
    groups = sorted((r for t, spans in threads.items() for r in requests(t, spans)),
                    key=lambda r: r['start'])
    if not groups:
        raise RuntimeError('No complete function calls in ' + str(data))
    snippets, hashes, newer, hints = sources(data, uf, groups)

    def git(*args):
        return sp.check_output(['git', '--no-optional-locks', '-C', CEPH, *args], text=True).strip()
    try:
        revision = git('rev-parse', 'HEAD')
        dirty = bool(git('status', '--porcelain'))
    except (OSError, sp.CalledProcessError):
        revision = dirty = None
    payload = dict(trace=run.name, revision=revision, dirty=dirty, files=hashes,
                   newer=newer, debug_locations=hints, requests=groups, sources=snippets, scheduler=scheduler,
                   unmatched=unmatched)
    web = run/'web'
    if web.is_symlink() or web.resolve().is_relative_to(CEPH.resolve()):
        raise RuntimeError('Unsafe output directory')
    web.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=web) as tmp:
        for name, content in [('data.json', json.dumps(payload)),
                              ('index.html', Path(__file__).with_suffix('.html').read_text())]:
            path = Path(tmp)/name
            path.write_text(content)
            path.replace(web/name)
    return web


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        self.respond(True)

    def do_HEAD(self):
        self.respond(False)

    def respond(self, body):
        key = self.path.partition('?')[0]
        if key == '/':
            key = '/index.html'
        if key not in ('/index.html', '/data.json', '/explanations.json'):
            return self.send_error(404)
        try:
            fd = os.open(key[1:], os.O_RDONLY | os.O_NOFOLLOW, dir_fd=self.server.directory)
        except OSError:
            if key != '/explanations.json':
                return self.send_error(404)
            self.send_response(204)
            self.send_header('Cache-Control', 'no-store')
            self.end_headers()
            return
        with os.fdopen(fd, 'rb') as f:
            self.send_response(200)
            mime = 'text/html' if key.endswith('.html') else 'application/json'
            self.send_header('Content-Type', mime + '; charset=utf-8')
            self.send_header('Content-Length', str(os.fstat(fd).st_size))
            self.send_header('Cache-Control', 'no-store')
            self.send_header('Content-Security-Policy',
                             "default-src 'none'; connect-src 'self'; script-src 'unsafe-inline'; "
                             "style-src 'unsafe-inline'; frame-ancestors 'none'")
            self.end_headers()
            if body:
                shutil.copyfileobj(f, self.wfile)

    def log_message(self, *_):
        pass


def open_browser(url):
    try:
        if Path('/opt/orbstack-guest/bin-hiprio/open').exists():
            if sp.call(['open', url]) == 0:
                return
        if webbrowser.open(url):
            return
    except OSError:
        pass
    print('Open the printed URL in your browser.', file=sys.stderr)


def show(run, uf, opts):
    print(f'Opening {run}', file=sys.stderr)
    web = generate(run, uf)

    class Server(ThreadingHTTPServer):
        address_family = socket.AF_INET6 if ':' in opts.host else socket.AF_INET

    try:
        server = Server((opts.host, opts.port), Handler)
    except OSError as error:
        if error.errno != errno.EADDRINUSE:
            raise
        server = Server((opts.host, 0), Handler)
    with server:
        server.directory = os.open(web, os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            host, port = server.server_address[:2]
            host = {'0.0.0.0': '127.0.0.1', '::': '::1'}.get(host, host)
            url = f'http://{f"[{host}]" if ":" in host else host}:{port}/'
            print(url, flush=True)
            if not opts.no_open:
                threading.Thread(target=open_browser, args=(url,), daemon=True).start()
            server.serve_forever()
        except KeyboardInterrupt:
            pass
        finally:
            os.close(server.directory)
