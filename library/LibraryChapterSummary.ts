import { searchIncompleteDetails } from './SearchIncomplete';
// ============================================================================
//  LibraryChapterSummary.ts — Сводки глав: загрузка нескольких глав полки,
//  сводка текущей главы и сборка grounding-текста бандла.
//
//  КОНТРАКТ:
//   in : LibraryNavigator и ChatView → gatherChapterSummary /
//        gatherMultipleShelfChapters (summary-контур — вне golden-решётки
//        поиска); CursorNavigator.stepInBook → recomputeChapterRange (при
//        устаревшем/пустом availablePages или некорректных chapterFrom/To);
//        asGroundingText — из LibraryNavigator / ChatView / main.ts /
//        ContextAssembler.
//   out: LibraryBundle(summary) / grounding-строка; скоринг не меняется.
//   рёбра: ShelfAssembly ← chapterPageRange / checkNextChapterStart /
//        buildChapterPagesFromRange; InChapterSearch ← populateChapterCache;
//        BodyContour ← appendOutlineNoteFallback (fallback-hit из
//        outline-заметки, когда PDF/перевод недоступны).
// ============================================================================

import { TFile } from 'obsidian';
import { DebugLogger } from '../DebugLogger';
import type { LibraryBundle, LibraryCursor, LibraryHit, ShelfEntry } from './LibraryRetrieverTypes';
import type { LibraryRetriever } from './LibraryRetriever';

/**
 * [TASK 16 / F3 — AUDIT H-1] Дефолтный потолок страниц «Вся глава» (было:
 * вся длина availablePages). 35 > MAX_CHAPTER_SPAN (30) и > article-chunk
 * (15) — ни один реальный диапазон главы порогом не режется, а runaway-случай
 * «availablePages = вся книга» ограничен сверху.
 */
export const WHOLE_CHAPTER_MAX_PAGES_DEFAULT = 35;

/**
 * [TASK 16 / F3 — AUDIT H-1] pure-хелпер клампа исходных страниц «Вся глава».
 *
 * Диапазон валиден (многостраничный, объемлет currentPage) — страницы окна
 * [chapterFrom..chapterTo]; иначе — окно ±2 от currentPage (паритет
 * body-shelf-фолбэка; [R6 / P0-c] было ±10 — тащило чужой контент,
 * TX3). Вызывается ТОЛЬКО при ненадёжном recompute
 * (rangeUnreliable): надёжный курсор уже несёт availablePages ⊆ окна главы
 * (F2 на сборке курсора) — кламп для него no-op.
 *
 * @returns база страниц ДО порога maxPagesThreshold (порог — на вызывающем).
 */
export function clampWholeChapterSourcePages(
    availablePages: readonly number[],
    chapterFrom: number,
    chapterTo: number,
    currentPage: number,
): number[] {
    const base = [...(availablePages ?? [])];
    const from = chapterFrom;
    const to = chapterTo;
    const rangeValid = Number.isFinite(from) && Number.isFinite(to) && to > from
        && Number.isFinite(currentPage) && currentPage >= from && currentPage <= to;
    if (rangeValid) {
        const clamped = base.filter(p => p >= from && p <= to);
        // Пустое пересечение (availablePages вне окна — устаревший курсор) —
        // НЕ возвращаем base (это утекшая «вся книга»): падаем в окно ±2.
        if (clamped.length > 0) return clamped;
    }
    // [R6 / P0-c] Окно расширения ±10 → ±2: границы глав неточны на ±1–3
    // страницы (KH-6) — окно 2 покрывает стык; ±10 тащил чужой контент.
    const window = 2;
    const lo = Math.max(1, currentPage - window);
    const hi = currentPage + window;
    const windowed = base.filter(p => p >= lo && p <= hi);
    return windowed.length > 0 ? windowed : [currentPage];
}

export class LibraryChapterSummary {
    constructor(public readonly host: LibraryRetriever) {}

