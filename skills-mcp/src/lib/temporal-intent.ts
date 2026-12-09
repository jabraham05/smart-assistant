// Fix #3 (temporal query construction, 2026-12-08, session amy-main).
// Real finding this exists because of: Tavily only returns publishedDate
// when a search uses topic:"news" - confirmed via direct API test,
// topic:"general" never includes it regardless of query (see web-search.ts's
// RankedPassage comment, Fix #1). A query like "most recent Super Bowl
// winner" needs BOTH recency-biased results and the dates Fix #1 depends
// on, and the model's own topic choice can't be trusted to get this right
// consistently (same "don't trust the model to be disciplined when a
// deterministic constraint can enforce it instead" lesson as respond.py's
// NEEDS_CURRENT_INFO_INTENT etc.).
//
// Explicitly NOT rewriting the query text itself (e.g. appending the
// current year) - flagged by design review as something that can make a
// natural-language query read worse or shift its meaning, not something
// to automate ("Super Bowl 2026" can silently exclude results that don't
// mention the year explicitly). Instead this resolves intent into
// Tavily's own `topic` parameter, which doesn't touch the query at all.
//
// Deliberately intent-aware, not blanket: "Super Bowl in 2025" or
// "Microsoft's 2024 revenue" carry an explicit historical anchor the user
// chose on purpose, and forcing topic:"news" (which biases toward the
// last few days) would work against exactly what was asked for.

const RELATIVE_TEMPORAL_WORDS = /\b(latest|newest|most\s+recent|current)\b/i;

// A bare 4-digit year. Matched separately from month+year below because
// the current year specifically needs to be excluded (see
// hasExplicitDateReference's comment) - a plain regex test can't do that
// exclusion inline.
const YEAR_REFERENCE = /\b(19\d{2}|20\d{2})\b/g;
const MONTH_YEAR_REFERENCE =
  /\b(january|february|march|april|may|june|july|august|september|october|november|december)\s+\d{1,2}(,?\s+\d{4})?\b/i;

export function hasRelativeTemporalIntent(query: string): boolean {
  return RELATIVE_TEMPORAL_WORDS.test(query);
}

// Real, live-verified finding (2026-12-08, session amy-main): the model's
// own self-constructed retry query for "most recent Super Bowl" was
// "most recent super bowl winner 2026" - it tacked on the current year
// itself while trying to resolve "most recent", not as a deliberate
// historical anchor. Treating any year as an automatic override (the
// first version of this function) defeated the fix for exactly the
// query it exists for. A year the user chose on purpose ("Super Bowl in
// 2025", "Microsoft's 2024 revenue") is a different thing from the
// model echoing the current year back into its own query - the
// distinguishing signal available here is simply whether the year
// equals the current one: a *different* year is essentially always a
// deliberate anchor (nobody writes "in 2025" meaning "now"), whereas the
// current year shows up both ways, and defaulting to "news" costs
// nothing in that ambiguous case (today's results are also this year's).
export function hasExplicitDateReference(query: string, now: Date = new Date()): boolean {
  const currentYear = now.getFullYear();
  const years = [...query.matchAll(YEAR_REFERENCE)].map((m) => Number(m[1]));
  if (years.some((y) => y !== currentYear)) return true;
  return MONTH_YEAR_REFERENCE.test(query);
}

/**
 * Resolves a query's temporal intent into Tavily's topic parameter rather
 * than rewriting the query text. An explicit, non-current-year date
 * reference always wins (preserves whatever topic the caller asked for,
 * or the default) - a relative query, or one anchored only to the
 * current year, gets forced to "news" so it both biases toward current
 * results and actually carries a publishedDate (Fix #1).
 */
export function resolveTopic(
  query: string,
  requestedTopic: "general" | "news" | undefined,
  now: Date = new Date(),
): "general" | "news" {
  if (hasExplicitDateReference(query, now)) {
    return requestedTopic ?? "general";
  }
  if (hasRelativeTemporalIntent(query)) {
    return "news";
  }
  return requestedTopic ?? "general";
}
