------------------------------- MODULE Sync -------------------------------
CONSTANTS Values, BadClear
Sides == {"L", "R"}
None == "none"
Conflict == "conflict"
ASSUME /\ "0" \in Values /\ Values \cap {None, Conflict} = {}
       /\ BadClear \in BOOLEAN

VARIABLES B, S, X, F, todo, held
vars == <<B, S, X, F, todo, held>>
Init == /\ B = [i \in Sides |-> "0"] /\ S = "0" /\ X = B
        /\ F = FALSE /\ todo = {} /\ held = None

Merge(b,x,y) == IF x = y THEN x
                ELSE IF x = b THEN y ELSE IF y = b THEN x ELSE Conflict
Local(i) == Merge(B[i], S, X[i])
Target(i,j) == LET u == Local(i)
                   v == Local(j)
               IN IF Conflict \in {u,v} THEN Conflict ELSE Merge(S,u,v)

\* held is a passive monitor. Only an actual snapshot read counts as observation.
Observed(d) == IF d \in {X[i] : i \in Sides} THEN None ELSE d
Absorb(t) == /\ B' = X /\ S' = t /\ F' = FALSE /\ todo' = Sides /\ X' = X
Scan(i,j) ==
    /\ todo = {}
    /\ held' = Observed(held)
    /\ IF Target(i,j) = Conflict
          THEN IF BadClear /\ F /\ X[i] = X[j]
                  THEN Absorb(X[i])
                  ELSE F' = TRUE /\ UNCHANGED <<B,S,X,todo>>
          ELSE Absorb(Target(i,j))

Decide(i,j,d) ==
    /\ todo = {} /\ F /\ Target(i,j) = Conflict
    /\ Absorb(d) /\ held' = Observed(d)

Edit(i,d) == /\ X[i] # d /\ X' = [X EXCEPT ![i] = d]
             /\ UNCHANGED <<B,S,F,todo,held>>
Push(i) ==
    /\ i \in todo /\ todo' = todo \ {i}
    /\ UNCHANGED <<S,F>>
    /\ IF X[i] = B[i]
          THEN /\ X' = [X EXCEPT ![i] = S] /\ B' = [B EXCEPT ![i] = S]
               /\ held' = IF held = S THEN None ELSE held
          ELSE UNCHANGED <<B,X,held>>

Resolve(i,j) == \E d \in Values : Decide(i,j,d)
Step(i,j) == \/ Scan(i,j) \/ Resolve(i,j)
             \/ Push(i) \/ Push(j)
             \/ \E d \in Values : Edit(i,d) \/ Edit(j,d)
Next == Step("L","R")
Safe == held = None \/ S = held
PendingBases == held # None => (\A i \in Sides : B[i] # held)
Typed == /\ B \in [Sides -> Values] /\ X \in [Sides -> Values]
         /\ S \in Values /\ F \in BOOLEAN /\ todo \subseteq Sides
         /\ held \in Values \cup {None} /\ (F => todo = {})
Mirror == [][Step("R","L")]_vars
Freeze == [][(Scan("L","R") /\ Target("L","R") = Conflict)
              => (F' /\ UNCHANGED <<B,S,X,todo>>)]_vars
Editing == \E i \in Sides, d \in Values : Edit(i,d)
Stable == ~F /\ \A i \in Sides : B[i] = S /\ X[i] = S
Waiting == F /\ todo = {} /\ Target("L","R") = Conflict
Automatic == Scan("L","R") \/ Editing \/ (\E i \in Sides : Push(i))
Coordinator == WF_vars(Scan("L","R")) /\ \A i \in Sides : WF_vars(Push(i))
Fair == Init /\ [][Next]_vars /\ Coordinator /\ WF_vars(Resolve("L","R"))
Unattended == Init /\ [][Automatic]_vars /\ Coordinator
Converges == (<>[][~Editing]_vars) => (<>[]Stable)
Settles == (<>[][~Editing]_vars) => ((<>[]Stable) \/ (<>[]Waiting))
AutoProgress == [][(Scan("L","R") /\ Target("L","R") # Conflict)
                   => (S' = Target("L","R") /\ B' = X /\ ~F' /\ todo' = Sides)]_vars
OneSided == \A i,j \in Sides :
    (i # j /\ todo = {} /\ B[i] = S /\ B[j] = S /\ X[j] = S)
    => (Target(i,j) = X[i] /\ ENABLED <<Scan(i,j)>>_vars)
NoWitness == ~(F /\ held = "C" /\ X["L"] = "D" /\ X["R"] = "D")

\* A subrelation of Next for a reproducible, named counterexample.
Witness ==
    \/ S = "0" /\
       \/ ~F /\
          \/ X["L"] = "0" /\ Edit("L","A")
          \/ X["L"] = "A" /\ X["R"] = "0" /\ Edit("R","B")
          \/ X["L"] = "A" /\ X["R"] = "B" /\ Scan("L","R")
       \/ Decide("L","R","C")
    \/ S = "C" /\
       \/ X["L"] = "A" /\ Edit("L","D")
       \/ X["L"] = "D" /\ X["R"] = "B" /\ Edit("R","D")
       \/ X["L"] = "D" /\ X["R"] = "D" /\
          \/ Push("L")
          \/ "L" \notin todo /\ Push("R")
          \/ Scan("L","R")
=============================================================================