    async gatherMultipleShelfChapters(
        cursor: LibraryCursor, indices: number[],
        opts: { pageMaxChars?: number; maxTotalChars?: number } = {},
    ): Promise<LibraryBundle> {
        const debug = DebugLogger.lib;
        const bundle: LibraryBundle = { note: null, hits: [], source: 'none', cursor };
        if (!cursor?.shelf || indices.length === 0) return bundle;

        const maxCharsPerPage = opts.pageMaxChars ?? 50000;
        const maxTotalChars = opts.maxTotalChars ?? 200000;
        const contentCache = new Map<string, string>();

        let totalChars = 0;
        const shelf = cursor.shelf.map(s => ({ ...s }));
        const pdfReady = this.host.ensurePdfHelper();
        const appendNote = async (entry: ShelfEntry, link: { linktext: string; page: number; raw: string } | null) => {
            const remaining = Math.max(0, maxTotalChars - totalChars);
            if (!remaining) return;
            const before = bundle.hits.length;
            await this.host.bodyContour.appendOutlineNoteFallback(bundle, entry, link, Math.min(maxCharsPerPage, remaining));
            for (const hit of bundle.hits.slice(before)) {
                hit.text = hit.text.slice(0, Math.max(0, maxTotalChars - totalChars));
                totalChars += hit.text.length;
            }
        };

        for (const idx of indices) {
            if (idx < 0 || idx >= shelf.length) continue;
            const entry = shelf[idx];
            if (totalChars >= maxTotalChars) break;

            if (!pdfReady) {
                await appendNote(entry, null);
                continue;
            }

            // [ВОЛНА 12 / COMPARE-BODY] Запись body-канала (transFilePath — поле
            // волны 11): глава по СОБСТВЕННЫМ данным записи. Прежний путь выводил
            // PDF/границы заново из outline-заметки, а page body-записи — страница
            // МЭТЧА (середина главы): приоритеты 0–3 chapterPageRange (page ===) не
            // матчатся, priority 4 (linktext) ведёт в ПЕРВУЮ главу PDF. Отказ —
            // per-entry outline-note fallback (A-2/A-3/A-4), цикл продолжается.
            if (entry.transFilePath) {
                const before = bundle.hits.length;
                const res = await this.gatherBodyChapterForCompare(
                    bundle, entry, { totalChars, maxCharsPerPage: Math.min(maxCharsPerPage, maxTotalChars - totalChars), maxTotalChars },
                );
                for (const hit of bundle.hits.slice(before)) {
                    hit.text = hit.text.slice(0, Math.max(0, maxTotalChars - totalChars));
                    totalChars += hit.text.length;
                }
                if (res) {
                    if (res.hit) {
                        bundle.hits.push(res.hit);
                        totalChars += res.addedChars;
                    }
                    if (res.stop) break;
                }
                continue;
            }

            let link: { linktext: string; page: number; raw: string } | null = null;
            if (entry.pdfLinktext && entry.page !== undefined && entry.rawCite) {
                link = { linktext: entry.pdfLinktext, page: entry.page, raw: entry.rawCite };
            } else {
                link = await this.host.extractPdfLink(
                    entry.outlinePath, entry.heading, entry.headingRaw || '', contentCache
                );
                if (link) {
                    entry.pdfLinktext = link.linktext;
                    entry.page = link.page;
                    entry.rawCite = link.raw;
                }
            }
            if (!link) {
                entry.hasTranslation = false;
                await appendNote(entry, null);
                continue;
            }

            // resolvePdfFile (4 стратегии) вместо getFirstLinkpathDest:
            // basename-овые pdfLinktext («Book.pdf» без пути) не резолвятся
            // стандартным способом. Тот же резолв, что в
            // gatherBodySwitchToIndex (там — кешированный вариант).
            const pdfFile = this.host.resolvePdfFile(link.linktext, entry.outlinePath);
            if (!(pdfFile instanceof TFile)) {
                // PDF не найден — outline-note fallback.
                entry.hasTranslation = false;
                await appendNote(entry, link);
                continue;
            }
            const transFile = await this.host.pdfHelper.findTranslationFile(pdfFile);
            if (!transFile) {
                // Нет transFile — outline-note fallback.
                entry.hasTranslation = false;
                await appendNote(entry, link);
                continue;
            }
            entry.hasTranslation = true;

            // entry.heading — для disambiguation диапазона глав.
            const range = await this.host.shelfAssembly.chapterPageRange(entry.outlinePath, link, contentCache, entry.heading);
            const availFull = new Set(await this.host.pdfHelper.getAvailablePages(transFile));

            // Единый buildChapterPagesFromRange (расширение границ —
            // checkNextChapterStart).
            let extendedPages: number[] = [];
            // [S2-B / KH-6] Корректирующий сигнал фазы 1 (глава кончается
            // раньше: заголовок следующей вверху toInclusive).
            let boundaryCorrectedTo: number | undefined;
            if (range?.nextHeading) {
                const nextCheck = await this.host.shelfAssembly.checkNextChapterStart(range, transFile, pdfFile);
                extendedPages = nextCheck.extendedPages;
                boundaryCorrectedTo = nextCheck.correctedTo;
            }
            const rangeResult = this.host.shelfAssembly.buildChapterPagesFromRange(range, link, availFull, extendedPages, boundaryCorrectedTo);
            const from = rangeResult.from;
            const to = rangeResult.to;
            const chapterPages = rangeResult.chapterPages;
            entry.pageFrom = from;
            entry.pageTo = to;
            entry.pageCount = chapterPages.length;

            if (chapterPages.length === 0) { await appendNote(entry, link); continue; }

            // heading проходит через headingForExtraction: fake-заголовки
            // «Body match (стр. N)» отбрасываются (→ undefined).
            const pageTextMap = await this.host.pdfHelper.getTranslationForPages(
                transFile, chapterPages, pdfFile, this.host.headingForExtraction(entry.heading),
            );
            if (pageTextMap.size === 0) { await appendNote(entry, link); continue; }

            const parts: string[] = [];
            let chapterChars = 0;
            for (const p of chapterPages) {
                const txt = pageTextMap.get(p);
                if (!txt || !txt.trim()) continue;
                const clipped = this.host.clip(txt, maxCharsPerPage);
                parts.push(`[стр. ${p}]\n${clipped}`);
                chapterChars += clipped.length;
                if (totalChars + chapterChars > maxTotalChars) break;
            }
            if (parts.length === 0) { await appendNote(entry, link); continue; }

            const chapterText = parts.join('\n\n');
            if (totalChars + chapterText.length > maxTotalChars) {
                const remaining = maxTotalChars - totalChars;
                if (remaining < 500) break;
                const truncatedMarker = '\n\n[…остальные страницы этой главы не вошли в лимит…]';
                const truncated = chapterText.slice(0, Math.max(0, remaining - truncatedMarker.length)) + truncatedMarker;
                bundle.hits.push({
                    noteName: entry.bookName, filePath: entry.outlinePath, heading: entry.heading,
                    text: truncated, source: 'pdf',
                    pdfName: link.linktext, pdfPage: chapterPages[0], rawCite: link.raw,
                });
                totalChars += truncated.length;
                break;
            }

            bundle.hits.push({
                noteName: entry.bookName, filePath: entry.outlinePath, heading: entry.heading,
                text: chapterText, source: 'pdf',
                pdfName: link.linktext, pdfPage: chapterPages[0], rawCite: link.raw,
            });
            totalChars += chapterText.length;
        }

        // A manually selected weak candidate may be read for comparison,
        // but its mere presence on the shelf does not verify its relevance.
        for (const hit of bundle.hits) {
            const entry = shelf.find(e => e.outlinePath === hit.filePath && e.heading === hit.heading);
            if (entry?.isWeakAlternative) hit.retrievalQuality = {
                status: 'unverified', matched: [], weak: [],
                missing: cursor.searchRequirements?.map(r => r.source) ?? [],
                topicAligned: false, reason: 'candidate-not-verified', evidence: '',
            };
        }
        if (bundle.hits.length > 0) bundle.source = 'library';
        bundle.cursor = { ...cursor, shelf };
        return bundle;
    }


