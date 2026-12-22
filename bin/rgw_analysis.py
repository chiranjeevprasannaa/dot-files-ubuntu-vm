"""Derive request spans, event details, source snapshots and native reports."""

import hashlib
import json
import re
import subprocess as sp
import tempfile
from collections import defaultdict
from pathlib import Path

from rgw_store import (
    ARGS,
    CEPH,
    RETURNS,
    UF,
    checkout,
    digest,
    native_files,
    read,
    write,
)


def intervals(events):
    # Pair independently by name. Recover nesting from completed intervals only.
    pending = defaultdict(list)
    threads = defaultdict(list)
    scheduler = []
    unmatched = defaultdict(int)
    for seq, event in enumerate(events):
        if event["ph"] not in ("B", "E"):
            continue
        tid = event.get("tid", event.get("pid"))
        name, ts = event["name"], event["ts"]
        stack = pending[tid, name]
        if event["ph"] == "B":
            stack.append((ts, seq, event.get("args", {})))
        elif stack and stack[-1][0] <= ts:
            start, order, args = stack.pop()
            if name.startswith("linux:"):
                scheduler.append(dict(tid=tid, name=name, start=start, end=ts))
            else:
                values = {}
                if name in ARGS and "arguments" in args:
                    values["arguments"] = ARGS[name][1] + " " + args["arguments"]
                if name in RETURNS and "retval" in event.get("args", {}):
                    values["retval"] = event["args"]["retval"]
                threads[tid].append((start, order, ts, name, values))
        else:
            unmatched[name] += 1
    for (_, name), stack in pending.items():
        if stack:
            unmatched[name] += len(stack)
    return threads, scheduler, dict(unmatched)


def requests(tid, spans):
    calls, parents = [], []
    op = None
    finished = header_seen = False

    def pack():
        start = calls[0]["start"]
        end = max(c["end"] for c in calls)
        return dict(tid=tid, start=start, duration=round(end - start, 3), calls=calls)

    for start, _, end, name, values in sorted(spans):
        while parents and (calls[parents[-1]]["end"] < end or calls[parents[-1]]["end"] <= start):
            parents.pop()
        method = name.split("::")[-1]
        handler = name.startswith("RGWHandler")
        dispatch = handler and method.startswith("op_") and method != "op_mask"
        header = handler and method == "init_from_header"
        entering = handler and (
            dispatch or method in ("validate_bucket_name", "init_from_header", "init", "get_op")
        )
        if (
            not parents
            and calls
            and (
                calls[0]["name"] == "process_request"
                or method == "process_request"
                or (header and header_seen)
                or (entering and (op or finished))
            )
        ):
            yield pack()
            calls, op = [], None
            finished = header_seen = False
        header_seen |= header
        if dispatch and not op:
            op = name
        finished |= handler and method.startswith("~")
        calls.append(
            dict(
                name=name,
                start=start,
                end=end,
                depth=len(parents),
                self=round(end - start, 3),
                **values,
                parent=parents[-1] if parents else None,
            )
        )
        if parents:
            parent = calls[parents[-1]]
            parent["self"] = round(parent["self"] - (end - start), 3)
        parents.append(len(calls) - 1)
    if calls:
        yield pack()


def canonical(name):
    return re.sub(r"(::cxx11|\[abi:cxx11\])$", "", name)


def locations(path, names):
    found = defaultdict(set)
    if path.is_file():
        with path.open(errors="replace") as stream:
            key = None
            for line in stream:
                if line.startswith("F:"):
                    key = canonical(line.strip().split(maxsplit=2)[-1])
                elif key in names and line.startswith("L:"):
                    parts = line.strip().split(maxsplit=2)
                    if len(parts) == 3 and parts[1].isdigit():
                        found[key].add((parts[2], int(parts[1])))
    return found


# Preserve offsets and newlines while masking comments and literals.
LITERAL = re.compile(
    r"""//[^\n]*|/\*.*?\*/|R"([^\s()]{0,16})\(.*?\)\1"|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\\n])*'""",
    re.S,
)


def masked(text):
    return LITERAL.sub(lambda m: re.sub("[^\n]", " ", m[0]), text)


def closing_line(text, brace):
    depth = 0
    for token in re.finditer("[{}]", text[brace:]):
        depth += 1 if token[0] == "{" else -1
        if depth == 0:
            return text.count("\n", 0, brace + token.start())


