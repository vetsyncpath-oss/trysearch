# PDF layout and chapter boundary fixes

Validated with the supplied Papich v3 and Tumors v4 Markdown overlay exports (1,026 and 747 translated pages). The audit adapter supplies the stored rectangles, original text and translations to the repository's extraction methods; it does not emulate PDF.js or the external translation plugin parser.

- References are excluded on bibliographic text evidence, including original-language text and fragmented journal/year/page records. Font size and block height alone are insufficient. Parenthesized journal citations inside clinical prose are not standalone references.
- Body font size uses exported `fs`, or median `ofs` for older inputs. Maximum run size is retained separately for title boundaries. Font family is retained for heading signals.
- Column clustering preserves singleton clusters. Reading order is column-major within bands separated by full-width blocks. Semantic boundaries use block identity in the same ordering, not equal vertical coordinates.
- Automatic heading recognition only formats text. It must not delete leading continuation text. A requested title at the page bottom returns the title rather than falling back to the previous chapter's whole page.
- A following peer title can terminate targeted extraction on a shared page. Explicit outline ends, including same-page ends, are retained; the 30-page window is only a fallback when the end is unknown.
- H2 participates in chapter-level selection. Multiple peer headings sharing a start page are not certified as unambiguous chapter evidence by the page-only resolver.
- PDF cache version increased to invalidate prior extraction results.

Run `node --test *.test.cjs` from `tests/` with TypeScript installed. `pdf-layout.test.cjs` contains real-page fixtures and synthetic reading-order invariants, including positive bibliography exclusion and negative clinical-prose exclusion checks.

Limitations: missing or incorrectly leveled outline headings are not repaired in the user's notes. A page-only lookup cannot identify which of several sections the user meant without a block anchor. Text corrupted inside an exported block cannot be reconstructed from rectangles. Full Obsidian integration and visual PDF fidelity require the external plugin/runtime and original PDFs. The repository is partial: type validation compares diagnostics to HEAD instead of claiming a clean standalone build.

## Explicit section windows (second repair pass)

`PdfDocumentModel` supplies a shared indexed block representation, bibliography exclusion, title-anchor matching and half-open section slicing. Exported IDs are retained; older exports receive snapshot-local page/ordinal IDs. Search parsers use this shared view instead of disagreeing on row order and paragraph boundaries. Persistent body cache v9 and PDF cache v16 invalidate prior semantics.

The PDF bulk loader resolves an exact requested outline heading once, using PDF identity and metadata. It includes the outline revision and both boundaries in rendered-view keys. First/last pages are clipped at anchors; intermediate pages do not search again for a title. Unresolved required boundaries produce no section text, rather than returning the whole page. Metadata-based window lookups are memoized and invalidated by file/metadata snapshots. Mixed-font peer guesses remain only a fallback for standalone page extraction without an outline window.

The heading-position API now reports whether actual text precedes the anchor in reading order. Boundary correction uses this signal instead of treating every title near the top of the right column as the beginning of the page. Relative content extent replaces fixed page-width thresholds for column gaps and spanning blocks.

CandidateCollector's three textual verification paths pass the same section window into BodySearchCache; parent-body verification requests the candidate section rather than unscoped pages. The primary body-context path no longer prepends an independently produced search snippet to section text, and unavailable text is reported rather than substituting that snippet as source content. A first-page caution is placed before excerpts so truncation cannot remove it first.

Validation includes the actual supplied outline titles for Prednisolone (799–801), Acetaminophen (tail on 39), Acetylcysteine/Acyclovir (42), Ampicillin (84), same-font immunolabeling sections (95), and a right-column transition (43). Real bibliography fragments and dose paragraphs are checked separately. Horizontal scaling invariants cover single/multiple columns and spanning headings.

Remaining scope limits: no full Obsidian runtime or original PDF rendering is available here. Outline entries lacking an inline PDF page link cannot yet produce an automatic explicit window. Missing, ambiguous, or malformed outline boundaries remain unavailable rather than being invented. The broad page-level retrieval/aggregation route remains a candidate-discovery mechanism; it is not a block-level proof for every possible shared-page section. This patch does not replace all page-oriented retrieval contracts or add a final answer entailment checker.

## Published PR scope

The book-derived fixture and its two dependent test files remain local and are not included in this PR. Validation results above describe the local audit run; those PDF regression tests require the withheld fixture and cannot be reproduced from this PR alone. Existing repository tests remain included. Publication of book excerpts requires separate user authorization.