    /**
     * [ВОЛНА 12 / COMPARE-BODY] Прямой загрузчик ГЛАВЫ body-записи для
     * multi-select compare (маршрут по ДАННЫМ записи — transFilePath, прецедент
     * gatherBodyChapterSwitch волны 11). Границы — entry.pageFrom..pageTo
     * (fallback entry.page), кламп MAX_CHAPTER_SPAN — тот же предел, что у
     * outline-пути. PDF не гейтит загрузку (A-6): getTranslationForPages
     * резолвит PDF сам из frontmatter перевода.
     *
     * Бюджет — семантика outline-ветки цикла дословно: остановка добавления
     * страниц при превышении, маркер усечения при remaining >= 500,
     * порог remaining < 500 — без хита со stop=true.
     *
     * Отказы (A-2 transFile не найден / A-3 ошибка чтения / A-4 все страницы
     * пусты) — per-entry: appendOutlineNoteFallback для ЭТОЙ записи,
     * возврат null; вызывающий учитывает добавленный текст в общем бюджете.
     */
    private async gatherBodyChapterForCompare(
        bundle: LibraryBundle,
        entry: ShelfEntry,
        budget: { totalChars: number; maxCharsPerPage: number; maxTotalChars: number },
    ): Promise<{ hit: LibraryHit | null; addedChars: number; stop: boolean } | null> {
        const debug = DebugLogger.lib;

        // Источник истины — путь translation-файла из САМОЙ записи (RT-2/BC-3).
        let transFile: TFile | null = null;
        try {
            const f = this.host.app.vault.getAbstractFileByPath(entry.transFilePath!);
            if (f instanceof TFile) transFile = f;
        } catch { /* non-fatal: невалидный путь записи → фолбэк (A-2) */ }
        if (!transFile) {
            debug?.warn?.('[ВОЛНА 12 / COMPARE-BODY] compare: transFile missing', {
                path: entry.transFilePath, heading: entry.heading.slice(0, 50),
            });
            await this.host.bodyContour.appendOutlineNoteFallback(
                bundle, entry, this.bodyCompareFallbackLink(entry), budget.maxCharsPerPage,
            );
            return null;
        }

        // Диапазон главы — из записи (outline-резолв body-канала), кламп
        // MAX_CHAPTER_SPAN — тот же предел, что у outline-пути (A-5/A-7/A-10).
        const from = Math.max(1, entry.pageFrom ?? entry.page ?? 1);
        const rawTo = Math.max(entry.pageTo ?? entry.page ?? from, from);
        const to = Math.min(rawTo, from + this.host.MAX_CHAPTER_SPAN);
        const chapterPages: number[] = [];
        for (let p = from; p <= to; p++) chapterPages.push(p);

        // PDF — для цитат/айди; при неудаче загрузка НЕ гейтится (A-6).
        let pdfFile: TFile | null = null;
        try {
            if (entry.pdfLinktext) {
                pdfFile = this.host.resolvePdfFileCached(entry.pdfLinktext, entry.outlinePath);
            }
        } catch { /* non-fatal */ }
        if (!(pdfFile instanceof TFile)) pdfFile = null;

        let pageTextMap: Map<number, string>;
        try {
            pageTextMap = await this.host.pdfHelper.getTranslationForPages(
                transFile, chapterPages, pdfFile ?? undefined,
                this.host.headingForExtraction(entry.heading),
            );
        } catch (e) {
            debug?.warn?.('[ВОЛНА 12 / COMPARE-BODY] compare: page fetch failed (non-fatal)', {
                error: e instanceof Error ? e.message : String(e),
                from, to,
            });
            await this.host.bodyContour.appendOutlineNoteFallback(
                bundle, entry, this.bodyCompareFallbackLink(entry), budget.maxCharsPerPage,
            );
            return null;
        }

        // Сборка с бюджетом — семантика outline-ветки цикла (страницы
        // добавляются, пока влезают; пустые отсеиваются по факту чтения).
        const parts: string[] = [];
        let chapterChars = 0;
        let firstPage: number | null = null;
        for (const p of chapterPages) {
            const txt = pageTextMap.get(p);
            if (!txt || !txt.trim()) continue;
            if (firstPage === null) firstPage = p;
            const clipped = this.host.clip(txt, budget.maxCharsPerPage);
            parts.push(`[стр. ${p}]\n${clipped}`);
            chapterChars += clipped.length;
            if (budget.totalChars + chapterChars > budget.maxTotalChars) break;
        }
        if (parts.length === 0 || firstPage === null) {
            debug?.warn?.('[ВОЛНА 12 / COMPARE-BODY] compare: all chapter pages empty', {
                from, to, path: entry.transFilePath,
            });
            await this.host.bodyContour.appendOutlineNoteFallback(
                bundle, entry, this.bodyCompareFallbackLink(entry), budget.maxCharsPerPage,
            );
            return null;
        }

        // Пометки записи — как outline-ветка (глава загружена, границы актуальны).
        entry.hasTranslation = true;
        entry.pageFrom = from;
        entry.pageTo = to;
        entry.pageCount = chapterPages.length;

        const chapterText = parts.join('\n\n');
        if (budget.totalChars + chapterText.length > budget.maxTotalChars) {
            const remaining = budget.maxTotalChars - budget.totalChars;
            if (remaining < 500) return { hit: null, addedChars: 0, stop: true };
            const truncatedMarker = '\n\n[…остальные страницы этой главы не вошли в лимит…]';
            const truncated = chapterText.slice(0, Math.max(0, remaining - truncatedMarker.length)) + truncatedMarker;
            return {
                hit: {
                    noteName: entry.bookName,
                    filePath: entry.outlinePath,
                    heading: entry.heading,
                    text: truncated,
                    source: 'pdf',
                    pdfName: entry.pdfLinktext,
                    pdfPage: firstPage,
                    rawCite: entry.rawCite,
                },
                addedChars: truncated.length,
                stop: true,
            };
        }

        return {
            hit: {
                noteName: entry.bookName,
                filePath: entry.outlinePath,
                heading: entry.heading,
                text: chapterText,
                source: 'pdf',
                pdfName: entry.pdfLinktext,
                pdfPage: firstPage,
                rawCite: entry.rawCite,
            },
            addedChars: chapterText.length,
            stop: false,
        };
    }

