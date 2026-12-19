"""Bounded P6 refinement check: explicit targets vs paths in the durable image."""
import json
from collections import deque
from itertools import product
from typing import NamedTuple


class Round(NamedTuple):
    e: tuple
    o: tuple
    k: tuple
    todo: str


class State(NamedTuple):
    n: int
    b: tuple
    s: str
    f: str
    w: Round | None
    u: tuple | str  # reference: ((path,value), ...); candidate: sorted paths


class Ticket(NamedTuple):
    version: tuple
    e: tuple
    choices: tuple
    replace: str


class Violation(Exception):
    pass


def require(ok, name):
    if not ok:
        raise Violation(name)


def at(tree, path):
    if path == "p":
        return tree
    return tree["xy".index(path)] if len(tree) == 2 else None


def mix(f, old, new):
    if not f or f == "p":
        return old if f else new
    return "".join(at(old if p in f else new, p) for p in "xy")


def merge(b, x, y):
    if x == y or y == b:
        return x
    return y if x == b else None


def compute(a, e, locked):
    paths = "xy" if not locked and all(len(t) == 2 for t in (*a.b, a.s, *e)) else "p"
    result = {}
    for p in paths:
        s = at(a.s, p)
        local = [merge(at(b, p), s, at(t, p)) for b, t in zip(a.b, e)]
        result[p] = None if None in local else merge(s, *local)
    return result


def version(a):
    return a.n, a.b, a.s, a.f, "".join(dict(a.u)) if isinstance(a.u, tuple) else a.u


def covered(paths, choices):
    return "".join(p for p in paths if p in choices or "p" in choices)


def review(a, e, ticket, result, bug):
    if not ticket:
        return {}
    choices = dict(ticket.choices)
    if isinstance(a.u, tuple):
        if (ticket.version, ticket.e) != (version(a), e):
            return {}
        conflicts = {p for p, value in result.items() if value is None}
        if not choices.keys() <= conflicts.intersection(a.f):
            return {}
        old = set(dict(a.u))
        needed = old if "p" in choices else old.intersection(choices)
        return choices if set(ticket.replace) == needed else {}
    fresh = ticket.version == version(a) and ticket.e == e
    current = all(p in a.f and p in result and result[p] is None for p in choices)
    if bug == "child" and "p" in a.u and "x" in choices:
        current = compute(a, e, False).get("x", "absent") is None
    complete = ticket.replace == covered(version(a)[-1], choices)
    if current and (fresh or bug == "stale") and (complete or bug == "implicit"):
        return choices
    return {}


def plan(a, e, ticket, bug=""):
    ref = isinstance(a.u, tuple)
    if ref:
        held = {p: v for p, v in a.u if not any(at(t, p) == v for t in e)}
    else:
        held = set(a.u)
        for p in a.u:
            seen = [at(t, p) for t in e]
            if bug == "missing":
                seen = [v or "-" for v in seen]
            if at(a.s, p) in seen:
                held.remove(p)
    result = compute(a, e, "p" in held and bug != "split")
    accepted = review(a, e, ticket, result, bug)
    result.update(accepted)
    f = "".join(p for p, v in result.items() if v is None)
    s = "".join(v or at(a.s, p) for p, v in result.items())
    b = tuple(mix(f, old, t) for old, t in zip(a.b, e))
    w = Round(e, tuple(mix(f, t, s) for t in e), tuple(mix(f, t, s) for t in b), "LR")
    if ref:
        for p, value in accepted.items():
            if p == "p":
                held.clear()
            held.pop(p, None)
            if all(at(t, p) != value for t in e):
                held[p] = value
        u = tuple(sorted(held.items()))
    else:
        if bug == "lift" and f == "p":
            held.difference_update("xy")
        if bug == "disjoint":
            held.difference_update(f)
        if accepted:
            held.difference_update(ticket.replace)
            held.update(p for p in accepted if all(at(t, p) != at(s, p) for t in e))
            if bug == "old-scopes" and a.u:
                held = set(a.u)
            if bug == "old-s" and a.u:
                s = a.s
            if bug == "no-round" and a.u:
                w = None
        u = "".join(sorted(held))
    return State(a.n + 1, b, s, f, w, u), tuple(accepted)


