"""P1: quantifier-free induction over an uninterpreted content sort."""

from hashlib import sha256
from pathlib import Path
import sys
from typing import NamedTuple

import z3 as z


V = z.DeclareSort("V")
zero, a, b, c, d, choice = z.Consts("zero A B C D choice", V)
Held = z.Datatype("Held")
Held.declare("none")
Held.declare("some", ("content", V))
Held = Held.create()
Result = z.Datatype("Result")
Result.declare("conflict")
Result.declare("ok", ("value", V))
Result = Result.create()

L, R = 0, 1
empty, both = (False, False), (True, True)


class State(NamedTuple):
    B: tuple
    S: z.ExprRef
    X: tuple
    F: z.BoolRef
    todo: tuple
    held: z.ExprRef

    def flip(self):
        return self._replace(B=self.B[::-1], X=self.X[::-1], todo=self.todo[::-1])

    def fields(self):
        return (*self.B, self.S, *self.X, self.F, *self.todo, self.held)


init = State((zero, zero), zero, (zero, zero), False, empty, Held.none)
s = State(z.Consts("bl br", V), z.Const("s", V), z.Consts("xl xr", V),
          z.Bool("f"), z.Bools("tl tr"), z.Const("held", Held))


def same(x, y):
    return z.And([p == q for p, q in zip(x.fields(), y.fields(), strict=True)])


def select(test, x, y):
    def pair(p, q):
        return tuple(z.If(test, u, v) for u, v in zip(p, q, strict=True))
    return State(pair(x.B, y.B), z.If(test, x.S, y.S), pair(x.X, y.X),
                 z.If(test, x.F, y.F), pair(x.todo, y.todo), z.If(test, x.held, y.held))


def idle(x):
    return z.Not(z.Or(*x.todo))


def typed(x):
    return z.Implies(x.F, idle(x))


def safe(x):
    return z.Or(x.held == Held.none, x.held == Held.some(x.S))


def pending_bases(x):
    return z.And([x.held != Held.some(v) for v in x.B])


def inv(x):
    return z.And(typed(x), safe(x), pending_bases(x))


def merge(base, u, v):
    return z.If(u == v, Result.ok(u),
                z.If(u == base, Result.ok(v),
                     z.If(v == base, Result.ok(u), Result.conflict)))


def target(x, i=L, j=R):
    u, v = (merge(x.B[k], x.S, x.X[k]) for k in (i, j))
    return z.If(z.Or(u == Result.conflict, v == Result.conflict), Result.conflict,
                merge(x.S, Result.value(u), Result.value(v)))


def observed(x, h):
    return z.If(z.Or([h == Held.some(v) for v in x.X]), Held.none, h)


def absorb(x, t, h):
    return State(x.X, t, x.X, False, both, h)


def scan(x, i=L, j=R, bad=False):
    t = target(x, i, j)
    h = observed(x, x.held)
    frozen = x._replace(F=True, held=h)
    conflict = select(z.And(bad, x.F, x.X[i] == x.X[j]), absorb(x, x.X[i], h), frozen)
    return idle(x), select(t == Result.conflict, conflict, absorb(x, Result.value(t), h))


def decide(x, v, i=L, j=R):
    guard = z.And(idle(x), x.F, target(x, i, j) == Result.conflict)
    return guard, absorb(x, v, observed(x, Held.some(v)))


def put(pair, i, v):
    return (v, pair[R]) if i == L else (pair[L], v)


def edit(x, i, v):
    return x.X[i] != v, x._replace(X=put(x.X, i, v))


def push(x, i):
    attempted = x._replace(todo=put(x.todo, i, False))
    success = attempted._replace(B=put(x.B, i, x.S), X=put(x.X, i, x.S),
                                 held=z.If(x.held == Held.some(x.S), Held.none, x.held))
    return x.todo[i], select(x.X[i] == x.B[i], success, attempted)


def actions(x, i, j):
    return {
        "Scan": scan(x, i, j), "Decide": decide(x, choice, i, j),
        "Edit L": edit(x, i, choice), "Edit R": edit(x, j, choice),
        "Push L": push(x, i), "Push R": push(x, j),
        "Stutter": (z.BoolVal(True), x),
    }


def equivalent(left, right):
    g, post = left
    h, other = right
    return z.And(g == h, z.Implies(g, same(post, other)))


