// ============================================================================
//  PdfOverlayProcessing.ts
//
//  Pure helper functions for processing PDF overlay items.
//  Extracted from PdfTranslationHelper class to reduce its size.
//
//  All functions are pure — no `this` dependencies. Settings are passed
//  as parameters (extractionSettings, layoutOptions). Cache-like state
//  (chromeIndexCache) is managed by the caller.
//
//  Functions:
//    Chrome filtering:
//      - buildChromeIndex            — cross-page chrome detection
//      - isPageChrome                — single-item chrome check
//      - isReferencesBlock           — references/citation block filter
//      - citationCount               — citation density heuristic
//      - removeDanglingReferencesHeaders — strip dangling «Литература» headers
//
//    Text cleaning:
//      - cleanOverlayText            — whitespace/<br> normalization
//
//    Table detection:
//      - detectTable                 — table layout detection
//      - renderFlatTable             — flat-table rendering
//
//    Heading detection:
//      - detectHeadingFsByKmeans     — K-means font-size heading threshold
//      - detectHeadingByHeightHistogram — height-histogram heading threshold
//      - isSectionMarker             — standard section («Показания», etc.)
//      - levenshteinDistance         — Levenshtein string distance
//      - findHeadingByLevenshtein    — find best heading match via Levenshtein
//      - extractHeadingKeywords      — extract keywords from library heading
//
//    Paragraph joining:
//      - isContinuationOfPrevious    — paragraph continuation heuristic
//      - endsMidSentence             — sentence boundary check
//      - startsMidSentence           — sentence boundary check
//      - joinItemsWithParagraphDetection — paragraph-aware joining
//      - joinItemsWithHeadingDetection — heading-aware joining
//
//    Semantic block extraction:
//      - detectColumnsForSemantic    — column detection for semantic extraction
//      - classifyHeadingPosition     — heading position classifier
//      - collectSectionBody          — collect body items for a section
//      - renderBodyWithMarkersAndParagraphs — body rendering with markers
//      - extractSemanticBlock        — main semantic block extractor
//
//    Prose rendering:
//      - detectColumnLayout          — column detection by l-clustering
//      - renderProse                 — running prose rendering
// ============================================================================

import { DebugLogger } from '../DebugLogger';
import type { PdfExtractionSettings } from '../types';
import type {
    OverlayItem,
    ParsedOverlay,
    NormalizedItem,
    TableColumn,
    LayoutOptions,
} from './PdfTranslationHelperTypes';
import { SECTION_MARKERS_RE } from './PdfTranslationHelperTypes';

// ============================================================================
//  ADAPTIVE FONT-SIZE HELPERS
// ============================================================================
//
//  [PDF-ADAPTIVE-FS] Каждая книга имеет свой layout и свои размеры шрифта.
//  Раньше в коде были хардкоды: `fs < 9.0` (references), `fs >= 10` (SIM-1
//  heading filter), `headingMinFs = 11` (prose fallback), `fs > 10` (chrome).
//  Они были откалиброваны под Papich Handbook (body fs ≈ 9.47, heading fs ≈
//  10.96). Для любой другой книги они ломаются:
//    - Книга с body fs=12 → headingMinFs=11 продвигает все body-абзацы в headings.
//    - Книга с body fs=7  → fs<9.0 фильтрует весь body как references.
//    - Книга с body fs=14 → fs>10 пропускает body в chrome-зону.
//
//  Решение: вычислять bodyFs как моду (most common) fs среди items на странице,
//  затем использовать ОТНОСИТЕЛЬНЫЕ пороги:
//    - heading fs >= bodyFs * 1.15   (заголовки на 15%+ крупнее body)
//    - small fs   < bodyFs * 0.92   (references/captions на 8%+ мельче body)
//    - chrome fs  > bodyFs * 1.05   (chrome не мельче body)
//
//  Папич: bodyFs=9.47 → headingMin=10.89, smallMax=8.71, chromeMin=9.94.
//  Реальные headings fs=10.96 — попадают (>= 10.89). Body fs=9.47 — не попадает
//  (< 10.89). References fs=8.47 — попадают в smallMax (< 8.71). Caption fs=7.97
//  — попадают в smallMax, но их h обычно < 0.15 → не классифицируются как
//  references (см. isReferencesBlock).
//
//  Fallback: если items пустой или все fs=0 — возвращаем `null`, caller
//  использует константы из DEFAULT_PDF_EXTRACTION_SETTINGS или K-means fallback.

/**
 * Вычислить body font size — моду распределения fs среди items.
 *
 * Алгоритм:
 *   1. Собрать все fs > 0 (отфильтровать нули).
 *   2. Округлить до 0.5 (устойчивость к OCR-jitter: 9.47 vs 9.51).
 *   3. Взять самый частый bucket.
 *
 * @param items  Нормализованные overlay items (после chrome filter).
 * @returns       Body fs (e.g. 9.47) или `null` если данных недостаточно.
 */
