# Parents, topics and deep confirmation audit

The reported `острая задержка мочи диагностика` failure occurs after merging
topics and parents candidates. It is not caused by the three-page chapter selector.

## Observed sequence

The supplied diagnostic trace shows:

1. The original phrase and its dictionary aliases remain intact. Phase 1 returns
   no headings. Topics proposes two chapters, including Ehrlichiosis.
2. Parents retrieves 147 routes, selects 48 for verification and initially confirms
   one different chapter. The merged foreground list contains three candidates.
3. Deep confirmation gives Ehrlichiosis a positive boost of 1.33 for only one of
   two concepts. Its evidence page is 169; its chapter starts at 171.
4. That partial match wins the numerical rerank. The engine then loads the selected
   nine-page chapter as a whole. The adjacent-page selector did not choose it.

The trace omits the matched-concept name and source text. The one-concept boost,
query weights and code are consistent with a diagnosis-only match; synthetic
execution of the actual confirmer reproduces that failure. The pre-chapter page
and the topics provenance are explicit in the trace. No full private-vault replay
or clinical relevance judgment of the alternative chapter is claimed.

## Interaction of the changes

| Change / component | Effect on parents and downstream selection | Repair / retained behavior |
| --- | --- | --- |
| Compound-concept preservation | Keeps recognized dictionary phrases; unknown adjective+noun phrases no longer degrade to a noun | Retained; topics phrase matching now also requires adjacency |
| Shared PDF block parsing and reference filtering | Changes the text available to indexing and verification | Retained; references cannot confirm a parent or deep hit, even with badge settings |
| Section-specific extraction | Stops neighboring sections from supplying ordinary evidence, but the parents cache still keyed only by page | Cache now includes outline, full heading and range |
| Hybrid extraction for unresolved boundaries | Preserves readable text with an uncertainty marker; parents previously accepted that marker's text as proof | Readability retained; uncertain recovery cannot certify a parent or deep match |
| Candidate availability independent of headings | Lets readable pages progress despite unresolved titles | Retained; readability alone no longer authorizes an unrelated answer source |
| Three adjacent pages | Previously applied to simple topic+intent queries too; runs after candidate selection, not in parents | Enabled only with at least two distinct non-intent concepts; known chapter bounds also constrain single-page selection |
| Original parent proof | Previously unioned concepts over an entire chapter, independently of the new three-page selector | Parent proof now uses one page for a topic/intent query, at most three readable consecutive pages for a complex query with verified chapter membership |
| Rare-first indexed parent reads | Can locate evidence hundreds of pages into a book | Retained; local bridge pages are loaded before sequential backfill; original budgets still apply |
| Topics/parents merge | Separately normalized topics scores can outrank original-query proof and consume the top-three confirmation slots | Original-query proof has priority before the cap and during final confirmation; numeric scores break ties within evidence tiers |
| BodyConfirmer | Any matched concept produced a positive boost; a bare page window could borrow a neighboring chapter | Pass full heading to section extraction, require all original main concepts in heading or the examined page, exclude uncertain/reference/index evidence |
| No eligible main evidence | Previously an unrelated candidate could still reach source extraction | Continue original-query body fallback before producing an answer source |
| Static kind-cache fixes | Remove the earlier runtime exception after candidate selection | Retained; unrelated to this ranking failure |

The single-page evidence rule does not prohibit returning surrounding readable
context from an already selected chapter. It prevents using multiple pages to
manufacture eligibility for a simple topic+intent query. A dictionary synonym
remains an alternative spelling of one concept, not another independent condition.

## Validation and limits

`tests/parents-regression.test.cjs` exercises actual production methods with
synthetic text: diagnosis-only false positives, section-specific caches, uncertain
recovery, compound phrases, adjacent/distant evidence, indexed bridge loading,
priority before the top-three cap, body fallback, both concentration modes and both
retention query variants. A combined PDF-extraction/confirmation case ensures page
169 cannot certify a chapter beginning at 171. Earlier parent tests now reflect
section isolation and reject evidence joined across hundreds of pages.

Full local test suite and baseline-relative TypeScript checks are run separately.
This repository lacks dependencies needed for a standalone Obsidian build. User
logs and book-derived fixtures are not part of this change.

Remaining limitations: parent candidate/page budgets can leave routes unchecked;
short lexical mentions do not prove clinical usefulness, negation or patient
identity. Existing global body-search chapter aggregation is a separate legacy
mechanism, not this adjacent-page exception. Repeated clinical headings removed
by cross-page chrome detection and missing translations are visible in the logs
and can reduce recall. Those require separate source-backed work; they do not
justify accepting diagnosis alone as evidence of urinary retention.

No persistent cache schema changed in this repair. Reload the updated plugin and
start a new query; deleting or rebuilding the library index does not fix the old
confirmation and ranking rules.