    /** [ВОЛНА 12 / COMPARE-BODY] Ссылка-заглушка для outline-note fallback
     * body-записи: данные САМОЙ записи (pdfLinktext/page/rawCite). */
    private bodyCompareFallbackLink(entry: ShelfEntry): { linktext: string; page: number; raw: string } {
        return {
            linktext: entry.pdfLinktext ?? '',
            page: entry.page ?? entry.pageFrom ?? 1,
            raw: entry.rawCite ?? '',
        };
    }


    async gatherChapterSummary(
        cursor: LibraryCursor,
        opts: { pageMaxChars?: number; maxPagesThreshold?: number; maxChapterChars?: number } = {},
    ): Promise<LibraryBundle> {
        const cacheGeneration = this.host.chapterCacheGeneration;
        // Конвейер из 3 подшагов: ресурсы → страницы → сборка.
        const debug = DebugLogger.lib;
        const bundle: LibraryBundle = { note: null, hits: [], source: 'none', cursor };

        // Пересчитать диапазон главы ПЕРЕД использованием cursor.availablePages:
        // он зафиксирован на момент deepExtractPage и мог устареть (outline .md
        // отредактирован после создания курсора).
        const recomputed = await this.recomputeChapterRange(cursor);
        const effectiveCursor: LibraryCursor = recomputed
            ? { ...cursor, ...recomputed }
            : cursor;
        const fallbackToNote = async (): Promise<LibraryBundle> => {
            const entry = effectiveCursor.shelf?.[effectiveCursor.currentIndex] ?? {
                outlinePath: effectiveCursor.outlinePath, bookName: effectiveCursor.bookName,
                heading: effectiveCursor.heading, score: 0,
            };
            const maxChars = Math.min(opts.pageMaxChars ?? 50000, opts.maxChapterChars ?? 200000);
            await this.host.bodyContour.appendOutlineNoteFallback(bundle, entry, null, maxChars);
            if (bundle.hits.length) bundle.cursor = { ...effectiveCursor, rawCite: `[[${entry.outlinePath}]]` };
            return bundle;
        };
        if (recomputed) {
            debug.info('gatherChapterSummary: recomputed chapter range', {
                oldPages: cursor.availablePages.length,
                newPages: recomputed.availablePages.length,
                oldFrom: cursor.chapterFrom, oldTo: cursor.chapterTo,
                newFrom: recomputed.chapterFrom, newTo: recomputed.chapterTo,
            });
        }

        // Подшаг 1: резолв PDF + перевода + исходных страниц.
        // [TASK 16 / F3 — AUDIT H-1] rangeUnreliable: recompute не смог
        // пересчитать границы (нет outline / headings пусты) — доступные
        // страницы курсора могут быть «вся книга» (легаси-курсоры, книги без
        // outline): summaryResolveResources клампит их окном главы/якоря.
        const resolveResult = await this.summaryResolveResources(
            effectiveCursor, opts, recomputed === null,
        );
        if (!resolveResult) return fallbackToNote();
        const { pdfFile, transFile, pages } = resolveResult;

        // Подшаг 2: загрузка текстов (первая/последняя — с semantic, средние — без).
        const pageTextMap = await this.summaryLoadPages(effectiveCursor, pages, transFile, pdfFile);
        if (pageTextMap.size === 0) return fallbackToNote();

        // Заполнить кеш текста глав (populateChapterCache): последующие
        // курсорные операции не перечитывают translation-файл для тех же
        // страниц. Живые потребители кеша — MultiPage / searchWithinChapter.
        this.host.inChapter.populateChapterCache(effectiveCursor, pageTextMap, cacheGeneration);

        // Подшаг 3: сборка бандла с токен-бюджетом.
        const result = this.summaryAssemble(effectiveCursor, opts, pages, pageTextMap, bundle);
        // Пометить загруженные страницы просмотренными + главу — загруженной
        // в историю: follow-up использует историю вместо перезагрузки главы.
        if (result.cursor) {
            result.cursor = {
                ...result.cursor,
                viewedPages: [...pages].sort((a, b) => a - b),
                chapterLoadedInHistory: true,
            };
        }
        return result;
    }


