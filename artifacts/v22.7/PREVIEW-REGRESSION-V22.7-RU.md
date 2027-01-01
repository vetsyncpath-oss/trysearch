# Проверка предпросмотра v22.7

Обновление поверх v22.6 из PR #27. Полный архив содержит доступные исходники. Патч и overlay рассчитаны на v22.6.

Пять проверок воспроизвели проблемы v22.6. Независимая сортировка меняла порядок глав. Для PDF и внутренних ссылок получались вложенные якоря, в заголовке оставалась разметка с комментариями. Упоминание в теле могло занять последнее место вместо профильной главы. Даже быстрый поиск заранее обходил и сортировал список.

Теперь для обычного поиска берётся порядок после фильтра охвата и видовых поправок. Ссылки строятся по якорям источников. Для совпадений по тексту сначала идут тематические главы. Подготовка отложена до таймера. Это экономит работу на быстрых запросах, но долгий проход до фильтра может отложить предпросмотр за пределы 5 или 20 секунд. Итоговые оценки, лимиты и кэш не менялись.

## Проверки

Node.js 24, SEARCH_DICT указывает на medical-translations.json. Общий запуск из каталога каждой версии с командой `node --test --test-isolation=none tests/*.test.cjs`. Числа получены подсчётом строк результатов, поскольку yield-hidden.test.cjs вызывает process.exit в конце. Перечни названий ошибок совпали. Общий процесс разделяет состояние тестов. Причины прежних ошибок по отдельности не исследовались.

| Версия | Успешно | Ошибки |
|---|---:|---:|
|22.5|870|105|
|22.6|875|105|
|22.7|881|105|

Отдельно прошли 250 из 250 выбранных тестов, включая 11 проверок предпросмотра. Воспроизведение на v22.6 возможно копированием tests/preview-regression.test.cjs и запуском node --test tests/preview-regression.test.cjs. Пять из шести новых тестов падали, отмена работала до изменений.

Проверка типов неполного проекта не прошла, среди ошибок отсутствующие типы Obsidian и расширения HTMLElement.createDiv. Сборка main.js и измерения задержки в настоящем Obsidian не проводились.

## Совпадающие ошибки общего запуска

