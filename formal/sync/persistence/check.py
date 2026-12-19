"""P5: crash cuts, durable DAG edges and controlled restore. Standard library only."""

from collections import deque
from functools import lru_cache
from typing import NamedTuple


class Violation(Exception):
    pass


def require(condition, name):
    if not condition:
        raise Violation(name)


# Intern immutable blocks. Only links, never IDs in file data, participate in GC.
blocks = {}


@lru_cache(None)
def block(data=None, links=()):
    cid = len(blocks)
    blocks[cid] = data, links
    return cid


def file(value):
    return block(links=(block(value),))


def tree(p, q):
    return block(links=(file(p), file(q)))


def children(cid):
    return blocks[cid][1]


@lru_cache(None)
def mark(cid):
    return frozenset([cid]).union(*(mark(c) for c in children(cid)))


class Intent(NamedTuple):
    old: int
    E: int
    O: int
    K: int


class Round(NamedTuple):
    intents: tuple
    todo: str


class Pending(NamedTuple):
    round: Round | None
    resolutions: tuple


class Record(NamedTuple):
    n: int
    B: tuple
    S: int
    F: tuple
    pending: Pending | None

    @property
    def active(self):
        return self.pending and self.pending.round

    @property
    def scopes(self):
        return self.pending.resolutions if self.pending else ()


def roots(r):
    yield from r.B
    yield r.S
    if r.active:
        for op in r.active.intents:
            yield from op


@lru_cache(None)
def encode(r, mode=""):
    refs = tuple(roots(r))
    if mode == "Text" and r.active:
        refs = ()
    if mode == "NoInputs" and r.active:
        refs = refs[:3]
    if mode == "NoK" and r.active:
        refs = refs[:-1]
    return block(links=(file(r), *refs))


@lru_cache(None)
def load(cid):
    meta = children(cid)[0]
    r = blocks[children(meta)[0]][0]
    # Expire all temporary protections, even for blocks shared with another path.
    require(all(mark(c) <= mark(cid) for c in roots(r)), "Closure")
    return r


class End(NamedTuple):
    work: int
    receipt: int


class Head(NamedTuple):
    state: int
    local: End


class Request(NamedTuple):
    side: int
    n: int
    op: Intent
    cancel: bool

    def apply(self, end):
        if end.receipt != self.op.old:
            return None
        if self.cancel:
            return End(end.work, file(-self.n))
        if end.work == self.op.E:
            return End(self.op.O, file(self.n))
        return None


class Stage(NamedTuple):
    before: Head
    candidate: int
    expected: Record  # specification only; not available after crash
    action: str


class World(NamedTuple):
    head: Head
    remote: End
    network: frozenset = frozenset()
    up: bool = True
    stage: Stage | None = None

    @property
    def ends(self):
        return self.head.local, self.remote

    def change(self, i, end):
        if i:
            return self._replace(remote=end)
        return self._replace(head=self.head._replace(local=end))


base = tree("0", "0")
initial = Record(0, (base, base), base, ("p",), None)
start = World(Head(encode(initial), End(tree("A", "Y"), file(0))),
              End(tree("B", "0"), file(0)))


def plan(r, ends):
    # Two representative inputs from the planning layer: resolve p, then freeze p.
    n = r.n + 1
    frozen = n == 2
    target = tree("D", "Y")

    def mix(old, new):
        return block(links=(children(old)[0], children(new)[1])) if frozen else new

    b = tuple(mix(b, e.work) for b, e in zip(r.B, ends))
    ops = tuple(Intent(e.receipt, e.work, mix(e.work, target), mix(bi, target))
                for bi, e in zip(b, ends))
    scopes = r.scopes if frozen else ("p",)
    return Record(n, b, target, ("p",) if frozen else (),
                  Pending(Round(ops, "LR"), scopes))


def settle(r, i, ok):
    side = "LR"[i]
    todo = r.active.todo.replace(side, "")
    active = r.active._replace(todo=todo) if todo else None
    b = list(r.B)
    scopes = r.scopes
    if ok:
        b[i] = r.active.intents[i].K
        scopes = tuple(p for p in scopes if p in r.F)
    return r._replace(B=tuple(b), pending=Pending(active, scopes) if active or scopes else None)