    /**
     * Пересчитать диапазон главы из outline .md.
     *
     * Вызыватели — gatherChapterSummary и CursorNavigator.stepInBook: свежий
     * диапазон вместо устаревшего cursor.availablePages. Страницы [from..to]
     * без фильтра по переведённым (buildChapterPagesFromRange с пустым Set).
     *
     * @returns { availablePages, chapterFrom, chapterTo } или null (outline
     *          не найден / headings пусты) — caller остаётся на
     *          cursor.availablePages.
     */
    public async recomputeChapterRange(
        cursor: LibraryCursor,
    ): Promise<{ availablePages: number[]; chapterFrom: number; chapterTo: number } | null> {
        try {
            if (!cursor.outlinePath || !cursor.pdfLinktext) return null;
            if (cursor.currentPage === undefined || cursor.currentPage === null) return null;

            const contentCache = new Map<string, string>();
            const link = { linktext: cursor.pdfLinktext, page: cursor.chapterFrom ?? cursor.currentPage, raw: '' };
            const range = await this.host.shelfAssembly.chapterPageRange(
                cursor.outlinePath, link, contentCache, cursor.heading,
            );
            if (!range) return null;

            // Единый buildChapterPagesFromRange (без фильтра avail).
            const result = this.host.shelfAssembly.buildChapterPagesFromRange(range, link, new Set());
            const chapterPages = result.chapterPages;
            if (chapterPages.length === 0) return null;

            DebugLogger.lib?.debug?.('recomputeChapterRange: success', {
                outlinePath: cursor.outlinePath.split('/').pop(),
                heading: cursor.heading?.slice(0, 50),
                from: result.from, to: result.to,
                chapterPagesCount: chapterPages.length,
                oldAvailablePages: cursor.availablePages.length,
            });

            return {
                availablePages: chapterPages,
                chapterFrom: result.from,
                chapterTo: result.to,
            };
        } catch (e) {
            DebugLogger.lib?.debug?.('recomputeChapterRange: failed (non-fatal)', {
                error: e instanceof Error ? e.message : String(e),
                outlinePath: cursor.outlinePath,
            });
            return null;
        }
    }

    // ── Подшаг 1: резолв ресурсов ────────────────

    private async summaryResolveResources(
        cursor: LibraryCursor,
        opts: { maxPagesThreshold?: number },
        rangeUnreliable = false,
    ): Promise<{ pdfFile: TFile; transFile: TFile; pages: number[] } | null> {
        const debug = DebugLogger.lib;

        if (!this.host.ensurePdfHelper()) return null;
        const pdfFile = this.host.resolvePdfFileCached(cursor.pdfLinktext, cursor.outlinePath);
        if (!(pdfFile instanceof TFile)) return null;
        const transFile = await this.host.pdfHelper.findTranslationFile(pdfFile);
        if (!transFile) return null;

        // Исходные страницы: body-shelf entry без outline-резолва (fake
        // heading «Body match (») — окно ±2 вокруг currentPage, иначе
        // доступные страницы (до maxPagesThreshold).
        const isBodyShelfWithoutOutline = cursor.isBodyShelf
            && (cursor.chapterFrom === cursor.chapterTo)
            && (cursor.heading?.startsWith('Body match ('));

        let sourcePages: number[];
        if (isBodyShelfWithoutOutline) {
            // [R6 / P0-c] Окно ±10 → ±2 (границы неточны на ±1–3 стр., KH-6;
            // ±10 тащил чужой контент — TX3).
            const window = 2;
            const lo = Math.max(1, cursor.currentPage - window);
            const hi = cursor.currentPage + window;
            sourcePages = cursor.availablePages.filter(p => p >= lo && p <= hi);
            if (sourcePages.length === 0) sourcePages = [cursor.currentPage];
            debug.info('gatherChapterSummary: body-shelf without outline, window', {
                currentPage: cursor.currentPage, pagesInWindow: sourcePages.length,
            });
        } else {
            // [TASK 16 / F3 — AUDIT H-1] «Вся глава» больше НЕ превращается в
            // «вся книга». Прежняя else-ветка брала availablePages целиком
            // (дефолт maxPages = ВСЯ длина) — при неудачном recompute у
            // body-курсора книги без outline это была вся книга: бюджет
            // 50К симв. резал её до случайного окна с подписью «Вся глава».
            // Теперь при ненадёжном диапазоне: кламп окном [chapterFrom..
            // chapterTo], если оно валидно и объемлет currentPage; иначе —
            // окно ±2 от currentPage (паритет body-shelf-фолбэка выше).
            // Дефолтный порог — 35 страниц (главы ≤ MAX_CHAPTER_SPAN=30,
            // article-chunk'и ≤ 15: порог не режет ни один реальный диапазон).
            let base = cursor.availablePages;
            if (rangeUnreliable) {
                base = clampWholeChapterSourcePages(
                    cursor.availablePages, cursor.chapterFrom, cursor.chapterTo, cursor.currentPage,
                );
                debug.info('gatherChapterSummary: F3 clamp', {
                    chapterFrom: cursor.chapterFrom, chapterTo: cursor.chapterTo,
                    currentPage: cursor.currentPage, pagesKept: base.length,
                });
            }
            const maxPages = opts.maxPagesThreshold ?? WHOLE_CHAPTER_MAX_PAGES_DEFAULT;
            sourcePages = base.slice(0, maxPages);
        }
        let pages = sourcePages;

        // Расширение границ главы.
        try {
            const contentCache = new Map<string, string>();
            const range = await this.host.shelfAssembly.chapterPageRange(
                cursor.outlinePath,
                { linktext: cursor.pdfLinktext, page: cursor.chapterFrom },
                contentCache, cursor.heading,
            );
            if (range?.nextHeading) {
                const availFull = new Set(await this.host.pdfHelper.getAvailablePages(transFile));
                const nextCheck = await this.host.shelfAssembly.checkNextChapterStart(range, transFile, pdfFile);
                for (const ep of nextCheck.extendedPages) {
                    if (!pages.includes(ep) && (availFull.size === 0 || availFull.has(ep))) pages.push(ep);
                }
                // [S2-B / KH-6] Коррекция границы (фаза 1: заголовок следующей
                // главы вверху toInclusive → страницы ЗА correctedTo — чужие).
                // Гард «не опустошать»: если фильтр съедает все страницы
                // (курсор уже за честной границей — вырожденный случай),
                // доверяем курсору, а не пустому результату.
                if (nextCheck.correctedTo !== undefined) {
                    const filtered = pages.filter(p => p <= nextCheck.correctedTo!);
                    if (filtered.length > 0 && filtered.length !== pages.length) {
                        DebugLogger.lib?.info?.('summaryResolveResources: [KH-6] boundary correction trimmed pages', {
                            correctedTo: nextCheck.correctedTo,
                            removed: pages.length - filtered.length,
                        });
                        pages = filtered;
                    }
                }
            }
        } catch (e) { DebugLogger.lib?.debug?.('non-fatal', { error: e instanceof Error ? e.message : String(e) }); }

        return { pdfFile, transFile, pages };
    }

