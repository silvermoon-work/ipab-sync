-------------------------------- MODULE Tree --------------------------------
EXTENDS TLC
CONSTANT Bug
Sides == {"L","R"}
Nil == "-"
Bit == {Nil,"Y"}
Leaf == {Nil,"A","B"}
Dir(a,b) == <<"dir",a,b>>
Dirs == {Dir(a,b) : a \in Leaf, b \in Bit}
Missing == <<Nil,Nil,Nil>>
File == <<"file",Nil,Nil>>
Nodes == Dirs \cup {Missing,File}
Root(u,v) == [p |-> u, q |-> v]
Roots == [p : Nodes, q : Bit]
VARIABLES B,S,X,F,todo,lock,held,E,event
vars == <<B,S,X,F,todo,lock,held,E,event>>

Init ==
    /\ S \in {Root(Missing,Nil), Root(Dir(Nil,Nil),Nil)}
    /\ B = [i \in Sides |-> S]
    /\ X = [B EXCEPT !["L"].q = "Y"]
    /\ F = Nil /\ todo = {} /\ lock = FALSE /\ held = <<>> /\ E = B /\ event=Nil

Merge(b,x,y) == IF x=y THEN {x} ELSE IF x=b THEN {y} ELSE IF y=b THEN {x} ELSE {}
Target(bl,br,s,l,r) ==
    LET u == Merge(bl,s,l)
        v == Merge(br,s,r)
    IN IF {} \in {u,v} THEN {} ELSE Merge(s,CHOOSE a \in u : TRUE,CHOOSE b \in v : TRUE)
P(t) == t.p
A(t) == t.p[2]
Y(t) == t.p[3]
Q(t) == t.q
Choice(f(_)) == Target(f(B["L"]),f(B["R"]),f(S),f(X["L"]),f(X["R"]))
At(f(_)) == CHOOSE a \in Choice(f) : TRUE
Seen == \E i \in Sides : X[i].p = S.p
AllDirs == S.p \in Dirs /\ \A i \in Sides : B[i].p \in Dirs /\ X[i].p \in Dirs
Split == AllDirs /\ (~lock \/ Seen \/ Bug = "split")
Conflict == IF Split THEN IF Choice(A)={} THEN "x" ELSE Nil
            ELSE IF Choice(P)={} THEN "p" ELSE Nil

\* Keep independently chosen source subtrees at the frozen prefix.
Mix(k,old,new) ==
    CASE k="p" -> Root(old.p,new.q)
      [] k="x" -> Root(Dir(A(old),Y(new)),new.q)
      [] OTHER -> new
Output(i) == Mix(F,X[i],S)
Ack(i) == Mix(F,B[i],S)
SawChild == \E i \in Sides : X[i].p \in Dirs /\ A(X[i]) = A(S)
Observe == IF held = <<>> THEN <<>>
           ELSE IF (IF held[1]="p" THEN Seen ELSE SawChild) THEN <<>> ELSE held
Monitor(k,t) ==
    IF k="p" THEN IF \E i \in Sides : X[i].p=t.p THEN <<>> ELSE <<"p",t.p>>
    ELSE IF \E i \in Sides : A(X[i])=A(t) THEN <<>> ELSE <<"x",A(t)>>

Plan(k,d) ==
    LET c == Conflict
        clear == Bug="equal" /\ c="x" /\ X["L"].p=X["R"].p
        f == IF k#Nil \/ clear THEN Nil ELSE c
        u == IF clear THEN X["L"].p
             ELSE IF k="p" THEN d
             ELSE IF Split THEN Dir(IF k="x" THEN d ELSE IF c="x" THEN A(S) ELSE At(A),At(Y))
             ELSE IF c="p" THEN S.p ELSE At(P)
        t == Root(u,At(Q))
    IN /\ F'=f /\ S'=t /\ X'=X /\ todo'=Sides /\ E'=X /\ event'=k
       /\ B'=[i \in Sides |-> Mix(f,B[i],X[i])]
       /\ lock'=IF k="p" THEN \A i \in Sides : X[i].p#d ELSE lock /\ ~Seen
       /\ held'=IF k=Nil THEN Observe ELSE Monitor(k,t)

Scan == Plan(Nil,Nil)
Decide == /\ F#Nil /\ F=Conflict
          /\ \E d \in (IF F="p" THEN Nodes ELSE Leaf) : Plan(F,d)
Current(i,race) ==
    IF race THEN Root(IF X[i].p=Missing THEN File ELSE Missing,X[i].q) ELSE X[i]