def excerpt(lines, key, line):
    if not 1 <= line <= len(lines):
        return
    outer, _, suffix = key.partition("::$_")
    outer = re.sub(r"^(rgw::sal::|rgw::putobj::)", "", outer)
    short = outer.split("::")[-1]
    pattern = re.compile(r"(?<![\w:~])(" + re.escape(outer) + "|" + re.escape(short) + r")\s*\(")
    matches = []
    # A lambda may be hundreds of lines into its enclosing function.
    for idx in range(max(0, line - (3000 if suffix else 32)), min(len(lines), line + 5)):
        match = pattern.search(lines[idx])
        if not match:
            continue
        if match[1] != outer:
            # Require the correct enclosing class for unqualified methods.
            owner = outer.split("::")[-2]
            prefix = masked("".join(lines[max(0, idx - 1500) : idx]))
            classes = re.findall(
                r"\b(?:class|struct)\s+(\w+)\s*(?:final\s*)?(?::[^;{}]*)?\{", prefix
            )
            if not classes or classes[-1] != owner or idx >= line:
                continue
        if re.search(r"[.=(]|\breturn\b", lines[idx][: match.start()]):
            continue
        clean = masked("".join(lines[idx : idx + 3000]))
        if not pattern.match(clean, match.start()):
            continue
        brace = clean.find("{", match.end())
        if brace < 0 or re.search(r"[;}]", clean[match.end() : brace]):
            continue
        offset = closing_line(clean, brace)
        if offset is not None and idx + offset + 1 >= line:
            matches.append((idx, idx + offset + 1))
    if len(matches) != 1:
        return
    idx, end = matches[0]
    if suffix:
        # A macro expansion may lack a literal lambda at the debug line.
        if not idx < line <= end:
            return
        clean = masked("".join(lines[idx:end]))
        lambdas = []
        for match in re.finditer(r"\[[^\]\n]*\]\s*(?:\([^)]*\)\s*)?(?:mutable\s*)?\{", clean):
            offset = closing_line(clean, match.end() - 1)
            start = clean.count("\n", 0, match.start())
            if offset is not None and idx + start < line <= idx + offset + 1:
                lambdas.append((idx + start, idx + offset + 1))
        if len(lambdas) != 1:
            return
        idx, end = lambdas[0]
    code = "".join(lines[idx:end])
    return dict(start=idx + 1, end=end, code=code, signature=code.split("{", 1)[0].strip())


def distinguish(data, uf, groups, entries):
    # Demangling can give distinct lambdas the same name. Only accept an
    # exact replay entry timestamp and a location confirmed by the dbg file.
    ambiguous = {
        (r["tid"], round(c["start"] * 1000), c["name"]): c
        for r in groups
        for c in r["calls"]
        if len(entries[canonical(c["name"])]) > 1
    }
    if not ambiguous:
        return {}
    pattern = re.compile(
        r"\s*\[(\d+)\]\s+(\d+)\.(\d{9}) \|\s+(.+?)\(\)(?:;| \{) /\* (.+):(\d+) \*/"
    )
    extra = {}
    with sp.Popen(
        [uf, "replay", "--srcline", "-f", "time,tid", "-d", data],
        stdout=sp.PIPE,
        text=True,
        errors="replace",
    ) as proc:
        for row in proc.stdout:
            m = pattern.match(row)
            if not m:
                continue
            tid, sec, ns, name, file, line = m.groups()
            c = ambiguous.get((int(tid), int(sec + ns), name))
            location = (file, int(line))
            if c and location in entries[canonical(name)]:
                key = f"{name} @ {file}:{line}"
                c["source_key"] = key
                extra[key] = (name, {location})
    return extra


def sources(data, uf, groups):
    names = {c["name"] for r in groups for c in r["calls"]}
    entries = locations(data / "radosgw.dbg", {canonical(n) for n in names})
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
        path = (CEPH / file).resolve()
        if not path.is_relative_to(CEPH.resolve()) or not path.is_file():
            continue
        rel = str(path.relative_to(CEPH.resolve()))
        if path not in files:
            raw = path.read_bytes()
            hashes[rel] = hashlib.sha256(raw).hexdigest()
            files[path] = raw.decode(errors="replace").splitlines(True)
            if path.stat().st_mtime > (data / "info").stat().st_mtime:
                newer.append(rel)
        snippet = excerpt(files[path], key, line)
        if snippet:
            result[name] = dict(file=rel, debug_line=line, **snippet)
    hints = {
        n: f"{file}:{line}"
        for n, (_, places) in targets.items()
        if len(places) == 1 and not result[n]
        for file, line in places
    }
    return result, hashes, newer, hints


