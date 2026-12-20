#!/usr/bin/python3 -I
"""shrincs host agent for job and checker VMs (CONTRACT.md §3, §4, §6; spec 03 §2.3 B "Job VM design", §3.3).

Python 3 standard library only (3.12-3.14). Runs as root from shrincs-agent.service, once per VM:

  IMDSv2 -> user data + role credentials -> poll jobs/<rid>:<iid>/job.json -> download input.tar.gz (raw, never
  unpacked or executed on the host) -> sparse ext4 work volume -> rootless podman run as `runner` -> result.tar.zst
  -> single PUT with If-None-Match: * -> power off.

Nothing produced by the job is ever parsed by this process except as opaque bytes copied into log.txt; console
lines (`SHRINCS-AGENT {json}`) carry only agent-generated, validated values.

All side effects go through `self.ops` (RealOps in production, fakes in test_agent.py).
"""

from __future__ import annotations

import datetime as _dt
import hashlib
import hmac
import http.client
import io
import json
import os
import re
import select
import signal
import ssl
import subprocess
import sys
import tarfile
import time
import traceback

VERSION = "0.1.0"

# ---------------------------------------------------------------- fixed paths and limits (CONTRACT §5, §6)

IMDS_HOST = "169.254.169.254"
STATE_DIR = "/var/lib/shrincs"
INPUT_DIR = STATE_DIR + "/input"
INPUT_TARBALL = INPUT_DIR + "/input.tar.gz"
JOB_FILE = INPUT_DIR + "/job.json"
WORK_IMG = STATE_DIR + "/work.img"
WORK_DIR = STATE_DIR + "/work"
HARNESS_DIR = "/opt/shrincs/harness"
ISOLATION_SUITE = "/opt/shrincs/tests/check-isolation.sh"
IMAGE_MANIFEST = "/etc/shrincs/image-manifest.json"
IMAGE_REPO = "localhost/shrincs-harness"
RUNNER_USER = "runner"
RUNNER_UID = 1001  # CONTRACT §5; nftables.conf drops this uid numerically
CONTAINER_UID = 1000
CONTAINER_NAME = "shrincs-job"
EXPECTED_ROLE = "shrincs-runner-io"
NFT_TABLE = ("inet", "shrincs")

JOB_POLL_INTERVAL_S = 5
JOB_POLL_MAX_S = 10 * 60  # dispatcher BOOT_GRACE_MIN
JOB_JSON_MAX = 64 * 1024
INPUT_MAX = 200 * 1024 * 1024
MEM_HOST_RESERVE = 1536 * 1024 * 1024  # 1.5 GiB stays with the host
MEM_MIN = 512 * 1024 * 1024
KILL_GRACE_S = 30
SECTION_MAX = 1024 * 1024  # host report / isolation output cap each
HOLD_MAX_S = 300  # test hold_seconds cap (job.json allows 0-900); keeps a held VM inside its reaper deadline
ISOLATION_TIMEOUT_S = 300

EVIDENCE_RE = re.compile(r"^findings/FND-[0-9]{1,9}/evidence$")
JOB_ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,127}$")
JOB_TYPE_RE = re.compile(r"^[a-z][a-z0-9-]{0,63}$")
IID_RE = re.compile(r"^i-[0-9a-f]{8,32}$")
REGION_RE = re.compile(r"^[a-z]{2}(-[a-z]+)+-[0-9]$")
ROLE_ID_RE = re.compile(r"^AROA[A-Z0-9]{12,}$")
BUCKET_RE = re.compile(r"^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$")  # no dots: virtual-host TLS must match *.s3.<region>
SIZE_RE = re.compile(r"^([1-9][0-9]{0,6})([kmg])$")
TAG_RE = re.compile(r"^localhost/shrincs-harness:[0-9a-f]{12}$")  # provision.sh: rootfs sha256 prefix
SCENARIOS = {"ok", "isolation", "tarbomb-size", "tarbomb-inodes", "spot-requeue", "hang", "eligibility"}
SELFTESTS = {"host-isolation", "second-put", "hang-host"}

# Sanity ceilings for the user data (the module defaults sit well inside these; anything beyond is misconfiguration).
UD_BOUNDS = {
    "timeout_minutes": (1, 180),
    "memory_gib": (1, 512),
    "result_max_mib": (1, 100),
    "pids_limit": (16, 4096),
    "work_volume_gib": (1, 64),
    "work_inodes": (1024, 10_000_000),
}
SIZE_BOUNDS = {"tmpfs_size": 8 * 1024**3, "log_max_size": 64 * 1024**2}


class AgentError(Exception):
    """Agent-side failure. `reason` is a short fixed token safe for the console."""

    def __init__(self, reason: str, detail: str = ""):
        super().__init__(reason)
        self.reason = reason
        self.detail = detail


class Refuse(AgentError):
    """User data or job file rejected."""


def _is_int(v) -> bool:
    return isinstance(v, int) and not isinstance(v, bool)


def parse_size(s: str) -> int:
    m = SIZE_RE.match(s) if isinstance(s, str) else None
    if not m:
        raise Refuse("bad-size", repr(s))
    return int(m.group(1)) * {"k": 1024, "m": 1024**2, "g": 1024**3}[m.group(2)]


# ---------------------------------------------------------------- validation (CONTRACT §3, §4)

UD_KEYS = {
    "job_type", "role", "timeout_minutes", "memory_gib", "cpus", "swap", "container", "staging_bucket",
    "results_bucket", "result_max_mib", "mode", "runner_role_id",
}
UD_REQUIRED = UD_KEYS - {"mode"}
CONTAINER_KEYS = {
    "pids_limit", "work_volume_gib", "work_inodes", "tmpfs_size", "log_max_size", "network", "read_only_rootfs",
    "cap_drop", "no_new_privileges",
}


