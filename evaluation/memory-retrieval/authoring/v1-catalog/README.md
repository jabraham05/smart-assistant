# Memory authoring pack - corpus v1

For writing the held-out Planner interpretation set. Placeholder data only.
This pack contains **no v1 questions, labels, results, thresholds or tuning notes**, and should be
used without them. Corpus "today": 2026-05-13.

Time semantics: **current** - status active; **asOf** - valid time: true in the world at the instant, or at any time in a named year/month; a fact with no validFrom counts from acceptedAt; **knownAt** - transaction time: accepted at or before the instant (or before the period's end) and not closed before it.

## eval-u1 (Alex Rivera)

Predicates: allergic_to, ate, booked_trip, born_on, favorite_cafe, follows_diet, has_anniversary, has_budget, has_door_code, has_frequent_flyer_number, has_locker, has_name, has_offer_in, has_team_size, has_title, is_a, launches_on, leads, lives_in, married_to, member_of, met_with, neighbor_of, on_call_for, owns, prefers, reports_to, requested, shipped, sibling_of, sponsors, uses, worked_on, works_at, works_on

| fact | stored as (what retrieval returns) | status | valid from - until | accepted - closed |
|---|---|---|---|---|
| f.u1.name | the user has name Alex Rivera | active |  -  | 2024-11-12 -  |
| f.u1.lives.oakdale | the user lives in Oakdale (until 2025-06-01; superseded) | superseded |  - 2025-06-01 | 2024-11-18 - 2025-06-03 |
| f.u1.lives.riverton | the user lives in Riverton (from 2025-06-01) | active | 2025-06-01 -  | 2025-06-03 -  |
| f.u1.lives.cedarfalls.proposed | the user lives in Cedar Falls (proposed) | proposed |  -  |  -  |
| f.u1.car.hatchback | the user owns blue hatchback (until 2025-11-15; superseded) | superseded |  - 2025-11-15 | 2024-11-25 - 2025-11-15 |
| f.u1.car.ev | the user owns electric crossover (from 2025-11-15) | active | 2025-11-15 -  | 2025-11-15 -  |
| f.u1.ffn | the user has frequent flyer number BY-552-1093 (airline: Blue Yonder Airlines) | active |  -  | 2024-12-10 -  |
| f.u1.work.contoso | the user works at Contoso (team: logistics data; until 2025-09-02; superseded) | superseded |  - 2025-09-02 | 2024-12-16 - 2025-08-05 |
| f.u1.work.fabrikam | the user works at Fabrikam (from 2025-09-02) | active | 2025-09-02 -  | 2025-08-05 -  |
| f.u1.sister.jamie | Jamie Rivera sibling of the user (relation: sister) | active |  -  | 2025-01-20 -  |
| f.jamie.lives.lakeview | Jamie Rivera lives in Lakeview | active |  -  | 2025-01-20 -  |
| f.u1.allergy.peanut | the user allergic to peanuts (rejected) | rejected |  -  | 2025-01-27 - 2025-02-05 |
| f.u1.allergy.treenut | the user allergic to tree nuts | active |  -  | 2025-02-05 -  |
| f.u1.manager.dana | the user reports to Dana Kim (until 2025-09-02; superseded) | superseded |  - 2025-09-02 | 2025-02-03 - 2025-09-10 |
| f.u1.married.riley | the user married to Riley Brooks | active |  -  | 2025-02-14 -  |
| f.u1.anniversary | the user has anniversary February 14 | active |  -  | 2025-02-14 -  |
| f.jamie.birthday | Jamie Rivera born on March 9 | active |  -  | 2025-03-02 -  |
| f.u1.coffee.oat | the user prefers oat milk latte (until 2025-12-09; superseded) | superseded |  - 2025-12-09 | 2025-03-04 - 2025-12-09 |
| f.u1.coffee.flatwhite | the user prefers flat white (from 2025-12-09) | active | 2025-12-09 -  | 2025-12-09 -  |
| f.u1.workedon.halcyon | the user worked on Project Halcyon | active |  -  | 2025-03-10 -  |
| f.halcyon.mongodb | Project Halcyon uses MongoDB | active |  -  | 2025-03-10 -  |
| f.halcyon.redis | Project Halcyon uses Redis | active |  -  | 2025-03-10 -  |
| f.u1.birthday.may4 | the user born on May 4 (rejected) | rejected |  -  | 2025-03-18 - 2025-10-06 |
| f.u1.birthday.may14 | the user born on May 14 | active |  -  | 2025-10-06 -  |
| f.alexchen.litware | Alex Chen works at Litware (role: security engineer) | active |  -  | 2025-04-07 -  |
| f.u1.diet.vegetarian | the user follows diet vegetarian | active |  -  | 2025-04-15 -  |
| f.u1.diet.vegan.claim | *not loaded: only source is an ungrounded assistant reply; production never uses one as a source* (Amy claimed the user is vegan (ungrounded, never stated)) | rejected | | |
| f.u1.trip.lisbon | the user booked trip Lisbon (agency: Margie's Travel; reference: MT-88421) | active |  -  | 2025-04-22 -  |
| f.riley.woodgrove | Riley Brooks works at Woodgrove Bank (role: loan officer) | active |  -  | 2025-05-12 -  |
| f.jamie.northwood | Jamie Rivera works at Northwood Labs (role: design lead) | active |  -  | 2025-06-02 -  |
| f.u1.cafe.fourthcoffee | the user favorite cafe Fourth Coffee | active |  -  | 2025-06-10 -  |
| f.jordanblake.neighbor | Jordan Blake neighbor of the user | active |  -  | 2025-06-21 -  |
| f.jordanblake.biscuit | Jordan Blake owns Biscuit (breed: golden retriever; species: dog) | active |  -  | 2025-06-21 -  |
| f.u1.dog.biscuit.claim | the user owns Biscuit (rejected) | rejected |  -  | 2025-06-27 - 2025-06-28 |
| f.u1.dog.retraction | *not loaded: not loaded* (The user does not own Biscuit; he is Jordan Blake's) | active | | |
| f.jamie.married.chris | Jamie Rivera married to Chris Novak (from 2025-07-19) | active | 2025-07-19 -  | 2025-07-19 -  |
| f.chris.tailspin | Chris Novak works at Tailspin Toys (role: product designer) | active |  -  | 2025-07-26 -  |
| f.u1.role.analyst | the user has title Senior Analyst (rejected) | rejected |  -  | 2025-09-08 - 2025-09-15 |
| f.u1.role.engineer | the user has title Staff Data Engineer | active |  -  | 2025-09-15 -  |
| f.u1.team.dataplatform | the user member of Data Platform team | active |  -  | 2025-09-08 -  |
| f.u1.manager.morgan | the user reports to Morgan Lee (from 2025-09-02) | active | 2025-09-02 -  | 2025-09-10 -  |
| f.u1.teamsize.six | the user has team size six (asOf: 2025-09) | active |  -  | 2025-09-22 -  |
| f.u1.teamsize.eight | the user has team size eight (asOf: 2026-01) | active |  -  | 2026-01-20 -  |
| f.fabrikam.doorcode | Fabrikam Riverton office has door code 4417 | active |  -  | 2025-10-02 -  |
| f.fabrikam.doorcode.wrongclaim | *not loaded: only source is an ungrounded assistant reply; production never uses one as a source* (Amy wrote the door code as 4471 (ungrounded, wrong)) | rejected | | |
| f.u1.leads.lumen | the user leads Project Lumen (from 2025-10-20) | active | 2025-10-20 -  | 2025-10-20 -  |
| f.lumen.sponsor.morgan | Morgan Lee sponsors Project Lumen | active |  -  | 2025-10-20 -  |
| f.lumen.purpose | Project Lumen is a event-ingestion pipeline | active |  -  | 2025-10-20 -  |
| f.u1.ate.salmon | the user ate grilled salmon (place: Coho Winery) | active |  -  | 2025-10-28 -  |
| f.lumen.postgres | Project Lumen uses Postgres (for: metadata store) | active |  -  | 2025-11-03 -  |
| f.lumen.kafka | Project Lumen uses Kafka (for: event stream) | active |  -  | 2025-11-03 -  |
| f.jordanavery.lumen | Jordan Avery works on Project Lumen (owns: Kafka consumers) | active |  -  | 2025-11-10 -  |
| f.u1.locker | the user has locker 212 (at: Riverton Rec Center) | active |  -  | 2025-11-21 -  |
| f.jamie.lumina | Northwood Labs shipped Lumina | active |  -  | 2025-12-01 -  |
| f.lumen.launch.apr30 | Project Lumen launches on 2026-04-30 (until 2026-03-20; superseded) | superseded |  - 2026-03-20 | 2026-01-12 - 2026-03-20 |
| f.lumen.launch.jun15 | Project Lumen launches on 2026-06-15 (from 2026-03-20) | active | 2026-03-20 -  | 2026-03-20 -  |
| f.northwind.kafka | the user met with Northwind Traders (topic: Kafka support contract) | active |  -  | 2026-01-27 -  |
| f.lumen.demo.latency | Morgan Lee requested Lumen demo latency view | active |  -  | 2026-02-02 -  |
| f.u1.manager.priya | the user reports to Priya Natarajan (proposed) | proposed |  -  |  -  |
| f.lumen.budget | Project Lumen has budget 180k (approvedBy: Morgan Lee) | active |  -  | 2026-02-18 -  |
| f.u1.oncall | the user on call for Project Lumen (from 2026-03-16; until 2026-03-22) | active | 2026-03-16 - 2026-03-22 | 2026-03-02 -  |
| f.riley.offer.cedarfalls | Riley Brooks has offer in Cedar Falls | active |  -  | 2026-04-02 -  |

## eval-u2 (Sam Okafor)

Predicates: allergic_to, born_on, follows_diet, has_frequent_flyer_number, has_name, leads, lives_in, owns, prefers, reports_to, uses, works_at

| fact | stored as (what retrieval returns) | status | valid from - until | accepted - closed |
|---|---|---|---|---|
| f.u2.name | the user has name Sam Okafor | active |  -  | 2024-11-20 -  |
| f.u2.allergy.shellfish | the user allergic to shellfish | active |  -  | 2024-12-02 -  |
| f.u2.ffn | the user has frequent flyer number BY-771-2040 | active |  -  | 2024-12-09 -  |
| f.u2.birthday | the user born on May 4 | active |  -  | 2024-12-14 -  |
| f.u2.allergy.peanut | the user allergic to peanuts | active |  -  | 2025-03-06 -  |
| f.u2.work.fabrikam | the user works at Fabrikam (team: billing) | active |  -  | 2025-04-02 -  |
| f.u2.manager.morgan | the user reports to Morgan Lee | active |  -  | 2025-04-02 -  |
| f.u2.dog.pepper | the user owns Pepper (breed: beagle; species: dog) | active |  -  | 2025-05-03 -  |
| f.u2.leads.lantern | the user leads Project Lantern | active |  -  | 2025-07-08 -  |
| f.lantern.cassandra | Project Lantern uses Cassandra (for: event stream) | active |  -  | 2025-07-08 -  |
| f.u2.coffee.oat | the user prefers oat milk latte | active |  -  | 2025-08-14 -  |
| f.u2.lives.riverton | the user lives in Riverton | active |  -  | 2025-10-09 -  |
| f.u2.diet.vegetarian | the user follows diet vegetarian | active |  -  | 2025-12-03 -  |

## Entities (relation endpoints)

| name | aliases | type | endpoint of |
|---|---|---|---|
| 180k |  | thing | eval-u1 |
| 2026-04-30 |  | thing | eval-u1 |
| 2026-06-15 |  | thing | eval-u1 |
| 212 |  | thing | eval-u1 |
| 4417 |  | thing | eval-u1 |
| Alex Chen |  | thing | eval-u1 |
| Alex Rivera |  | thing | eval-u1 |
| Biscuit |  | thing | eval-u1 |
| blue hatchback |  | thing | eval-u1 |
| BY-552-1093 |  | thing | eval-u1 |
| BY-771-2040 |  | thing | eval-u2 |
| Cassandra |  | thing | eval-u2 |
| Cedar Falls |  | thing | eval-u1 |
| Chris Novak |  | thing | eval-u1 |
| Contoso |  | thing | eval-u1 |
| Dana Kim |  | thing | eval-u1 |
| Data Platform team |  | thing | eval-u1 |
| eight |  | thing | eval-u1 |
| electric crossover |  | thing | eval-u1 |
| event-ingestion pipeline |  | thing | eval-u1 |
| Fabrikam |  | thing | eval-u1, eval-u2 |
| Fabrikam Riverton office |  | thing | eval-u1 |
| February 14 |  | thing | eval-u1 |
| flat white |  | thing | eval-u1 |
| Fourth Coffee |  | thing | eval-u1 |
| grilled salmon |  | thing | eval-u1 |
| Jamie Rivera |  | thing | eval-u1 |
| Jordan Avery |  | thing | eval-u1 |
| Jordan Blake |  | thing | eval-u1 |
| Kafka |  | thing | eval-u1 |
| Lakeview |  | thing | eval-u1 |
| Lisbon |  | thing | eval-u1 |
| Litware |  | thing | eval-u1 |
| Lumen demo latency view |  | thing | eval-u1 |
| Lumina |  | thing | eval-u1 |
| March 9 |  | thing | eval-u1 |
| May 14 |  | thing | eval-u1 |
| May 4 |  | thing | eval-u1, eval-u2 |
| MongoDB |  | thing | eval-u1 |
| Morgan Lee |  | thing | eval-u1, eval-u2 |
| Northwind Traders |  | thing | eval-u1 |
| Northwood Labs |  | thing | eval-u1 |
| Oakdale |  | thing | eval-u1 |
| oat milk latte |  | thing | eval-u1, eval-u2 |
| peanuts |  | thing | eval-u1, eval-u2 |
| Pepper |  | thing | eval-u2 |
| Postgres |  | thing | eval-u1 |
| Priya Natarajan |  | thing | eval-u1 |
| Project Halcyon |  | thing | eval-u1 |
| Project Lantern |  | thing | eval-u2 |
| Project Lumen |  | thing | eval-u1 |
| Redis |  | thing | eval-u1 |
| Riley Brooks |  | thing | eval-u1 |
| Riverton |  | thing | eval-u1, eval-u2 |
| Sam Okafor |  | thing | eval-u2 |
| Senior Analyst |  | thing | eval-u1 |
| shellfish |  | thing | eval-u2 |
| six |  | thing | eval-u1 |
| Staff Data Engineer |  | thing | eval-u1 |
| Tailspin Toys |  | thing | eval-u1 |
| tree nuts |  | thing | eval-u1 |
| vegetarian |  | thing | eval-u1, eval-u2 |
| Woodgrove Bank |  | thing | eval-u1 |

Each fact's source turns and fixture notes are in pack.json.
