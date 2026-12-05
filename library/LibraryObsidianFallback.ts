import { assessRetrieval, searchRequirements, splitMarkdownSections, type RetrievalQuality } from './RetrievalQuality';
import { librarySourceFiles } from './LibrarySearchScope';
// ============================================================================
//  LibraryObsidianFallback.ts — [Э3.3 / модуль 14 карты §5.1] Аварийный
//  Дополнительный поиск по Markdown после библиотечного каскада.
//  Терминальный проход включается пользователем в настройках.
//
//  КОНТРАКТ (оси режима, кросс-чек §4.1):
//   LibraryRetriever запускает проход при отсутствии прямого ответа.
//   ShelfAssembly отдельно читает текст уже найденного библиотечного источника.
//   out: бандл obsidian-заметки (AltSource) в единой шкале полки [Э2].
//          ShelfAssembly → extractNoteContent (достать текст заметки).
//   примечание: runObsidianSearch удалён ранее (UX на Android) — скан прямой.
// ============================================================================

import { App, TFile } from 'obsidian';
import { DebugLogger } from '../DebugLogger';
import { TranslationIndex } from './BodySearch';
import { buildMatchContextExcerpt, wbContainsStem, foldYo, searchAliasCount } from '../TextUtils';
import type { Concept } from '../concepts/ConceptBuilder';
import type { LibraryBundle, ShelfEntry, LibraryGatherOptions } from './LibraryRetrieverTypes';
import { LIBRARY_CURSOR_VERSION, newCursorId } from './LibraryRetrieverTypes';
import { noteName } from './LibraryScoring';
import { finalizeShelfScores } from './LibraryShelfFinalizer';
import type { QueryState, DeferredPassCtx } from './LibraryQueryState';
import type { LibraryRetriever } from './LibraryRetriever';

export class LibraryObsidianFallback {
    constructor(public readonly host: LibraryRetriever) {}

    /**
     * [P0-FIX-23 / article-content-fallback] Извлечь содержимое заметки для
     * использования как context, когда PDF перевод недоступен.
     *
     * Что извлекается:
     *   1. Callout-блоки (> [!INFO]-, > [!important]-, > [!note]-) — основной
     *      источник саммари в статьях
     *   2. Обычный текст после frontmatter (не headings, не wikilinks, не
     *      пустые строки)
     *
     * Что НЕ извлекается:
     *   - Frontmatter (--- ... ---)
     *   - Заголовки (#, ##, ###) — они уже есть в heading
     *   - Wikilinks-only строки
     *   - Пустые строки
     *
     * @param filePath  Путь к .md заметке
     * @param cache     Content cache (Map<path, content>)
     * @returns         Извлечённый текст (или null если заметка пустая)
     */
    public async extractNoteContent(
        filePath: string, cache: Map<string, string>,
    ): Promise<string | null> {
        try {
            const file = this.host.app.vault.getAbstractFileByPath(filePath);
            if (!(file instanceof TFile)) return null;

            let content = cache.get(filePath);
            if (content === undefined) {
                content = await this.host.app.vault.cachedRead(file);
                cache.set(filePath, content);
            }
            if (!content || content.trim().length === 0) return null;

            // Убрать frontmatter (--- ... ---)
            const fmMatch = content.match(/^---\n[\s\S]*?\n---\n/);
            const body = fmMatch ? content.slice(fmMatch[0].length) : content;

            const lines = body.split(/\r?\n/);
            const parts: string[] = [];
            let inCallout = false;
            let calloutLines: string[] = [];

            for (const line of lines) {
                const trimmed = line.trim();

                // Callout start: "> [!INFO]-" or "> [!important]-" or "> [!note]-"
                const calloutStart = trimmed.match(/^>\s*\[!(?:info|important|note|warning|tip|success|question|example|quote|abstract|bug|failure|danger)\]?/i);
                if (calloutStart) {
                    // Flush previous callout
                    if (calloutLines.length > 0) {
                        parts.push(calloutLines.join('\n').trim());
                        calloutLines = [];
                    }
                    inCallout = true;
                    continue;
                }

                if (inCallout) {
                    // Callout content: lines starting with ">" or empty
                    if (trimmed.startsWith('>') || trimmed === '') {
                        // Strip leading "> "
                        const cleanLine = trimmed.replace(/^>\s?/, '');
                        if (cleanLine) calloutLines.push(cleanLine);
                    } else {
                        // End of callout
                        if (calloutLines.length > 0) {
                            parts.push(calloutLines.join('\n').trim());
                            calloutLines = [];
                        }
                        inCallout = false;

                        // Process this line as normal text
                        if (trimmed && !trimmed.startsWith('#') && !trimmed.startsWith('[[')) {
                            parts.push(trimmed);
                        }
                    }
                } else {
                    // Normal text: skip headings, wikilinks-only, empty
                    if (trimmed && !trimmed.startsWith('#') && !trimmed.startsWith('[[')) {
                        parts.push(trimmed);
                    }
                }
            }

            // Flush last callout
            if (calloutLines.length > 0) {
                parts.push(calloutLines.join('\n').trim());
            }

            const result = parts.filter(p => p.length > 0).join('\n\n');
            return result.length > 0 ? result : null;
        } catch {
            return null;
        }
    }

