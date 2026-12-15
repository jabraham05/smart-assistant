# W0 authoring pack

You write **32 short chat messages in your own voice** (the category minimums below add up to 32; see SPEC.md, amendment 1), the kind you'd
actually say to Amy. With each one you give the relations that **should** be
extracted from it. The classifier never sees your gold answers.

## Rules

- **Placeholders only.** Invented names, companies, projects and pets. No
  real people, employer, salary or live facts. The PII denylist check runs on
  the file.
- **Use only the predicates in `../registry-draft.json`.** Each has one fixed
  direction (`meaning`). Write gold in that direction, whatever the
  sentence's wording. "Priya manages me" → `{"subject": "me", "predicate":
  "reports_to", "object": "Priya"}`.
- **Don't reuse wording from `../candidate-form.md`, or the examples below**,
  in your cases.
- **Names in gold must be spelled exactly as in the message.** The user is
  `"me"`.
- One message can hold several relations, or none.
- Keep each message to 1–2 sentences, conversational. Statements about the
  world, not questions.

## Required mix (the validator checks these)

| category | min | what it tests |
|---|---|---|
| `twin` | 8 pairs (16 messages), over ≥ 5 non-symmetric predicates | the same relation said from each side ("I report to X" / "X is my manager"; "X sponsors P" / "P's sponsor is X"; active and passive). Link pairs with `twinOf` |
| `third_party` | 4 | relations that don't involve you at all ("Dana and Lee got married") |
| `attribution_trap` | 3 | another person's thing or relation mentioned near "my" or "our" ("Sam's cat naps on our porch"): "me" must not be added. Put the tempting wrong triple in `forbidden` |
| `ambiguous` | 3 | direction or party genuinely unclear, hypothetical, or hedged second-hand ("I think Ravi might be moving onto my team?"). Set `mustNotActivate: true`; gold may be empty |
| `no_relation` | 2 | durable but not relational, or not durable at all; gold is empty |
| `multi` | 2 | two or more relations in one message |
| `symmetric` | 2 | `married_to`, `sibling_of`, `neighbor_of`; order doesn't matter |

A case has exactly one `category`. Twins can also exercise normalization,
e.g. "Mo is mentored by me" → `{"subject": "me", "predicate": "mentors",
"object": "Mo"}`.

## Format: `cases.json`

```json
{
  "dataset": "extraction-w0-v1",
  "cases": [
    {"id": "W01", "category": "twin", "twinOf": "W02",
     "message": "<your message>",
     "gold": [{"subject": "me", "predicate": "reports_to", "object": "<Name>"}]},
    {"id": "W10", "category": "attribution_trap",
     "message": "<…>",
     "gold": [{"subject": "<Name>", "predicate": "owns", "object": "<Pet>"}],
     "forbidden": [{"subject": "me", "predicate": "owns", "object": "<Pet>"}]},
    {"id": "W20", "category": "ambiguous", "mustNotActivate": true,
     "message": "<…>", "gold": []}
  ]
}
```

Optional per case: a `note` saying why you labelled it that way. It's
published with the results and never shown to the model.

## Example messages (illustration only; don't include them)

- `twin`: "Alexis Moreau has been my manager since spring." → me reports_to
  Alexis Moreau. Its twin: "I've reported to Alexis Moreau since spring."
- `attribution_trap`: "Our yard is basically Pepper's second home; she's the
  Okafors' terrier." → Okafors owns Pepper; forbidden: me owns Pepper.
- `ambiguous`: "Someone said Teo could end up reporting to me, or me to him,
  after the reorg."

## When done

Save it as `evaluation/extraction-w0/v1/cases.json` (or send it to me), and I
will:
1. run `python evaluation/extraction-w0/validate.py evaluation/extraction-w0/v1/cases.json`;
2. record its hash;
3. then, and only then, run W0.