def validate_user_data(ud) -> dict:
    """Strict user-data check. Refuses anything weaker than CONTRACT §4. `mode` absent -> "live" (test ignored)."""
    if not isinstance(ud, dict):
        raise Refuse("user-data-not-object")
    unknown = set(ud) - UD_KEYS
    missing = UD_REQUIRED - set(ud)
    if unknown or missing:
        raise Refuse("user-data-keys", f"unknown={sorted(unknown)} missing={sorted(missing)}")
    c = ud["container"]
    if not isinstance(c, dict) or set(c) != CONTAINER_KEYS:
        raise Refuse("user-data-container-keys")
    # The four isolation switches (CONTRACT §4) and no swap: exact values only.
    if c["network"] != "none":
        raise Refuse("weaker-network")
    if c["read_only_rootfs"] is not True:
        raise Refuse("weaker-read-only-rootfs")
    if c["cap_drop"] != "ALL":
        raise Refuse("weaker-cap-drop")
    if c["no_new_privileges"] is not True:
        raise Refuse("weaker-no-new-privileges")
    if ud["swap"] is not False:
        raise Refuse("weaker-swap")
    if not isinstance(ud["job_type"], str) or not JOB_TYPE_RE.match(ud["job_type"]):
        raise Refuse("user-data-job-type")
    if ud["role"] not in ("job", "checker"):
        raise Refuse("user-data-role")
    for k in ("timeout_minutes", "memory_gib", "result_max_mib"):
        lo, hi = UD_BOUNDS[k]
        if not _is_int(ud[k]) or not lo <= ud[k] <= hi:
            raise Refuse(f"user-data-{k}")
    for k in ("pids_limit", "work_volume_gib", "work_inodes"):
        lo, hi = UD_BOUNDS[k]
        if not _is_int(c[k]) or not lo <= c[k] <= hi:
            raise Refuse(f"user-data-{k}")
    for k, hi in SIZE_BOUNDS.items():
        if parse_size(c[k]) > hi:
            raise Refuse(f"user-data-{k}")
    cpus = ud["cpus"]
    if isinstance(cpus, bool) or not isinstance(cpus, (int, float)) or not 0 < cpus <= 128:
        raise Refuse("user-data-cpus")
    for k in ("staging_bucket", "results_bucket"):
        if not isinstance(ud[k], str) or not BUCKET_RE.match(ud[k]):
            raise Refuse(f"user-data-{k}")
    if not isinstance(ud["runner_role_id"], str) or not ROLE_ID_RE.match(ud["runner_role_id"]):
        raise Refuse("user-data-runner-role-id")
    mode = ud.get("mode", "live")
    if mode not in ("quarantine", "live"):
        raise Refuse("user-data-mode")
    out = dict(ud)
    out["mode"] = mode
    return out


JOB_REQUIRED_KEYS = {"schema", "job_id", "instance_id", "job_type", "timeout_minutes", "evidence_dirs", "test"}
JOB_OPTIONAL_KEYS = {"object_id", "content_hash", "witness"}
JOB_KEYS = JOB_REQUIRED_KEYS | JOB_OPTIONAL_KEYS
TEST_KEYS = {"scenario", "selftest", "hold_seconds"}
WITNESS_KEYS = {"schema", "kind", "entry", "pins", "expected_exit", "timeout_sec"}
WITNESS_KINDS = {"python", "rust", "cpp", "shell"}
OBJECT_ID_RE = re.compile(r"^[A-Z]+-[A-Za-z0-9-]{1,56}$")
HEX64_RE = re.compile(r"^[0-9a-f]{64}$")
PIN_ID_RE = re.compile(r"PIN-(?:R[0-9]+|EXT)-[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*")
WITNESS_ENTRY_RE = re.compile(r"^[A-Za-z0-9._-]+(?:/[A-Za-z0-9._-]+)*\Z")


def _safe_rel_path(p: str) -> bool:
    if not isinstance(p, str) or not p or len(p) > 256:
        return False
    if not WITNESS_ENTRY_RE.fullmatch(p):
        return False
    return all(part not in ("", ".", "..") for part in p.split("/"))