def prepare(w, r, candidate, action, mode):
    disk = candidate
    if mode == "SplitPlan" and action == "plan":
        disk = candidate._replace(pending=r.pending)
    if mode == "SplitSettle" and action.startswith("settle"):
        disk = candidate._replace(B=r.B)
    if mode == "DropScope" and not candidate.active:
        disk = candidate._replace(pending=None)
    if mode == "Output" and action.startswith("settle"):
        i = "LR".index(action[-1])
        if w.ends[i].receipt == file(r.n):
            b = list(candidate.B)
            b[i] = r.active.intents[i].O
            disk = candidate._replace(B=tuple(b))
    return w._replace(stage=Stage(w.head, encode(disk, mode), candidate, action))


def state_cas(w, t, mode):
    if w.head.state != t.before.state and mode != "BlindState":
        return w
    local = t.before.local if mode == "WholeHead" else w.head.local
    return w._replace(head=Head(t.candidate, local), stage=None)


def publish(w, mode):
    t = w.stage
    new = state_cas(w, t, mode)
    require(new.ends == w.ends, "NonInterference")
    r = load(new.head.state)
    require(r == t.expected, "AtomicImage")
    if t.action == "plan":
        writes = {Request(i, r.n, op, False) for i, op in enumerate(r.active.intents)}
        new = new._replace(network=w.network | writes)
    return new


def steps(w, mode):
    r = load(w.head.state)
    if r.n:
        require(state_cas(w, first_plan, mode).head == w.head, "StateCAS")
    if w.up:
        yield "crash", w._replace(up=False, stage=None)
        if w.stage:
            yield "CAS", publish(w, mode)
        elif not r.active and r.n < 2:
            ready = True
            for i, e in enumerate(w.ends):
                changed = start.ends[i].work if not r.n else block(
                    links=(file("LR"[i] + "!"), children(r.B[i])[1]))
                if e.work != changed:
                    ready = False
                    yield "conflict" + "LR"[i], w.change(i, e._replace(work=changed))
            if ready:
                yield "plan", prepare(w, r, plan(r, w.ends), "plan", mode)
    else:
        yield "restart", w._replace(up=True)

    # A delivered copy is never removed; responses need not arrive.
    for req in sorted(w.network):
        i = req.side
        end = req.apply(w.ends[i])
        if end:
            require(r.active and req.n == r.n and "LR"[i] in r.active.todo, "NoLate")
            yield ("stop" if req.cancel else "write") + "LR"[i], w.change(i, end)

    # An edit can occur after reading E but before the plan reaches HEAD.
    active = r.active
    if not active and w.stage:
        active = w.stage.expected.active
    if not active:
        return
    for side in "LR":
        i = "LR".index(side)
        op = active.intents[i]
        e = w.ends[i]
        other = tree(side + "?", "Q" if i else "Y")
        edit = other if e.work != other else op.E
        if edit != e.work:
            yield "edit" + side, w.change(i, e._replace(work=edit))
        if w.stage or not w.up or side not in active.todo:
            continue
        if e.receipt == op.old:
            if e.work != op.E:
                req = Request(i, r.n, op, True)
                if req not in w.network:
                    yield "queue" + side, w._replace(network=w.network | {req})
        else:
            ok = e.receipt == file(r.n)
            require(ok or e.receipt == file(-r.n), "KnownReceipt")
            action = "settle" + side
            yield action, prepare(w, r, settle(r, i, ok), action, mode)


def run(initial_state, successors, mode="", expected=None):
    queue = deque([(initial_state, ())])
    seen = {initial_state}
    edges = 0
    while queue:
        w, path = queue.popleft()
        try:
            for action, new in successors(w, mode):
                edges += 1
                if new not in seen:
                    seen.add(new)
                    queue.append((new, path + (action,)))
        except Violation as err:
            if str(err) != expected:
                raise RuntimeError((mode, path, err)) from err
            print(mode, expected, "after", *path)
            return
    require(not expected, "Missing negative: " + mode)
    print(successors.__name__, len(seen), "states", edges, "edges")


def replay(w, successors, path):
    for action in path.split():
        w = dict(successors(w, ""))[action]
    print("cover", path)
    return w


class Restore(NamedTuple):
    w: World
    phase: str = "live"
    ingress: bool = True
    queued: bool = True
    evidence: bool = False
    up: bool = True