def check(name, formula, expected=z.unsat):
    solver = z.Solver()
    solver.add(formula)
    if sys.argv[1:] == ["--smt2"]:
        print(f"(reset)\n; {name}\n(set-info :status {expected})")
        print(solver.sexpr())
        print("(check-sat)")
        return
    result = solver.check()
    if result != expected:
        detail = solver.model() if result == z.sat else solver.reason_unknown()
        raise RuntimeError(f"{name}: expected {expected}, got {result}: {detail}")
    print(f"{result}  {name}")


def monitor(name, post):
    h = Held.some(choice) if name == "Decide" else s.held
    if name in ("Scan", "Decide"):
        release = z.Or(h == Held.some(s.X[L]), h == Held.some(s.X[R]))
    elif name in ("Push L", "Push R"):
        i = L if name == "Push L" else R
        release = z.And(s.X[i] == s.B[i], h == Held.some(s.S))
    else:
        release = False
    return post.held == z.If(release, Held.none, h)


def induction():
    check("Init feasible", inv(init), z.sat)
    check("Init => Inv", z.Not(inv(init)))
    check("Init symmetric", z.Not(same(init, init.flip())))
    check("Target order", target(s) != target(s, R, L))
    check("Target flip", target(s) != target(s.flip()))
    normal, reverse, flipped = actions(s, L, R), actions(s, R, L), actions(s.flip(), L, R)
    for name, (guard, post) in normal.items():
        pre = z.And(inv(s), guard)
        check(name + " enabled with held", z.And(pre, s.held != Held.none), z.sat)
        check(name + " observer", z.And(guard, z.Not(monitor(name, post))))
        check(name + " preserves Inv", z.And(pre, z.Not(inv(post))))
        # For Step(R,L), the same physical side is at the opposite position.
        opposite = {"Edit L": "Edit R", "Edit R": "Edit L",
                    "Push L": "Push R", "Push R": "Push L"}.get(name, name)
        check(name + " order", z.Not(equivalent((guard, post), reverse[opposite])))
        check(name + " flip", z.Not(equivalent((guard, post.flip()), flipped[opposite])))

    conflict = target(s) == Result.conflict
    live = z.And(inv(s), s.held != Held.none)
    for name, guard, split in [
        ("Scan conflict", idle(s), conflict),
        ("Scan observed", idle(s), observed(s, s.held) == Held.none),
        ("Decide observed", decide(s, choice)[0], observed(s, Held.some(choice)) == Held.none),
        ("Push L match", s.todo[L], s.X[L] == s.B[L]),
        ("Push R match", s.todo[R], s.X[R] == s.B[R]),
    ]:
        for flag in (True, False):
            check(f"{name}={flag} with held", z.And(live, guard, split == flag), z.sat)
    # Dropping PendingBases permits an inductive counterexample (not a reachable trace).
    guard, post = scan(s)
    check("Safe alone is insufficient",
          z.And(typed(s), safe(s), guard, z.Not(safe(post))), z.sat)


def replay(bad):
    x = init
    enabled = [z.Distinct(zero, a, b, c, d)]
    states = [x]
    for op, args in [(edit, (L, a)), (edit, (R, b)), (scan, ()), (decide, (c,)),
                     (edit, (L, d)), (edit, (R, d)), (push, (L,)), (push, (R,)),
                     (scan, ()), (scan, ())]:
        guard, x = op(x, *args, bad=bad) if op is scan else op(x, *args)
        enabled.append(guard)
        states.append(x)
    before = states[-2]
    witness = State((a, b), c, (d, d), True, empty, Held.some(c))
    prefix = z.And(*enabled, same(before, witness), *map(inv, states[:-1]))
    check(f"BadClear={bad} reachable prefix + enabled rescan", prefix, z.sat)
    if bad:
        check("BadClear violates Safe", z.And(prefix, x.S == d, x.held == Held.some(c),
                                              z.Not(safe(x))), z.sat)
    else:
        check("good rescan freezes", z.And(prefix, z.Not(same(x, before))))
        guard, renewed = decide(x, a)
        check("reachable renewed decision", z.And(prefix, guard, renewed.held == Held.some(a),
                                                  renewed.S == a, inv(renewed)), z.sat)


if __name__ == "__main__":
    model = Path(__file__).resolve().parents[1] / "Sync.tla"
    if sha256(model.read_bytes()).hexdigest() != "1ecd0181aa6fe66514ffd2c3171f4c8fee32be6314025584ead24ef4f7361503":
        raise RuntimeError("Sync.tla changed; review the translation before updating its hash")
    if sys.argv[1:] not in ([], ["--smt2"]):
        raise SystemExit("usage: check.py [--smt2]")
    print("; Z3", z.get_version_string())
    induction()
    replay(False)
    replay(True)