def settle(a, action, bug=""):
    side, outcome = action
    i = "LR".index(side)
    w = a.w
    b, u = list(a.b), a.u
    todo = w.todo.replace(side, "")
    if outcome == "+":
        b[i] = w.k[i]
        if isinstance(u, tuple):
            u = tuple((p, v) for p, v in u if at(w.o[i], p) != v)
        else:
            u = "".join(p for p in u if at(w.o[i], p) != at(a.s, p))
            if bug == "any-ok":
                u = ""
            if bug == "first" and u != a.u:
                todo = ""
    return a._replace(b=tuple(b), w=w._replace(todo=todo) if todo else None, u=u)


def save(a):
    doc = dict(n=a.n, B=a.b, S=a.s, F=a.f)
    if a.w or a.u:
        doc["Pending"] = dict(round=a.w, resolutions=list(a.u))
    return json.dumps(doc, separators=(",", ":"))


def load(image):
    doc = json.loads(image)
    pending = doc.get("Pending", {})
    w = pending.get("round")
    if w:
        w = Round(*(tuple(x) for x in w[:3]), w[3])
    return State(doc["n"], tuple(doc["B"]), doc["S"], doc["F"], w,
                 "".join(pending.get("resolutions", [])))


def check(r, image, bug):
    a = load(image)
    require(a.n == r.n and a.w == r.w, "round")
    require(a.s == r.s and a.b == r.b and a.f == r.f, "trees")
    require(a.u == "".join(dict(r.u)), "scope")
    source = a.b[0] if bug == "wrong-root" else a.s
    require(tuple((p, at(source, p)) for p in a.u) == r.u, "target")
    require(save(a) == image, "canonical")
    require((not a.w and not (bug == "block" and a.u)) == (not r.w), "admission")
    for paths in (a.u, a.f):
        require(paths in ("", "p", "x", "y", "xy"), "antichain")
    for p, v in r.u:
        require(v is not None and all(at(b, p) not in (None, v) for b in r.b), "baseline")


INITIAL_E = ("AA", "BB")
NODES = (".", "!", "--", "AA", "AB", "BA", "BB", "-B", "A-", "B-", "BC")


def plans(r):
    # Fixed input language; stop extending a settled branch once its obligations are gone.
    def offer(e, choices, replace=None, original=None):
        if replace is None:
            replace = covered(dict(r.u), choices)
        return e, Ticket(version(r), original or e, tuple(choices.items()), replace)

    if r.n == 0:
        yield INITIAL_E, None
    elif r.n == 1:
        if r.f == "p":
            yield offer(INITIAL_E, {"p": "CC"})
        else:
            for paths in ("x", "y", "xy"):
                yield offer(INITIAL_E, dict.fromkeys(paths, "-"))
    elif r.u and r.n == 2:
        for e in product(NODES, repeat=2):
            yield e, None
    elif r.u and r.n == 3:
        if r.f == "p":
            e = (".", "BB")
            yield offer(e, {"p": "AB"})
            yield offer(e, {"p": "!"})
            yield offer(e, {"p": "BB"})
            yield offer(e, {"p": "AB"}, replace="")
            if len(r.u) == 2:
                yield offer(e, {"p": "AB"}, replace="x")
            yield offer(e, {"p": "AB"}, original=("!", "BB"))
            yield offer(("BA", "AB"), {"x": "C"})
        elif r.f:
            yield offer(("BA", "AB"), dict.fromkeys(r.f, "C"))
    elif r.u and r.n == 4:
        for e in (("AA", "BB"), ("AB", "BA"), ("!", ".")):
            yield e, None


def actions(r):
    if r.w:
        for side in r.w.todo:
            yield from (side + "+", side + "-")
    else:
        yield from plans(r)


def label(action):
    if isinstance(action, str):
        return action
    e, t = action
    name = "/".join(e)
    if t:
        name += ":" + ",".join(p + "=" + v for p, v in t.choices) + "[" + t.replace + "]"
        if e != t.e:
            name += "@" + "/".join(t.e)
    return name