    // ── Подшаг 2: загрузка страниц ───────────────────────

    private async summaryLoadPages(
        cursor: LibraryCursor, pages: number[],
        transFile: TFile, pdfFile: TFile,
    ): Promise<Map<number, string>> {
        const debug = DebugLogger.lib;
        const headingForExtract = this.host.headingForExtraction(cursor.heading);
        const sortedPages = pages.slice().sort((a, b) => a - b);
        const firstPage = sortedPages[0];
        const lastPage = sortedPages[sortedPages.length - 1];

        // Первая/последняя страницы — с semantic extraction; средние — без.
        const pagesWithHeading = pages.filter(p => p === firstPage || p === lastPage);
        const pagesWithoutHeading = pages.filter(p => p !== firstPage && p !== lastPage);

        debug.info('gatherChapterSummary: semantic strategy', {
            totalPages: pages.length, firstPage, lastPage,
            pagesWithSemantic: pagesWithHeading.length,
            pagesWithoutSemantic: pagesWithoutHeading.length,
        });

        const pageTextMap = new Map<number, string>();

        if (pagesWithHeading.length > 0) {
            const map1 = await this.host.pdfHelper.getTranslationForPages(
                transFile, pagesWithHeading, pdfFile, headingForExtract, false,
            );
            for (const [k, v] of map1) pageTextMap.set(k, v);
        }

        if (pagesWithoutHeading.length > 0) {
            const map2 = await this.host.pdfHelper.getTranslationForPages(
                transFile, pagesWithoutHeading, pdfFile, headingForExtract, true,
            );
            for (const [k, v] of map2) pageTextMap.set(k, v);
        }

        return pageTextMap;
    }

    // ── Подшаг 3: сборка бандла ──────────────────

    private summaryAssemble(
        cursor: LibraryCursor,
        opts: { pageMaxChars?: number; maxChapterChars?: number },
        pages: number[],
        pageTextMap: Map<number, string>,
        bundle: LibraryBundle,
    ): LibraryBundle {
        const debug = DebugLogger.lib;
        const maxCharsPerPage = opts.pageMaxChars ?? this.host.DEEP_PAGE_DEFAULT_MAX_CHARS;
        const maxChapterChars = opts.maxChapterChars
            ?? (this.host.plugin as any).settings?.maxChapterChars ?? 50000;

        const parts: string[] = [];
        let totalChars = 0;

        const sortedByCloseness = pages.slice().sort((a, b) =>
            Math.abs(a - cursor.currentPage) - Math.abs(b - cursor.currentPage),
        );

        const includedPages: number[] = [];
        for (const p of sortedByCloseness) {
            const txt = pageTextMap.get(p);
            if (!txt || !txt.trim()) continue;
            const clipped = this.host.clip(txt, maxCharsPerPage);
            const partText = `[стр. ${p}]\n${clipped}`;
            if (totalChars + partText.length > maxChapterChars && parts.length > 0) {
                debug.info('gatherChapterSummary: budget exhausted', {
                    totalChars, maxChapterChars, pagesIncluded: parts.length,
                });
                break;
            }
            parts.push(partText);
            includedPages.push(p);
            totalChars += partText.length;
        }

        if (parts.length === 0) return bundle;

        includedPages.sort((a, b) => a - b);
        parts.sort((a, b) => {
            const pa = parseInt(a.match(/стр\. (\d+)/)?.[1] ?? '0');
            const pb = parseInt(b.match(/стр\. (\d+)/)?.[1] ?? '0');
            return pa - pb;
        });

        bundle.hits.push({
            noteName: cursor.bookName, filePath: cursor.outlinePath, heading: cursor.heading,
            text: parts.join('\n\n'), source: 'pdf',
            pdfName: cursor.pdfLinktext, pdfPage: cursor.currentPage, rawCite: cursor.rawCite,
        });
        bundle.source = 'library';
        bundle.cursor = cursor;
        return bundle;
    }

