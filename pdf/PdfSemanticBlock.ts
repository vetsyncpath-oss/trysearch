// ============================================================================
//  PdfSemanticBlock.ts
//
//  Pure function `extractSemanticBlock` — выделение семантического блока
//  (heading + body ниже) из списка overlay-items. Самая большая и сложная
//  функция PdfTranslationHelper (~412 строк).
//
//  Вынесена в отдельный файл, потому что:
//    1. Размер — отдельная логическая единица.
//    2. Сложность — много веток (library exact-match, adaptive K-means,
//       Levenshtein, multi-column classification).
//    3. Чистота — функция не имеет side effects, зависит только от items
//       и layoutOptions.
//
//  Все helper'ы (extractHeadingKeywords, detectColumnsForSemantic,
//  classifyHeadingPosition, collectSectionBody, renderBodyWithMarkersAndParagraphs,
//  detectHeadingFsByKmeans, detectHeadingByHeightHistogram, findHeadingByLevenshtein)
//  импортируются из PdfOverlayProcessing.
// ============================================================================

import { DebugLogger } from '../DebugLogger';
import type { NormalizedItem, LayoutOptions } from './PdfTranslationHelperTypes';
import {
    extractHeadingKeywords,
    detectColumnsForSemantic,
    detectHeadingFsByKmeans,
    detectHeadingByHeightHistogram,
    findHeadingByLevenshtein,
    renderBodyWithMarkersAndParagraphs,
    isSectionMarker,
    detectBodyFontSize,
    headingFsThreshold,
    singleLineMaxHThreshold,
} from './PdfOverlayProcessing';

// ============================================================================
//  Local helpers (used only by extractSemanticBlock)
// ============================================================================

type HeadingPosition = 'left' | 'right' | 'full' | 'single' | 'unknown';

/**
 * Classify heading position relative to columns.
 * Variant of PdfOverlayProcessing.classifyHeadingPosition — принимает
 * pre-computed columnGap и isMultiColumn вместо columns array.
 */
function classifyHeadingPositionLocal(
    heading: NormalizedItem,
    columnGap: number,
    isMultiColumn: boolean,
): HeadingPosition {
    // [BUGFIX PDF-AUDIT-4] Restored original column-relative thresholds.
    // Was using absolute thresholds (l < 0.3, w > 0.5) which don't work
    // for different page layouts. Original uses columnGap-relative logic.
    if (!isMultiColumn) return 'single';
    // Heading "above both columns" if starts in left column and width crosses gap.
    if (heading.l < columnGap && heading.l + heading.w > columnGap + 0.1) {
        return 'full';
    }
    if (heading.l < columnGap) {
        return 'left';
    }
    return 'right';
}

/**
 * Collect body items for a section: items below `heading` in the same column
 * (or both columns if heading spans full width), up to `nextHeading` (exclusive).
 * [BUGFIX PDF-AUDIT-5] Restored original collectSectionBody logic:
 * - 'single' position returns all items between heading and nextHeading
 * - 'full' position returns all items below heading (both columns)
 * - 'left' position returns left column items + ALL right column items
 * - 'right' position returns only right column items
 */
function collectSectionBodyLocal(
    heading: NormalizedItem,
    nextHeading: NormalizedItem | undefined,
    bodyItems: NormalizedItem[],
    headingPosition: HeadingPosition,
    columnGap: number,
    isMultiColumn: boolean,
): NormalizedItem[] {
    const headingT = heading.t;
    const nextT = nextHeading?.t ?? 2.0;  // 2.0 = "infinity" (t is in 0..1)
    const result: NormalizedItem[] = [];

    if (headingPosition === 'single' || !isMultiColumn) {
        // Single column: all body items between heading and nextHeading.
        for (const it of bodyItems) {
            if (it.t > headingT && it.t < nextT) result.push(it);
        }
        return result;
    }

    if (headingPosition === 'full') {
        // Heading above both columns: body from both, t > heading.t.
        for (const it of bodyItems) {
            if (it.t > headingT && it.t < nextT) result.push(it);
        }
        return result;
    }

    // [FIX-1.4] Removed dead column filter — both branches pushed anyway.
    // Comment said "Right column items also belong to this section" — current
    // behavior is to include ALL items in time range, regardless of column.
    if (headingPosition === 'left') {
        for (const it of bodyItems) {
            if (it.t > headingT && it.t < nextT) {
                result.push(it);
            }
        }
        return result;
    }

    if (headingPosition === 'right') {
        // Right column heading → take only right column items.
        for (const it of bodyItems) {
            if (it.t > headingT && it.t < nextT && it.l >= columnGap) {
                result.push(it);
            }
        }
        return result;
    }

    // unknown — take all.
    for (const it of bodyItems) {
        if (it.t > headingT && it.t < nextT) result.push(it);
    }
    return result;
}