export function detectBodyFontSize(items: NormalizedItem[]): number | null {
    if (!items || items.length === 0) return null;

    const counts = new Map<number, number>();
    for (const it of items) {
        if (!it.fs || it.fs <= 0) continue;
        // Округлить до 0.5: 9.47 → 9.5, 9.51 → 9.5, 8.97 → 9.0, 7.97 → 8.0.
        const bucket = Math.round(it.fs * 2) / 2;
        counts.set(bucket, (counts.get(bucket) ?? 0) + 1);
    }
    if (counts.size === 0) return null;

    let bestFs = 0;
    let bestCount = -1;
    for (const [fs, count] of counts) {
        if (count > bestCount) {
            bestCount = count;
            bestFs = fs;
        }
    }
    return bestFs;
}

/**
 * Адаптивный порог heading fs: bodyFs * 1.15 (заголовки на 15%+ крупнее body).
 * Fallback на 11 если bodyFs неизвестен (старое поведение).
 */
export function headingFsThreshold(bodyFs: number | null): number {
    if (bodyFs === null || bodyFs <= 0) return 11;
    return bodyFs * 1.15;
}

/**
 * Адаптивный порог small (references/captions) fs: bodyFs * 0.92.
 * Fallback на 9.0 если bodyFs неизвестен (старое поведение).
 */
export function smallFsThreshold(bodyFs: number | null): number {
    if (bodyFs === null || bodyFs <= 0) return 9.0;
    return bodyFs * 0.92;
}

/**
 * Адаптивный порог chrome fs: bodyFs * 1.05 (chrome не мельче body).
 * Fallback на 10 если bodyFs неизвестен (старое поведение).
 */
export function chromeFsThreshold(bodyFs: number | null): number {
    if (bodyFs === null || bodyFs <= 0) return 10;
    return bodyFs * 1.05;
}

/**
 * Адаптивный порог single-line max height: bodyH * 3.0.
 * Fallback на 0.05 (5% page height) если bodyH неизвестен.
 *
 * Используется в extractSemanticBlock для отсева multi-line items из
 * heading candidates. Multi-line item (например, длинный абзац) имеет
 * h в несколько раз больше body, single-line heading — около bodyH * 1.0..1.5.
 */
export function singleLineMaxHThreshold(items: NormalizedItem[]): number {
    if (!items || items.length === 0) return 0.05;

    const counts = new Map<number, number>();
    for (const it of items) {
        if (it.h <= 0) continue;
        // Округлить до 0.005.
        const bucket = Math.round(it.h * 200) / 200;
        counts.set(bucket, (counts.get(bucket) ?? 0) + 1);
    }
    if (counts.size === 0) return 0.05;

    let bestH = 0;
    let bestCount = -1;
    for (const [h, count] of counts) {
        if (count > bestCount) {
            bestCount = count;
            bestH = h;
        }
    }
    if (bestH <= 0) return 0.05;
    // Single-line = bodyH * 3.0. Для Papich bodyH=0.014 → 0.042.
    // Реальные single-line headings h=0.014..0.051 (около bodyH * 1..4).
    // Multi-line абзацы h=0.064+ (около bodyH * 5+).
    return Math.max(0.05, bestH * 3.0);
}

// ============================================================================
//  CHROME FILTERING
// ============================================================================

/**
 * [PHASE 2.2] Построить cross-page chrome index по всем страницам файла.
 *
 * Алгоритм:
 *   1. Для каждой страницы собрать items с t < 0.05 (top) или t > 0.93 (bottom).
 *   2. Нормализовать текст (lowercase, collapse whitespace, replace digits с #).
 *   3. Сгруппировать по (rounded_t, normalized_text).
 *   4. Если группа встречается на ≥3 страницах — это chrome.
 *
 * Cache managed by caller — this function is pure.
 */
export function buildChromeIndex(
    transFilePath: string,
    parsedOverlay: ParsedOverlay,
    fileMtime: number,
): Set<string> {
    const chromeCandidates = new Map<string, { count: number; pages: Set<number> }>();

    for (const [pageNumStr, items] of Object.entries(parsedOverlay.pageOverlays)) {
        const pageNum = parseInt(pageNumStr, 10);
        if (!Array.isArray(items)) continue;
        for (const item of items) {
            if (!item || typeof item !== 'object') continue;
            const t = item.r?.t ?? item.y ?? 0;
            // Top chrome: t < 0.05. Bottom chrome: t > 0.93.
            if (t >= 0.05 && t <= 0.93) continue;

            const raw = item.translatedText || item.text || item.originalText || item.content;
            if (!raw || typeof raw !== 'string') continue;
            if (raw.length < 3 || raw.length > 200) continue;

            // Normalize: lowercase, collapse whitespace, replace digits с #
            // "Page 234" → "page #", "ГЛАВА 18" → "глава #"
            const normalized = raw.toLowerCase()
                .replace(/\s+/g, ' ')
                .replace(/\d+/g, '#')
                .trim();

            const key = `${Math.round(t * 100)}::${normalized}`;
            const existing = chromeCandidates.get(key);
            if (existing) {
                existing.count++;
                existing.pages.add(pageNum);
            } else {
                chromeCandidates.set(key, { count: 1, pages: new Set([pageNum]) });
            }
        }
    }

    // Chrome = appears on ≥3 distinct pages
    // Извлекаем normalized текст из key (format: "tBucket::normalized")
    const chromeTextsFinal = new Set<string>();
    for (const [key, info] of chromeCandidates) {
        if (info.pages.size >= 3) {
            const normalized = key.split('::').slice(1).join('::');
            chromeTextsFinal.add(normalized);
        }
    }

    DebugLogger.pdf.info('buildChromeIndex: built', {
        transFilePath,
        pagesScanned: Object.keys(parsedOverlay.pageOverlays).length,
        chromeTextsFound: chromeTextsFinal.size,
        samples: [...chromeTextsFinal].slice(0, 5),
    });

    return chromeTextsFinal;
}

