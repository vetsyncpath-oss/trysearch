import { assessRetrieval, deliveredProximityContext, evidenceHeading, searchRequirements, qualityRank, resultKey, isShelfAlternative, validateSearchBundle, compareEvidencePriority } from './RetrievalQuality';
// ============================================================================
//  LibraryShelfAssembly.ts — сборка полки (этап S4 конвейера gather).
//
//  Обязанности:
//   - groupAndSelectByBook — группировка кандидатов по книгам, top-1 на книгу;
//   - resolvePdfAndAlternatives — резолв PDF-ссылок, построение hits и
//     альтернатив (мутирует bundle.hits / bundle.alternatives);
//   - resolveChapterRelevantPages / chapterPageRange / checkNextChapterStart /
//     buildChapterPagesFromRange — диапазоны глав (обёртки хелперов
//     LibraryPdfResolution с хост-константами);
//   - pushBodyFallbackHit — единый конструктор body-hit'ов для body-контура;
//   - preResolveShelfTranslations — быстрый резолв статуса переводов полки.
//
//  Потребители: фасад (gatherInner → groupAndSelectByBook /
//  resolvePdfAndAlternatives / chapterPageRange); LibraryBodyContour
//  (pushBodyFallbackHit ×6, preResolveShelfTranslations); LibraryDeepSearch,
//  LibraryCursorNavigator, LibraryChapterSummary (диапазоны глав:
//  chapterPageRange / checkNextChapterStart / buildChapterPagesFromRange);
//  LibraryExtendedPass (chapterPageRange, preResolveShelfTranslations).
//  Записи полки приходят УЖЕ нормализованными — шкалу [0.01, 100] наводят
//  каналы (LibraryCandidateCollector / BodyContour / ObsidianFallback /
//  ExtendedPass → finalizeShelfScores), этот модуль шкалу не трогает.
// ============================================================================

import { TFile } from 'obsidian';
import { awaitSearch } from './SearchExecution';
import type { SearchExecution } from './SearchExecution';
import { findTranslationPluginFast } from '../PluginDiscovery';
import { DebugLogger } from '../DebugLogger';
import { extractPdfWikilink } from '../TextUtils';
import type { LibraryHit, LibraryBundle, ShelfEntry, LibraryGatherOptions, Candidate, ChapterRange, NextChapterCheckResult } from './LibraryRetrieverTypes';
import type { Concept } from '../concepts/ConceptBuilder';
import { candidateOrderComparator, extractSpeciesMentioned } from './LibraryScoring';

import { resolveChapterRelevantPages as resolveChapterRelevantPagesHelper, chapterPageRange as chapterPageRangeHelper, checkNextChapterStart as checkNextChapterStartHelper } from './LibraryPdfResolution';
import type { QueryState } from './LibraryQueryState';
import type { LibraryRetriever } from './LibraryRetriever';

export class LibraryShelfAssembly {
    constructor(public readonly host: LibraryRetriever) {}

    /**
     * Группировка кандидатов по книгам (filePath) и выбор top-1 на книгу.
     */
    public groupAndSelectByBook(
        candidates: Candidate[],
        opts: LibraryGatherOptions,
        maxHits: number,
        qs: QueryState, // состояние запроса (preferKind, настройки)
    ): { selected: Candidate[]; unselected: Candidate[] } {
        const ordered = candidates.filter(c => !opts.forceBook || c.filePath === opts.forceBook)
            .slice().sort((a, b) => compareEvidencePriority(a, b)
                || candidateOrderComparator(a, b));
        const selected: Candidate[] = [], seen = new Set<string>();
        const perBook = new Map<string, number>();
        // Prefer source diversity, but retain distinct relevant chapters of the
        // same book when other books do not provide enough useful alternatives.
        for (const limit of [2, maxHits]) for (const c of ordered) {
            if (selected.length >= maxHits) break;
            const key = resultKey(c.filePath, c.heading, c.headingRaw);
            if (seen.has(key) || (perBook.get(c.filePath) ?? 0) >= limit) continue;
            seen.add(key); selected.push(c); perBook.set(c.filePath, (perBook.get(c.filePath) ?? 0) + 1);
        }
        const unselected = ordered.filter(c => !seen.has(resultKey(c.filePath, c.heading, c.headingRaw)));
        DebugLogger.lib.debug('phase 2 done', {
            selectedCount: selected.length,
            selected: selected.map(c => ({ book: c.noteName, heading: c.heading, score: c.score,
                retrievalQuality: c.retrievalQuality })),
        });

        return { selected, unselected };
    }


