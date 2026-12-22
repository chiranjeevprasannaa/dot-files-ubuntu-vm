"""Recording catalog, instrumentation policy and immutable capture evidence."""

import datetime as dt
import hashlib
import json
import os
import re
import shutil
import subprocess as sp
import tempfile
import time
import uuid
from pathlib import Path

ROOT = Path.home() / "uftrace-rgw-traces"
CEPH = Path.home() / "ceph"
LOG = CEPH / "build/out/radosgw.8000.log"
UF = "/usr/bin/uftrace"
NAME = re.compile("[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}")
# Positive patch list. Avoid asynchronous messenger, watchers and PLT hooks.
BASE = (
    r"^(process_request$|rgw_process_authenticated$|RGWREST::get_handler$|RGWRESTMgr_S3::get_handler$|"
    r"RGWHandler|RGWOp|RGWListBuckets|RGW(GetObj|PutObj|GetPart)(::|_)|"
    r"rgw::sal::(RadosObject::RadosReadOp|RadosMultipartWriter|RadosAtomicWriter)::|"
    r"rgw::sal::RadosMultipartUpload::get_writer$)"
)
EXTRA = (
    r"^(rgw::putobj::(RadosWriter|MultipartObjectProcessor|AtomicObjectProcessor)::|"
    r"RGWRados::Object::Read::(prepare|read|iterate)$|rgw::sal::RadosMultipartUpload::get_info$|"
    r"RGW(InitMultipart|CompleteMultipart|AbortMultipart|ListMultipart|PostObj|DeleteObj)|"
    r"RGWREST::preprocess$|RGWGetDataCB::)"
)
# AAPCS64: nonstatic method arg1 is this. Only allow verified scalar fields.
ARGS = {
    "RGWHandler_REST_Obj_S3::get_obj_op": ("arg2/u8", "get_data"),
    "RGWGetObj::get_data_cb": ("arg3/i64,arg4/i64", "buffer offset, length"),
    "rgw::sal::RadosObject::RadosReadOp::iterate": ("arg3/i64,arg4/i64", "first, last byte"),
    "rgw::sal::RadosMultipartWriter::process": ("arg3/u64", "offset"),
    "rgw::sal::RadosMultipartWriter::complete": ("arg2/u64", "accounted bytes"),
    "rgw::putobj::RadosWriter::process": ("arg3/u64", "offset"),
}
RETURNS = [
    "process_request",
    "rgw_process_authenticated",
    "RGWPutObj_ObjStore_S3::get_data",
    "RGWPutObj_ObjStore_S3::get_params",
    "RGWGetObj_ObjStore_S3::get_params",
    "RGWGetObj::verify_permission",
    "RGWPutObj::verify_permission",
    "rgw::sal::RadosObject::RadosReadOp::prepare",
    *[f for f in ARGS if not f.endswith("get_obj_op")],
]
PROFILES = {"default": BASE, "deep": BASE + "|" + EXTRA}


def command(profile, run, args):
    flags = ["--srcline", "-P", PROFILES[profile], "--no-libcall"]
    if profile == "deep":
        flags += ["-b", "512K"]
        for name, (spec, _) in ARGS.items():
            flags += ["-A", "^" + name + "$@" + spec]
        for name in RETURNS:
            flags += ["-R", "^" + name + "$@retval/i32"]
        flags += ["-T", "^process_request$@read=proc/statm,read=page-fault"]
    return [UF, "record", *flags, "-d", str(run / "data"), *args]


def now():
    return dt.datetime.now().astimezone().isoformat(timespec="milliseconds")


def digest(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def checkout():
    def git(*args):
        return sp.check_output(["git", "--no-optional-locks", "-C", CEPH, *args], stderr=sp.DEVNULL)

    try:
        status = git("status", "--porcelain")
        h = hashlib.sha256(status)
        h.update(git("diff", "HEAD", "--", "src/rgw"))
        return dict(
            revision=git("rev-parse", "HEAD").decode().strip(),
            dirty=bool(status),
            tree=h.hexdigest(),
        )
    except (OSError, sp.CalledProcessError):
        return dict(revision=None, dirty=None, tree=None)


def write(path, value):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False, mode="w") as tmp:
        json.dump(value, tmp, allow_nan=False)
    os.replace(tmp.name, path)


def read(path):
    if path.is_symlink() or not path.is_file():
        raise ValueError(f"Missing or unsafe {path.name}")
    return json.loads(path.read_bytes())


def init():
    if ROOT.is_symlink():
        raise ValueError("Refusing symlink storage root")
    ROOT.mkdir(mode=0o700, exist_ok=True)
    if ROOT.stat().st_uid != os.getuid() or ROOT.stat().st_mode & 0o077:
        raise ValueError(f"{ROOT} must be private (mode 700)")


def path_for(name):
    if not NAME.fullmatch(name):
        raise ValueError(
            "Use 1–80 letters, digits, dots, hyphens or underscores, starting with a letter or digit"
        )
    run = ROOT / name
    if ROOT.is_symlink() or run.is_symlink():
        raise ValueError("Refusing symlink recording")
    return run


def reserve(name, profile):
    uid = uuid.uuid4().hex
    run = path_for(name if name is not None else time.strftime("%Y%m%d-%H%M%S-") + uid[:8])
    try:
        run.mkdir(mode=0o700)
    except FileExistsError:
        raise ValueError(f"Recording {run.name} already exists") from None
    meta = dict(
        name=run.name,
        id=uid,
        profile=profile,
        created=now(),
        state="starting",
        repository=str(CEPH),
        version=sp.check_output([UF, "--version"], text=True).strip(),
    )
    write(run / "metadata.json", meta)
    return run, meta