```
American and British morphological forms are searchable as the requested aspect
BodySearchCache recovers from .bak when main file is missing and handles 2-char explicit abbreviations & execution signal
ChapterSearch.verifyConceptPageEvidence verifies explicit 2-char abbreviations
ConceptBuilder Stage 2 resolves domain metadata via canonical key and ConceptClassifier supports ё/е and tightest stem delta
DIFFERENTIAL: without quotes the modifier is dropped and matching is bag-of-words
FIX-TS-10: буква подписи («A») не становится заголовком секции
FIX-TS-1: extractTextFromOverlays без геометрии идёт сразу в prose, semantic/table не вызываются
FIX-TS-2: buildChromeIndex пропускает страницы без геометрии, результат прежний — пусто
FIX-TS-4: warn «map has no entry» — один раз на свежий slow path, не на негативном мемо
FIX-TS-5: честный пустой результат outline-поиска кешируется с TTL (один searchLibrary)
FIX-TS-5b: memo-ключ коллапсирует двойные пробелы и регистр одного пути
FIX-TS-5c: книга находится по альтернативному ключу pdf-X.pdf / X.pdf без searchLibrary
FIX-TS-6: перебор namespace по квоте не вытесняет события других подсистем
FIX-TS-7: fallbackPage вне перечня страниц перевода не грузит документ ([58,59] при 6 доступных)
FIX-TS-9: урологические записи словаря дают RU↔EN мост для запроса iter-3
LibraryCandidateCollector removes pruned items from pyramidQueue and collects all matching main concepts in a1TermPagesCitizenship
LibraryInChapterSearch supports 2-char abbreviations in BM25 fallback and logs sorted bestPage
LibraryOutlineIndex rename event invalidates oldPath parse cache, candidates memo, and built index
TR-06: invalid verified range falls back to a page without claiming complete chapter coverage
TR-07: capped unavailable pages must not discard a route with later unchecked text
TextUtils handles mixed-case stem matching, foldYo loose matching, 2-char explicit abbreviations, and punctuated query packs
[K1] parse-level: single canon flips, single dict class-subject does not
[K1] single dict term and multi-word queries with tree node stay unstamped
[K1] verb+dict-tree-node keeps dictionary anchor, heavy stages open
a capped-out direct proof cannot mark surviving partial text as a found answer source
a multiword alias and its contained word cannot reuse one occurrence for separate concepts
a partial delivered answer is not treated as sufficient merely because the shelf is large
a partial first answer returns before body waves and rescue, which update only its shelf
a provisional title that fails deep extraction still runs recovery
a relevance-only partial does not hide an existing provider timeout
a retained direct proof still has the ordinary found status
a topic plus diagnosis is a single-page query; a clinical conjunction may join adjacent pages
accepted rescue that merges in-place reports accepted=true (reference stays equal)
actual final quality gate and prompt agree on the winning late page
an anatomical site mentioned only as a comparison is not proof of the primary topic
an answer with a shelf schedules unfinished parents instead of awaiting them
an empty body result resumes unfinished parents synchronously rather than losing the only answer
an unconfirmed candidate-only shelf survives revalidation without fabricating a hit
an unconfirmed topics winner continues to body search instead of becoming an answer source
ancestor heading chain cannot satisfy requirements (only own heading can)
availability check bypasses unresolved window; empty/reference-only pages stay empty
body confirmation passes full heading and excludes uncertain and reference text
body recovery tries next candidate and stops at a bounded number of attempts
book index/table of contents is not subject evidence
cancelling an in-flight continuation discards its result and removes the resume action
chat variable keeps the candidate-only shelf when no verified hit was found
collision spans use the same boundaries and inflections as alias matching
deep candidate gate accepts readable page and retains full heading for source extraction
detached proximity text does not turn an unrelated opening page into citeable context
diagnosis alone in an unrelated chapter cannot confirm the original query
empty comparison round falls through to the participant fallback chain
empty round without fallback still returns the honest empty bundle
empty waves consume the automatic budget and do not scan the entire corpus
extractQuotedPhrases: пары кавычек, границы оператора, шум
fewer than five actual candidates are never padded with fabricated entries
final validation retains bounded chapter coverage and cloneable evidence
fresh chat keeps a late-page proof and its real page reference through the final 50k cap
guard exits report accepted=false with the original bundle
hidden page: no setTimeout, still a macrotask, order preserved
independent incomplete-search causes survive merging and resolve separately
indexed complex matches late in a book load the adjacent bridge before a sequential backfill
isIndexed distinguishes checked files from unindexed ones
known boundary survives recovery and ambiguous evidence stays unverified
linear engine reports its coverage; partial cold scan is visible
main topic coverage ignores filename aliases and preserves known-heading navigation
mixed query: quoted phrase + species, no split concepts
multiple quoted phrases each become one concept
null API with empty body falls through to the obsidian scan
on a genuine PDF subsection, section kind still yields a page-specific ref
parents cannot assemble a clinical conjunction from distant pages of one chapter
parents cannot share section-specific text for two headings on the same page
parents/topics deep pipeline preserves original subject: diagnosis=false, concentration=false
parents/topics deep pipeline preserves original subject: diagnosis=false, concentration=true
parents/topics deep pipeline preserves original subject: diagnosis=true, concentration=false
parents/topics deep pipeline preserves original subject: diagnosis=true, concentration=true
phase1 seed is the rare driver, not the main topic
pre-AND keeps unindexed files as candidates instead of proving absence
qualifier word still proves itself in a qualifier-only requirement
query intake uses the passed file rather than resolving another matching basename
quoted phrase builds ONE strict concept, words never split
quoted words are covered (uncoveredTokens stay empty)
ranked proof groups are atomic; a smaller later group can still fit
retriever treats accepted as the sync-back condition
selected-book proximity uses only evidence pages supplied with the hit
shelf keeps good sources first and uses only as many weak alternatives as needed to reach five
species postings survive the real buildFileIndex token gate
species stems enter stemDictSet even when the user dictionary has no species
split or unmatched title preserves actual text with uncertainty; refs stay excluded
strict coverage: adjacency, order, gap and sentence break
strong answers retain real candidate alternatives without adding weak text to the answer
structural prefixes normalize without discarding numeric antigen identities
sufficient distinct sources pause before scanning; explicit continuation resumes in bounded waves
tests/chapter-query.test.cjs
tests/dev-log-bridge.test.cjs
tests/engine-book-search.test.cjs
tests/golden-batch.test.cjs
the global shelf limit retains selected rows and limits partial alternatives
the source list omits an ambient page whose text had no budget
topic-only matches cannot flood a shelf for a specific breed
topics-pass cannot promote scattered phrase words to a main-phrase match
unavailable body page does not manufacture a source hit
uncertain section recovery is readable context, never parent proof
verified original-query evidence survives three higher-scoring topics candidates
when proof cannot fit a located chapter remains navigable without claiming use in the answer
дерево не содержит необъявленных идентификаторов (кроме allow-list глобалов Obsidian)
```