/**
 * Фильтр page chrome: header'ы/footers/номера страниц.
 * Эвристики по позиции (правый край + верх/низ + крупный шрифт) + regex
 * для типичных chrome-строк.
 *
 * [PDF-ADAPTIVE-FS] Если передан `bodyFs` — порог крупного шрифта считается
 * адаптивно (`bodyFs * 1.05`) вместо хардкода `fs > 10`. Это критично для
 * книг с другим body fs: книга с body fs=14 не должна пропускать body в
 * chrome-зону только потому, что 14 > 10.
 *
 * @param bodyFs  Опциональный body fs (см. detectBodyFontSize). Если `null`
 *                или не передан — fallback на старый хардкод `fs > 10`.
 */
export function isPageChrome(
    item: OverlayItem,
    text: string,
    s: PdfExtractionSettings,
    chromeIndex?: Set<string>,
    bodyFs: number | null = null,
): boolean {
    const l = item.r?.l ?? item.x ?? 0;
    const t = item.r?.t ?? item.y ?? 0;
    const fs = (item.ofs && item.ofs[0]) ?? item.fontSize ?? 0;

    // Правый край + верх/низ + крупный шрифт.
    // [PDF-ADAPTIVE-FS] Адаптивный порог chrome fs: bodyFs * 1.05.
    const chromeFsMin = bodyFs !== null && bodyFs > 0
        ? bodyFs * 1.05
        : 10;
    if (l > s.chromeLEdge && (t < s.chromeTTop || t > s.chromeTBottom) && fs > chromeFsMin) return true;
    // Regex для типичных chrome-строк (русские/английские заголовки глав).
    if (/^(ГЛАВА\s+\d+|РАЗДЕЛ\s+[IVX]+|Часть\s+\d+|CHAPTER\s+\d+|PART\s+[IVX]+)/i.test(text)) return true;
    // Номера страниц типа "1219.e3" или "182" у правого края.
    if (l > s.chromeLEdge && /^\d+(\.\w+)?$/.test(text)) return true;

    // [PHASE 2.2] Cross-page chrome index check.
    if (chromeIndex && chromeIndex.size > 0 && text.length >= 3 && text.length <= 200) {
        const normalized = text.toLowerCase()
            .replace(/\s+/g, ' ')
            .replace(/\d+/g, '#')
            .trim();
        if (chromeIndex.has(normalized)) {
            DebugLogger.pdf.trace('isPageChrome: cross-page chrome match', { text: text.slice(0, 50), normalized });
            return true;
        }
    }

    return false;
}

/** Exclude bibliographic entries using textual evidence, never size/height alone. */
export function isReferencesBlock(item: OverlayItem, bodyFs: number | null = null): boolean {
    // Typography alone cannot distinguish a long clinical paragraph from references.
    // Inspect the original as well: translated bibliography often loses punctuation.
    const texts = [item.ot, item.originalText, item.translatedText, item.text, item.content]
        .filter((text): text is string => typeof text === 'string' && !!text.trim());
    return texts.some(text => {
        const authorYears = text.match(/\b[A-Z][A-Za-z’'−-]+,\s*(?:[A-Z]\.\s*){1,3}[\s\S]{0,180}?\((?:19|20)\d{2}[a-z]?\)/g) ?? [];
        const journalPages = text.match(/\b\d+(?:\(\d+\))?\s*:\s*[A-Za-z]?\d+\s*[-–—]\s*[A-Za-z]?\d+/g) ?? [];
        const entryStart = /^\s*(?:References|Bibliography|Литература|Список литературы)?\s*(?:\d+[.)]\s*)?[A-Z][A-Za-z’'−-]+,\s*[A-Z]\./i.test(text);
        const explicitReferences = /^(?:references|bibliography|литература|список литературы)(?:\s*[:.]?\s*$|\s+[A-ZА-ЯЁ])/i.test(text.trim()) &&
            !/^references\s+to\b/i.test(text.trim());
        const journalYear = /\b(?:19|20)\d{2}\s*;\s*\d+(?:\(\d+\))?\s*:/.test(text.replace(/\([^)]*\)/g, ''));
        return explicitReferences || (journalYear && journalPages.length >= 1) ||
            authorYears.length >= 2 || journalPages.length >= 3 ||
            (entryStart && (authorYears.length >= 1 || journalPages.length >= 1));
    });
}

export function citationCount(text: string): number {
    // [BUGFIX R2] Restored original scientific citation regex.
    // Catches vol:pages and vol:pages, year patterns.
    if (!text || text.length < 20) return 0;
    const citationRe = /(?:19|20)\d{2}\s*;\s*(?:\d+(?:\([^)]+\))?\s*:\s*)?[A-Za-z]?\d+(?:\s*[-\u2013\u2014]\s*[A-Za-z]?\d+)?|\b\d+(?:\([^)]+\))?\s*:\s*[A-Za-z]?\d+(?:\s*[-\u2013\u2014]\s*[A-Za-z]?\d+)?\s*,\s*(?:19|20)\d{2}|\b\d+\s*,\s*[A-Za-z]?\d+\s*[-\u2013\u2014]\s*[A-Za-z]?\d+/g;
    const matches = text.match(citationRe);
    return matches ? matches.length : 0;
}

