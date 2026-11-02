import { assessRetrieval, searchRequirements, type RetrievalQuality } from './RetrievalQuality';
import { librarySourceFiles } from './LibrarySearchScope';
// ============================================================================
//  LibraryObsidianFallback.ts — [Э3.3 / модуль 14 карты §5.1] Аварийный
//  obsidian-фолбэк: терминальная ветка deep-контура при отсутствии
//  перевода/PDF (линейный O(n×m) скан .md по словам запроса).
//
//  КОНТРАКТ (оси режима, кросс-чек §4.1):
//   in : терминальная ветка deep при отсутствии перевода/PDF; вызывается
//        из DeepSearch (deepExtractPage/deepResolveChapterAndShelf) и
//        ShelfAssembly (resolvePdfAndAlternatives → extractNoteContent).
//   out: бандл obsidian-заметки (AltSource) в единой шкале полки [Э2].
//   рёбра: DeepSearch → здесь (узкий вход tryObsidianSearchFallback);
//          ShelfAssembly → extractNoteContent (достать текст заметки).
//   примечание: runObsidianSearch удалён ранее (UX на Android) — скан прямой.
// ============================================================================

import { App, TFile } from 'obsidian';
import { DebugLogger } from '../DebugLogger';
import { TranslationIndex } from './BodySearch';
import { buildMatchContextExcerpt, wbContainsStem, foldYo } from '../TextUtils';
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
            file: TFile; heading: string; matchedConcepts: number;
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

        // One source per hit. Never attribute five unrelated files to top1.
        const hitCount = Math.max(0, Math.min(5, Math.floor(maxHits)));
        for (const candidate of candidates.slice(0, hitCount)) {
            bundle.hits.push({
                noteName: candidate.file.basename, filePath: candidate.file.path,
                heading: candidate.heading, text: candidate.excerpt.slice(0, maxChars),
                source: 'section', retrievalQuality: candidate.retrievalQuality,
                tags: this.host.readTagsByPath(candidate.file.path),
            });
        }

        // Build shelf
        const shelf: ShelfEntry[] = candidates.map((c, i) => ({
            outlinePath: c.file.path,
            bookName: c.file.basename,
            heading: c.heading,
            headingRaw: '',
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
    ): Promise<Array<{
        file: TFile; heading: string; matchedConcepts: number;
        matchedTerms: string[]; score: number; excerpt: string; retrievalQuality?: RetrievalQuality;
    }>> {
        const debug = DebugLogger.lib;
        // [ВОЛНА 20 / ZERO-HIT CASCADE] durationMs в лог скана (раньше поля
        // не было — латентность терминального слоя была неизмерима).
        const tScan = Date.now();
        const candidates: Array<{
            file: TFile; heading: string; matchedConcepts: number;
            matchedTerms: string[]; score: number; excerpt: string; retrievalQuality?: RetrievalQuality;
        }> = [];

        const requirements = searchRequirements(concepts, qs);
        const query = qs?.roleTelemetry?.tokens.map(t => t.token).join(' ') ?? '';
        let rejectedLocalEvidence = 0;
        const mdFiles = librarySourceFiles(this.host, qs?.domains ?? []);
        let filesScanned = 0;
        for (const file of mdFiles) {
            qs?.execution?.check();
            if (qs?.execution?.needsYield()) await qs.execution.yield();
            // [LR-M6 FIX] Exclude .translations.md (covered by TranslationIndex),
            // .obsidian config, Templates folder. Раньше: только .obsidian + Templates.
            if (file.path.startsWith('.obsidian') || file.path.startsWith('Templates/')) continue;
            if (file.path.endsWith('.translations.md')) continue;
            if (file.path.startsWith('translations/')) continue;
            if (file.stat.size > 500000) continue;

            try {
                filesScanned++;
                const content = await this.host.app.vault.cachedRead(file);
                const lowContent = content.toLowerCase();

                let matchedConcepts = 0;
                const matchedTerms: string[] = [];
                // [FIX P3-19 = M3.3-класс / OVERHAUL] Два дефекта сборки хитов:
                // (а) matchedTerms.push ВНУТРИ some() — терм дублировался, если
                // совпадал у 2+ концептов (двойной учёт в сниппете/телеметрии);
                // (б) сырой includes без word-boundary/свёртки — «rat» матчился
                // в «transition», «газ» в «газета», ё-формы терялись. Теперь
                // wbContainsStem (та же морфология, что весь конвейер) +
                // дедуп термов Set-ом.
                const matchedTermSet = new Set<string>();
                for (const c of concepts) {
                    const conceptMatched = c.terms.some(t => {
                        const tl = foldYo(t.toLowerCase());
                        if (tl.length < 3) return false;
                        if (wbContainsStem(foldYo(lowContent), tl)) {
                            matchedTermSet.add(t);
                            return true;
                        }
                        return false;
                    });
                    if (conceptMatched) matchedConcepts++;
                }
                matchedTerms.push(...matchedTermSet);

                if (matchedConcepts === 0) continue;

                const headingMatch = content.match(/^#{1,6}\s+(.+)$/m);
                const heading = headingMatch?.[1] ?? file.basename;

                // indexOf(canonicalAlias) is -1 for an inflected match and
                // formerly clipped the beginning of the file instead of evidence.
                const retrievalQuality = assessRetrieval(heading, content, requirements, query);
                if (retrievalQuality.status !== 'direct') { rejectedLocalEvidence++; continue; }
                const excerpt = retrievalQuality.evidence || content.slice(0, 1200).trim();

                candidates.push({
                    file, heading, matchedConcepts, matchedTerms,
                    score: matchedConcepts * 10 + matchedTerms.length,
                    excerpt, retrievalQuality,
                });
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
        if (concepts.length === 0) return bundle;
        // Если уже что-то нашли — не перебиваем
        if (bundle.hits.length > 0) return bundle;

        // [Э0.1 / R-7b-class] optional-chaining — тот же класс дефекта, что и
        // :1168 (неинициализированный [Lib] → TypeError в fallback-пути).
        debug?.info?.('obsidian-scan: triggering fallback (bundle empty)');
        qs.trace?.pass('obsidianFallback'); // [Э0.3] счётчик фолбэк-цепочки
        // [STAGE 2 FIX] Direct call to obsidianScanMarkdownFiles —
        // no global search pane, no DOM parsing, no fragile 500ms sleep.
        // [Ф1 / гигиена] allTerms больше не вычисляется/передаётся (мёртвый параметр).
        const candidates = await this.obsidianScanMarkdownFiles(concepts, qs);
        if (candidates.length === 0) return bundle;

        // Build hits + shelf + cursor using existing helper.
        return this.obsidianBuildResult(candidates, concepts, bundle, Date.now(), opts.maxHits ?? this.host.DEFAULT_MAX_HITS);
    }
}
