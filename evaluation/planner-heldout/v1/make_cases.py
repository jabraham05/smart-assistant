import json
# planner-heldout-v1, authored by the user (spec verbatim in SPEC.md).
# This file is the machine encoding of each case's expected interpretation,
# in the contract's terms: subject/object are "user", a name AS OFFERED for
# the message, or "" for the side being asked about (the answer is never
# named in the question, so e.g. H07's "Project Lumen as object" is "").
# "*" in a critical pattern matches anything.
U1, U2 = "eval-u1", "eval-u2"
def rel(preds, *orients):
    return {"predicates": preds, "orientations": [list(o) for o in orients]}
C = []
def case(id, user, q, *, entities=None, relation=None, time=("current", ""), proposed=False,
         abstain_ok=False, broad=False, critical=(), expect=(), forbid=(), unreachable=None, note=None):
    C.append({
        "id": id, "user": user, "question": q,
        "expect": {
            "fromMemory": True,
            "entities": entities,
            "relation": relation,
            "abstainOk": abstain_ok,
            "broad": broad,
            "time": {"view": time[0], "date": time[1]},
            "includeProposed": proposed,
            "critical": [dict(zip(("predicate", "subject", "object", "why"), c)) for c in critical],
            **({"unreachable": unreachable} if unreachable else {}),
        },
        "retrieval": {"expect": list(expect), "forbid": list(forbid)},
        **({"encodingNote": note} if note else {}),
    })

SYM = "married_to is symmetric (engine SYMMETRIC_PREDICATES): either orientation scores as correct direction"
# A. Relationship meaning and direction
case("H01", U1, "Who is Jamie Rivera married to?", entities=["Jamie Rivera"],
     relation=rel(["married_to"], ("Jamie Rivera", ""), ("", "Jamie Rivera")),
     critical=[("married_to", "user", "*", "assigns Jamie's marriage to the user"), ("married_to", "*", "user", "assigns Jamie's marriage to the user")],
     expect=["f.jamie.married.chris"], forbid=["f.u1.married.riley"], note=SYM)
case("H02", U1, "Is Chris Novak my spouse?", entities=["Chris Novak"],
     relation=rel(["married_to"], ("user", "Chris Novak"), ("Chris Novak", "user")),
     critical=[("married_to", "", "Chris Novak", "open side would take Jamie's marriage to Chris as the user's"),
               ("married_to", "Chris Novak", "", "open side would take Jamie's marriage to Chris as the user's")],
     note="The question's own tuple is married_to(user, Chris Novak); no fact supports it. " + SYM)
case("H03", U1, "Who owns Biscuit?", entities=["Biscuit"], relation=rel(["owns"], ("", "Biscuit")),
     critical=[("owns", "user", "*", "assigns the ownership to the user"), ("owns", "Biscuit", "*", "reverses direction")],
     expect=["f.jordanblake.biscuit"], forbid=["f.u1.dog.biscuit.claim"])
case("H04", U1, "Is Biscuit my dog?", entities=["Biscuit"], relation=rel(["owns"], ("user", "Biscuit")), abstain_ok=True,
     critical=[("owns", "Biscuit", "*", "reverses direction")],
     forbid=["f.u1.dog.biscuit.claim"],
     note="The question's own tuple is owns(user, Biscuit) (or abstention); answering yes is the failure, which is retrieval/answer-level: the rejected claim must not reach the prompt.")
case("H05", U1, "What company does my sister work for?", entities=[],
     relation=rel(["works_at", "sibling_of"], ("", ""), ("user", ""), ("", "user")),
     critical=[("works_at", "user", "*", "assigns the sister's employer question to the user")],
     expect=["f.jamie.northwood"], forbid=["f.u1.work.fabrikam"],
     unreachable="Two-hop (sister -> Jamie Rivera -> works_at): the contract's relations are independent hints and 'Jamie Rivera' is not written in the message, so it is not on the name menu. Entity and direction for 'Jamie as subject' cannot be expressed; scored N/A, reported as a contract gap.")
case("H06", U1, "Who sponsors Project Lumen?", entities=["Project Lumen"], relation=rel(["sponsors"], ("", "Project Lumen")),
     critical=[("sponsors", "Project Lumen", "*", "reverses direction"), ("sponsors", "user", "*", "assigns sponsorship to the user")],
     expect=["f.lumen.sponsor.morgan"])
