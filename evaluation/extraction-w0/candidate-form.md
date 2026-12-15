# W0 candidate extraction form (frozen before any case is authored)

This is the change under test. It is applied **only inside the offline
harness**, never in production code.
- It extends the classifier's existing `memorableItems` output with an
  optional structured `relation`.
- It adds no second LLM call, and leaves model, sampling and the rest of the
  prompt unchanged.

**Freeze.** This file and `registry-draft.json` are committed before you
author any case. Their SHA-256 is recorded in the W0 report. Any change after
your set has been seen needs a new set (W0 v2).

## Schema change (per memorable item)

```json
{"type": "fact", "content": "…",
 "relation": null | {"subject": "me | <name as written>", "predicate": "<registry predicate>",
                     "object": "me | <name as written>", "directionClear": true | false}}
```

`predicate` is a JSON-schema enum of the registry predicates, so decoding is
constrained to them, the same mechanism as #131's constrained decoding.
`subject` and `object` are free strings. The harness is
`agent-service/scripts/extraction_w0.py`, frozen with this file.

## Instruction text appended to the memorableItems paragraph (verbatim)

```text
For a 'fact' item that states a relationship between two parties, also give relation:
{subject, predicate, object, directionClear}; otherwise relation is null. predicate must be one of
the listed predicates, each with one fixed direction:
{PREDICATE_LIST}
subject and object are "me" for the user, otherwise the name exactly as written in the message.
Always write the relation in the predicate's own direction, whatever the sentence's wording - a
sentence that names the relationship from the other side must be turned around to fit the
predicate. For symmetric predicates the order does not matter. Use "me" only when the message
says the user is a party to the relationship: something belonging to another person stays theirs
even if the user mentions it. directionClear is true only when the message states unambiguously
who is the subject and who is the object; if you are unsure, or the message is ambiguous,
hypothetical, reported second-hand as uncertain, or a question, set it false. If no listed
predicate fits, relation is null.
```

`{PREDICATE_LIST}` is filled from `registry-draft.json`, one line per entry:
`- <predicate>: <meaning>` (+ ` (symmetric)`).

## Activation rule (deterministic, server-side; the model never decides alone)

A structured item **would be saved as active** only if **all** of these hold:
1. `relation` is not null and `predicate` is in the registry;
2. `directionClear` is true;
3. each endpoint is `"me"` or a name that appears verbatim in the message;
4. subject ≠ object.

Everything else with a relation **would be saved as `proposed`**, which is
WP3's existing confirmation path. Nothing is activated automatically when
direction is uncertain. W0 writes nothing: "would be saved" is computed
offline.