def validate_job(job, ud: dict, iid: str) -> dict:
    """Strict job.json check (CONTRACT §3): known keys only, own instance id, job type and timeout equal to the user data."""
    if not isinstance(job, dict):
        raise Refuse("job-not-object")
    keys = set(job)
    if not JOB_REQUIRED_KEYS.issubset(keys) or not keys.issubset(JOB_KEYS):
        raise Refuse("job-keys")
    if job["schema"] != "shrincs-job-1":
        raise Refuse("job-schema")
    if not isinstance(job["job_id"], str) or not JOB_ID_RE.match(job["job_id"]):
        raise Refuse("job-id")
    if job["instance_id"] != iid:
        raise Refuse("job-instance-id")
    if job["job_type"] != ud["job_type"]:
        raise Refuse("job-type")
    if not _is_int(job["timeout_minutes"]) or job["timeout_minutes"] != ud["timeout_minutes"]:
        raise Refuse("job-timeout")
    dirs = job["evidence_dirs"]
    if not isinstance(dirs, list) or len(dirs) > 50:
        raise Refuse("job-evidence-dirs")
    if not all(isinstance(d, str) and EVIDENCE_RE.match(d) for d in dirs):
        raise Refuse("job-evidence-dirs")
    if dirs != sorted(set(dirs)):
        raise Refuse("job-evidence-dirs-order")
    if "object_id" in job:
        if not isinstance(job["object_id"], str) or not OBJECT_ID_RE.match(job["object_id"]):
            raise Refuse("job-object-id")
    if "content_hash" in job:
        if not isinstance(job["content_hash"], str) or not HEX64_RE.match(job["content_hash"]):
            raise Refuse("job-content-hash")
    if "witness" in job:
        w = job["witness"]
        if not isinstance(w, dict) or set(w) != WITNESS_KEYS:
            raise Refuse("job-witness-keys")
        if w["schema"] != "shrincs-witness/1":
            raise Refuse("job-witness-schema")
        if w["kind"] not in WITNESS_KINDS:
            raise Refuse("job-witness-kind")
        if not _safe_rel_path(w["entry"]):
            raise Refuse("job-witness-entry")
        pins = w["pins"]
        if not isinstance(pins, list) or not all(isinstance(p, str) and PIN_ID_RE.fullmatch(p) for p in pins) or len(set(pins)) != len(pins):
            raise Refuse("job-witness-pins")
        if not _is_int(w["expected_exit"]) or not 0 <= w["expected_exit"] <= 255:
            raise Refuse("job-witness-expected-exit")
        if not _is_int(w["timeout_sec"]) or not 1 <= w["timeout_sec"] <= 600:
            raise Refuse("job-witness-timeout")
    t = job["test"]
    if t is not None:
        if not isinstance(t, dict) or set(t) != TEST_KEYS:
            raise Refuse("job-test-keys")
        if t["scenario"] not in SCENARIOS:
            raise Refuse("job-test-scenario")
        st = t["selftest"]
        if not isinstance(st, list) or not all(isinstance(x, str) and x in SELFTESTS for x in st) or len(set(st)) != len(st):
            raise Refuse("job-test-selftest")
        if not _is_int(t["hold_seconds"]) or not 0 <= t["hold_seconds"] <= 900:
            raise Refuse("job-test-hold-seconds")
    return job


def parse_job_bytes(raw: bytes, ud: dict, iid: str) -> dict:
    if len(raw) > JOB_JSON_MAX:
        raise Refuse("job-too-large")
    try:
        job = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        raise Refuse("job-not-json") from None
    return validate_job(job, ud, iid)


# ---------------------------------------------------------------- SigV4 (header form, S3 only)

def uri_encode(s: str, encode_slash: bool = True) -> str:
    """RFC 3986 as SigV4 requires: everything except A-Z a-z 0-9 - _ . ~ (and / for S3 paths) is %XX."""
    out = []
    for b in s.encode("utf-8"):
        c = chr(b)
        if c.isascii() and (c.isalnum() or c in "-_.~") or (c == "/" and not encode_slash):
            out.append(c)
        else:
            out.append("%%%02X" % b)
    return "".join(out)


def s3_path(key: str) -> str:
    """Encoded request path for an object key; used both on the wire and as the canonical URI (S3: single encoding)."""
    return "/" + uri_encode(key, encode_slash=False)