def restore(s, mode):
    # Outside the rollback domain: admission policy, worker barrier and evidence.
    # A crash of the operator cannot reopen either endpoint or restart old jobs.
    yield "power", s._replace(up=not s.up)
    if s.ingress or s.queued:
        for r in sorted(s.w.network):
            if r.apply(s.w.ends[r.side]):
                raise Violation("OldStop" if r.cancel else "OldWrite")
        # A pre-crash local plan CAS can also be duplicated by the transport.
        if state_cas(s.w, first_plan, "") != s.w:
            raise Violation("OldPlan")
    if not s.up:
        return
    if s.phase == "live":
        yield "close", s._replace(ingress=False, phase="closed")
    if s.phase == "closed":
        yield "drain", s._replace(queued=False, phase="isolated")
    if (s.phase == "isolated" or (mode == "Open" and s.phase == "live")
            or (mode in ("Queued", "StateOnly", "Cancel") and s.phase == "closed")):
        w = start._replace(network=s.w.network)
        if mode == "StateOnly":
            w = s.w._replace(head=s.w.head._replace(state=start.head.state))
        if mode == "Cancel":
            w = w.change(0, End(tree("X", "Y"), file(0)))
            w = w.change(1, s.w.remote)
        yield "rollback", s._replace(w=w, phase="quarantine")
    if s.phase == "quarantine":
        yield "noProof", s._replace(phase="frozen")
        yield "verify", s._replace(phase="verified", evidence=True)
        if mode == "GuessTrust":
            yield "guess", s._replace(phase="verified")
    if s.phase in ("verified", "left"):
        require(s.evidence, "Trust")
        # Reinstall an independently verified, complete settled checkpoint.
        # Distinct new receipts stand for a fresh namespace on both sides.
        i = int(s.phase == "left")
        e = checkpoint.ends[i]._replace(receipt=file(("fresh", i)))
        w = s.w.change(i, e)
        if not i:
            w = w._replace(head=w.head._replace(state=checkpoint.head.state))
        yield "rebuild" + "LR"[i], s._replace(w=w, phase="ready" if i else "left")
    if s.phase == "ready":
        require(not s.ingress and not s.queued and s.evidence, "Isolation")
        require(load(s.w.head.state) == load(checkpoint.head.state), "Trust")
        require(all(e.work == c.work and e.receipt == file(("fresh", i))
                    for i, (e, c) in enumerate(zip(s.w.ends, checkpoint.ends))), "Trust")
        yield "newOnly", s._replace(phase="resumed")


if __name__ == "__main__":
    first_plan = prepare(start, initial, plan(initial, start.ends), "plan", "").stage
    for mode, expected in [("Text", "Closure"), ("NoInputs", "Closure"),
                           ("NoK", "Closure"), ("BlindState", "StateCAS"),
                           ("SplitPlan", "AtomicImage"), ("SplitSettle", "AtomicImage"),
                           ("Output", "AtomicImage"),
                           ("DropScope", "AtomicImage"), ("WholeHead", "NonInterference")]:
        run(start, steps, mode, expected)
    run(start, steps)
    held = replay(start, steps, "plan crash restart plan CAS editL queueL stopL settleL "
                  "CAS editR queueR stopR settleR CAS conflictL conflictR plan CAS "
                  "writeR settleR writeL CAS settleL CAS crash restart")
    r = load(held.head.state)
    require(not r.active and r.F == r.scopes == ("p",) and r.B[1] != held.remote.work,
            "FrozenScope")
    checkpoint = replay(start, steps, "plan CAS editL queueL editL crash writeL restart "
                        "settleL crash restart settleL CAS writeR settleR CAS")
    require(not load(checkpoint.head.state).pending, "Checkpoint")
    live = Restore(checkpoint)
    for mode, expected in [("Open", "OldWrite"), ("Queued", "OldWrite"),
                           ("Cancel", "OldStop"), ("StateOnly", "OldPlan"),
                           ("GuessTrust", "Trust")]:
        run(live, restore, mode, expected)
    run(live, restore)
    replay(live, restore, "close drain rollback noProof power power")
    resumed = replay(live, restore, "close drain rollback verify rebuildL power power "
                     "rebuildR newOnly")
    require(resumed.phase == "resumed", "Resume")