    // =========================================================================
    // [STREAMLINE] Smart PDF resolution + Obsidian search fallback
    // =========================================================================
    //
    // [REFACTOR] resolvePdfFile и resolvePdfFileCached extracted в
    // LibraryPdfResolution.ts. Класс делегирует в импортированные функции,
    // передавая App/Plugin/pdfResolutionState как параметры.
    // tryObsidianSearchFallback остаётся методом класса (использует this.host.app,
    // this.host.plugin, this.host.readTagsByPath, LIBRARY_CURSOR_VERSION, и т.д.).


    private obsidianBuildResult(
        candidates: Array<{
            file: TFile; heading: string; headingChain?: string[]; markdownSectionVerified?: boolean; matchedConcepts: number;
            matchedTerms: string[]; score: number; excerpt: string; retrievalQuality?: RetrievalQuality;
        }>,
        concepts: Concept[],
        bundle: LibraryBundle,
        t0: number,
        maxHits: number = 5,
    ): LibraryBundle {
        const debug = DebugLogger.lib;
        const top1 = candidates[0];
        const maxChars = 200000;
        const sectionLink = (candidate: typeof top1) => candidate.headingChain?.length
            ? `[[${candidate.file.path}#${[...candidate.headingChain, candidate.heading].join('#')}]]` : '';

        // One source per hit. Never attribute five unrelated files to top1.
        const hitCount = Math.max(0, Math.min(5, Math.floor(maxHits)));
        for (const candidate of candidates.slice(0, hitCount)) {
            bundle.hits.push({
                noteName: candidate.file.basename, filePath: candidate.file.path,
                heading: candidate.heading, headingRaw: sectionLink(candidate), headingChain: candidate.headingChain,
                markdownSectionVerified: candidate.markdownSectionVerified,
                text: candidate.excerpt.slice(0, maxChars),
                source: 'section', retrievalQuality: candidate.retrievalQuality,
                tags: this.host.readTagsByPath(candidate.file.path),
            });
        }

        // Build shelf
        const shelf: ShelfEntry[] = candidates.map((c, i) => ({
            outlinePath: c.file.path,
            bookName: c.file.basename,
            heading: c.heading,
            headingChain: c.headingChain,
            markdownSectionVerified: c.markdownSectionVerified,
            headingRaw: sectionLink(c),
            score: c.score,
            rawScore: c.score, // [Ф1] сырой балл (концепты×10 + термины) — до нормализации
            kind: this.host.kindCache.get(c.file.path)?.kind, // [Ф6 / P14] из кеша, не article-принудительно
            visited: i === 0,
            isTopMatch: i < 3,
            matchedTerms: c.matchedTerms,
            retrievalQuality: c.retrievalQuality,
            // [Волна 8 / SHELF-CONTEXT] Выдержка вокруг первого вхождения в
            // ТЕКСТЕ заметки (c.matchedTerms — термины, реально найденные в
            // содержимом, точнее scoreTokens) — в tooltip полки.
            matchExcerpt: c.retrievalQuality?.evidence || buildMatchContextExcerpt(c.excerpt, c.matchedTerms) || undefined,
        }));

        // [Э2.3 / U-4 — 2026-09-19] Obsidian-полка — та же БЕЗУСЛОВНАЯ нормализация,
        // что и library/body (гейт matchKindChannels снял постороннюю обязанность
        // флага каналов — аудит U-4, параллельно с bodyBuildShelf): лучший = 100
        // (max по rawScore ?? score; формула K «концепты×10 + термины» остаётся
        // сырой в rawScore — проставлен при построении полки, стэш не нужен).
        // P14-частность (принудительный kind 'article' для obsidian-кандидатов
        // снимается в Ф6) — здесь не трогаем.
        finalizeShelfScores(shelf, 'obsidian');

        // Remaining sources stay available even when maxHits limits context.
        if (candidates.length > hitCount) {
            bundle.alternatives = candidates.slice(hitCount).map(c => ({
                book: c.file.basename,
                cite: c.heading,
                why: `Obsidian Search: ${c.matchedConcepts}/${concepts.length} концептов, ${c.matchedTerms.length} терминов`,
            }));
        }

        bundle.source = 'library';
        bundle.searchPath = 'obsidian';
        // [BUGFIX TLR-12] Obsidian search cursor: added isBodyShelf: false
        // to prevent field leakage. asGroundingText will show a proper
        // Obsidian-search-specific message instead of "стр. 0 из 1".
        bundle.cursor = {
            outlinePath: top1.file.path,
            pdfLinktext: '',
            pdfPath: '',
            chapterFrom: 0, chapterTo: 0,
            availablePages: [0],
            currentPage: 0,
            rawCite: `[[${top1.file.path}]]`,
            heading: top1.heading,
            bookName: top1.file.basename,
            shelf,
            currentIndex: 0,
            // [Ф6 / III.7.8 — P14] kind obsidian-кандидата — из kind-кеша (Ф2),
            // НЕ принудительно 'article'. Нет в кеше → 'article' (базовое поведение).
            kind: this.host.kindCache.get(top1.file.path)?.kind ?? 'article',
            articleChunkIndex: 0,
            cursorId: newCursorId(), cursorVersion: LIBRARY_CURSOR_VERSION,
            beyondChapter: false,
            hasMoreInBook: false,
            isBodyShelf: false,
            isObsidianSearch: true,
            searchPath: 'obsidian',
            outlineTags: this.host.readTagsByPath(top1.file.path),
        };

        debug.info('obsidian-search: complete', {
            topMatch: top1.file.path,
            matchedConcepts: top1.matchedConcepts,
            totalCandidates: candidates.length,
            durationMs: Date.now() - t0,
        });

        return bundle;
    }

