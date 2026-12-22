"""Local, read-only Trace Explorer. No arbitrary filesystem routes."""

import errno
import json
import re
import socket
import subprocess as sp
import sys
import threading
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import rgw_store as store


def load(run):
    m = store.metadata(run)
    if m["state"] != "complete" or m["sizes"] != store.native_files(run):
        raise ValueError("Recording incomplete or modified")
    for name, h in m["native_sha256"].items():
        if name not in m["sizes"] or store.digest(run / "data" / name) != h:
            raise ValueError("Native data checksum mismatch")
    if m.get("analysis_sha256") and store.digest(run / "analysis.json") != m["analysis_sha256"]:
        raise ValueError("Analysis checksum mismatch")
    data = store.read(run / "analysis.json")
    if data["id"] != m["id"] or not data["requests"]:
        raise ValueError("Invalid analysis")
    notes = run / "explanations.json"
    data["notes"] = store.read(notes).get("functions", {}) if notes.exists() else {}
    warnings = list(m["warnings"])
    state = store.checkout()
    if not data.get("revision") or any(data.get(k) != v for k, v in state.items()):
        warnings.append("Checkout changed or unavailable. Showing saved excerpts.")
    for name, h in data["files"].items():
        path = (store.CEPH / name).resolve()
        if not path.is_relative_to(store.CEPH) or not path.is_file() or store.digest(path) != h:
            warnings.append("Source file changed or unavailable: " + name)
    data.update(meta=m, warnings=warnings)
    return data


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        self.respond(True)

    def do_HEAD(self):
        self.respond(False)

    def respond(self, body):
        if not re.fullmatch(
            r"(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]+)?", self.headers.get("Host", "")
        ):
            return self.send_error(403)
        key = self.path.partition("?")[0]
        mime = "application/json"
        try:
            if key in ("/", "/index.html"):
                content = Path(__file__).with_suffix(".html").read_bytes()
                mime = "text/html"
            elif key in ("/explorer.js", "/compare.js"):
                content = Path(__file__).with_name("rgw_" + key[1:]).read_bytes()
                mime = "text/javascript"
            elif key == "/catalog":
                content = json.dumps(
                    dict(items=store.catalog(), selected=self.server.selected)
                ).encode()
            elif key.startswith("/trace/"):
                content = json.dumps(load(store.path_for(key[7:]))).encode()
            else:
                return self.send_error(404)
        except (TypeError, KeyError, OSError, ValueError):
            return self.send_error(
                409, "Incomplete, changed or corrupt trace. Check list and rebuild."
            )
        self.send_response(200)
        self.send_header("Content-Type", mime + "; charset=utf-8")
        self.send_header("Content-Length", str(len(content)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header(
            "Content-Security-Policy",
            "default-src 'none'; connect-src 'self'; script-src 'self'; "
            "style-src 'unsafe-inline'; frame-ancestors 'none'",
        )
        self.end_headers()
        if body:
            self.wfile.write(content)

    def log_message(self, *_):
        pass


def open_browser(url):
    try:
        if Path("/opt/orbstack-guest/bin-hiprio/open").exists():
            if sp.call(["open", url]) == 0:
                return
        if webbrowser.open(url):
            return
    except OSError:
        pass
    print("Open the printed URL in your browser.", file=sys.stderr)


def show(run, uf, opts):
    print(f"Opening {run}", file=sys.stderr)

    class Server(ThreadingHTTPServer):
        address_family = socket.AF_INET6 if ":" in opts.host else socket.AF_INET

    try:
        server = Server((opts.host, opts.port), Handler)
    except OSError as error:
        if error.errno != errno.EADDRINUSE:
            raise
        server = Server((opts.host, 0), Handler)
    with server:
        server.selected = run.name
        try:
            host, port = server.server_address[:2]
            host = {"0.0.0.0": "127.0.0.1", "::": "::1"}.get(host, host)
            url = f"http://{f'[{host}]' if ':' in host else host}:{port}/"
            print(url, flush=True)
            if not opts.no_open:
                threading.Thread(target=open_browser, args=(url,), daemon=True).start()
            server.serve_forever()
        except KeyboardInterrupt:
            pass