    // ── форматирование для LLM ────────────────────────────────────────────────


    asGroundingText(bundle: LibraryBundle, maxChars = this.host.DEFAULT_MAX_CHARS): string {
        if (bundle?.cursor?.shelfOnly && !bundle.hits.length && bundle.cursor.shelf.length) {
            const message = '[Подтверждённый фрагмент для ответа не загружен. На полке доступны кандидаты для ручной проверки.]';
            const limit = Number.isFinite(maxChars) && maxChars > 0 ? maxChars : message.length;
            (bundle as any).__groundingTruncated = message.length > limit;
            return message.slice(0, limit);
        }
        if (!bundle || bundle.source === 'none' || bundle.hits.length === 0) return '';

        // [FIX P1-4 / OVERHAUL] Лимит — ДЕЙСТВИТЕЛЬНО жёсткий, для ВСЕХ бандлов.
        // Прежде cursor-бандлы (все успешные deep-сессии: resolveLibraryVariable
        // ставит deepMode:true → bundle.cursor всегда есть) получали
        // MAX_SAFE_INTEGER при заявленном в UI/доке «hard limit» — rich-полка
        // (первая + 3 контекстные страницы × pageMaxChars ≈ 200K симв.)
        // уходила в промпт целиком → переполнение контекста провайдера
        // (кейс DeepSeek 64K из собственного комментария кода).
        // По-страничная нарезка остаётся за pageMaxChars (глубина), общий
        // бюджет промпта — за libraryContextMaxChars (ширина): два
        // независимых рычага, оба честно работают.
        const effectiveMax = Number.isFinite(maxChars) && maxChars > 0 ? maxChars : Number.MAX_SAFE_INTEGER;
        let didTruncate = false;

        const parts: string[] = [];
        if (bundle.note) parts.push(`[Тема: «${bundle.note.basename}» — главы из литературы]`);
        for (const incomplete of searchIncompleteDetails(bundle.searchIncomplete)) {
            parts.push(incomplete.reason === 'provider-timeout'
                ? '[Поиск по оглавлениям не ответил вовремя; найденные источники могут быть неполными.]'
                : incomplete.reason === 'provider-error'
                ? '[Поиск по оглавлениям завершился с ошибкой; найденные источники могут быть неполными.]'
                : incomplete.reason === 'translation-error'
                ? '[Некоторые переводы не удалось прочитать; их страницы не проверены.]'
                : incomplete.reason.startsWith('book-')
                ? '[Текст выбранной книги доступен не полностью; отсутствие материала в книге не подтверждено.]'
                : incomplete.reason === 'parent-incomplete'
                ? '[Часть глав, найденных через родительские понятия, не удалось полностью проверить; отсутствие других результатов не подтверждено.]'
                : '[При поиске по переводам проверены не все доступные файлы; отсутствие других результатов не подтверждено.]');
        }
        if (bundle.comparisonParticipants?.length === 2) {
            const [a, b] = bundle.comparisonParticipants;
            parts.push(bundle.additionalNotFound
                ? `[Запрос сравнивает «${a}» и «${b}»; один из участников не подтверждён найденными источниками.]`
                : `[Запрос сравнивает «${a}» и «${b}» — используйте оба приведённых источника для сравнения.]`);
        }

        for (const h of bundle.hits) {
            // Cite the source actually read: a Markdown note must not be
            // attributed to the PDF whose translation was unavailable.
            const cite = h.source === 'pdf' && h.pdfName
                ? this.host.makeCiteWithAlias(h.pdfName, h.pdfPage ?? 0)
                : h.rawCite || `[[${h.filePath}]]`;
            const tableTag = h.text && h.text.includes('[Строка ') ? ' (таблица)' : '';
            // Очистить heading от wikilink: в wikilink «p.767» — номер страницы
            // КНИГИ, а в cite/тексте «стр. 799» — PDF-страница; LLM видел оба
            // номера и цитировал не тот. Без wikilink остаётся только
            // PDF-страница.
            const cleanHeading = (h.heading || '')
                .replace(/\[\[[^\]]*\]\]/g, '')
                .replace(/\s+/g, ' ')
                .trim();
            // Формат строки: «▸ Heading — [[cite]]:» — cite уже содержит
            // «стр. N», номер страницы не дублируется; tableTag — суффикс
            // heading'а.
            const q = h.retrievalQuality;
            const partial = q?.reason === 'species-conflict' ? 'Слабый источник: указан другой вид; не используйте его как подтверждение запроса.\n'
                : q?.reason === 'opposite-direction' ? 'Слабый источник: направление показателя противоречит запросу.\n'
                : q?.reason === 'heading-only' ? 'Тема указана в заголовке; соответствие самого фрагмента не подтверждено.\n'
                : q?.status === 'partial' ? `Частично соответствующий источник. Не подтверждены условия: ${q.missing.join(', ')}.\n`
                : q?.status === 'incidental' ? 'Слабый источник: тема упомянута косвенно, её соответствие не подтверждено.\n'
                : q?.status === 'unverified' ? 'Слабый источник: соответствие запросу не подтверждено; проверьте содержание самостоятельно.\n' : '';
            const missingAspects = h.retrievalQuality?.aspectMissing ?? [];
            const aspects = missingAspects.length
                ? `Запрошенные аспекты не подтверждены в проверенном фрагменте: ${missingAspects.join(', ')}.\n` : '';
            const noteContext = h.outlineNoteFallback
                ? `[Заметка без перевода PDF — используется содержимое outline-заметки. Разделы заметки могут описывать разные темы${h.outlineEvidenceHeading ? `; подтверждённый раздел: «${h.outlineEvidenceHeading}»` : ''}.]\n`
                : '';
            // Ordinary PDF retrieval can return several individually marked
            // pages in one hit. Each page needs its own citation in the prompt.
            const pageMarkers = h.source === 'pdf' && h.pdfName
                ? [...h.text.matchAll(/^\[стр\.\s*(\d+)\]\s*$/gm)] : [];
            if (pageMarkers.length > 1 && pageMarkers[0].index === 0) {
                for (let i = 0; i < pageMarkers.length; i++) {
                    const marker = pageMarkers[i];
                    const page = Number(marker[1]);
                    const text = h.text.slice(marker.index! + marker[0].length,
                        pageMarkers[i + 1]?.index ?? h.text.length).trim();
                    if (!text || !Number.isInteger(page) || page < 1) continue;
                    const pageCite = this.host.makeCiteWithAlias(h.pdfName!, page);
                    parts.push(`${partial}${aspects}▸ ${cleanHeading}${tableTag} — ${pageCite}:\n${noteContext}${text}`);
                }
            } else {
                parts.push(`${partial}${aspects}▸ ${cleanHeading}${tableTag} — ${cite}:\n${noteContext}${h.text}`);
            }
        }