def covers(r, action, new, accepted):
    old, held = dict(r.u), dict(new.u)
    if r.w:
        if r.n == 4 and old == {"p": "AB"} and not held and new.w:
            yield "first-confirmed-" + action[0]
        if (r.n == 3 and action == "R+" and r.w.e == ("BC", "B-")
                and r.f == "x" and held == {"x": "-"}):
            require(r.w.o[1] == "BC" and new.b[1] == "BC", "sibling")
            yield "sibling"
        return
    e, ticket = action
    if r.n == 2 and e == ("BA", "B-") and "x" in old:
        expected = "B-" if "y" in old else "BA"
        require(new.f == "x" and new.w.o[1] == expected, "sibling history")
        yield "prior-y" if "y" in old else "new-y"
    if r.n == 2 and len(old) == 2 and e == (".", "!"):
        require(new.f == "p" and held == old, "lift")
        yield "lift-both"
    if r.n == 2 and len(old) == 2 and e == ("-B", "BB"):
        require(held == {"y": "-"}, "partial observation")
        yield "observe-x-only"
    if r.n == 3 and len(old) == 2 and ticket:
        if ticket.replace == "x" and "p" in dict(ticket.choices):
            require(not accepted and held == old, "incomplete coverage")
            yield "partial-refused"
        if accepted == ("x",):
            require(held == {"x": "C", "y": "-"}, "independent sibling")
            yield "replace-x-only"
        if ticket.e != e:
            require(not accepted and held == old, "stale review")
            yield "stale-refused"
        if accepted == ("p",) and new.s == "AB":
            require(held == {"p": "AB"} and new.w.todo == "LR", "replacement")
            yield "replace-both"
    if r.n == 3 and old == {"p": "CC"} and ticket:
        if "x" in dict(ticket.choices):
            require(not accepted and held == old and new.f == "p", "independent child")
            yield "child-refused"
        if accepted and new.s == "AB":
            require(held == {"p": "AB"}, "new generation")
            yield "replace-parent"
    if r.n == 4 and old == {"p": "AB"} and e == ("AB", "BA"):
        require(not held, "observed after double failure")
        yield "observe-after-replacement"


def explore(bug=""):
    queue = deque()
    seen = set()
    edges = 0
    witnesses = {}
    for root in ("--", "."):
        r = State(0, (root, root), root, "", None, ())
        image = save(r._replace(u=""))
        check(r, image, bug)
        queue.append((r, image, (root,)))
        seen.add((r, image))
    while queue:
        r, image, trace = queue.popleft()
        for action in actions(r):
            edges += 1
            path = trace + (label(action),)
            a = load(image)
            try:
                accepted = ()
                if r.w:
                    new, candidate = settle(r, action), settle(a, action, bug)
                else:
                    new, accepted = plan(r, *action)
                    candidate, actual = plan(a, *action, bug)
                    require(actual == accepted, "review")
                pair = new, save(candidate)
                check(*pair, bug)
                if not bug:
                    for name in covers(r, action, new, accepted):
                        witnesses.setdefault(name, path)
            except Violation as err:
                raise Violation(err.args[0], path) from err
            if pair not in seen:
                seen.add(pair)
                queue.append((*pair, path))
    if not bug:
        required = set(("prior-y new-y lift-both observe-x-only partial-refused stale-refused replace-both "
                        "replace-parent replace-x-only child-refused observe-after-replacement sibling "
                        "first-confirmed-L first-confirmed-R").split())
        require(required == witnesses.keys(), ("missing", required - witnesses.keys()))
        print("positive:", len(seen), "states,", edges, "edges")
        for name, path in witnesses.items():
            print("cover", name, *path)


if __name__ == "__main__":
    for mutation, expected in {
        "lift": "scope", "missing": "scope", "disjoint": "scope",
        "split": "trees", "implicit": "review", "stale": "review", "child": "review",
        "old-scopes": "scope", "old-s": "trees", "any-ok": "scope", "first": "round",
        "block": "admission", "wrong-root": "target", "no-round": "round",
    }.items():
        try:
            explore(mutation)
        except Violation as err:
            name, trace = err.args
            if name != expected:
                raise
            print(mutation, name, *trace)
        else:
            raise AssertionError(mutation)
    explore()