// ============================================================================
//  Main: extractSemanticBlock
// ============================================================================

/**
 * [PDF-FIX-5/6] Semantic extraction — заголовок + контент ниже по bbox.
 *
 * Приоритет над table detection: большинство страниц — это структурированный
 * текст с заголовками (как Papich Handbook), а не таблицы.
 *
 * Стратегии определения заголовков (по приоритету):
 *   1. libraryHeading (exact-match) — передан из library search, ищем
 *      overlay-item с максимальным similarity ratio.
 *   2. Adaptive — K-means font size clustering + height histogram.
 *   3. Levenshtein — TOC cross-reference через Levenshtein distance.
 *
 * Если libraryHeading передан, но exact-match и Levenshtein не нашли —
 * функция возвращает '' (fallback к raw prose в caller). Это лучше, чем
 * adaptive-угадывание: raw prose сохраняет ВЕСЬ текст страницы (включая
 * хвост prev главы), но по крайней мере не назначает рандомный абзац как
 * heading.
 *
 * [PDF-FIX-6] libraryHeading: заголовок главы, найденный library search.
 * Если передан — semantic extraction ищет overlay-item, содержащий это
 * слово, и захватывает только контент НИЖЕ него (хвост предыдущей главы
 * над заголовком исключается).
 *
 * [PDF-ADAPTIVE-FS] Принимает опциональный `bodyFs` — body font size книги
 * (см. detectBodyFontSize). Используется для:
 *   - Замены хардкода `headingMinFs = 11` на адаптивный `bodyFs * 1.15`.
 *   - Замены хардкода `fs >= 10` (SIM-1 filter) на адаптивный `bodyFs * 1.05`.
 *   - Замены хардкода `SINGLE_LINE_MAX_H = 0.05` на адаптивный `bodyH * 3.0`.
 * Если `bodyFs === null` — fallback на старые константы (back-compat).
 *
 * @param items           Нормализованные overlay items (после chrome filter).
 * @param libraryHeading  Заголовок главы из library search (опционально).
 * @param layoutOptions   Настройки layout reverse-engineering.
 * @param bodyFs          Body font size книги (опционально, см. detectBodyFontSize).
 * @returns               HTML-like string с блоками `## Heading\n\nbody` или ''.
 */