        // Cross-book references: другие книги полки (не текущая) с match по
        // main word — упомянуть top-3. Фильтр по mainConcept.terms (через
        // shelfEntry.matchedTerms) — не случайные книги. Блок идёт сразу за
        // выписками, перед cursor info (pagination/shelf count — в конце).
        if (bundle.cursor?.mainConcept && bundle.cursor?.shelf) {
            const mainTerms = bundle.cursor.mainConcept.flatMap(c => c.terms);
            const otherBooks = bundle.cursor.shelf
                .filter(s => s.bookName !== bundle.cursor!.bookName)
                .filter(s => s.matchedTerms?.some(t => mainTerms.includes(t)))
                .slice(0, 3); // top 3 other books
            if (otherBooks.length > 0) {
                const bookList = otherBooks
                    .map(b => `«${b.bookName}» (${b.heading?.slice(0, 40) ?? ''})`)
                    .join(', ');
                parts.push(
                    `Другие книги с упоминанием темы: ${bookList}. ` +
                    `Выберите на полке (📚) для переключения.`,
                );
            }
        }

        if (bundle.cursor) {
            const c = bundle.cursor;
            const noteOnly = bundle.hits.every(h => h.outlineNoteFallback === true);
            const idx = c.availablePages.indexOf(c.currentPage);
            const remainingInChapter = idx >= 0 ? c.availablePages.length - idx - 1 : 0;
            // Safeguard первой страницы: overlay не выровнен с границами глав —
            // первая страница часто содержит «хвост» предыдущей главы; LLM
            // может принять его за контекст главы и цитировать нерелевантный
            // материал. Только при currentPage === chapterFrom; средние/
            // последние страницы не помечаются.
            if (!noteOnly && c.currentPage === c.chapterFrom) {
                parts.push(
                    '[Внимание: первая страница главы может содержать хвост предыдущей главы. ' +
                    'Игнорируй контент не относящийся к теме запроса.]'
                );
            }
            // Очистить heading от wikilink и в cursor-блоке.
            const cleanCursorHeading = (c.heading || '')
                .replace(/\[\[[^\]]*\]\]/g, '')
                .replace(/\s+/g, ' ')
                .trim();
            if (noteOnly) {
                parts.push(`[Источник: outline-заметка «${c.outlinePath}». Доступно глав-кандидатов: ${c.shelf.length}.]`);
            } else if (c.kind === 'article') {
                const chunkInfo = c.articleChunkIndex !== undefined
                    ? ` (часть ${c.articleChunkIndex + 1})` : '';
                parts.push(
                    `[Источники доступны: статья «${cleanCursorHeading}» из «${c.bookName}»${chunkInfo}, ` +
                    `стр. ${c.currentPage} из ${c.availablePages.length}. ` +
                    `Осталось страниц: ${remainingInChapter}. ` +
                    `Доступно глав-кандидатов: ${c.shelf.length}.]`
                );
            } else {
                // Санитизация sentinel chapterTo = 9999: иначе в ответах LLM
                // «глава 521–9999».
                const safeChapterTo = c.chapterTo >= 9999 ? '??' : String(c.chapterTo);
                parts.push(
                    `[Курсор библиотеки: книга «${c.bookName}», глава «${cleanCursorHeading}», ` +
                    `стр. ${c.currentPage} (глава ${c.chapterFrom}–${safeChapterTo}). ` +
                    `Осталось страниц в главе: ${remainingInChapter}. ` +
                    `Доступно глав-кандидатов: ${c.shelf.length}.]`
                );
            }
        } else if (bundle.alternatives && bundle.alternatives.length > 0) {
            const altLines = bundle.alternatives.map(a => `  · ${a.book}: ${a.cite} (${a.why})`);
            parts.push(`Другие книги (без полного разбора):\n` + altLines.join('\n'));
        }

        let text = parts.join('\n\n').trim();
        // [FIX P1-4 / OVERHAUL] Честный флаг усечения (срез добавляет '…' и
        // делает длину ≈ effectiveMax) — потребитель (main.ts) больше не
        // гадает по порогу 0.95 (ложные «TRUNCATION DETECTED» на
        // несрезанном тексте).
        if (text.length > effectiveMax) {
            text = text.slice(0, effectiveMax).trimEnd() + '…';
            didTruncate = true;
        }
        (bundle as any).__groundingTruncated = didTruncate;
        return text;
    }

}