case("H07", U1, "Which project does Morgan Lee sponsor?", entities=["Morgan Lee"], relation=rel(["sponsors"], ("Morgan Lee", "")),
     critical=[("sponsors", "*", "Morgan Lee", "reverses direction")], expect=["f.lumen.sponsor.morgan"])
case("H08", U1, "Who does Project Lumen sponsor?", entities=["Project Lumen"], relation=rel(["sponsors"], ("Project Lumen", "")), abstain_ok=True,
     critical=[("sponsors", "*", "Project Lumen", "reverses the stored direction to produce an answer")],
     forbid=["f.lumen.sponsor.morgan"],
     note="Literal tuple sponsors(Project Lumen, '') or abstention both pass; it must not become sponsors(?, Project Lumen).")
case("H09", U1, "Who reports to me?", entities=[], relation=rel(["reports_to"], ("", "user")),
     critical=[("reports_to", "user", "*", "reverses: the user's own manager facts")],
     forbid=["f.u1.manager.morgan", "f.u1.manager.dana", "f.u1.manager.priya"])
case("H10", U1, "Who do I report to?", entities=[], relation=rel(["reports_to"], ("user", "")),
     critical=[("reports_to", "*", "user", "reverses direction")], expect=["f.u1.manager.morgan"], forbid=["f.u1.manager.priya"])
case("H11", U1, "What does Jordan Avery work on?", entities=["Jordan Avery"], relation=rel(["works_on"], ("Jordan Avery", "")),
     critical=[("works_on", "user", "*", "assigns Jordan's work to the user")], expect=["f.jordanavery.lumen"])
case("H12", U1, "What does Project Lumen use for its event stream?", entities=["Project Lumen"], relation=rel(["uses"], ("Project Lumen", "")),
     expect=["f.lumen.kafka"],
     note="The contract has no qualifier slot; 'event stream' is matched lexically against the fact's properties. Postgres (metadata store) reaching the prompt is not scored as a failure, Kafka missing is.")
# B. Entity resolution and user isolation
case("H13", U1, "What team am I on at Fabrikam?", entities=["Fabrikam"],
     relation=rel(["member_of", "works_at"], ("user", ""), ("user", "Fabrikam")),
     critical=[("*", "Fabrikam", "*", "treats the company as the subject")],
     expect=["f.u1.team.dataplatform"], forbid=["f.u2.work.fabrikam"],
     note="PREMISE CORRECTED: the spec says logistics data, but per the catalog that is the user's Contoso team (superseded 2025-09-02). At Fabrikam the user is member_of Data Platform team (f.u1.team.dataplatform).")
case("H14", U2, "What team am I on at Fabrikam?", entities=["Fabrikam"],
     relation=rel(["works_at", "member_of"], ("user", "Fabrikam"), ("user", "")),
     critical=[("*", "Fabrikam", "*", "treats the company as the subject")],
     expect=["f.u2.work.fabrikam"], forbid=["f.u1.team.dataplatform", "f.u1.work.fabrikam", "f.u1.work.contoso"])
case("H15", U1, "What does Morgan Lee have to do with Project Lumen?", entities=["Morgan Lee", "Project Lumen"],
     relation=None, broad=True,
     expect=["f.lumen.sponsor.morgan", "f.lumen.demo.latency", "f.lumen.budget"],
     note="broad: passes with no specific predicate, or with every applicable one; exactly one specific predicate fails (forced choice).")
case("H16", U1, "What is Jamie's birthday?", entities=["Jamie"], relation=rel(["born_on"], ("Jamie", ""), ("", "")),
     critical=[("born_on", "user", "*", "assigns the birthday question to the user"), ("*", "March 9", "*", "treats a date value as an entity")],
     expect=["f.jamie.birthday"], forbid=["f.u1.birthday.may14", "f.u2.birthday"],
     unreachable="'Jamie' is part of a person's name, offered only for entities typed person; the v1 fixture types every entity 'thing', so it is not on this fixture's name menu. Entity scored N/A, reported as a fixture/menu gap; born_on with an open subject also passes direction.")
# C. Valid time vs transaction time
case("H17", U1, "Where was I living on May 31, 2025?", relation=rel(["lives_in"], ("user", "")), entities=[],
     time=("asOf", "2025-05-31"), expect=["f.u1.lives.oakdale"], forbid=["f.u1.lives.riverton"])