    // ── Obsidian fallback: direct markdown scan ───────────────────────────
    // [Ф1 / гигиена — Док. 5, III.2.5] Параметр allTerms УДАЛЁН: он передавался,
    // но не использовался в теле (мёртвый параметр — P13).

    private async obsidianScanMarkdownFiles(
        concepts: Concept[],
        qs?: QueryState,
        forceBook?: string,
    ): Promise<Array<{
        file: TFile; heading: string; headingChain?: string[]; markdownSectionVerified?: boolean; matchedConcepts: number;
        matchedTerms: string[]; score: number; excerpt: string; retrievalQuality?: RetrievalQuality;
    }>> {
        const debug = DebugLogger.lib;
        // [ВОЛНА 20 / ZERO-HIT CASCADE] durationMs в лог скана (раньше поля
        // не было — латентность терминального слоя была неизмерима).
        const tScan = Date.now();
        const candidates: Array<{
            file: TFile; heading: string; headingChain?: string[]; markdownSectionVerified?: boolean; matchedConcepts: number;
            matchedTerms: string[]; score: number; excerpt: string; retrievalQuality?: RetrievalQuality;
        }> = [];

        const requirements = searchRequirements(concepts, qs);
        const query = qs?.roleTelemetry?.tokens.map(t => t.token).join(' ') ?? '';
        let rejectedLocalEvidence = 0;
        const mdFiles = qs?.se?.vaultNotesFallbackEnabled === true && !forceBook
            ? this.host.app.vault.getMarkdownFiles()
            : librarySourceFiles(this.host, qs?.domains ?? []).filter(file => !forceBook || file.path === forceBook);
        let filesScanned = 0;
        for (const file of mdFiles) {
            qs?.execution?.check();
            if (qs?.execution?.needsYield()) await qs.execution.yield();
            // [LR-M6 FIX] Exclude .translations.md (covered by TranslationIndex),
            // .obsidian config, Templates folder. Раньше: только .obsidian + Templates.
            if (/\.translations\.md$/i.test(file.path)
                || /(?:^|\/)(?:\.obsidian|templates|шаблоны|translations)(?:\/|$)/i.test(file.path)) continue;
            if (file.stat.size > 500000) continue;

            try {
                filesScanned++;
                const content = await this.host.app.vault.cachedRead(file);
                // A heading belongs only to its own section and descendants.
                // Never pair the first heading of a note with paragraphs under
                // an unrelated sibling heading. Keep only the actual ancestors
                // of each section; do not treat headings inside fenced code or
                // YAML frontmatter as document structure.
                const sections = splitMarkdownSections(content);

                for (const section of sections) {
                    qs?.execution?.check();
                    if (qs?.execution?.needsYield()) await qs.execution.yield();
                    const heading = section.headings[section.headings.length - 1] ?? file.basename;
                    const headingChain = section.headings.slice(0, -1);
                    const headingContext = [...headingChain, heading].join('\n');
                    const localContent = foldYo(`${headingContext}\n${section.text}`.toLowerCase());
                    let matchedConcepts = 0;
                    const matchedTermSet = new Set<string>();
                    for (const c of concepts) {
                        if (c.terms.some(t => {
                            const term = foldYo(t.toLowerCase());
                            const shortAcronym = term.length === 2 && (c.abbreviations ?? [])
                                .some(a => foldYo(a.toLowerCase()) === term);
                            if ((term.length < 3 && !shortAcronym) || !searchAliasCount(localContent, term, c.abbreviations, 1)) return false;
                            matchedTermSet.add(t);
                            return true;
                        })) matchedConcepts++;
                    }
                    if (matchedConcepts === 0) continue;
                    const retrievalQuality = assessRetrieval(headingContext, section.text, requirements, query, undefined, section.headings.length > 0);
                    if (retrievalQuality.status !== 'direct') { rejectedLocalEvidence++; continue; }
                    const excerpt = retrievalQuality.evidence || section.text.slice(0, 1200).trim();
                    candidates.push({
                        file, heading, headingChain, markdownSectionVerified: section.headings.length > 0, matchedConcepts,
                        matchedTerms: [...matchedTermSet],
                        score: matchedConcepts * 10 + matchedTermSet.size,
                        excerpt, retrievalQuality,
                    });
                    if (candidates.length >= 20) break;
                }
                // Terminal recovery needs a bounded set of usable sources,
                // not an exhaustive re-ranking of the entire library.
                if (candidates.length >= 20) break;
            } catch { qs?.execution?.check(); /* skip unreadable file */ }
        }

        candidates.sort((a, b) => b.score - a.score);
        debug?.info?.('obsidianScanMarkdownFiles: scanned', {
            scope: 'library', scopeFiles: mdFiles.length, filesScanned, candidatesFound: candidates.length, rejectedLocalEvidence,
            stoppedAfterEnoughCandidates: candidates.length >= 20,
            // [ВОЛНА 20 / ZERO-HIT CASCADE] латентность терминального слоя.
            durationMs: Date.now() - tScan,
        });
        return candidates.slice(0, 20);
    }