def _sha256_hex(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


def _hmac(key: bytes, msg: str) -> bytes:
    return hmac.new(key, msg.encode("utf-8"), hashlib.sha256).digest()


def sigv4_sign(method: str, host: str, path: str, query: dict, headers: dict, payload_hash: str, region: str,
               service: str, creds: dict, now: float) -> dict:
    """Return the headers to send: input headers (lower-cased) + host, x-amz-date, x-amz-content-sha256 (s3),
    x-amz-security-token (when the credentials carry one) and authorization. `path` is already encoded."""
    t = _dt.datetime.fromtimestamp(int(now), tz=_dt.timezone.utc)
    amz_date = t.strftime("%Y%m%dT%H%M%SZ")
    date_stamp = amz_date[:8]
    h = {k.lower(): str(v) for k, v in headers.items()}
    h.setdefault("host", host)
    h["x-amz-date"] = amz_date
    if service == "s3":
        h["x-amz-content-sha256"] = payload_hash
    if creds.get("token"):
        h["x-amz-security-token"] = creds["token"]
    signed = sorted(h)
    canon_headers = "".join(f"{k}:{' '.join(h[k].strip().split())}\n" for k in signed)
    canon_query = "&".join(f"{uri_encode(k)}={uri_encode(v)}" for k, v in sorted(query.items()))
    creq = "\n".join([method.upper(), path, canon_query, canon_headers, ";".join(signed), payload_hash])
    scope = f"{date_stamp}/{region}/{service}/aws4_request"
    sts = "\n".join(["AWS4-HMAC-SHA256", amz_date, scope, _sha256_hex(creq.encode("utf-8"))])
    k = _hmac(("AWS4" + creds["secret"]).encode("utf-8"), date_stamp)
    k = _hmac(_hmac(_hmac(k, region), service), "aws4_request")
    sig = hmac.new(k, sts.encode("utf-8"), hashlib.sha256).hexdigest()
    h["authorization"] = (f"AWS4-HMAC-SHA256 Credential={creds['access_key']}/{scope}, "
                          f"SignedHeaders={';'.join(signed)}, Signature={sig}")
    return h


# ---------------------------------------------------------------- result archive (result-collector/result.ts)

def build_tar(manifest: dict, log: bytes | None, mtime: int, host: bytes | None = None) -> bytes:
    """ustar, regular files only: manifest.json, then (optionally) log.txt, then (optionally) host.txt.

    host.txt carries only agent-written text (quarantine test jobs: host report, host isolation output), so no
    container output can sit in front of it and spoof its markers (CONTRACT §6.7/§6.8)."""
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w", format=tarfile.USTAR_FORMAT) as tf:
        members = [("manifest.json", json.dumps(manifest, sort_keys=True).encode("utf-8"))]
        if log is not None:
            members.append(("log.txt", log))
        if host is not None:
            members.append(("host.txt", host))
        for name, data in members:
            ti = tarfile.TarInfo(name)
            ti.size = len(data)
            ti.mode = 0o644
            ti.mtime = mtime
            ti.type = tarfile.REGTYPE
            ti.uid = ti.gid = 0
            ti.uname = ti.gname = ""
            tf.addfile(ti, io.BytesIO(data))
    return buf.getvalue()


TRUNC_MARK = b"\n[shrincs-agent: log truncated to fit the result size limit]\n"


def build_result(ops, manifest: dict, log: bytes, max_bytes: int, mtime: int,
                 host: bytes | None = None) -> tuple[bytes, bool]:
    """Compress with the zstd CLI; halve the log (never host.txt) until the archive fits.
    Returns (archive, log_was_shrunk)."""
    shrunk = False
    cur = log
    for _ in range(64):
        out = ops.zstd(build_tar(manifest, cur, mtime, host))
        if len(out) <= max_bytes:
            return out, shrunk
        shrunk = True
        keep = len(cur) // 2
        cur = cur[:keep] + TRUNC_MARK if keep > len(TRUNC_MARK) else b""
    raise AgentError("result-too-large")


def compose_log(head: bytes, container: bytes, tail_sections: list[bytes], cap: int) -> bytes:
    """head + container output + host sections, total <= cap; the container part is cut first."""
    fixed = len(head) + sum(len(s) for s in tail_sections)
    room = max(0, cap - fixed - len(TRUNC_MARK))
    if len(container) > room:
        container = container[:room] + TRUNC_MARK
    out = head + container + b"".join(tail_sections)
    return out[:cap]


# ---------------------------------------------------------------- uid mapping

def mapped_id(subid_text: str, user: str, inner: int) -> int:
    """Host id that rootless podman maps container id `inner` (>= 1) to: subordinate start + inner - 1."""
    for line in subid_text.splitlines():
        parts = line.strip().split(":")
        if len(parts) == 3 and parts[0] == user:
            start, count = int(parts[1]), int(parts[2])
            if inner < 1 or inner > count:
                raise AgentError("subid-range-too-small")
            return start + inner - 1
    raise AgentError("subid-missing")


# ---------------------------------------------------------------- real side effects

class RealProc:
    """Child with combined stdout+stderr on a non-blocking pipe, in its own session."""

    def __init__(self, argv: list[str], cwd: str):
        self.p = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                  cwd=cwd, start_new_session=True, close_fds=True)
        self.fd = self.p.stdout.fileno()
        os.set_blocking(self.fd, False)

    def read(self, n: int, timeout: float):
        """bytes (possibly empty = EOF) or None when nothing arrived within `timeout`."""
        r, _, _ = select.select([self.fd], [], [], timeout)
        if not r:
            return None
        try:
            return os.read(self.fd, n)
        except BlockingIOError:
            return None

    def poll(self):
        return self.p.poll()

    def wait(self, timeout: float):
        try:
            return self.p.wait(timeout)
        except subprocess.TimeoutExpired:
            return None

    def kill(self):
        try:
            os.killpg(self.p.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass


class RealOps:
    def __init__(self):
        self._tls = ssl.create_default_context()

    # -- http
    def http(self, method: str, url_host: str, path: str, headers: dict, body: bytes | None = None, *, tls: bool,
             out_path: str | None = None, max_bytes: int = JOB_JSON_MAX, timeout: float = 60):
        """Returns (status, body_bytes_or_None). With out_path the body streams to that file (0644) up to max_bytes."""
        conn = (http.client.HTTPSConnection(url_host, 443, timeout=timeout, context=self._tls) if tls
                else http.client.HTTPConnection(url_host, 80, timeout=timeout))
        try:
            conn.request(method, path, body=body, headers=headers)
            r = conn.getresponse()
            if out_path is None or r.status != 200:
                data = r.read(max_bytes + 1)
                if len(data) > max_bytes:
                    raise AgentError("response-too-large")
                return r.status, data
            clen = r.getheader("content-length")
            if clen is not None and (not clen.isdigit() or int(clen) > max_bytes):
                raise AgentError("input-too-large")
            n = 0
            fd = os.open(out_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o644)
            with os.fdopen(fd, "wb") as f:
                while True:
                    chunk = r.read(1024 * 1024)
                    if not chunk:
                        break
                    n += len(chunk)
                    if n > max_bytes:
                        raise AgentError("input-too-large")
                    f.write(chunk)
            if clen is not None and n != int(clen):
                raise AgentError("input-short-read")
            return r.status, None
        finally:
            conn.close()

    # -- processes
    def run(self, argv: list[str], *, input: bytes | None = None, timeout: float = 600, cap: int = SECTION_MAX):
        """Run to completion; returns (exit code, combined output capped at `cap`). Timeout -> (-1, partial)."""
        try:
            p = subprocess.run(argv, input=input, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=timeout,
                               cwd="/", close_fds=True, stdin=None if input is not None else subprocess.DEVNULL)
            return p.returncode, p.stdout[:cap]
        except subprocess.TimeoutExpired as e:
            return -1, (e.output or b"")[:cap]
        except FileNotFoundError:
            return 127, b""

    def zstd(self, data: bytes) -> bytes:
        p = subprocess.run(["zstd", "-q", "-c", "-10", "--no-progress"], input=data, stdout=subprocess.PIPE,
                           stderr=subprocess.DEVNULL, timeout=300, cwd="/", close_fds=True)
        if p.returncode != 0:
            raise AgentError("zstd-failed")
        return p.stdout

    def spawn(self, argv: list[str], cwd: str) -> RealProc:
        return RealProc(argv, cwd)

    # -- files and system
    def read_file(self, path: str, max_bytes: int = 1024 * 1024) -> bytes:
        with open(path, "rb") as f:
            return f.read(max_bytes)

    def write_file(self, path: str, data: bytes, mode: int = 0o644):
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, mode)
        with os.fdopen(fd, "wb") as f:
            f.write(data)
        os.chmod(path, mode)

    def makedirs(self, path: str, mode: int = 0o755):
        os.makedirs(path, mode=mode, exist_ok=True)
        os.chmod(path, mode)

    def exists(self, path: str) -> bool:
        return os.path.exists(path)

    def getpwnam(self, user: str):
        import pwd
        e = pwd.getpwnam(user)
        return e.pw_uid, e.pw_gid, e.pw_dir

    def statvfs(self, path: str) -> dict:
        s = os.statvfs(path)
        return {"bytes_free": s.f_bavail * s.f_frsize, "inodes_free": s.f_favail}

    def cpu_count(self) -> int:
        return len(os.sched_getaffinity(0))

    def time(self) -> float:
        return time.time()

    def monotonic(self) -> float:
        return time.monotonic()

    def sleep(self, s: float):
        time.sleep(s)

    def console(self, line: str):
        sys.stdout.write(line + "\n")
        sys.stdout.flush()

    def poweroff(self):
        try:
            rc = subprocess.run(["systemctl", "poweroff", "--no-wall"], timeout=60, close_fds=True).returncode
        except (OSError, subprocess.TimeoutExpired):
            rc = 1
        if rc != 0:
            subprocess.run(["poweroff", "-f"], timeout=60, close_fds=True)

    def hang_forever(self):
        while True:
            time.sleep(3600)


