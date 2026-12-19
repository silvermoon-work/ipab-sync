"""Bounded P2/P3 composition. Run with python3 check.py; no dependencies."""

from collections import deque
from typing import NamedTuple


def check(condition, name):
    if not condition:
        raise AssertionError(name)


def put(pair, i, value):
    return (pair[0], value) if i else (value, pair[1])


class Root(NamedTuple):
    p: object  # (x,y) or a file
    q: str


EMPTY = Root(("-", "-"), "-")
START = (Root(("A", "Y"), "-"), Root(("B", "-"), "-"))
TARGET = Root(("-", "Y"), "Q")
DECISION = ("D", "-")


class State(NamedTuple):
    x: tuple = START
    receipts: tuple = (0, 0)  # n = ok(n), -n = stop(n)
    b: tuple = (EMPTY, EMPTY)
    s: Root = EMPTY
    f: str = ""
    lock: bool = False
    n: int = 0
    done: tuple = (True, True)
    reads: tuple = (None, None)
    plan: tuple = ()
    cancel: tuple = (False, False)
    crash: int = 0  # 0: before crash, 1: offline, 2: restarted
    edits: tuple = (0, 0)


class Plan(NamedTuple):
    old: tuple
    e: tuple
    b: tuple
    o: tuple
    k: tuple
    decision: bool
    offer: tuple


class Ticket(NamedTuple):
    n: int
    b: tuple
    s: Root
    f: str
    lock: bool
    roots: tuple
    value: object


def merge(base, a, b):
    if a == b or b == base:
        return a
    if a == base:
        return b
    return None


def target(z, get):
    s = get(z.s)
    u, v = (merge(get(b), s, get(x)) for b, x in zip(z.b, z.reads))
    return None if None in (u, v) else merge(s, u, v)


def mix(f, old, new):
    if f == "p":
        return Root(old.p, new.q)
    if f == "x":
        return Root((old.p[0], new.p[1]), new.q)
    return new


def ticket(z, roots):
    return Ticket(z.n, z.b, z.s, z.f, z.lock, roots, DECISION if z.f == "p" else "D")


def absorb(z, review, bug):
    e = z.reads
    lock = z.lock and all(x.p != z.s.p for x in e)
    split = not lock and all(isinstance(x.p, tuple) for x in (*e, *z.b, z.s))
    q = target(z, lambda x: x.q)
    check(q is not None, "outside q domain")
    if split:
        y = target(z, lambda x: x.p[1])
        check(y is not None, "outside y domain")
        x = target(z, lambda x: x.p[0])
        f = "x" if x is None else ""
        p = (z.s.p[0] if f else x, y)
    else:
        p = target(z, lambda x: x.p)
        f = "p" if p is None else ""
        if f:
            p = z.s.p

    # A late x reply from the first scan arrives with the second scan.
    reply = z.plan.offer if z.n == 1 else review
    valid = reply == ticket(z, e) and f == z.f and bool(f)
    decide = valid or (bug == "ScopeOnly" and reply and f == z.f == "p")
    if decide:
        if f == "p":
            p = reply.value
            lock = all(x.p != p for x in e)
        else:
            p = (reply.value, p[1])
        f = ""
    s = Root(p, q)
    b = tuple(mix(f, a, x) for a, x in zip(z.b, e))
    o = tuple(mix(f, x, s) for x in e)
    k = tuple(mix(f, a, s) for a in b)
    w = z._replace(n=z.n + 1, b=b, s=s, f=f, lock=lock,
                   done=(False, False), cancel=(False, False), reads=(None, None))
    offer = ticket(w, e) if w.n == 1 else ()
    return w._replace(plan=Plan(z.receipts, e, b, o, k, bool(decide), offer))


def steps(z, review, bug):
    idle = all(z.done)
    online = z.crash != 1
    limit = 2 if review is None else 3
    if not z.n and z.x[1].q == "-":
        yield "addQ", z._replace(x=put(z.x, 1, z.x[1]._replace(q="Q")))
    if z.n == 1 and not z.crash and z.receipts[1] == 1 and not z.done[1]:
        yield "crash", z._replace(crash=1)
    if not online and z.edits[1] == 2:
        yield "restart", z._replace(crash=2)
    if idle and z.n < limit and all(z.reads):
        yield "plan", absorb(z, review, bug)
    for i, side in enumerate("LR"):
        x = z.x[i]
        j = z.edits[i]
        if z.n <= 1 and i == 0 and j < 2 and (z.reads[0] or z.n):
            new = Root(("C" if not j else "A", "Y"), x.q)
        elif not online and i == 1 and j < 2:
            new = Root("file", x.q) if not j else Root(x.p, "Z")
        elif z.n >= 2 and review and j < 2:
            # After the review snapshots, either side may change and return (ABA).
            new = Root(("U" if i else "V", "Y"), x.q) if not j else review.roots[i]
        else:
            new = None
        if new:
            yield "edit" + side, z._replace(x=put(z.x, i, new), edits=put(z.edits, i, j+1))
        ready = z.n or not i or x.q == "Q"
        if online and ready and z.n < limit and (idle or bug == "Early") and not z.reads[i]:
            yield "read" + side, z._replace(reads=put(z.reads, i, x))
        if z.done[i]:
            continue
        a, r = z.plan, z.receipts[i]
        if r == a.old[i]:
            if x == a.e[i] or bug == "NoCAS":
                yield "write" + side, z._replace(x=put(z.x, i, a.o[i]),
                                                 receipts=put(z.receipts, i, z.n))
            if online and not z.cancel[i] and (x != a.e[i] or bug == "Blind"):
                yield "queue" + side, z._replace(cancel=put(z.cancel, i, True))
            if z.cancel[i]:
                yield "stop" + side, z._replace(receipts=put(z.receipts, i, -z.n))
        elif online and not (z.n == 1 and i == 1 and not z.crash):
            ok = r == z.n
            value = a.k[i] if ok else z.b[i]
            if i == 1 and z.n == 1:
                value = {"Output": a.o[i], "Current": x}.get(bug, value)
            yield "settle" + side, z._replace(
                done=put(z.done, i, True), b=put(z.b, i, value),
                lock=z.lock and not (ok and a.decision or bug == "Unlock"))