/**
 * Удалить висячие заголовки секций «Литература»/«References», под которыми
 * нет контента (последний item на странице). Такие заголовки создают шум:
 * LLM принимает их за отдельную секцию с пустым контентом.
 */
export function removeDanglingReferencesHeaders(items: NormalizedItem[]): void {
    for (let i = items.length - 1; i >= 0; i--) {
        const it = items[i];
        if (i === items.length - 1) {
            // Last item — check if it's a references header.
            const text = it.text.toLowerCase().trim();
            if (/^(?:(список\s+)?литература|references|библиография|bibliography|источники|sources)\s*:?\s*$/i.test(text)) {
                items.splice(i, 1);
                DebugLogger.pdf.debug('removeDanglingReferencesHeaders: removed last-item references header', { text: it.text });
            }
        }
        // Если за заголовком «Литература» следует НОЛЬ непустых items до конца — удалить.
        if (/^(литература|references|библиография)\s*:?\s*$/i.test(it.text.toLowerCase().trim())) {
            let hasContentAfter = false;
            for (let j = i + 1; j < items.length; j++) {
                if (items[j].text.trim().length > 0) {
                    hasContentAfter = true;
                    break;
                }
            }
            if (!hasContentAfter) {
                items.splice(i, 1);
                DebugLogger.pdf.debug('removeDanglingReferencesHeaders: removed dangling references header', { text: it.text });
            }
        }
    }
}

// ============================================================================
//  TEXT CLEANING
// ============================================================================

export function cleanOverlayText(text: string, s: PdfExtractionSettings): string {
    if (!text) return '';
    let cleaned = text;
    if (s.brConversionEnabled) {
        cleaned = cleaned.replace(/<br\s*\/?>/gi, '\n');
    }
    if (s.whitespaceNormalization) {
        // Схлопываем множественные пробелы/табы в один пробел, но сохраняем \n.
        cleaned = cleaned.replace(/[ \t]+/g, ' ');
        // Убираем пробелы в начале/конце строк.
        cleaned = cleaned.split('\n').map(l => l.trim()).join('\n');
    }
    return cleaned.trim();
}

// ============================================================================
//  TABLE DETECTION
// ============================================================================

export function detectTable(
    items: NormalizedItem[],
    s: PdfExtractionSettings,
): { isTable: boolean; columns: TableColumn[] } {
    // [BUGFIX PDF-AUDIT-10] Restored original:
    // - regex includes 'e-таблица' (was missing)
    // - uses top-3 items for hasTableMention (not all items)
    // - proper l-cluster counting via Set
    const top = [...items].sort((a, b) => a.t - b.t).slice(0, 3);
    const hasTableMention = top.some(it => /таблица|e-таблица|table/i.test(it.text));

    const tGroups = new Map<number, number>();
    for (const it of items) {
        const bucket = Math.round(it.t * 100);
        tGroups.set(bucket, (tGroups.get(bucket) ?? 0) + 1);
    }
    const maxRowWidth = Math.max(...tGroups.values());

    const lSet = new Set(items.map(it => Math.round(it.l * 20)));
    const colCount = lSet.size;

    const isTable = hasTableMention || (maxRowWidth >= 4 && colCount >= 3);
    if (!isTable) return { isTable: false, columns: [] };

    // Поиск заголовков колонок: items в верхней зоне (t < tableHeaderMaxT) с крупным шрифтом.
    const headerCandidates = items
        .filter(it => it.t < s.tableHeaderMaxT && it.fs >= s.tableHeaderMinFs && it.text.length <= s.tableHeaderMaxLength)
        .sort((a, b) => a.l - b.l);

    // Дедуп по l-близости — оставляем по одному заголовку на колонку.
    const columns: TableColumn[] = [];
    for (const h of headerCandidates) {
        const last = columns[columns.length - 1];
        if (last && Math.abs(h.l - last.l) < 0.05) {
            // Same column — concatenate (multi-line header).
            last.header += '\n' + h.text;
        } else {
            columns.push({ l: h.l, header: h.text });
        }
    }

    return { isTable: true, columns };
}