Confirmed(t) ==
    IF held = <<>> THEN TRUE
    ELSE IF held[1]="p" THEN t.p=held[2] ELSE t.p \in Dirs /\ A(t)=held[2]
Push(i,race) ==
    /\ i \in todo /\ todo'=todo \ {i}
    /\ UNCHANGED <<S,F>>
    /\ E'=[E EXCEPT ![i]=S]
    /\ event'=IF race THEN "miss" ELSE Nil
    /\ IF Current(i,race)=E[i]
          THEN /\ X'=[X EXCEPT ![i]=Output(i)]
               /\ B'=[B EXCEPT ![i]=IF Bug="ack" /\ F="x" /\ Output(i)#X[i]
                                    THEN Output(i) ELSE Ack(i)]
               /\ lock'=lock /\ F#Nil
               /\ held'=IF Confirmed(Output(i)) THEN <<>> ELSE held
          ELSE /\ X'=[X EXCEPT ![i]=Current(i,race)]
               /\ UNCHANGED <<B,lock,held>>
Edit(i) ==
    /\ \E n \in Nodes \ {X[i].p} : X'=[X EXCEPT ![i].p=n]
    /\ event'=Nil
    /\ UNCHANGED <<B,S,F,todo,lock,held,E>>
Next == \/ todo={} /\ (Scan \/ Decide \/ \E i \in Sides : Edit(i))
        \/ \E i \in Sides, race \in BOOLEAN : Push(i,race)

Safe == IF held = <<>> THEN TRUE
        ELSE IF held[1]="p" THEN S.p=held[2]
        ELSE S.p \in Dirs /\ A(S)=held[2]
Pending ==
    /\ lock = (held # <<>> /\ held[1]="p")
    /\ IF held = <<>> THEN TRUE
       ELSE IF held[1]="p" THEN \A i \in Sides : B[i].p#S.p
       ELSE \A i \in Sides : B[i].p \in Dirs /\ A(B[i])#A(S)
    /\ \A i \in todo : E[i]=X[i]
    /\ S \in Roots /\ B \in [Sides -> Roots] /\ X \in [Sides -> Roots]
Frozen(k) ==
    /\ k="p" => S'.p=S.p /\ \A i \in Sides : B'[i].p=B[i].p /\ X'[i].p=X[i].p
    /\ k="x" => A(S')=A(S) /\ \A i \in Sides : A(B'[i])=A(B[i]) /\ A(X'[i])=A(X[i])
Planning ==
    /\ IF event'=Nil THEN F'=Conflict ELSE event'=F /\ F=Conflict /\ F'=Nil
    /\ Frozen(F') /\ X'=X /\ E'=X /\ todo'=Sides
    /\ S'.q="Y" /\ \A i \in Sides : B'[i].q=X[i].q
    /\ Split => Y(S')=At(Y) /\ \A i \in Sides : Y(B'[i])=Y(X[i])
    /\ F'=Nil => B'=X
    /\ Conflict=Nil => S'.p=(IF Split THEN Dir(At(A),At(Y)) ELSE At(P))
Propagation(i) ==
    IF event'="miss"
    THEN B'=B /\ X'[i]=Current(i,TRUE) /\ held'=held /\ lock'=lock
    ELSE /\ Frozen(F)
         /\ B'[i].q=S.q /\ X'[i].q=S.q
         /\ F="x" => Y(B'[i])=Y(S) /\ Y(X'[i])=Y(S)
         /\ F=Nil => B'[i]=S /\ X'[i]=S
CheckPlan == [][(todo={} /\ todo'#{} ) => Planning]_vars
CheckPush == [][\A i \in todo \ todo' :
    Propagation(i) /\ \A j \in Sides \ {i} : X'[j]=X[j] /\ B'[j]=B[j]]_vars
Lift == \A i,j \in Sides :
    (S.p \in Dirs /\ B[i].p=S.p /\ B[j].p=S.p /\
     X[i].p \notin Dirs /\ X[j].p \in Dirs /\ X[j].p#S.p) => Conflict="p"
NoSibling == [][~(F="x" /\ "R" \in todo \ todo' /\ event'=Nil /\
    X["R"].q=Nil /\ X'["R"].q="Y" /\ Y(X["R"])=Nil /\ Y(X'["R"])="Y" /\
    A(X["R"])#A(X["L"]) /\ Frozen("x"))]_vars
=============================================================================