def classify(groups, meta):
    candidates = defaultdict(list)
    by_log = defaultdict(list)
    for i, r in enumerate(groups):
        names = {c["name"] for c in r["calls"]}
        dispatch = next(
            (
                c["name"]
                for c in r["calls"]
                if re.match(
                    r"^RGWHandler.*::op_(get|put|head|delete|post|options|patch)$", c["name"]
                )
            ),
            None,
        )
        method = dispatch.split("_")[-1].upper() if dispatch else None
        operation = dispatch or (
            "Unresolved request" if "process_request" in names else "Unassigned calls"
        )
        if "RGWListBuckets::execute" in names:
            operation = "ListBuckets"
        elif any(n.startswith("RGWGetPart") for n in names):
            operation = "GetPart"
        elif "RGWHandler_REST_Obj_S3::get_obj_op" in names:
            operation = {"GET": "GetObject", "HEAD": "HeadObject"}.get(method, operation)
        elif "rgw::sal::RadosMultipartWriter::complete" in names:
            operation = "UploadPart"
        elif "RGWPutObj::execute" in names:
            operation = "Object write"
        r.update(
            method=method,
            operation=operation,
            dispatch=dispatch,
            boundary="process_request"
            if "process_request" in names
            else "inferred from handler calls",
            request=bool(dispatch or "process_request" in names),
        )
        if not method or "wall_offset" not in meta or abs(meta.get("clock_drift", 0)) > 0.01:
            continue
        wall_end = meta["wall_offset"] + (r["start"] + r["duration"]) / 1e6
        for j, entry in enumerate(meta.get("access", [])):
            if entry["method"] == method and abs(entry["end"] - wall_end) < 0.025:
                candidates[i].append(j)
                by_log[j].append(i)
    for i, r in enumerate(groups):
        if len(candidates[i]) == 1 and len(by_log[candidates[i][0]]) == 1:
            h = r["http"] = meta["access"][candidates[i][0]]
            flags = {q.split("=")[0] for q in h["query"]}
            if {"uploadId", "partNumber"} <= flags and r["dispatch"].startswith(
                "RGWHandler_REST_Obj_S3::"
            ):
                if r["method"] == "PUT" and r["operation"] == "Object write":
                    r["operation"] = "UploadPart candidate"
                if r["method"] == "GET" and "part" in flags and r["operation"] != "GetPart":
                    r["operation"] = "GetPart candidate"
            bucket, _, key = h["path"][1:].partition("/")
            r["path_style"] = dict(bucket=bucket or None, key=key or None)
        r["label"] = r["operation"]
    return sum("http" in r for r in groups)


REPORTS = {
    "info": ["info"],
    "report": ["report"],
    "tasks": ["report", "--task"],
    "graph": ["graph"],
    "replay": ["replay", "--srcline", "--no-merge", "-f", "time,tid"],
}


def reports(run, warnings):
    dest = run / "reports"
    if dest.is_symlink():
        raise ValueError("Unsafe reports directory")
    dest.mkdir(exist_ok=True)
    for name, flags in REPORTS.items():
        with tempfile.NamedTemporaryFile(dir=dest, delete=False) as tmp:
            proc = sp.run([UF, *flags, "-d", run / "data"], stdout=tmp, stderr=sp.PIPE)
        if proc.returncode:
            Path(tmp.name).unlink()
            if name == "info":
                raise ValueError("Unreadable uftrace info")
            warnings.append("Failed report " + name)
        else:
            Path(tmp.name).replace(dest / (name if "." in name else name + ".txt"))
    return dest