export function renderFlatTable(
    items: NormalizedItem[],
    tableInfo: { columns: TableColumn[] },
    s: PdfExtractionSettings,
): string {
    // [BUGFIX PDF-AUDIT-9] Restored original:
    // - filter().join(' ') for multi-cell per column (was row.find → first only)
    // - proper header row detection (allInHeaderZone filter)
    // - column range [colL, nextColL) instead of l-proximity
    const { columns } = tableInfo;
    const colNames = columns.map((c, idx) => {
        const name = c.header.split('\n')[0].trim();
        return name || `Колонка${idx + 1}`;
    });

    const sorted = [...items].sort((a, b) => a.t - b.t || a.l - b.l);
    const rows: NormalizedItem[][] = [];
    let currentRow: NormalizedItem[] = [];
    let lastT = -1;
    for (const it of sorted) {
        if (lastT >= 0 && Math.abs(it.t - lastT) > s.tableRowTolerance) {
            if (currentRow.length) rows.push(currentRow);
            currentRow = [];
        }
        currentRow.push(it);
        lastT = it.t;
    }
    if (currentRow.length) rows.push(currentRow);

    // Filter header rows.
    const headerLs = new Set(columns.map(c => Math.round(c.l * 20)));
    const bodyRows = rows.filter(row => {
        const allInHeaderZone = row.every(it =>
            it.t < s.tableHeaderMaxT + 0.02 &&
            headerLs.has(Math.round(it.l * 20))
        );
        return !allInHeaderZone;
    });

    if (bodyRows.length < s.tableMinRows) return '';

    const blocks: string[] = [];
    for (let i = 0; i < bodyRows.length; i++) {
        const row = bodyRows[i].sort((a, b) => a.l - b.l);
        const lines: string[] = [`[Строка ${i + 1}]`];
        for (let j = 0; j < columns.length; j++) {
            const colL = columns[j].l;
            const nextColL = j + 1 < columns.length ? columns[j + 1].l : 1.1;
            // [FIX] filter + join — gets ALL items in this column, not just first.
            const cellText = row
                .filter(it => it.l >= colL - 0.03 && it.l < nextColL - 0.03)
                .map(it => it.text)
                .join(' ');
            if (cellText) {
                lines.push(`${colNames[j]}: ${cellText}`);
            }
        }
        if (lines.length > 1) blocks.push(lines.join('\n'));
    }
    return blocks.length > 0 ? blocks.join('\n') : '';
}

// ============================================================================
//  HEADING DETECTION
// ============================================================================

/**
 * K-means кластеризация font sizes для определения порога заголовков.
 * Возвращает font size, выше которого items считаются заголовками.
 * Если кластеризация не удалась — возвращает адаптивный fallback
 * (bodyFs + 1 если items есть, иначе старая константа 11).
 *
 * [PDF-ADAPTIVE-FS] Раньше fallback был жёстко `11` — это калибровка под
 * Papich Handbook (body fs=9.47, heading fs=10.96). Для книги с body fs=14
 * возвращать 11 — значит считать весь body (fs=14) заголовками. Теперь
 * fallback использует `bodyFs + 1` (один шаг крупнее body), что работает
 * для любого bodyFs. Если все fs=0 (данных нет) — последний fallback на 11
 * сохранён для back-compat.
 */
export function detectHeadingFsByKmeans(items: NormalizedItem[]): number {
    if (items.length === 0) return 11;

    // Собрать все font sizes.
    const fss = items.map(it => it.fs).filter(fs => fs > 0);
    if (fss.length === 0) return 11;

    // Уникальные sorted.
    const unique = [...new Set(fss)].sort((a, b) => a - b);
    if (unique.length === 1) {
        // [PDF-ADAPTIVE-FS] Все одинаковые — нет заголовков.
        // Раньше возвращали `unique[0] + 1` — для Papich body=9.47 это давало 10.47
        // (выше body, но ниже реальных headings fs=10.96). То же поведение сохранено.
        return unique[0] + 1;
    }

    // K-means k=2: body (small) vs heading (large).
    let bodyMean = unique[0];
    let headingMean = unique[unique.length - 1];
    for (let iter = 0; iter < 10; iter++) {
        let bodySum = 0, bodyCount = 0;
        let headingSum = 0, headingCount = 0;
        for (const fs of fss) {
            if (Math.abs(fs - bodyMean) < Math.abs(fs - headingMean)) {
                bodySum += fs; bodyCount++;
            } else {
                headingSum += fs; headingCount++;
            }
        }
        if (bodyCount > 0) bodyMean = bodySum / bodyCount;
        if (headingCount > 0) headingMean = headingSum / headingCount;
        if (iter > 0 && Math.abs(bodyMean - headingMean) < 0.1) break;
    }

    // Порог — midpoint.
    return (bodyMean + headingMean) / 2;
}

/**
 * Альтернативный heading detector — по гистограмме высот (h).
 * Заголовки часто имеют бóльшую высоту, чем body text.
 */
export function detectHeadingByHeightHistogram(items: NormalizedItem[]): number {
    if (items.length === 0) return 0.02;

    // Гистограмма h (rounded to 0.005).
    const hist = new Map<string, number>();
    for (const it of items) {
        const bucket = Math.round(it.h * 200) / 200;
        const key = bucket.toFixed(3);
        hist.set(key, (hist.get(key) || 0) + 1);
    }

    // Найти самый частый h (body).
    let bodyH = 0;
    let bodyCount = 0;
    for (const [key, count] of hist) {
        if (count > bodyCount) {
            bodyCount = count;
            bodyH = parseFloat(key);
        }
    }

    // Heading threshold = bodyH * 1.3 (на 30% выше body).
    return bodyH * 1.3;
}