def invariant(z, action, w, review, bug):
    i = int(action.endswith("R"))
    if action.startswith("read"):
        check(all(z.done), "Barrier")
    if action == "plan":
        if w.n == 1:
            check(w.f == "x" and w.s == TARGET and w.plan.k == (TARGET, TARGET)
                  and w.b == (Root(("-", "Y"), "-"), Root(("-", "-"), "Q"))
                  and w.plan.o == (Root(("A", "Y"), "Q"), Root(("B", "Y"), "Q")), "Freeze")
        if w.n == 2:
            check(not w.plan.decision and w.f == "p" and w.s == TARGET._replace(q="Z") and
                  all(b.p == TARGET.p for b in w.b), "Lift")
        if w.n == 3:
            check(w.plan.decision == (review == ticket(z, z.reads)), "Review")
            if w.plan.decision:
                check(w.lock and w.s.p == DECISION and w.b == z.reads, "Parent")
    if action.startswith("queue"):
        check(z.x[i] != z.plan.e[i] and z.receipts[i] == z.plan.old[i], "FailureWitness")
    if action.startswith("write"):
        check(z.x[i] == z.plan.e[i], "LocalCAS")
        if bug == "Global" and z.plan.decision and z.receipts == z.plan.old:
            check(z.x == z.plan.e, "GlobalFresh")
    if action.startswith("settle"):
        check(w.receipts[i] in (w.n, -w.n), "Receipt")
        expected = w.plan.b[i]
        if w.receipts[i] == w.n:
            expected = mix(w.f, expected, w.s)
        check(w.b[i] == expected and w.b[1-i] == z.b[1-i], "LogicalBaseline")
    if w.plan and w.plan.decision:
        check(w.lock == (w.n not in [r for r, done in zip(w.receipts, w.done) if done]),
              "Lock")


def explore(start, review, bug, *goals):
    queue = deque([(start, ())])
    seen = {start}
    witnesses = [None] * len(goals)
    edges = 0
    while queue:
        z, path = queue.popleft()
        for i, goal in enumerate(goals):
            if witnesses[i] is None and goal(z):
                witnesses[i] = z, path
        for action, w in steps(z, review, bug):
            edges += 1
            try:
                invariant(z, action, w, review, bug)
            except AssertionError as err:
                print(bug, str(err), *path, action)
                return str(err), None
            if w not in seen:
                seen.add(w)
                queue.append((w, path + (action,)))
    check(all(witnesses), "missing cover")
    print("PASS", edges, len(seen))
    for _, path in witnesses:
        print("cover:", *path)
    return None, witnesses[0][0] if goals else None


def replay(z, review, trace):
    print("replay:", trace)
    for action in trace.split():
        w = dict(steps(z, review, ""))[action]
        invariant(z, action, w, review, "")
        z = w
    return z


def main():
    def lifted(z):
        return (z.n == 2 and all(z.done) and z.receipts == (2, 2)
                and z.crash == 2 and z.edits == (0, 2) and z.x[0].q == "Z")

    def locked(z):
        return z.n == 3 and all(z.done) and z.lock and z.receipts == (-3, -3)

    def stale(z):
        return z.n == 3 and all(z.done) and not z.plan.decision and z.f == "p"

    def delivered(z):
        return z.receipts == (3, 3) and all(z.done) and not z.lock

    init = State()
    skew = replay(init, None, "readL editL addQ readR plan")
    check(skew.plan.e[0] != skew.x[0] and skew.plan.e[1] != START[1], "Skew")
    err, base = explore(init, None, "", lifted)
    check(not err, "recovery")
    base = base._replace(edits=(0, 0))
    proposal = replay(base, (), "readL readR")
    review = ticket(base, proposal.reads)
    check(not explore(base, review, "", locked, stale, delivered)[0], "review")
    race = replay(base, review, "readL readR plan editL writeR queueL stopL settleL settleR")
    check(race.x[0].p == ("V", "Y") and race.x[1].p == DECISION, "Partial")
    aba = replay(base, review, "readL readR plan editL queueL editL writeL settleL")
    check(aba.receipts[0] == 3 and aba.b[0].p == DECISION, "ABA")
    for bug, expected in [("Early", "Barrier"), ("Blind", "FailureWitness"),
                          ("Output", "LogicalBaseline"), ("Current", "LogicalBaseline"),
                          ("ScopeOnly", "Review"), ("Unlock", "Lock"),
                          ("NoCAS", "LocalCAS"), ("Global", "GlobalFresh")]:
        start, token = (init, None) if bug in ("Early", "Blind", "Output", "Current") else (base, review)
        check(explore(start, token, bug)[0] == expected, bug)


if __name__ == "__main__":
    main()