    /**
     * Резолв PDF-ссылок выбранных кандидатов → bundle.hits (до maxHits);
     * топ-5 невыбранных → bundle.alternatives. Мутирует bundle.hits и
     * bundle.alternatives.
     */
    public async resolvePdfAndAlternatives(
        selected: Candidate[],
        unselected: Candidate[],
        resolvePdf: boolean,
        scoreTokens: string[],
        bundle: LibraryBundle,
        concepts: Concept[] = [],
        qs?: QueryState,
    ): Promise<void> {
        const contentCache = new Map<string, string>();

        const targetHits = selected.length;
        const deliveredBooks = new Set<string>();
        const deliveredNotes = new Set<string>();
        const requirements = qs ? searchRequirements(concepts, qs) : [];
        const rejected = new Set<Candidate>();
        const partialHits: LibraryHit[] = [];
        const requestedSpecies = new Set(concepts.filter(c => c.class === 'species')
            .flatMap(c => [...extractSpeciesMentioned(c.terms.join(' '))]));
        // Bounded refill; one delivered fragment per book remains the default.
        for (const c of [...selected, ...unselected].slice(0, targetHits + 12)) {
            qs?.execution?.check();
            if (bundle.hits.length >= targetHits) break;
            if (deliveredBooks.has(resultKey(c.filePath, c.heading, c.headingRaw))) continue;
            let hit: LibraryHit | null = null;

            const proof = c.resolvedPageProof;
            if (resolvePdf && proof?.current?.() === true) {
                hit = { noteName: c.noteName, filePath: c.filePath, heading: c.heading,
                    text: proof.text, source: 'pdf', pdfName: proof.pdfPath, pdfPage: proof.page,
                    rawCite: this.host.makeCiteWithAlias(proof.pdfPath, proof.page) };
            }
            if (resolvePdf && !hit) {
                const link = await awaitSearch(qs?.execution, () => this.host.extractPdfLink(c.filePath, c.heading, c.headingRaw, contentCache));
                if (link) {
                    const chap = await awaitSearch(qs?.execution, () => this.resolveChapterRelevantPages(c.filePath, link, scoreTokens, contentCache, qs?.execution));
                    if (chap) {
                        const page = chap.pickedPages[0] ?? link.page;
                        hit = { noteName: c.noteName, filePath: c.filePath, heading: c.heading,
                            text: chap.text, source: 'pdf', pdfName: link.linktext, pdfPage: page,
                            rawCite: this.host.makeCiteWithAlias(link.linktext, page) };
                    } else {
                        const pageText = await awaitSearch(qs?.execution, () => this.host.resolvePdfPage(c.filePath, link.linktext, link.page));
                        if (pageText) {
                            hit = { noteName: c.noteName, filePath: c.filePath, heading: c.heading,
                                text: this.host.clip(pageText, this.host.PDF_PAGE_MAX_CHARS),
                                source: 'pdf', pdfName: link.linktext, pdfPage: link.page, rawCite: link.raw };
                        }
                    }
                }
            }

            if (!hit && this.host.bodyContour?.appendOutlineNoteFallback) {
                if (deliveredNotes.has(c.filePath)) continue;
                const noteBundle: LibraryBundle = { note: null, source: 'none', hits: [] };
                const limit = this.host.plugin?.settings?.libraryPageMaxChars ?? this.host.DEEP_PAGE_DEFAULT_MAX_CHARS ?? 50000;
                await awaitSearch(qs?.execution, () => this.host.bodyContour.appendOutlineNoteFallback(noteBundle, {
                    outlinePath: c.filePath, bookName: c.noteName, heading: c.heading,
                    headingRaw: c.headingRaw, score: c.score,
                }, null, limit));
                hit = noteBundle.hits[0] ?? null;
            }

            if (!hit && c.sectionText) {
                hit = { noteName: c.noteName, filePath: c.filePath, heading: c.heading,
                    text: this.host.clip(c.sectionText, this.host.SECTION_MAX_CHARS), source: 'section' };
            }

            // Если ни PDF-перевод, ни sectionText не сработали — читаем
            // содержимое заметки (callout-блоки и текст после frontmatter).
            // Это покрывает статьи с богатыми саммари в callout-блоках, но без
            // перевода PDF или без #page= в викилинках: без этого fallback'а
            // такие статьи возвращали пустой hit → gather падал в body search
            // с чужим контентом. Текст обрезается до SECTION_MAX_CHARS (1200) —
            // LLM получает хотя бы саммари из заметки.
            if (!hit) {
                const noteContent = await awaitSearch(qs?.execution, () => this.host.obsidianFallback.extractNoteContent(c.filePath, contentCache));
                if (noteContent) {
                    hit = { noteName: c.noteName, filePath: c.filePath, heading: c.heading,
                        text: this.host.clip(noteContent, this.host.SECTION_MAX_CHARS), source: 'section' };
                }
            }

            if (hit && requestedSpecies.size > 0) {
                const actual = extractSpeciesMentioned(hit.text);
                // No inferred exclusion for text with no species, or a mixed text
                // mentioning the requested species. Only explicit disjoint evidence.
                if (actual.size > 0 && ![...actual].some(s => requestedSpecies.has(s))) {
                    DebugLogger.lib?.info?.('resolved hit rejected', {
                        heading: c.heading, filePath: c.filePath, reason: 'species-conflict',
                        requested: [...requestedSpecies], actual: [...actual],
                    });
                    rejected.add(c);
                    continue;
                }
            }
            if (hit) {
                hit.retrievalScore = c.score; hit.headingChain = c.headingChain; hit.headingRaw = c.headingRaw;
                const proof = c.originalBodyEvidence;
                if (proof?.status === 'confirmed' && (c.parentCandidate ? proof.current?.() === true : proof.current?.() !== false)) hit.proximityContext = {
                    pages: proof.pages.map(p => ({page: p.page, text: p.snippet})),
                    chapter: {from: proof.from, to: proof.to, verified: true},
                };
            }
            if (hit && requirements.length) {
                if (hit.outlineNoteFallback) {
                    // Use the same per-section note validation as the final
                    // gate; unrelated headings must not establish relevance.
                    validateSearchBundle({ note: null, source: 'library', hits: [hit] }, concepts, qs ?? {}, { allowPartialHit: true });
                } else {
                    hit.retrievalQuality = assessRetrieval(evidenceHeading(hit.heading, hit.headingChain, hit.source === 'section' && hit.markdownSectionVerified === true), hit.text, requirements,
                        qs?.roleTelemetry?.tokens.map(t => t.token).join(' ') ?? '',
                        deliveredProximityContext(hit));
                }
                if (isShelfAlternative(hit.retrievalQuality, requirements)) {
                    partialHits.push(hit);
                    continue; // keep searching for a full match before using partial text
                }
                if (!hit.retrievalQuality || hit.retrievalQuality.status !== 'direct') {
                    DebugLogger.lib.info('resolved hit rejected', { heading: c.heading, filePath: c.filePath,
                        reason: hit.retrievalQuality?.reason, retrievalQuality: hit.retrievalQuality });
                    rejected.add(c); continue;
                }
            }
            if (hit) {
                bundle.hits.push(hit);
                deliveredBooks.add(resultKey(c.filePath, c.heading, c.headingRaw));
                if (hit.outlineNoteFallback) deliveredNotes.add(c.filePath);
            }
            else DebugLogger.lib.info('resolved hit unavailable', { heading: c.heading, filePath: c.filePath, reason: 'empty-extraction' });
        }

        qs?.execution?.check();
        if (!bundle.hits.length && partialHits.length) {
            partialHits.sort((a, b) => b.retrievalQuality!.matched.length - a.retrievalQuality!.matched.length
                || (b.retrievalQuality!.proximity?.level ?? 0) - (a.retrievalQuality!.proximity?.level ?? 0));
            bundle.hits.push(partialHits[0]);
            deliveredBooks.add(resultKey(partialHits[0].filePath, partialHits[0].heading, partialHits[0].headingRaw));
        }

        for (const c of unselected.filter(c => !deliveredBooks.has(resultKey(c.filePath, c.heading, c.headingRaw)) && !rejected.has(c)).slice(0, 5)) {
            const cite = c.headingRaw || c.heading;
            const why = c.retrievalQuality && c.retrievalQuality.status !== 'direct'
                ? `Частичное совпадение: не подтверждены ${c.retrievalQuality.missing.join(', ') || c.retrievalQuality.reason}`
                : c.chapterEvidence > 0 ? `совпало токенов: ${c.chapterEvidence}`
                : (c.bookPrior > 0 ? `тег-оверлап ${Math.round(c.bookPrior * 100)}%` : 'кандидат');
            bundle.alternatives!.push({ book: c.noteName || this.host.noteName(c.filePath), cite, why });
        }
    }