export function isSectionMarker(text: string): boolean {
    return SECTION_MARKERS_RE.test(text.trim());
}

// ============================================================================
//  LEVENSHTEIN DISTANCE + HEADING MATCHING
// ============================================================================

export function levenshteinDistance(a: string, b: string): number {
    if (a === b) return 0;
    if (!a.length) return b.length;
    if (!b.length) return a.length;

    const matrix: number[][] = [];
    for (let i = 0; i <= b.length; i++) matrix[i] = [i];
    for (let j = 0; j <= a.length; j++) matrix[0][j] = j;

    for (let i = 1; i <= b.length; i++) {
        for (let j = 1; j <= a.length; j++) {
            const cost = a[j - 1].toLowerCase() === b[i - 1].toLowerCase() ? 0 : 1;
            matrix[i][j] = Math.min(
                matrix[i - 1][j] + 1,
                matrix[i][j - 1] + 1,
                matrix[i - 1][j - 1] + cost,
            );
        }
    }
    return matrix[b.length][a.length];
}

/**
 * [PDF-LAYOUT-D10] Найти heading item via Levenshtein distance.
 * Возвращает лучший match или null.
 */
export function findHeadingByLevenshtein(
    items: NormalizedItem[],
    libraryHeading: string,
): NormalizedItem | null {
    // [BUGFIX PDF-AUDIT-3] Restored original prefix-matching logic.
    // Refactored version compared full text → failed for heading + descriptive text.
    // Original compares first N chars (heading is usually at the start of item).
    const headingLow = libraryHeading.toLowerCase().trim();
    if (!headingLow) return null;

    let bestMatch: NormalizedItem | null = null;
    let bestDistance = Infinity;

    for (const it of items) {
        const textLow = it.text.toLowerCase().trim();
        if (!textLow || textLow.length < 4) continue;

        // Compare first N characters (heading usually at the start of item).
        const compareLen = Math.min(headingLow.length + 10, textLow.length);
        const textPrefix = textLow.slice(0, compareLen);
        const distance = levenshteinDistance(headingLow, textPrefix);

        const normalizedDistance = distance / Math.max(headingLow.length, textPrefix.length);

        if (normalizedDistance < 0.3 && distance < bestDistance) {
            bestDistance = distance;
            bestMatch = it;
        }
    }

    return bestMatch;
}

/**
 * Извлечь ключевые слова из library heading для exact-match search.
 * Убирает wikilinks, digits, punctuation. Возвращает lowercase tokens ≥3 chars.
 */