def analyze(run, m):
    data = run / "data"
    sizes = native_files(run)
    warnings = []
    # Verify before replacing any derived artifacts.
    hashes = {n: digest(data / n) for n in sizes}
    if m.get("native_sha256", hashes) != hashes:
        raise ValueError("Native recording changed since finalization")
    dest = reports(run, warnings)
    info = (dest / "info.txt").read_text(errors="replace")
    if "exited with code: 0" not in info:
        warnings.append("Check native exit status in reports/info.txt")
    proc = sp.run([UF, "dump", "--chrome", "-d", data], stdout=sp.PIPE, stderr=sp.PIPE, check=True)
    events = json.loads(proc.stdout)["traceEvents"]
    threads, scheduler, missing = intervals(events)
    unmatched = sum(missing.values())
    scheduler_missing = sum(n for k, n in missing.items() if k.startswith("linux:"))
    groups = sorted(
        (r for t, spans in threads.items() for r in requests(t, spans)), key=lambda r: r["start"]
    )
    # uftrace v0.18 --flame-graph aborts on the RGW symbols here.
    folded = defaultdict(int)
    for r in groups:
        paths = []
        for c in r["calls"]:
            stack = (paths[c["parent"]] + ";" if c["parent"] is not None else "") + c[
                "name"
            ].replace(";", ":")
            paths.append(stack)
            folded[stack] += round(c["self"] * 1000)
    with tempfile.NamedTemporaryFile(dir=dest, delete=False, mode="w") as f:
        for stack, ns in folded.items():
            if ns > 0:
                print(stack, ns, file=f)
    Path(f.name).replace(dest / "self-ns.folded")
    tasks = (data / "task.txt").read_text().splitlines() if "task.txt" in sizes else []
    tids = {int(t): int(p) for line in tasks for t, p in re.findall(r"tid=(\d+) pid=(\d+)", line)}
    fields = {k.strip(): v.strip() for k, v in re.findall(r"^# ([^:\n]+?) +: (.*)$", info, re.M)}
    m["native_info"] = {
        k: fields[k]
        for k in (
            "program version",
            "cpu info",
            "number of cpus",
            "elapsed time",
            "cpu time",
            "task list",
            "exit status",
            "recorded on",
            "build id",
        )
        if k in fields
    }
    if m.get("legacy"):
        m["build_id"] = fields.get("build id")
        m["pid"] = next(iter(tids.values()), None)
        m["version"] = fields.get("program version")
        m["executable"] = fields.get("exe image")
        m["duration"] = (
            float(fields["elapsed time"].split()[0]) if "elapsed time" in fields else None
        )
    if m.get("pid") and any(tids.get(t) != m["pid"] for t in threads):
        warnings.append("Some task ownership could not be confirmed")
    if unmatched:
        warnings.append(
            f"{scheduler_missing} unmatched scheduler events, {unmatched - scheduler_missing} unmatched function events."
        )
    samples = []
    lost = 0
    if (dest / "replay.txt").exists():
        with (dest / "replay.txt").open(errors="replace") as f:
            for row in f:
                match = re.search(
                    r"\[\s*(\d+)\]\s+(\d+\.\d+) \|\s+/\* ((?:read|diff):[^*]+) \*/", row
                )
                if match:
                    samples.append(
                        dict(tid=int(match[1]), ts=float(match[2]) * 1e6, value=match[3])
                    )
                for count in re.findall(r"LOST (\d+) RECORD", row, re.I):
                    lost += int(count)
    if lost or b"lost" in proc.stderr.lower():
        warnings.append("Possible dropped records. See native replay.")
    if not sizes.get("radosgw.dbg"):
        warnings.append("No radosgw.dbg source information")
    if "radosgw.sym" not in sizes:
        warnings.append("Missing radosgw symbols. Names may be incomplete.")
    matched = classify(groups, m)
    requests_only = [r for r in groups if r["request"]]
    if not requests_only:
        warnings.append(
            "No completed RGW request identified. Check client routing and instrumentation."
        )
    if matched != len(requests_only) or matched != len(m.get("access", [])):
        warnings.append(
            "Some HTTP evidence unavailable or ambiguous. Only unique method/time matches shown."
        )
    if m.get("owned_at_stop") is False:
        warnings.append("Interrupted session. Listener unverified at stop.")
    current = checkout()
    snapshot = run / "sources.json"
    if snapshot.exists() and m.get("snapshot_sha256") and digest(snapshot) != m["snapshot_sha256"]:
        raise ValueError("Source snapshot has been modified")
    if snapshot.exists() and m.get("snapshot_version") == 2:
        snap = read(snapshot)
    elif snapshot.exists() and (m.get("legacy") or any(current[k] != m.get(k) for k in current)):
        snap = read(snapshot)
    elif not m.get("legacy") and (
        not m.get("tree") or any(current[k] != m.get(k) for k in current)
    ):
        warnings.append("Checkout changed. Source excerpts withheld.")
        snap = dict(sources={}, files={}, newer=[], debug_locations={}, **current)
    else:
        snippets, files, newer, hints = sources(data, UF, groups)
        snap = dict(sources=snippets, files=files, newer=newer, debug_locations=hints, **current)
        write(snapshot, snap)
    if snapshot.exists():
        m["snapshot_version"] = 2
        m["snapshot_sha256"] = digest(snapshot)
    if m.get("legacy"):
        warnings.append(
            "Legacy import. Excerpts reflect checkout at import, original revision unknown."
        )
    # Recover any per-call source keys on regeneration.
    if any(" @ " in k for k in snap["sources"]):
        names = {canonical(c["name"]) for r in groups for c in r["calls"]}
        distinguish(data, UF, groups, locations(data / "radosgw.dbg", names))
    m.update(
        sizes=sizes,
        native_sha256=hashes,
        debug=bool(sizes.get("radosgw.dbg")),
        count=len(requests_only),
        operations=sorted(set(r["operation"] for r in requests_only)),
        threads=tids,
        requests=[{k: v for k, v in r.items() if k != "calls"} for r in requests_only],
        unmatched=unmatched,
        unmatched_by_name=missing,
        lost_reported=lost,
        warnings=warnings,
        state="complete" if requests_only else "empty",
        scheduler_count=len(scheduler),
        samples=len(samples),
    )
    write(
        run / "analysis.json",
        dict(
            trace=run.name,
            **snap,
            requests=groups,
            scheduler=scheduler,
            samples=samples,
            unmatched=unmatched,
            id=m["id"],
        ),
    )
    m["analysis_sha256"] = digest(run / "analysis.json")
    write(run / "metadata.json", m)
    if not requests_only:
        raise ValueError("No RGW request captured. Check routing and native replay.")