    public async resolveChapterRelevantPages(
        outlinePath: string, link: { linktext: string; page: number },
        scoreTokens: string[], cache: Map<string, string>,
        execution?: SearchExecution,
    ): Promise<{ text: string; pickedPages: number[] } | null> {
        return resolveChapterRelevantPagesHelper(
            this.host.app, this.host.plugin, this.host.pdfHelper, this.host.pdfResolutionState,
            outlinePath, link, scoreTokens, cache,
            {
                maxChapterSpan: this.host.MAX_CHAPTER_SPAN,
                relevantPagesK: this.host.RELEVANT_PAGES_K,
                pdfPageMaxChars: this.host.PDF_PAGE_MAX_CHARS,
            }, execution,
        );
    }


    public async chapterPageRange(
        outlinePath: string, link: { linktext: string; page: number },
        cache: Map<string, string>,
        headingText?: string,
    ): Promise<ChapterRange | null> {
        return chapterPageRangeHelper(
            this.host.app, outlinePath, link, cache, headingText, this.host.MAX_CHAPTER_SPAN,
        );
    }


    /**
     * Диапазон главы → список страниц (единая логика для всех потребителей:
     * DeepSearch, CursorNavigator, ChapterSummary).
     *
     * Базовые страницы [from..to] идут БЕЗ avail-фильтра — ВСЕ подряд:
     * переводческий плагин мог пропустить пустые страницы (нет заголовка
     * "Page N" в .translations.md), но getTranslationForPages вернёт для них
     * пустой текст — последующий код пропускает пустые страницы.
     *
     * Страницы-расширения (checkNextChapterStart) проходят avail-фильтр —
     * они эвристические и менее надёжны.
     *
     * [S2-B / KH-6] correctedTo — корректирующий сигнал фазы 1
     * checkNextChapterStart (заголовок следующей главы в самом ВЕРХУ
     * toInclusive → глава фактически кончается раньше): базовый диапазон
     * сужается до [from..correctedTo] — коррекция, а не расширение.
     *
     * Спан жёстко ограничен MAX_CHAPTER_SPAN (30).
     */
    public buildChapterPagesFromRange(
        range: ChapterRange | null,
        link: { linktext: string; page: number; raw: string },
        avail: Set<number>,
        extendedPages?: number[],
        correctedTo?: number,
    ): { from: number; to: number; chapterPages: number[] } {
        const from = range?.from ?? link.page;
        let to = range?.toInclusive ?? (link.page + this.host.MAX_CHAPTER_SPAN);
        // [S2-B / KH-6] Коррекция границы (фаза 1: заголовок вверху toInclusive).
        if (correctedTo !== undefined && correctedTo < to) {
            DebugLogger.lib?.info?.('buildChapterPagesFromRange: [KH-6] boundary correction applied', {
                from, oldTo: to, correctedTo,
            });
            to = correctedTo;
        }
        if (to < from) to = from;
        if (to - from > this.host.MAX_CHAPTER_SPAN) to = from + this.host.MAX_CHAPTER_SPAN;

        // Базовые страницы: БЕЗ avail-фильтра — все [from..to].
        const chapterPages: number[] = [];
        for (let p = from; p <= to; p++) {
            chapterPages.push(p);
        }

        // Страницы-расширения: avail-фильтр применяется (эвристика).
        if (extendedPages && extendedPages.length > 0) {
            for (const ep of extendedPages) {
                if (!chapterPages.includes(ep) && (avail.size === 0 || avail.has(ep))) {
                    chapterPages.push(ep);
                }
            }
            to = Math.max(to, extendedPages[extendedPages.length - 1]);
        }

        return { from, to, chapterPages };
    }


