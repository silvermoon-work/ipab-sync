---------------------------- MODULE Recovery ----------------------------
EXTENDS Naturals, Sequences
CONSTANTS Values, Limit, Mode
ASSUME /\ "0" \in Values /\ Limit \in Nat /\ Limit > 0
       /\ Mode \in {"Guess","Forget","Blind","Reuse","Rollback","Guarded"}

VARIABLES x, receipt, base, pending, up, writes, cancels,
          actual, outcome, late, mismatch
vars == <<x, receipt, base, pending, up, writes, cancels,
          actual, outcome, late, mismatch>>
n == Len(writes)
Tag(i,k) == <<IF Mode = "Reuse" THEN i % 2 ELSE i, k>>
Done(i) == Tag(i,"ok")
Stop(i) == Tag(i,"stop")
Init ==
    /\ x = "0" /\ receipt = Tag(0,"init") /\ base = x
    /\ pending = FALSE /\ up = TRUE /\ writes = <<>> /\ cancels = {}
    /\ actual = "none" /\ outcome = "none" /\ late = FALSE /\ mismatch = FALSE

\* writes is an immutable network history, not an endpoint journal.
Start(t) ==
    /\ up /\ ~pending /\ n < Limit
    /\ writes' = Append(writes, [old |-> receipt, expect |-> x, target |-> t])
    /\ base' = x /\ pending' = TRUE
    /\ actual' = "none" /\ outcome' = "none" /\ mismatch' = FALSE
    /\ UNCHANGED <<x, receipt, up, cancels, late>>
Edit ==
    /\ x' \in Values \ {x}
    /\ UNCHANGED <<receipt, base, pending, up, writes, cancels,
                   actual, outcome, late, mismatch>>
Power ==
    /\ up' = ~up
    /\ UNCHANGED <<x, receipt, base, pending, writes, cancels,
                   actual, outcome, late, mismatch>>

\* Arbitrary copies can arrive even after a restart or local completion.
Deliver(i) ==
    /\ receipt = writes[i].old
    /\ \/ /\ x = writes[i].expect
          /\ x' = writes[i].target /\ receipt' = Done(i) /\ actual' = "ok"
       \/ /\ i \in cancels
          /\ x' = x /\ receipt' = Stop(i) /\ actual' = "stop"
    /\ late' = (late \/ ~pending \/ i # n \/ actual # "none")
    /\ UNCHANGED <<base, pending, up, writes, cancels, outcome, mismatch>>

Finish(ok) ==
    /\ pending' = FALSE /\ outcome' = IF ok THEN "ok" ELSE "stop"
    /\ base' = IF ok THEN writes[n].target ELSE base
    /\ UNCHANGED <<cancels, mismatch>>
Read ==
    /\ up /\ pending
    /\ UNCHANGED <<x, receipt, up, writes, actual, late>>
    /\ IF Mode = "Guess" THEN Finish(x = writes[n].target)
       ELSE IF receipt = Done(n) THEN Finish(TRUE)
       ELSE IF receipt = Stop(n) THEN Finish(FALSE)
       ELSE /\ receipt = writes[n].old
            /\ (x # base \/ Mode = "Blind")
            /\ IF Mode = "Forget" THEN Finish(FALSE)
               ELSE /\ cancels' = cancels \cup {n}
                    /\ mismatch' = (mismatch \/ x # base)
                    /\ UNCHANGED <<base, pending, outcome>>

Service == \E i \in 1..n : Deliver(i)
Restore ==
    /\ Mode = "Rollback" /\ ~pending /\ n > 0
    /\ x' = writes[n].expect /\ receipt' = writes[n].old
    /\ UNCHANGED <<base, pending, up, writes, cancels,
                   actual, outcome, late, mismatch>>
Next == (\E t \in Values : Start(t)) \/ Edit \/ Power \/ Read \/ Service \/ Restore
NoLate == ~late
NoLateContent == [][(Service /\ (~pending \/ actual # "none")) => x' = x]_vars
Baseline ==
    ~pending /\ n > 0 =>
        base = (IF actual = "ok" THEN writes[n].target ELSE writes[n].expect)
Accurate ==
    /\ Baseline
    /\ (pending => (base = writes[n].expect /\ outcome = "none"))
    /\ (~pending /\ n > 0 => (outcome = actual /\ actual # "none"))
FailureWitness == actual = "stop" => mismatch
Unreliable == Init /\ [][Next]_vars /\ WF_vars(Read)
Fair == Unreliable /\ WF_vars(Service)
Recovers == (<>[]up /\ <>[][~Edit]_vars) => (pending ~> ~pending)
========================================================================