export function extractHeadingKeywords(libraryHeading: string): string[] {
    // [BUGFIX R5] Restored original: ≥3 chars filter + short-heading fallback.
    const cleaned = libraryHeading
        .replace(/^\d+[\.\)]\s*/, '')
        .replace(/^#+\s*/, '')
        .trim();
    if (!cleaned) return [];

    let words = cleaned
        .split(/[\s,;:.!?()«»"'\/\-+]+/)
        .map(w => w.toLowerCase().trim())
        .filter(w => w.length >= 3);

    // Fallback: if 0 words but cleaned ≥3 chars — use entire string.
    // Covers heading = "PLI" (3 chars), "ATP" (3 chars), etc.
    if (words.length === 0 && cleaned.length >= 3) {
        words = [cleaned.toLowerCase()];
    }

    return [...new Set(words)];
}

// ============================================================================
//  PARAGRAPH JOINING
// ============================================================================

export function isContinuationOfPrevious(
    currentText: string,
    previousText: string | null,
): boolean {
    if (!previousText) return false;
    const prevTrimmed = previousText.trim();
    if (!prevTrimmed) return false;
    // Если предыдущий заканчивается знаком препинания — новый абзац.
    const lastChar = prevTrimmed[prevTrimmed.length - 1];
    if (/[.!?;:]/.test(lastChar)) return false;
    // [BUGFIX PDF-AUDIT-1] Логика была инвертирована: проверяли uppercase start
    // вместо lowercase start. Оригинал: lowercase start → continuation (true).
    // Рефакторенная версия: uppercase start → continuation (true) — неправильно.
    // Возвращено к оригинальной логике: текущий начинается со строчной → продолжение.
    const firstChar = currentText.trim()[0];
    if (firstChar && /[а-яёa-z]/.test(firstChar)) return true;
    return false;
}

export function endsMidSentence(text: string): boolean {
    if (!text) return false;
    const trimmed = text.trim();
    if (!trimmed) return false;
    // Last char не является sentence terminator.
    return !/[.!?;:»)"']$/.test(trimmed);
}

export function startsMidSentence(text: string): boolean {
    if (!text) return false;
    const trimmed = text.trim();
    if (!trimmed) return false;
    // First char — lowercase или цифра (продолжение предложения).
    return /^[а-яa-z\d(«"']/.test(trimmed);
}

/**
 * [PDF-LAYOUT-B6] Paragraph-aware joining.
 * Склеивает items если предыдущий не заканчивается точкой.
 */
export function joinItemsWithParagraphDetection(items: NormalizedItem[]): string {
    if (items.length === 0) return '';
    const lines: string[] = [];
    let prevText: string | null = null;

    for (const it of items) {
        const text = it.text.trim();
        if (!text) continue;
        if (prevText && isContinuationOfPrevious(text, prevText)) {
            // Склеиваем с предыдущим без переноса строки.
            lines[lines.length - 1] += ' ' + text;
        } else {
            lines.push(text);
        }
        prevText = text;
    }
    return lines.join('\n');
}

// ============================================================================
//  COLUMN DETECTION + PROSE RENDERING
// ============================================================================

/**
 * Detect column layout via l-clustering.
 * Возвращает массив колонок: { l: number, items: NormalizedItem[] }.
 */
export function detectColumnLayout(items: NormalizedItem[]): Array<{ l: number; items: NormalizedItem[] }> {
    // A single paragraph can occupy a whole column; never drop small clusters.
    const extent = Math.max(...items.map(it => it.l + it.w)) - Math.min(...items.map(it => it.l));
    const COLUMN_GAP_THRESHOLD = Math.max(extent, .001) * 0.20;
    const bucketWidth = Math.max(extent, .001) * 0.05;

    if (items.length < 2) return [{ l: 0, items }];

    const lBuckets = new Map<number, NormalizedItem[]>();
    for (const it of items) {
        const bucket = Math.round(it.l / bucketWidth) * bucketWidth;
        if (!lBuckets.has(bucket)) lBuckets.set(bucket, []);
        lBuckets.get(bucket)!.push(it);
    }

    const sortedBuckets = [...lBuckets.entries()].sort((a, b) => a[0] - b[0]);

    const columns: Array<{ l: number; items: NormalizedItem[] }> = [];
    let currentColumn: { l: number; items: NormalizedItem[] } | null = null;
    let prevL = -1;

    for (const [l, bucketItems] of sortedBuckets) {
        if (currentColumn === null) {
            currentColumn = { l, items: [...bucketItems] };
        } else if (l - prevL > COLUMN_GAP_THRESHOLD) {
            if (currentColumn.items.length > 0) {
                columns.push(currentColumn);
            }
            currentColumn = { l, items: [...bucketItems] };
        } else {
            currentColumn.items.push(...bucketItems);
        }
        prevL = l;
    }
    if (currentColumn && currentColumn.items.length > 0) {
        columns.push(currentColumn);
    }

    // Fallback: if no columns detected, return all items as one column.
    if (columns.length === 0) return [{ l: 0, items }];

    return columns;
}

/** Column-major reading order, restarting below each full-width block. */
export function orderForReading(items: NormalizedItem[]): NormalizedItem[] {
    if (!items.length) return [];
    const extent = Math.max(...items.map(it => it.l + it.w)) - Math.min(...items.map(it => it.l));
    const spans = items.filter(it => it.w > extent * 0.65).sort((a, b) => a.t - b.t);
    const remaining = new Set(items);
    const result: NormalizedItem[] = [];
    for (const span of [...spans, undefined]) {
        const band = [...remaining].filter(it => it !== span && !spans.includes(it) &&
            (span === undefined || it.t < span.t));
        for (const col of detectColumnLayout(band)) {
            for (const it of [...col.items].sort((a, b) => a.t - b.t || a.l - b.l)) {
                result.push(it); remaining.delete(it);
            }
        }
        if (span) { result.push(span); remaining.delete(span); }
    }
    return result;
}

/** Representative body size; ofs[0] can be a heading or a superscript. */
export function overlayFontSize(item: OverlayItem): number {
    if (typeof item.fs === 'number' && item.fs > 0) return item.fs;
    const sizes = (item.ofs ?? []).filter(n => Number.isFinite(n) && n > 0).sort((a, b) => a - b);
    return sizes.length ? sizes[Math.floor(sizes.length / 2)] : item.fontSize ?? 0;
}

/**
 * Heading-aware joining: при склейке items учитывает, что после заголовка
 * нужен перенос строки (заголовок = item с крупным шрифтом или section marker).
 *
 * [PDF-ADAPTIVE-FS] Если передан `bodyFs` — порог `headingMinFs` считается
 * адаптивно (`bodyFs * 1.15`) вместо хардкода 11. См. detectBodyFontSize.
 *
 * @param bodyFs  Опциональный body fs. Если `null` — fallback на 11.
 */
export function joinItemsWithHeadingDetection(
    items: NormalizedItem[],
    bodyFs: number | null = null,
): string {
    // [BUGFIX PDF-AUDIT-8] Restored original heading detection:
    // - heading marker regex (ГЛАВА, РАЗДЕЛ, Chapter, etc.)
    // - numbered heading regex (N. Heading)
    // - horizontal rule separator before headings
    // [PDF-ADAPTIVE-FS] headingMinFs = bodyFs * 1.15 (was hardcoded 11).
    if (!items || items.length === 0) return '';

    const headingMinFs = bodyFs !== null && bodyFs > 0
        ? bodyFs * 1.15
        : 11;
    const headingMarkerRe = /^(ГЛАВА|РАЗДЕЛ|Часть|CHAPTER|PART|Section|Chapter|Раздел)\b/i;
    const numberedHeadingRe = /^\d+[.)]\s+[А-ЯЁA-Z]/;

    const sorted = [...items].sort((a, b) => a.t - b.t || a.l - b.l);
    const parts: string[] = [];
    for (const it of sorted) {
        const text = it.text;
        if (!text || text.length === 0) continue;

        const isHeading =
            (it.fs >= headingMinFs) ||
            headingMarkerRe.test(text.trim()) ||
            (numberedHeadingRe.test(text.trim()) && text.length < 80);

        if (isHeading && parts.length > 0) {
            parts.push('');  // separator before heading
        }
        parts.push(text);
    }
    return parts.join('\n\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Running prose rendering: sort items, detect columns, join.
 *
 * [PDF-ADAPTIVE-FS] Принимает опциональный `bodyFs` и прокидывает его в
 * `joinItemsWithHeadingDetection` для адаптивного порога заголовков.
 */
export function renderProse(
    items: NormalizedItem[],
    bodyFs: number | null = null,
): string {
    if (items.length === 0) return '';

    return orderForReading(items).map(it => it.text).filter(Boolean).join('\n\n').trim();
}

// ============================================================================
//  SEMANTIC BLOCK EXTRACTION (subset of helpers used by extractSemanticBlock)
// ============================================================================

/**
 * Detect columns for semantic extraction — variant of detectColumnLayout
 * that uses different threshold.
 */
export function detectColumnsForSemantic(items: NormalizedItem[]): Array<{ l: number; items: NormalizedItem[] }> {
    return detectColumnLayout(items);
}

/**
 * Classify heading position relative to columns.
 *   'left'    — heading in left column only
 *   'right'   — heading in right column only
 *   'full'    — heading spans both columns (l < 0.3 and w > 0.5)
 *   'unknown' — heading position unclear
 */
export function classifyHeadingPosition(
    heading: NormalizedItem,
    columns: Array<{ l: number; items: NormalizedItem[] }>,
): 'left' | 'right' | 'full' | 'unknown' {
    if (columns.length < 2) return 'unknown';
    const leftCol = columns[0];
    const rightCol = columns[columns.length - 1];
    if (heading.l < leftCol.l + 0.05 && heading.w < 0.45) return 'left';
    if (heading.l >= rightCol.l - 0.05 && heading.w < 0.45) return 'right';
    if (heading.l < 0.3 && heading.w > 0.5) return 'full';
    return 'unknown';
}

/**
 * Collect body items for a section: items below `heading` in the same column
 * (or both columns if heading spans full width).
 */
export function collectSectionBody(
    heading: NormalizedItem,
    items: NormalizedItem[],
    columns: Array<{ l: number; items: NormalizedItem[] }>,
    layoutOptions: LayoutOptions,
): NormalizedItem[] {
    const headingPos = classifyHeadingPosition(heading, columns);
    const bodyItems: NormalizedItem[] = [];

    if (headingPos === 'full' || columns.length < 2) {
        // Take items below heading across all columns.
        for (const it of items) {
            if (it.t > heading.t + 0.01) {
                bodyItems.push(it);
            }
        }
    } else {
        // Take items below heading in the same column.
        const sameColumn = headingPos === 'left' ? columns[0] : columns[columns.length - 1];
        for (const it of sameColumn.items) {
            if (it.t > heading.t + 0.01) {
                bodyItems.push(it);
            }
        }
        // If left column heading — also take ALL items from right column
        // (they continue the section).
        if (headingPos === 'left' && columns.length > 1) {
            const rightCol = columns[columns.length - 1];
            for (const it of rightCol.items) {
                if (!bodyItems.includes(it)) {
                    bodyItems.push(it);
                }
            }
        }
    }

    return bodyItems;
}

/**
 * Render body items with section markers and paragraph detection.
 */
export function renderBodyWithMarkersAndParagraphs(
    sortedBody: NormalizedItem[],
    layoutOptions: LayoutOptions,
): string {
    // [BUGFIX R3] Restored original ### Section marker handling + paragraph detection.
    if (sortedBody.length === 0) return '';

    const parts: string[] = [];
    let previousText: string | null = null;

    for (const it of sortedBody) {
        const text = it.text;
        if (!text || text.length === 0) continue;

        // [B5] Section marker — mark as ### subheading.
        if (layoutOptions.sectionMarkersDetection && isSectionMarker(text)) {
            parts.push(`### ${text.trim()}`);
            previousText = text;
            continue;
        }

        // [B6] Paragraph detection — join if continuation.
        if (layoutOptions.paragraphDetection
            && previousText !== null
            && isContinuationOfPrevious(text, previousText)) {
            if (parts.length > 0) {
                parts[parts.length - 1] += ' ' + text;
            } else {
                parts.push(text);
            }
        } else {
            parts.push(text);
        }
        previousText = text;
    }

    return parts.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}