    /**
     * Единый конструктор body-hit'а для body-контура (потребители —
     * LibraryBodyContour: bodyFetchPage ×4, gatherBodySwitchToIndex ×2).
     * Заполняет ВСЕ поля единообразно: rawCite (иначе футер не покажет цитату)
     * и pdfName (иначе UI не даст ссылку на PDF) — при наличии.
     */
    public pushBodyFallbackHit(
        bundle: LibraryBundle,
        opts: {
            bookName: string;
            outlinePath: string;
            heading: string;
            text: string;
            page: number;
            pdfPath?: string;
            existingRawCite?: string;
        },
        qs: QueryState, // состояние запроса (флаги каналов)
    ): void {
        const pdfPath = opts.pdfPath && opts.pdfPath.length > 0 ? opts.pdfPath : undefined;
        const rawCite = opts.existingRawCite
            ?? (pdfPath ? this.host.makeCiteWithAlias(pdfPath, opts.page) : undefined);
        bundle.hits.push({
            noteName: opts.bookName,
            filePath: opts.outlinePath,
            heading: opts.heading,
            text: opts.text,
            source: 'section',
            pdfName: pdfPath,
            pdfPage: opts.page,
            rawCite,
        });
        bundle.source = 'library';
        // 'mixed': body-hit добавляется в бандл, где уже есть library-находки →
        // выдача собрана из ≥2 путей. Флаг matchKindChannels OFF → безусловное
        // 'body'.
        if (qs.se.matchKindChannels === true && bundle.searchPath === 'library') {
            bundle.searchPath = 'mixed';
        } else {
            bundle.searchPath = 'body';
        }
    }