    /**
     * [STREAMLINE-3] Запустить Obsidian scan fallback, если bundle пустой.
     *
     * Используется в 3 местах gatherDeep:
     *   1. no available pages in chapter (после неудачного TranslationIndex)
     *   2. gatherDeepFromBodyMatches: pdfFile not found
     *   3. pageText empty (после неудачного TranslationIndex)
     *
     * ВАЖНО: метод ASYNC, мы ДОЖИДАЕМСЯ результатов.
     *
     * [STAGE 2 FIX] Прямой вызов obsidianScanMarkdownFiles + obsidianBuildResult
     * (раньше использовал global search pane — вызывал «сверхбыстрое листание»
     * UI на Android).
     */
    public async tryObsidianSearchFallback(
        concepts: Concept[],
        opts: LibraryGatherOptions,
        bundle: LibraryBundle,
        qs: QueryState, // [Э3.1] состояние запроса
    ): Promise<LibraryBundle> {
        const debug = DebugLogger.lib;
        if (qs.se?.vaultNotesFallbackEnabled !== true || opts.bookSearch || opts.forceBook
            || qs.forceBook || opts.forceLibraryMode || concepts.length === 0) return bundle;
        // Если уже что-то нашли — не перебиваем
        if (bundle.hits.length > 0) return bundle;

        // [Э0.1 / R-7b-class] optional-chaining — тот же класс дефекта, что и
        // :1168 (неинициализированный [Lib] → TypeError в fallback-пути).
        debug?.info?.('obsidian-scan: triggering fallback (bundle empty)');
        qs.trace?.pass('obsidianFallback'); // [Э0.3] счётчик фолбэк-цепочки
        // [STAGE 2 FIX] Direct call to obsidianScanMarkdownFiles —
        // no global search pane, no DOM parsing, no fragile 500ms sleep.
        // [Ф1 / гигиена] allTerms больше не вычисляется/передаётся (мёртвый параметр).
        const candidates = await this.obsidianScanMarkdownFiles(concepts, qs, opts.forceBook ?? qs.forceBook);
        if (candidates.length === 0) return bundle;

        // Build hits + shelf + cursor using existing helper.
        return this.obsidianBuildResult(candidates, concepts, bundle, Date.now(), opts.maxHits ?? this.host.DEFAULT_MAX_HITS);
    }
}
