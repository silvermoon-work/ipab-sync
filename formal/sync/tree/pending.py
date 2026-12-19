"""Finite representation check, not a model of merging or receipt issuance."""
import json
from collections import deque
from itertools import product
from typing import NamedTuple


PATHS = "pq"
LIMIT = 3


class Ref(NamedTuple):
    n: int = 0
    s: str = "00"
    f: str = ""
    w: tuple | None = None
    u: tuple = ()  # explicit (scope, target) obligations


def actions(r):
    if r.w:
        return [side + outcome for side in r.w[1] for outcome in "+-"]
    options = ["_.AB" + ("?" if p in dict(r.u) else "") for p in PATHS]
    return ["plan:" + "".join(pair) for pair in product(*options)]


def reference(r, action):
    u = dict(r.u)
    if not r.w:
        s, f = "", ""
        for p, old, cmd in zip(PATHS, r.s, action[5:]):
            s += cmd if cmd in "AB" else old
            if cmd == "_":
                f += p
            elif cmd == "?":
                del u[p]
            elif cmd in "AB":
                u[p] = cmd
        w = (r.n + 1, "LR")
        return Ref(w[0], s, f, w, tuple(sorted(u.items())))
    n, todo = r.w
    side, outcome = action
    if outcome == "+":
        confirmed = {(p, value) for p, value in zip(PATHS, r.s) if p not in r.f}
        u = dict(set(r.u) - confirmed)
    todo = todo.replace(side, "")
    return r._replace(w=(n, todo) if todo else None, u=tuple(sorted(u.items())))


def save(doc):
    return json.dumps(doc, sort_keys=True, separators=(",", ":"))


INITIAL = save({"n": 0, "S": {"p": "0", "q": "0"}, "F": []})


def enabled(doc, bug):
    pending = doc.get("Pending", {})
    w = pending.get("round")
    if w:
        return {side + suffix for side in w["todo"] for suffix in ("-", "+")}
    if bug == "block-all" and pending:
        return set()
    paths = pending.get("resolutions", [])
    return {"plan:" + p + q for p, q in product("AB._?", repeat=2)
            if (p != "?" or "p" in paths) and (q != "?" or "q" in paths)}


def persist(image, action, bug):
    doc = json.loads(image)
    pending = doc.pop("Pending", {})
    w = pending.get("round")
    scopes = set(pending.get("resolutions", []))
    if action.startswith("plan:"):
        doc["n"] += 1
        w = {"id": doc["n"], "todo": ["L", "R"]}
        doc["F"] = []
        for path, op in zip(PATHS, action[5:]):
            if op == "_":
                doc["F"].append(path)
                if bug == "disjoint":
                    scopes.discard(path)
            elif op == "?":
                scopes.remove(path)
            elif op != ".":
                if bug != "stale" or path not in scopes:
                    doc["S"][path] = op
                scopes.add(path)
    else:
        w["todo"].remove(action[0])
        if action[1] == "+":
            confirmed = scopes.difference(doc["F"])
            scopes.intersection_update(doc["F"])
            if bug == "any-ok" and len(doc["F"]) == 1:
                scopes.clear()
            if bug == "first-ok" and confirmed:
                w["todo"].clear()
        if not w["todo"]:
            w = None
    if w or (scopes and bug != "round-only"):
        doc["Pending"] = {"round": w, "resolutions": sorted(scopes)}
    return save(doc)


class Violation(Exception):
    pass


def restart(image, ref, bug, trace):
    doc = json.loads(image)
    pending = doc.get("Pending", {})
    w = pending.get("round")
    paths = pending.get("resolutions", [])
    decoded = Ref(doc["n"], "".join(doc["S"][p] for p in PATHS),
                  "".join(doc["F"]), (w["id"], "".join(w["todo"])) if w else None,
                  tuple((p, doc["S"][p]) for p in paths))
    checks = {
        "target": decoded.s == ref.s,
        "mask": decoded.f == ref.f,
        "round": (decoded.n, decoded.w) == (ref.n, ref.w),
        "scope": decoded.u == ref.u,
        "canonical": ("Pending" in doc) == bool(w or paths),
        "admission": enabled(doc, bug) == set(actions(ref)),
    }
    for key, ok in checks.items():
        if not ok:
            raise Violation(key, trace)


def explore(bug=""):
    queue = deque([(Ref(), INITIAL, ())])
    visited = {(Ref(), INITIAL)}
    edges = 0
    restart(INITIAL, Ref(), bug, ())
    while queue:
        r, image, trace = queue.popleft()
        if r.n == LIMIT and not r.w:
            continue
        for action in actions(r):
            edges += 1
            pair = reference(r, action), persist(image, action, bug)
            path = trace + (action,)
            restart(pair[1], pair[0], bug, path)
            if pair not in visited:
                visited.add(pair)
                queue.append((*pair, path))
    print(f"positive: {edges} edges, {len(visited)} states")


def witness():
    image, ref = INITIAL, Ref()
    for action in ("plan:A.", "L-", "R-", "plan:_.", "R+", "L+",
                   "plan:B.", "L+", "R-"):
        if action not in enabled(json.loads(image), ""):
            raise AssertionError(action)
        image, ref = persist(image, action, ""), reference(ref, action)
        restart(image, ref, "", (action,))
        print(action, image)
    if "Pending" in json.loads(image):
        raise AssertionError("unfinished witness")


if __name__ == "__main__":
    explore()
    witness()
    for mutation, expected in {
        "round-only": "scope", "block-all": "admission", "any-ok": "scope",
        "first-ok": "round", "disjoint": "scope", "stale": "target",
    }.items():
        try:
            explore(mutation)
        except Violation as error:
            key, trace = error.args
            if key != expected:
                raise
            print(mutation, key, *trace)
        else:
            raise AssertionError(f"undetected mutation: {mutation}")