    public async checkNextChapterStart(
        range: ChapterRange,
        transFile: TFile, pdfFile: TFile,
    ): Promise<NextChapterCheckResult> {
        return checkNextChapterStartHelper(this.host.pdfHelper, range, transFile, pdfFile);
    }

    // ── Резолв статуса переводов на полке ──────────────────────────────────


    /**
     * Быстрый резолв статуса перевода для каждой записи полки: существует ли
     * .translations.md для PDF → entry.hasTranslation = true/false.
     *
     * ТОЛЬКО fast path — прямой O(1)-lookup в pdfToMdMap (~1ms на запись,
     * ~20ms на полку из 20). Медленный путь (await plugin.isReady +
     * storage-поиск в findTranslationFile) не используется: на полке из 20
     * записей с половиной без перевода это 10+ секунд задержки, а isReady
     * может зависнуть. Fast path не нашёл → hasTranslation = false (не
     * идеально, но лучше чем висеть); реальный статус выяснится при клике
     * (gatherSwitchBook — единственное место со slow path).
     */
    public async preResolveShelfTranslations(shelf: ShelfEntry[]): Promise<void> {
        if (!shelf || shelf.length === 0) return;

        // Плагин переводов — напрямую для fast path (не через
        // pdfHelper.findTranslationFile — у него slow path).
        const plugin = this.getTranslationPluginFast();
        if (!plugin?.pdfToMdMap) {
            // Missing map means unknown, not a cached negative badge.
            for (const entry of shelf) entry.hasTranslation = entry.transFilePath
                && this.host.app.vault.getAbstractFileByPath(entry.transFilePath) instanceof TFile ? true : undefined;
            return;
        }

        const debug = DebugLogger.lib;
        const t0 = Date.now();
        let resolvedCount = 0;
        let unknownTranslationCount = 0;

        for (const entry of shelf) {
            try {
                // Counts and old badges are not proof that a file still exists.
                entry.hasTranslation = undefined;
                if (entry.transFilePath && this.host.app.vault.getAbstractFileByPath(entry.transFilePath) instanceof TFile) {
                    entry.hasTranslation = true;
                    resolvedCount++;
                    continue;
                }

                // linktext — из кеша записи или из строки заголовка.
                let linktext = entry.pdfLinktext;
                if (!linktext) {
                    // Записи без pdfLinktext (все, кроме текущей главы) получают
                    // его дешёвой экстракцией wikilink ИЗ СТРОКИ ЗАГОЛОВКА
                    // (extractPdfWikilink — чистая функция, БЕЗ чтения файлов;
                    // заголовки shelf-записей несут [[pdf-....pdf#page=N]]) —
                    // иначе бейдж ⚠ и секция «Без перевода PDF» не показались бы
                    // до первого клика.
                    const wl = extractPdfWikilink(String(entry.headingRaw || entry.heading || ''));
                    if (wl) {
                        linktext = wl.linktext;
                        // page/rawCite НЕ трогаем — их проставляет gatherSwitchBook
                        // при клике (полная экстракция с fallback-сканом файла).
                        entry.pdfLinktext = wl.linktext;
                    } else {
                        // Заголовок без wikilink (obsidian-полка и пр.) — статус
                        // остаётся undefined: для не-книжных записей бейдж не
                        // имеет смысла. Клик выяснит статус обычным путём.
                        continue;
                    }
                }

                // Fast path: O(1) lookup в pdfToMdMap.
                const pdfF = this.host.resolvePdfFileCached(linktext, entry.outlinePath);
                if (!(pdfF instanceof TFile)) {
                    entry.hasTranslation = undefined;
                    unknownTranslationCount++;
                    continue;
                }

                const mdPath = plugin.pdfToMdMap.get(pdfF.path);
                if (mdPath) {
                    // Проверяем, что файл реально существует.
                    const transF = this.host.app.vault.getAbstractFileByPath(mdPath);
                    if (transF instanceof TFile) {
                        entry.hasTranslation = true;
                        resolvedCount++;
                        // pageCount здесь НЕ заполняем: getAvailablePages читает
                        // ВЕСЬ .translations.md (1-5 МБ) — 20 записей = 20 чтений
                        // больших файлов = зависание. pageCount заполняется
                        // лениво при клике (gatherSwitchBook).
                    } else {
                        entry.hasTranslation = undefined;
                        unknownTranslationCount++;
                    }
                } else {
                    entry.hasTranslation = undefined;
                    unknownTranslationCount++;
                }
            } catch {
                // Не падаем на одной плохой записи — hasTranslation остаётся undefined.
            }
        }

        debug?.info?.('preResolveShelfTranslations: done (fast path)', {
            shelfSize: shelf.length,
            withTranslation: resolvedCount,
            unknownTranslation: unknownTranslationCount,
            undefined: shelf.length - resolvedCount - unknownTranslationCount,
            durationMs: Date.now() - t0,
        });
    }


    /**
     * Прямой доступ к плагину переводов для fast path: возвращает объект с
     * pdfToMdMap или null, если плагин не загружен. Обнаружение — единая
     * точка findTranslationPluginFast (PluginDiscovery): manifest.id
     * 'openrouter-pdf-translator' → детерминированный (sorted) duck-scan.
     */
    private getTranslationPluginFast(): any {
        return findTranslationPluginFast(this.host.app);
    }

}