def native_files(run):
    data = run / "data"
    if data.is_symlink() or not data.is_dir():
        raise ValueError("Missing native data")
    files = {}
    for f in data.iterdir():
        if f.is_symlink() or not f.is_file():
            raise ValueError("Unsafe native file")
        files[f.name] = f.stat().st_size
    if not files.get("info"):
        raise ValueError("Missing uftrace info")
    return files


def metadata(run):
    meta = read(run / "metadata.json")
    if meta["name"] != run.name or not re.fullmatch("[a-f0-9]{32}", meta["id"]):
        raise ValueError("Invalid metadata")
    return meta


def catalog():
    result = []
    for run in ROOT.iterdir():
        if run.is_symlink() or not run.is_dir() or not NAME.fullmatch(run.name):
            continue
        try:
            m = metadata(run)
            item = {
                k: m.get(k)
                for k in (
                    "name",
                    "id",
                    "state",
                    "created",
                    "completed",
                    "profile",
                    "duration",
                    "count",
                    "operations",
                )
            }
            if m["state"] == "complete":
                if (
                    native_files(run) != m["sizes"]
                    or (run / "analysis.json").is_symlink()
                    or not (run / "analysis.json").is_file()
                    or (
                        m.get("analysis_sha256")
                        and digest(run / "analysis.json") != m["analysis_sha256"]
                    )
                ):
                    item["state"] = "rebuild needed"
            item["size"] = sum(
                p.stat().st_size for p in run.rglob("*") if not p.is_symlink() and p.is_file()
            )
        except (KeyError, ValueError, TypeError, OSError):
            item = dict(name=run.name, state="incomplete or corrupt")
        result.append(item)
    return sorted(
        result, key=lambda r: str(r.get("completed") or r.get("created") or ""), reverse=True
    )


def select(name=None, complete=True):
    if name is not None:
        path_for(name)
    items = catalog()
    for item in items:
        if name and name != item["name"]:
            continue
        if complete and item["state"] != "complete":
            if name:
                raise ValueError(f"{name} is {item['state']}. See list or run rebuild.")
            continue
        return ROOT / item["name"]
    raise ValueError(
        "No matching trace. Available: " + (", ".join(i["name"] for i in items) or "none")
    )


def clean(yes):
    # Also catch bind mounts on the same filesystem, which ismount may miss.
    for line in Path("/proc/self/mountinfo").read_text().splitlines():
        mount = Path(re.sub(r"\\([0-7]{3})", lambda m: chr(int(m[1], 8)), line.split()[4]))
        if mount.is_relative_to(ROOT):
            raise ValueError("Refusing mounted recording tree")
    if not shutil.rmtree.avoids_symlink_attacks:
        raise ValueError("Requires symlink-safe rmtree")
    runs = []
    for item in catalog():
        run = path_for(item["name"])
        try:
            metadata(run)
        except (ValueError, TypeError, KeyError, OSError):
            print("Skipping unrecognized directory", run)
            continue
        if os.path.ismount(run) or any(
            os.path.ismount(p) for p in run.rglob("*") if not p.is_symlink() and p.is_dir()
        ):
            raise ValueError("Refusing mounted recording tree")
        runs.append(run)
        print("Delete", run)
    if not runs or (
        not yes and input("Delete these recordings? [y/N] ").strip().lower() not in ("y", "yes")
    ):
        return
    fd = os.open(ROOT, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        for run in runs:
            shutil.rmtree(run.name, dir_fd=fd)
    finally:
        os.close(fd)


def log_cursor():
    try:
        st = LOG.stat()
        return [st.st_ino, st.st_size]
    except OSError:
        return None


def access(cursor):
    # Only persist structured access evidence. Never copy headers, users, query values or raw log lines.
    records = []
    if not cursor:
        return records
    try:
        with LOG.open("rb") as f:
            st = os.fstat(f.fileno())
            if cursor[0] != st.st_ino or cursor[1] > st.st_size:
                return []
            f.seek(cursor[1])
            for line in f:
                if b"beast" not in line:
                    continue
                m = re.search(
                    rb'"(GET|HEAD|PUT|DELETE|POST|OPTIONS|PATCH) (/[^ "]{0,4096}) HTTP/[0-9.]+" ([1-5]\d\d) ',
                    line,
                )
                if not m:
                    continue
                try:
                    end = dt.datetime.fromisoformat(line.split()[0].decode()).timestamp()
                except (ValueError, IndexError):
                    continue
                path, _, query = m[2].decode(errors="replace").partition("?")
                flags = []
                for q in query.split("&"):
                    k, _, v = q.partition("=")
                    if k in (
                        "uploadId",
                        "part",
                        "uploads",
                        "partNumber",
                        "acl",
                        "tagging",
                        "attributes",
                        "layout",
                    ):
                        flags.append(
                            k
                            + (
                                "=" + v
                                if k == "partNumber" and re.fullmatch("[0-9]{1,5}", v)
                                else ""
                            )
                        )
                records.append(
                    dict(method=m[1].decode(), path=path, query=flags, status=int(m[3]), end=end)
                )
    except OSError:
        pass
    return records