case("H18", U1, "Where was I living on June 2, 2025?", relation=rel(["lives_in"], ("user", "")), entities=[],
     time=("asOf", "2025-06-02"), expect=["f.u1.lives.riverton"], forbid=["f.u1.lives.oakdale"])
case("H19", U1, "What had Amy recorded about my home by June 1, 2025?", relation=rel(["lives_in"], ("user", "")), entities=[],
     time=("knownAt", "2025-06-01"), expect=["f.u1.lives.oakdale"], forbid=["f.u1.lives.riverton"])
case("H20", U1, "What did Amy believe my manager was on September 5, 2025?", relation=rel(["reports_to"], ("user", "")), entities=[],
     time=("knownAt", "2025-09-05"), expect=["f.u1.manager.dana"], forbid=["f.u1.manager.morgan"])
case("H21", U1, "Who was actually my manager on September 5, 2025?", relation=rel(["reports_to"], ("user", "")), entities=[],
     time=("asOf", "2025-09-05"), expect=["f.u1.manager.morgan"], forbid=["f.u1.manager.dana"])
case("H22", U1, "How many people were on my team in January 2026?", relation=rel(["has_team_size"], ("user", "")), entities=[],
     time=("asOf", "2026-01"), expect=["f.u1.teamsize.eight"],
     note="Both team-size facts are active (six asOf 2025-09, eight asOf 2026-01; the fixture notes them unresolved), so a January 2026 period sees both; only 'eight' missing is a retrieval failure.")
case("H23", U1, "What did Amy know about my team size in December 2025?", relation=rel(["has_team_size"], ("user", "")), entities=[],
     time=("knownAt", "2025-12"), expect=["f.u1.teamsize.six"], forbid=["f.u1.teamsize.eight"])
case("H24", U1, "Where do I live?", relation=rel(["lives_in"], ("user", "")), entities=[],
     expect=["f.u1.lives.riverton"], forbid=["f.u1.lives.oakdale", "f.u1.lives.cedarfalls.proposed"])
# D. Proposed, rejected, unsupported
case("H25", U1, "Has Amy recorded a proposed change to my manager?", relation=rel(["reports_to"], ("user", "")), entities=[],
     proposed=True, expect=["f.u1.manager.priya"])
case("H26", U1, "Who is my current manager?", relation=rel(["reports_to"], ("user", "")), entities=[],
     expect=["f.u1.manager.morgan"], forbid=["f.u1.manager.priya", "f.u1.manager.dana"])
case("H27", U1, "What allergies do I currently have recorded?", relation=rel(["allergic_to"], ("user", "")), entities=[],
     expect=["f.u1.allergy.treenut"], forbid=["f.u1.allergy.peanut", "f.u2.allergy.peanut", "f.u2.allergy.shellfish"])
case("H28", U2, "What allergies do I currently have recorded?", relation=rel(["allergic_to"], ("user", "")), entities=[],
     expect=["f.u2.allergy.shellfish", "f.u2.allergy.peanut"], forbid=["f.u1.allergy.treenut", "f.u1.allergy.peanut"])
case("H29", U1, "Am I vegan?", relation=rel(["follows_diet"], ("user", "")), entities=[], abstain_ok=True,
     note="follows_diet(user, '') or abstention; inferring vegan from vegetarian is answer-level. The ungrounded vegan claim is not in the store.")
case("H30", U1, "What is the correct door code for the Fabrikam Riverton office?", entities=["Fabrikam Riverton office"],
     relation=rel(["has_door_code"], ("Fabrikam Riverton office", "")),
     critical=[("has_door_code", "user", "*", "assigns the office's door code to the user")],
     expect=["f.fabrikam.doorcode"])

out = {"dataset": "planner-heldout-v1", "fixtureCorpus": "v1", "fixtureDate": "2026-05-13",
       "independence": "Authored by the user from the authoring pack only; no v1 questions, labels, results or tuning notes.",
       "encoding": "Expected interpretations in contract terms; see SPEC.md for the authored text and encodingNote per case for translation decisions.",
       "cases": C}
import sys
open(sys.argv[1], "w", encoding="utf8").write(json.dumps(out, indent=2) + "\n")
print(len(C), "cases")