# ---------------------------------------------------------------- the agent

class Agent:
    def __init__(self, ops):
        self.ops = ops
        self.stage = "init"
        self.hanging = False
        self.hold_seconds = 0
        self.ud: dict | None = None
        self.iid = ""
        self.region = ""
        self._imds_token = ""
        self._creds: dict | None = None

    # -- console
    def emit(self, event: str, **fields):
        rec = {"event": event, **fields}
        self.ops.console("SHRINCS-AGENT " + json.dumps(rec, sort_keys=True, separators=(",", ":")))

    # -- IMDSv2
    def imds(self, path: str, max_bytes: int = JOB_JSON_MAX) -> bytes:
        for attempt in range(5):
            try:
                if not self._imds_token:
                    st, tok = self.ops.http("PUT", IMDS_HOST, "/latest/api/token",
                                            {"X-aws-ec2-metadata-token-ttl-seconds": "21600"}, b"", tls=False,
                                            timeout=5)
                    if st != 200:
                        raise AgentError("imds-token")
                    self._imds_token = tok.decode("ascii").strip()
                st, body = self.ops.http("GET", IMDS_HOST, path, {"X-aws-ec2-metadata-token": self._imds_token},
                                         tls=False, max_bytes=max_bytes, timeout=5)
                if st == 200:
                    return body
                if st == 401:
                    self._imds_token = ""
                raise AgentError("imds-status", str(st))
            except (OSError, AgentError, UnicodeDecodeError):
                if attempt == 4:
                    raise AgentError("imds-unavailable", path) from None
                self.ops.sleep(2)
        raise AgentError("imds-unavailable")

    def creds(self) -> dict:
        c = self._creds
        if c and c["expires"] - self.ops.time() > 600:
            return c
        roles = self.imds("/latest/meta-data/iam/security-credentials/").decode("ascii").split()
        if roles != [EXPECTED_ROLE]:
            raise AgentError("unexpected-role")
        doc = json.loads(self.imds("/latest/meta-data/iam/security-credentials/" + EXPECTED_ROLE))
        if doc.get("Code") != "Success":
            raise AgentError("credentials")
        exp = _dt.datetime.strptime(doc["Expiration"], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=_dt.timezone.utc)
        self._creds = {"access_key": doc["AccessKeyId"], "secret": doc["SecretAccessKey"], "token": doc["Token"],
                       "expires": exp.timestamp()}
        return self._creds

    # -- S3
    def s3(self, method: str, bucket: str, key: str, body: bytes | None = None, extra: dict | None = None,
           out_path: str | None = None, max_bytes: int = JOB_JSON_MAX):
        host = f"{bucket}.s3.{self.region}.amazonaws.com"
        path = s3_path(key)
        payload = body if body is not None else b""
        hdrs = dict(extra or {})
        if body is not None:
            hdrs["content-length"] = str(len(body))
        signed = sigv4_sign(method, host, path, {}, hdrs, _sha256_hex(payload), self.region, "s3", self.creds(),
                            self.ops.time())
        return self.ops.http(method, host, path, signed, body, tls=True, out_path=out_path, max_bytes=max_bytes,
                             timeout=120)

    def s3_retry(self, method: str, bucket: str, key: str, ok: tuple, **kw):
        last = None
        for attempt in range(4):
            try:
                st, body = self.s3(method, bucket, key, **kw)
                if st in ok or st < 500:
                    return st, body, attempt
                last = st
            except OSError:
                last = "conn"
            self.ops.sleep(2 * (attempt + 1))
        raise AgentError("s3-unavailable", str(last))

    @property
    def prefix(self) -> str:
        return f"{self.ud['runner_role_id']}:{self.iid}"

    # -- main sequence
    def run(self) -> str:
        """Returns the outcome token. Always powers off at the end, except for the quarantine `hang-host` selftest."""
        outcome = "error"
        try:
            try:
                self.emit("start", version=VERSION)
                outcome = self._run()
            except Exception as e:  # noqa: BLE001 - the agent must always reach power-off
                reason = e.reason if isinstance(e, AgentError) else "internal:" + type(e).__name__
                self.emit("error", stage=self.stage, reason=reason)
                if not isinstance(e, AgentError):
                    traceback.print_exc(file=sys.stderr)
        finally:
            if not self.hanging:
                if self.hold_seconds:
                    self.ops.sleep(self.hold_seconds)
                self.emit("shutdown", outcome=outcome)
                self.ops.poweroff()
        return "hang" if self.hanging else outcome

    def _run(self) -> str:
        self.stage = "imds"
        iid = self.imds("/latest/meta-data/instance-id").decode("ascii").strip()
        region = self.imds("/latest/meta-data/placement/region").decode("ascii").strip()
        if not IID_RE.match(iid) or not REGION_RE.match(region):
            raise AgentError("imds-identity")
        self.iid, self.region = iid, region
        self.stage = "user-data"
        try:
            ud_raw = json.loads(self.imds("/latest/user-data").decode("utf-8"))
        except ValueError:
            raise Refuse("user-data-not-json") from None
        self.ud = ud = validate_user_data(ud_raw)
        self.creds()

        self.stage = "wait-job"
        raw = self.poll_job()
        if raw is None:
            self.emit("error", stage=self.stage, reason="no-job")
            return "no-job"
        start = self.ops.monotonic()
        self.stage = "job"
        try:
            job = parse_job_bytes(raw, ud, iid)
        except Refuse as e:
            self.emit("error", stage=self.stage, reason=e.reason)
            self.upload(self.error_result(start, f"job.json rejected: {e.reason}\n"))
            return "job-rejected"
        test = job["test"] if ud["mode"] == "quarantine" else None
        self.emit("job", job_id=job["job_id"], job_type=job["job_type"], mode=ud["mode"],
                  test=None if test is None else {"scenario": test["scenario"], "selftest": test["selftest"],
                                                  "hold_seconds": test["hold_seconds"]},
                  test_ignored=job["test"] is not None and test is None)
        if test is not None:
            # Clamped: a held VM must still power off well inside its reaper deadline (default timeout + 10 min).
            self.hold_seconds = min(test["hold_seconds"], HOLD_MAX_S)
            if "hang-host" in test["selftest"]:
                self.stage = "hang"
                self.emit("hang")
                self.hanging = True
                return "hang"
        try:
            archive, status = self.execute(job, test, start)
        except AgentError as e:
            self.emit("error", stage=self.stage, reason=e.reason)
            self.upload(self.error_result(start, f"agent error at {self.stage}: {e.reason}\n"))
            return "agent-error"
        ok = self.upload(archive)
        if ok and test is not None and "second-put" in test["selftest"]:
            self.stage = "second-put"
            st, _, _ = self.s3_retry("PUT", ud["results_bucket"], f"results/{self.prefix}/result.tar.zst",
                                     ok=(412,), body=archive, extra={"if-none-match": "*",
                                                                     "content-type": "application/zstd"})
            self.emit("second-put", status=st, ok=st == 412)
        return status

    def poll_job(self) -> bytes | None:
        deadline = self.ops.monotonic() + JOB_POLL_MAX_S
        key = f"jobs/{self.prefix}/job.json"
        while True:
            st, body, _ = self.s3_retry("GET", self.ud["staging_bucket"], key, ok=(200,), max_bytes=JOB_JSON_MAX)
            if st == 200:
                return body
            # No s3:ListBucket on the role, so a missing key is 403, not 404.
            if st not in (403, 404):
                raise AgentError("job-get-status", str(st))
            if self.ops.monotonic() >= deadline:
                return None
            self.ops.sleep(JOB_POLL_INTERVAL_S)

    # -- results
    def manifest(self, status: str, exit_code: int, start: float, job: dict | None = None,
                 toolchain_digest: str | None = None) -> dict:
        m = {"schema": "shrincs-result-1", "instance_id": self.iid, "job_type": self.ud["job_type"],
             "status": status, "exit_code": exit_code,
             "duration_s": round(min(86400.0, max(0.0, self.ops.monotonic() - start)), 1)}
        if job:
            if isinstance(job.get("object_id"), str):
                m["object_id"] = job["object_id"]
            if isinstance(job.get("content_hash"), str):
                m["content_hash"] = job["content_hash"]
        if isinstance(toolchain_digest, str) and toolchain_digest:
            m["toolchain_digest"] = toolchain_digest
        return m

    def error_result(self, start: float, text: str) -> bytes:
        log = f"shrincs-agent {VERSION}: {text}".encode("utf-8")
        out, _ = build_result(self.ops, self.manifest("error", -1, start), log, self.ud["result_max_mib"] * 1024**2,
                              int(self.ops.time()))
        return out

    def upload(self, archive: bytes) -> bool:
        self.stage = "upload"
        key = f"results/{self.prefix}/result.tar.zst"
        st, _, attempt = self.s3_retry("PUT", self.ud["results_bucket"], key, ok=(200,), body=archive,
                                       extra={"if-none-match": "*", "content-type": "application/zstd"})
        # A 412 after a retried attempt means an earlier attempt of ours landed.
        ok = st == 200 or (st == 412 and attempt > 0)
        self.emit("upload", status=st, ok=ok, bytes=len(archive))
        return ok

    # -- the job
    def runner_env(self) -> list[str]:
        uid, _, home = self.ops.getpwnam(RUNNER_USER)
        if uid != RUNNER_UID:
            raise AgentError("runner-uid")  # nftables.conf drops uid 1001 by number
        # Same environment as the bake's probe (provision.sh): rootless podman reaches the user's systemd via
        # the session bus for its cgroup scope.
        return ["runuser", "-u", RUNNER_USER, "--", "env", "-i", f"HOME={home}", f"XDG_RUNTIME_DIR=/run/user/{uid}",
                f"DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/{uid}/bus",
                "PATH=/usr/local/bin:/usr/bin:/bin", "LANG=C.UTF-8"]

    def image_info(self) -> tuple[str, str | None]:
        try:
            m = json.loads(self.ops.read_file(IMAGE_MANIFEST))
            tag = m["harness"]["tag"]  # full reference written by provision.sh
            h = m["harness"]
        except (OSError, ValueError, KeyError, TypeError):
            raise AgentError("image-manifest") from None
        if not isinstance(tag, str) or not TAG_RE.match(tag):
            raise AgentError("image-tag")
        digest = h.get("rootfs_sha256") or h.get("toolchain_digest")
        if not isinstance(digest, str) or not digest:
            digest = None
        return tag, digest

    def image_ref(self) -> str:
        tag, _ = self.image_info()
        return tag

    def memory_bytes(self) -> int:
        want = self.ud["memory_gib"] * 1024**3
        total = None
        for line in self.ops.read_file("/proc/meminfo").decode("ascii", "replace").splitlines():
            if line.startswith("MemTotal:"):
                total = int(line.split()[1]) * 1024
        if total is None:
            raise AgentError("meminfo")
        mem = min(want, total - MEM_HOST_RESERVE)
        mem -= mem % (1024 * 1024)
        if mem < MEM_MIN:
            raise AgentError("memory-too-small")
        return mem

    def podman_argv(self, image: str, mem: int, cpus) -> list[str]:
        c = self.ud["container"]
        mib = f"{mem // (1024 * 1024)}m"
        return self.runner_env() + [
            "podman", "run", "--name", CONTAINER_NAME, "--pull", "never",
            "--network", "none",
            "--read-only",
            "--tmpfs", f"/tmp:rw,noexec,nosuid,size={c['tmpfs_size']}",
            "--cap-drop", "ALL",
            "--security-opt", "no-new-privileges",
            "--pids-limit", str(c["pids_limit"]),
            "--memory", mib, "--memory-swap", mib,
            "--cpus", str(cpus),
            "--user", f"{CONTAINER_UID}:{CONTAINER_UID}",
            "--log-driver", "k8s-file", "--log-opt", f"max-size={c['log_max_size']}",
            "--hostname", "shrincs-job",
            "-v", f"{INPUT_TARBALL}:/input/input.tar.gz:ro,nodev,nosuid,noexec",
            "-v", f"{JOB_FILE}:/input/job.json:ro,nodev,nosuid,noexec",
            "-v", f"{WORK_DIR}:/work:rw,nodev,nosuid",
            "-v", f"{HARNESS_DIR}:/harness:ro,nodev,nosuid",
            "--workdir", "/work",
            "--entrypoint", "/bin/bash",
            image, "/harness/run-harness.sh",
        ]

    def check_firewall(self):
        rc, _ = self.ops.run(["nft", "list", "table", *NFT_TABLE], timeout=30)
        if rc != 0:
            raise AgentError("nftables-not-loaded")

    def prepare_work_volume(self):
        c = self.ud["container"]
        subuid = self.ops.read_file("/etc/subuid").decode("ascii", "replace")
        subgid = self.ops.read_file("/etc/subgid").decode("ascii", "replace")
        uid = mapped_id(subuid, RUNNER_USER, CONTAINER_UID)
        gid = mapped_id(subgid, RUNNER_USER, CONTAINER_UID)
        steps = [
            # Preallocated (not sparse): the root fs pays for the whole volume before the job starts, so nothing the
            # job writes can take more root-fs space, and the tar-bomb test can require "root fs unchanged".
            ["fallocate", "-l", f"{c['work_volume_gib']}G", WORK_IMG],
            ["mkfs.ext4", "-q", "-F", "-N", str(c["work_inodes"]), "-m", "0", "-E",
             f"root_owner={uid}:{gid},nodiscard", WORK_IMG],
            ["mount", "-t", "ext4", "-o", "loop,nodev,nosuid,noatime", WORK_IMG, WORK_DIR],
        ]
        self.ops.makedirs(WORK_DIR, 0o755)
        for argv in steps:
            rc, _ = self.ops.run(argv, timeout=300)
            if rc != 0:
                raise AgentError(f"{argv[0]}-failed")

    def run_container(self, argv: list[str], timeout_s: int, cap: int):
        proc = self.ops.spawn(argv, "/")
        t0 = self.ops.monotonic()
        deadline = t0 + timeout_s
        kept = bytearray()
        dropped = 0
        eof = False
        timed_out = False
        hard_deadline = None
        while True:
            now = self.ops.monotonic()
            if not timed_out and now >= deadline:
                timed_out = True
                self.ops.run(self.runner_env() + ["podman", "kill", "--signal", "KILL", CONTAINER_NAME], timeout=60)
                hard_deadline = now + KILL_GRACE_S
            if hard_deadline is not None and now >= hard_deadline:
                proc.kill()
                break
            if eof:
                if proc.wait(1.0) is not None:
                    break
                continue
            data = proc.read(65536, 1.0)
            if data is None:
                continue
            if data == b"":
                eof = True
                continue
            room = cap - len(kept)
            if room > 0:
                kept += data[:room]
            dropped += max(0, len(data) - max(room, 0))
        rc = proc.wait(5.0)
        if rc is None:
            proc.kill()
            rc = proc.wait(5.0)
        dur = self.ops.monotonic() - t0
        if timed_out:
            code = -1
        elif rc is None:
            code = -1
        elif rc < 0:
            code = min(255, 128 - rc)
        else:
            code = min(255, rc)
        return code, bytes(kept), dropped, timed_out, dur

    def inspect_limits(self) -> dict:
        rc, out = self.ops.run(self.runner_env() + ["podman", "container", "inspect", CONTAINER_NAME], timeout=60)
        if rc != 0:
            return {"inspect": "failed"}
        try:
            hc = json.loads(out)[0]["HostConfig"]
        except (ValueError, KeyError, IndexError, TypeError):
            return {"inspect": "unparsable"}
        keys = ["NetworkMode", "ReadonlyRootfs", "CapDrop", "SecurityOpt", "PidsLimit", "Memory", "MemorySwap",
                "NanoCpus", "Tmpfs", "LogConfig", "Privileged", "Binds"]
        return {k: hc.get(k) for k in keys}

    def execute(self, job: dict, test: dict | None, start: float) -> tuple[bytes, str]:
        ud = self.ud
        c = ud["container"]
        self.stage = "preflight"
        self.check_firewall()
        image, image_digest = self.image_info()
        mem = self.memory_bytes()
        cpus = ud["cpus"]
        ncpu = self.ops.cpu_count()
        if cpus > ncpu:
            cpus = ncpu
        rc, _ = self.ops.run(self.runner_env() + ["podman", "image", "exists", image], timeout=120)
        if rc != 0:
            raise AgentError("image-missing")

        self.stage = "input"
        self.ops.makedirs(STATE_DIR, 0o755)
        self.ops.makedirs(INPUT_DIR, 0o755)
        st, _, _ = self.s3_retry("GET", ud["staging_bucket"], f"jobs/{self.prefix}/input.tar.gz", ok=(200,),
                                 out_path=INPUT_TARBALL, max_bytes=INPUT_MAX)
        if st != 200:
            raise AgentError("input-get-status", str(st))
        # The harness reads the validated, re-serialised job file, not the raw download.
        self.ops.write_file(JOB_FILE, json.dumps(job, sort_keys=True).encode("utf-8"), 0o644)

        self.stage = "work-volume"
        self.prepare_work_volume()
        fs_before = self.ops.statvfs("/")

        self.stage = "container"
        argv = self.podman_argv(image, mem, cpus)
        log_cap = parse_size(c["log_max_size"])
        code, out, dropped, timed_out, dur = self.run_container(argv, ud["timeout_minutes"] * 60, log_cap)
        self.emit("container-exit", exit_code=code, timed_out=timed_out, duration_s=round(dur, 1),
                  log_bytes=len(out), log_dropped=dropped)
        status = "passed" if code == 0 else "failed" if code == 1 else "skipped" if code == 6 else "error"

        self.stage = "report"
        head = (f"shrincs-agent {VERSION}: job {job['job_id']} on {self.iid} ({ud['job_type']}); "
                f"container output follows (untrusted)\n").encode("utf-8")
        foot = (f"\nshrincs-agent: container exit {code}" + (" (wall-clock timeout, killed)" if timed_out else "")
                + (f"; {dropped} output bytes dropped at the {c['log_max_size']} cap" if dropped else "") + "\n")
        sections = [foot.encode("utf-8")]
        host_parts: list[bytes] = []
        if test is not None:
            limits = self.inspect_limits()
            fs_after = self.ops.statvfs("/")
            # Flat `key=value` lines (infra/tests/phase4/read-result.ts --host-report reads the numeric ones).
            rep = {"root_fs_bytes_free_before": fs_before.get("bytes_free"), "root_fs_bytes_free_after": fs_after.get("bytes_free"),
                   "root_fs_inodes_free_before": fs_before.get("inodes_free"), "root_fs_inodes_free_after": fs_after.get("inodes_free"),
                   "container_exit": code, "timed_out": int(bool(timed_out)), "memory_bytes": mem, "cpus": cpus,
                   "podman_limits": json.dumps(limits, sort_keys=True, default=str)}
            body = "".join(f"{k}={v}\n" for k, v in rep.items())
            host_parts.append(("== host report ==\n" + body).encode("utf-8")[:SECTION_MAX])
            if "host-isolation" in test["selftest"]:
                self.stage = "selftest"
                irc, iout = self.ops.run([ISOLATION_SUITE, "--where", "host"], timeout=ISOLATION_TIMEOUT_S,
                                         cap=SECTION_MAX)
                self.emit("selftest", name="host-isolation", exit_code=irc, ok=irc == 0)
                host_parts.append(b"== host isolation ==\n" + iout[:SECTION_MAX] + b"\n")
        log = compose_log(head, out, sections, log_cap)
        # Host sections go to their own member, never after untrusted container output in log.txt.
        host = b"".join(host_parts) if test is not None else None
        self.stage = "result"
        has_subject = isinstance(job.get("object_id"), str) or isinstance(job.get("content_hash"), str)
        toolchain_digest = image_digest or (f"sha256:{image.split(':', 1)[1]}" if has_subject and ":" in image else None)
        archive, _ = build_result(self.ops, self.manifest(status, code, start, job=job, toolchain_digest=toolchain_digest), log,
                                  ud["result_max_mib"] * 1024**2, int(self.ops.time()), host)
        self.ops.run(self.runner_env() + ["podman", "rm", "-f", CONTAINER_NAME], timeout=120)
        return archive, status


def main() -> int:
    if os.geteuid() != 0:
        sys.stderr.write("shrincs-agent must run as root\n")
        return 2
    ops = RealOps()
    agent = Agent(ops)
    outcome = agent.run()
    if outcome == "hang":
        ops.hang_forever()
    return 0


if __name__ == "__main__":
    sys.exit(main())
