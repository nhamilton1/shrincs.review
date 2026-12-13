#!/usr/bin/env python3
"""Own model of FileStateStore::reserve vs FileStateStore::mark_exhausted on one directory.

Re-implements, in my own code, the syscall sequence that bdk-dev 88a2202 src/shrincs/state.rs
L264-351 performs (no upstream code copied), and runs it against a real temporary directory
on the local filesystem, enumerating every interleaving of the steps that touch shared files.

reserve (after taking <key>.lock with O_CREAT|O_EXCL, which mark_exhausted never looks at):
  R  read <key>.state                         (L332)
  C  open <key>.tmp O_WRONLY|O_CREAT|O_TRUNC  (L300, File::create)
  W  write "next=N+1\n", fsync, close         (L301-303)
  N  rename <key>.tmp -> <key>.state           (L304); on error: return Err, lock kept (L340-343)
mark_exhausted (no lock, L348-351):
  c  open <key>.tmp O_WRONLY|O_CREAT|O_TRUNC
  w  write "exhausted\n", fsync, close
  n  rename <key>.tmp -> <key>.state
Directory fsync (L306) does not change the namespace and is omitted.
"""
import itertools, os, sys, tempfile

def parse(content):
    # same acceptance as read() L283-290: trim_end, "exhausted" or "next=<u64>"
    t = content.rstrip()
    if t == "exhausted":
        return "Exhausted"
    if t.startswith("next="):
        d = t[5:]
        try:
            v = int(d)
            if d and (d[0].isdigit() or d[0] == '+') and 0 <= v < 2**64:
                return f"Next({v})"
        except ValueError:
            pass
    return "Corrupt"

def run(order, n):
    d = tempfile.mkdtemp()
    state, tmp, lock = (os.path.join(d, f"k.{e}") for e in ("state", "tmp", "lock"))
    with open(state, "w") as f:
        f.write(f"next={n}\n")
    os.close(os.open(lock, os.O_WRONLY | os.O_CREAT | os.O_EXCL))  # reserve's lock
    r = {"fd": None, "read": None, "err": None, "done": False}
    m = {"fd": None, "err": None, "done": False}
    for step in order:
        try:
            if step == "R":
                with open(state) as f:
                    r["read"] = parse(f.read())
            elif step == "C":
                if r["err"] or r["read"] != f"Next({n})": continue
                r["fd"] = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o666)
            elif step == "W":
                if r["err"] or r["read"] != f"Next({n})": continue
                k = int(r["read"][5:-1]) + 1
                os.write(r["fd"], f"next={k}\n".encode()); os.fsync(r["fd"]); os.close(r["fd"])
            elif step == "N":
                if r["err"] or r["read"] != f"Next({n})": continue
                os.rename(tmp, state)
            elif step == "c":
                if m["err"]: continue
                m["fd"] = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o666)
            elif step == "w":
                if m["err"]: continue
                os.write(m["fd"], b"exhausted\n"); os.fsync(m["fd"]); os.close(m["fd"])
            elif step == "n":
                if m["err"]: continue
                os.rename(tmp, state)
        except OSError as e:
            (r if step.isupper() else m)["err"] = e.strerror
    if r["read"] == "Exhausted":
        reserve_ret = "Ok(None)"  # L337: exhausted, no write
    else:
        reserve_ret = f"Err({r['err']})" if r["err"] else f"Ok(Some({n}))"
    if not r["err"]:
        os.remove(lock)  # Lock guard dropped on success
    mark_ret = f"Err({m['err']})" if m["err"] else "Ok(())"
    with open(state) as f:
        final = parse(f.read())
    lock_left = os.path.exists(lock)
    for p in (state, tmp, lock):
        if os.path.exists(p): os.remove(p)
    os.rmdir(d)
    return reserve_ret, mark_ret, final, lock_left

def orders():
    a, b = "RCWN", "cwn"
    for pos in itertools.combinations(range(7), 3):
        o, ia, ib = [], 0, 0
        for i in range(7):
            if i in pos: o.append(b[ib]); ib += 1
            else: o.append(a[ia]); ia += 1
        yield "".join(o)

for n in (5, 99, 4999):
    print(f"=== starting state next={n}")
    lost = both_ok = corrupt = 0
    for o in orders():
        res = run(o, n)
        flag = ""
        if res[1] == "Ok(())" and res[2].startswith("Next"):
            lost += 1; flag = "  <-- mark_exhausted Ok, state is Next (stateful path open)"
            if res[0].startswith("Ok"): both_ok += 1
        elif res[1] == "Ok(())" and res[2] == "Corrupt":
            corrupt += 1; flag = "  <-- mark_exhausted Ok, state Corrupt (fails closed)"
        print(o, *res, flag)
    print(f"orderings: 35; mark_exhausted Ok but state Next: {lost} (reserve also Ok in {both_ok}); mark_exhausted Ok but Corrupt: {corrupt}")

# Concrete end-to-end scenario using the simplest losing order: mark_exhausted runs completely
# between reserve's read and reserve's write. Then a third, later reserve call is evaluated.
print("=== scenario: reserve reads next=5, mark_exhausted completes, reserve writes")
res = run("RcwnCWN", 5)
print("reserve ->", res[0], "| mark_exhausted ->", res[1], "| final state ->", res[2], "| lock left:", res[3])
print("a later reserve on this key reads", res[2], "and would hand out counter 6 instead of None")