export function extractSemanticBlock(
    items: NormalizedItem[],
    libraryHeading: string | undefined,
    layoutOptions: LayoutOptions,
    bodyFs: number | null = null,
): string {
    if (!items || items.length === 0) return '';

    // [PDF-ADAPTIVE-FS] Если bodyFs не передан — вычислить из items.
    // Это позволяет вызывать extractSemanticBlock без изменения callers,
    // но лучше передавать готовое значение (уже вычисленное в extractTextFromOverlays
    // для всей страницы — позволяет порогам chrome/references тоже использовать bodyFs).
    const effectiveBodyFs = bodyFs !== null ? bodyFs : detectBodyFontSize(items);

    // Порог крупного шрифта для heading detection (fallback).
    // [PDF-ADAPTIVE-FS] Адаптивно: bodyFs * 1.15 (заголовки на 15%+ крупнее body).
    // Для Papich: 9.47 * 1.15 = 10.89 — пропускает headings fs=10.96, не пропускает
    // body fs=9.47. Раньше был хардкод 11 (калибровка под Papich — для других книг
    // ломается: body fs=12 → всё становится heading, body fs=8 → ничего не heading).
    const headingMinFs = headingFsThreshold(effectiveBodyFs);

    // [PDF-ADAPTIVE-FS] Адаптивный SINGLE_LINE_MAX_H: bodyH * 3.0 (вычисляется
    // из фактического распределения h). Раньше хардкод 0.05 — для книг с крупным
    // body шрифтом multi-line headings могли превышать 5% высоты страницы.
    const SINGLE_LINE_MAX_H = singleLineMaxHThreshold(items);

    // 1. Найти заголовки.
    let headings: NormalizedItem[] = [];
    let headingSource: 'library' | 'fontsize' | 'adaptive' | 'levenshtein' = 'fontsize';

    if (libraryHeading && libraryHeading.trim()) {
        // [P0-FIX-7 v4 / EXACT-MATCH] Найти item, максимально соответствующий
        // полному libraryHeading. Раньше (v1-v3) разбивали heading на отдельные
        // слова и искали items с ЛЮБЫМ из них — это давало false matches
        // (page headers, body text mentions).
        //
        // ТЕПЕРЬ: используем full-heading match.
        //   1. Очищаем libraryHeading от wikilink [[...|p.767]] и префиксов «N. »
        //   2. Для каждого item считаем similarity ratio (общие слова / max слов)
        //   3. Items с ratio >= 0.5 — candidates
        //   4. Берём item с МАКСИМАЛЬНЫМ ratio как real heading
        //   5. Если лучших несколько (одинаковый ratio) — берём верхний по t

        // Очистить heading от wikilink и префиксов.
        const cleanLibraryHeading = libraryHeading
            .replace(/\[\[[^\]]*\]\]/g, '')  // wikilink [[...|p.767]]
            .replace(/^\d+[\.\)]\s*/, '')     // «6. » или «6) »
            .replace(/^#+\s*/, '')             // «## »
            .replace(/\s+/g, ' ')
            .trim();
        const headingWords = extractHeadingKeywords(cleanLibraryHeading);
        DebugLogger.pdf.debug('extractSemanticBlock: searching for library heading (exact-match)', {
            libraryHeading: libraryHeading.slice(0, 80),
            cleanHeading: cleanLibraryHeading.slice(0, 80),
            keywords: headingWords,
        });

        if (headingWords.length === 0) {
            DebugLogger.pdf.debug('extractSemanticBlock: no keywords extracted from libraryHeading, fallback to fs');
        } else {
            // Для каждого item: посчитать сколько heading words в нём содержатся.
            const isLetter = (ch: string) => /[a-zа-яё0-9]/i.test(ch);
            const countHeadingWordsInItem = (textLow: string): number => {
                let count = 0;
                for (const kw of headingWords) {
                    const idx = textLow.indexOf(kw);
                    if (idx < 0) continue;
                    // Word-boundary check.
                    const before = idx > 0 ? textLow[idx - 1] : ' ';
                    const after = idx + kw.length < textLow.length ? textLow[idx + kw.length] : ' ';
                    if (!isLetter(before) && !isLetter(after)) count++;
                }
                return count;
            };

            // [P0-FIX-25 / bilingual-heading] Искать headingWords и в text (RU),
            // и в ot (EN). Library heading часто на английском (из outline-заметки),
            // а translatedText — на русском. Без проверки ot exact-match не работает
            // для BSAVA, Papich и других книг с EN→RU переводом.
            const itemsWithSimilarity = items.map(it => {
                const textLow = it.text.toLowerCase();
                const otLow = (it.ot || '').toLowerCase();
                const matchedInText = countHeadingWordsInItem(textLow);
                const matchedInOt = otLow ? countHeadingWordsInItem(otLow) : 0;
                const matchedCount = Math.max(matchedInText, matchedInOt);
                // ratio = сколько heading words найдено / сколько всего heading words
                const ratio = matchedCount / headingWords.length;
                return { item: it, matchedCount, ratio };
            }).filter(x => x.matchedCount > 0);

            // Найти максимальный ratio.
            if (itemsWithSimilarity.length > 0) {
                // Сортируем по ratio (убывание), потом по t (возрастание).
                itemsWithSimilarity.sort((a, b) =>
                    b.ratio - a.ratio || a.item.t - b.item.t
                );
                const maxRatio = itemsWithSimilarity[0].ratio;
                const topItem = itemsWithSimilarity[0];

                // [P0-FIX-7 v4.1 / threshold-fix] Два подхода:
                // 1. Если maxRatio >= 0.5 — high confidence, берем items с maxRatio.
                // 2. Если maxRatio < 0.5 НО topItem значительно больше следующего
                //    (ratio gap >= 0.1) — тоже берем topItem.
                const SIMILARITY_THRESHOLD = 0.5;
                const GAP_THRESHOLD = 0.1;

                let useExactMatch = false;
                let bestItems: NormalizedItem[] = [];

                if (maxRatio >= SIMILARITY_THRESHOLD) {
                    useExactMatch = true;
                    bestItems = itemsWithSimilarity
                        .filter(x => x.ratio === maxRatio)
                        .map(x => x.item);
                } else if (itemsWithSimilarity.length >= 2) {
                    const secondRatio = itemsWithSimilarity[1].ratio;
                    const gap = maxRatio - secondRatio;
                    if (gap >= GAP_THRESHOLD) {
                        useExactMatch = true;
                        bestItems = [topItem.item];
                        DebugLogger.pdf.debug('extractSemanticBlock: exact-match via gap (low ratio but clear winner)', {
                            maxRatio: maxRatio.toFixed(2),
                            secondRatio: secondRatio.toFixed(2),
                            gap: gap.toFixed(2),
                            threshold: SIMILARITY_THRESHOLD,
                        });
                    } else {
                        DebugLogger.pdf.debug('extractSemanticBlock: ambiguous (low ratio, small gap), fallback to adaptive', {
                            maxRatio: maxRatio.toFixed(2),
                            secondRatio: secondRatio.toFixed(2),
                            gap: gap.toFixed(2),
                        });
                    }
                } else {
                    useExactMatch = true;
                    bestItems = [topItem.item];
                    DebugLogger.pdf.debug('extractSemanticBlock: exact-match single candidate (low ratio)', {
                        maxRatio: maxRatio.toFixed(2),
                        threshold: SIMILARITY_THRESHOLD,
                    });
                }

                if (useExactMatch && bestItems.length > 0) {
                    // [BUGFIX SIM-1] Filter out body-paragraph items (fs < headingMinFs)
                    // that match keywords but aren't real headings. Real headings have
                    // fs >= bodyFs * 1.15 (uppercase section titles, drug headings, etc.).
                    // Body paragraphs have fs ≈ bodyFs.
                    // Without this filter, body paragraphs that describe a section
                    // get promoted to headings → content loss.
                    //
                    // [PDF-ADAPTIVE-FS] Раньше был хардкод `fs >= 10` — это калибровка
                    // под Papich (body fs=9.47, heading fs=10.96). Для книги с body fs=12
                    // порог `fs >= 10` продвигает все body-абзацы в headings; для книги
                    // с body fs=7 порог `fs >= 10` отбрасывает реальные headings.
                    // Теперь: `fs >= headingMinFs` (адаптивно, см. headingFsThreshold).
                    const headingOnly = bestItems.filter(it => it.fs >= headingMinFs);
                    if (headingOnly.length > 0) {
                        bestItems = headingOnly;
                    }
                    // [BUGFIX] Filter out cross-reference items ("X см. Y" / "X see Y")
                    // that falsely match the search keyword but aren't real headings.
                    // These items have small t (bottom of page) and contain "см." or "see".
                    const filteredBest = bestItems.filter(it => {
                        const textLow = it.text.toLowerCase();
                        // [G2 FIX] Was /\\bсм\\.\\b|\\bsee\\b/i — \\b in a JS regex
                        // literal is literal backslash+b, NOT a word boundary.
                        // Cross-reference filter never matched → wrong headings.
                        // Now: /\bсм\.\b|\bsee\b/i — proper word boundary.
                        if (/\bсм\.\b|\bsee\b/i.test(textLow) && textLow.length < 80) {
                            DebugLogger.pdf.debug('extractSemanticBlock: rejecting cross-reference as heading', {
                                text: it.text.slice(0, 60),
                                t: it.t.toFixed(2),
                            });
                            return false;
                        }
                        return true;
                    });
                    if (filteredBest.length > 0) {
                        bestItems = filteredBest;
                    }
                    bestItems.sort((a, b) => a.t - b.t);
                    headings = bestItems;
                    headingSource = 'library';
                    DebugLogger.pdf.debug('extractSemanticBlock: exact-match heading found', {
                        maxRatio: maxRatio.toFixed(2),
                        matchedCount: topItem.matchedCount,
                        totalKeywords: headingWords.length,
                        candidates: bestItems.length,
                        first: {
                            text: bestItems[0].text.slice(0, 60),
                            t: bestItems[0].t.toFixed(2),
                            fs: bestItems[0].fs,
                        },
                    });
                } else {
                    DebugLogger.pdf.debug('extractSemanticBlock: best similarity below threshold, fallback to keyword search', {
                        maxRatio: maxRatio.toFixed(2),
                        threshold: SIMILARITY_THRESHOLD,
                    });
                }
            } else {
                DebugLogger.pdf.debug('extractSemanticBlock: no items matched any keyword, fallback to fs');
            }
        }
    }

    // [PHASE 2.1 / boundary-fix] НЕ запускать adaptive fallback, если
    // libraryHeading был передан.
    const libraryHeadingProvided = libraryHeading && libraryHeading.trim().length > 0;

    if (headings.length === 0 && !libraryHeadingProvided) {
        // Adaptive ТОЛЬКО если libraryHeading НЕ передан.
        // [PDF-LAYOUT-A1] K-means font size clustering — адаптивный порог fs.
        const fsThreshold = layoutOptions.adaptiveHeadingDetection
            ? detectHeadingFsByKmeans(items)
            : headingMinFs;

        // [PDF-LAYOUT-A3] Height histogram — порог h для heading detection.
        const hThreshold = layoutOptions.heightHistogramHeading
            ? detectHeadingByHeightHistogram(items)
            : 0;

        // [PHASE 2.1.2] Исключить multi-line items из heading candidates.
        // [PDF-ADAPTIVE-FS] SINGLE_LINE_MAX_H теперь вычисляется в начале
        // функции через singleLineMaxHThreshold(items) — адаптивно (bodyH * 3.0),
        // не хардкод 0.05.

        headings = items
            .filter(it => {
                if (it.fs >= fsThreshold) return true;
                if (hThreshold > 0 && it.h > hThreshold && it.h <= SINGLE_LINE_MAX_H) return true;
                return false;
            })
            .filter(it => {
                if (it.text.length > 200) {
                    DebugLogger.pdf.warn('extractSemanticBlock: rejecting long item as heading', {
                        textLen: it.text.length,
                        textPreview: it.text.slice(0, 80),
                        fs: it.fs,
                        h: it.h.toFixed(3),
                    });
                    return false;
                }
                return true;
            })
            .slice()
            .sort((a, b) => a.t - b.t);
        headingSource = 'adaptive';

        DebugLogger.pdf.debug('extractSemanticBlock: adaptive heading detection', {
            source: headingSource,
            fsThreshold: fsThreshold.toFixed(1),
            hThreshold: hThreshold.toFixed(3),
            found: headings.length,
        });
    }

    // [PDF-LAYOUT-D10] TOC cross-reference: если library heading передан,
    // но keyword search не нашёл — пробуем Levenshtein.
    if (headings.length === 0 && libraryHeading && layoutOptions.tocCrossReference) {
        const levenshteinMatch = findHeadingByLevenshtein(items, libraryHeading);
        if (levenshteinMatch) {
            headings = [levenshteinMatch];
            headingSource = 'levenshtein';
            DebugLogger.pdf.debug('extractSemanticBlock: Levenshtein match found', {
                text: levenshteinMatch.text.slice(0, 50),
            });
        }
    }

    // [PHASE 2.1 / boundary-fix] Если libraryHeading был передан, но ни
    // exact-match, ни Levenshtein не нашли heading — логируем warning.
    if (headings.length === 0 && libraryHeadingProvided) {
        DebugLogger.pdf.warn('extractSemanticBlock: libraryHeading provided but NO heading found — page will contain mixed chapters', {
            libraryHeading: libraryHeading.slice(0, 80),
            itemsCount: items.length,
            topItems: items.slice().sort((a, b) => a.t - b.t).slice(0, 5).map(it => ({
                text: it.text.slice(0, 60),
                t: it.t.toFixed(2),
                fs: it.fs,
                h: it.h.toFixed(3),
                ot: (it.ot || '').slice(0, 30),
            })),
        });
    }

    // Нет заголовков — semantic extraction неприменим.
    if (headings.length === 0) {
        DebugLogger.pdf.debug('extractSemanticBlock: no headings found, fallback to table/prose');
        return '';
    }

    DebugLogger.pdf.debug('extractSemanticBlock: headings found', {
        source: headingSource,
        count: headings.length,
        headings: headings.map(h => ({
            text: h.text.slice(0, 50),
            fs: h.fs,
            l: h.l.toFixed(2),
            t: h.t.toFixed(2),
            w: h.w.toFixed(2),
        })),
    });

    // 2. Определить колонки по l-кластерам всех items (не только headings).
    const columns = detectColumnsForSemantic(items);
    const isMultiColumn = columns.length >= 2;
    const columnGap = isMultiColumn
        ? (columns[0].l + columns[columns.length - 1].l) / 2
        : 1.0;

    DebugLogger.pdf.debug('extractSemanticBlock: columns detected', {
        count: columns.length,
        columnGap: columnGap.toFixed(2),
        columnLs: columns.map(c => c.l.toFixed(2)),
    });

    // 3. Body items = все items, не являющиеся заголовками.
    const headingTSet = new Set(headings.map(h => h.t));
    const bodyItems = items.filter(it => !headingTSet.has(it.t));

    // 4. Для каждого заголовка захватить контент.
    const blocks: string[] = [];
    for (let i = 0; i < headings.length; i++) {
        const heading = headings[i];
        const nextHeading = headings[i + 1];  // undefined для последнего

        // Пропускаем page chrome.
        const headingText = heading.text.trim();
        if (/^Page\s+\d+$/i.test(headingText)) continue;
        if (/^\d{1,4}$/.test(headingText)) continue;  // голый номер страницы

        // Определяем позицию заголовка.
        const headingPosition = classifyHeadingPositionLocal(heading, columnGap, isMultiColumn);

        // Захватываем body items для этого заголовка.
        const sectionBody = collectSectionBodyLocal(
            heading, nextHeading, bodyItems, headingPosition, columnGap, isMultiColumn,
        );

        if (sectionBody.length === 0 && heading.text.length < 10) {
            continue;
        }

        // [BUGFIX] If sectionBody is empty (heading found but no body below it),
        // skip this heading — it's likely a cross-reference or bottom-of-page
        // item with no content below. Fall through to next heading or to
        // table/prose fallback.
        if (sectionBody.length === 0) {
            DebugLogger.pdf.debug('extractSemanticBlock: heading has empty body, skipping', {
                heading: headingText.slice(0, 50),
                t: heading.t.toFixed(2),
            });
            continue;
        }

        // Рендерим блок: заголовок + контент.
        const headingLine = `## ${headingText}`;
        const sortedBody = sectionBody
            .slice()
            .sort((a, b) => a.t - b.t || a.l - b.l);

        // [PDF-LAYOUT-B5/B6] Section markers + paragraph detection.
        let bodyText: string;
        if (layoutOptions.sectionMarkersDetection || layoutOptions.paragraphDetection) {
            bodyText = renderBodyWithMarkersAndParagraphs(sortedBody, layoutOptions);
        } else {
            bodyText = sortedBody
                .map(it => it.text)
                .filter(t => t.length > 0)
                .join('\n\n');
        }

        if (bodyText) {
            blocks.push(`${headingLine}\n\n${bodyText}`);
        } else if (headingText.length >= 10) {
            blocks.push(headingLine);
        }
    }

    if (blocks.length === 0) {
        DebugLogger.pdf.debug('extractSemanticBlock: no valid blocks, fallback to table/prose');
        return '';
    }

    DebugLogger.pdf.info('extractSemanticBlock: rendered blocks', {
        blockCount: blocks.length,
        totalChars: blocks.join('\n\n---\n\n').length,
        headingSource,
    });

    return blocks.join('\n\n---\n\n');
}
