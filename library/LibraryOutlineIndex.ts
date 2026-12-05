// ============================================================================
//  LibraryOutlineIndex.ts
//
//  Outline-парсинг и резолв глав по PDF-странице: тонкий индекс
//  pdfBasename → outlinePath[], кеши парсинга по mtime, fallback через
//  searchLibrary, бинарный поиск главы, pure-хелперы заголовков/секций.
//
//  Содержит:
//    - OutlineIndexState             — mutable state (индекс + кеши + флаг листенеров)
//    - ensurePdfToOutlineIndexBuilt  — построение Map<pdfBasename, outlinePath[]>
//    - parseOutlineFile              — парсинг outline .md (кеш по mtime)
//    - resolveOutlineChapterDirect   — (pdfPath, page) → OutlineMatch (по индексу)
//    - findOutlineViaLibrarySearch   — fallback через searchLibrary (по имени книги)
//    - resolveOutlineFromPaths       — для списка outline-файлов: бинарный поиск главы
//    - resolveOutlineChapterForPdfPage — внешний вход stateful-части (library-search → direct)
//    - bodyMatchHeading              — heading для body-shelf entry
//    - extractSectionFromOutline     — извлечение секции из outline .md
//    - buildHeadingChain             — chain предков для heading
//    - findParentSectionRange        — parent section + page range
//    - extractHeadingsWithPages      — headings с pages из .md файла
//
//  Потребитель — LibraryChapterMapIndex: все вызовы в библиотеке идут через
//  его публичные wrapper'ы (host.chapterMap.*). Внешний вход stateful-части —
//  resolveOutlineChapterForPdfPage (BodyContour.bodyBuildShelf); остальные
//  stateful-функции образуют внутренний граф вызовов. Pure-функции
//  (extractSectionFromOutline, buildHeadingChain, findParentSectionRange,
//  extractHeadingsWithPages, bodyMatchHeading) не требуют state.
// ============================================================================

import { App, TFile } from 'obsidian';
import type NoteAIAssistantPlugin from '../main';
import { DebugLogger } from '../DebugLogger';
import { extractPdfWikilink, normalizePdfPath, computeChapterLevel } from '../TextUtils';
// [Ф2b / Р4-2] Окно резолва [L, L+2] + L-секция (pure; без зависимостей от
// этого модуля — цикла импортов нет).
import { resolveConcentrationChapter } from './LibraryBodySearchScoring';
import type { OutlineMatch, LibraryPluginLike } from './LibraryRetrieverTypes';

// ============================================================================
//  Состояние индекса
// ============================================================================

/** Распарсенный outline-файл: headings с pages (из wikilinks) + mtime для invalidation. */
export type OutlineParsedHeadings = Array<{
    level: number;
    heading: string;
    page: number | null;
    linktext: string | null;
}>;

/**
 * Mutable state для outline index. Класс LibraryRetriever держит один
 * экземпляр и передаёт в функции этого модуля.
 *
 * - `pdfToOutlineFileIndex`: Map<pdfBasename, outlinePath[]> — lazily built
 * - `pdfToOutlineIndexBuilt`: boolean — lazy build guard
 * - `pdfToOutlineListenersRegistered`: boolean — register vault listeners once
 * - `outlineParseCache`: Map<outlinePath, {headings, mtime}> — per-file cache
 */
export interface OutlineIndexState {
    pdfToOutlineFileIndex: Map<string, string[]> | null;
    pdfToOutlineIndexBuilt: boolean;
    pdfToOutlineListenersRegistered: boolean;
    outlineParseCache: Map<string, { headings: OutlineParsedHeadings; mtime: number }>;
}

// ============================================================================
//  Pure-хелперы
// ============================================================================

/**
 * Heading для body-shelf entry: реальный heading главы, если outline-match
 * резолвнулся, иначе fallback «Body match (стр. N)» (такой fake-заголовок
 * отбрасывается headingForExtraction при semantic-извлечении).
 * Потребитель — BodyContour.bodyBuildShelf (через chapterMap).
 */
export function bodyMatchHeading(page: number, outline?: OutlineMatch | null): string {
    return outline?.heading ?? `Body match (стр. ${page})`;
}

/**
 * Извлечь секцию под конкретным heading из outline .md файла.
 * Возвращает текст от heading-строки до следующего heading того же или
 * более высокого уровня. Если heading не найден — первые 5000 символов файла.
 * Потребители — BodyContour (outline-note-фолбэки) и ExtendedPass
 * (explosion-скан), через chapterMap.
 *
 * @param content    Содержимое .md файла
 * @param heading    Heading text (без #-префикса)
 * @param headingRaw Raw heading line (с #-префиксом, опционально)
 */
export function extractSectionFromOutline(
    content: string,
    heading: string,
    headingRaw: string,
): string | null {
    if (!content) return null;
    const lines = content.split(/\r?\n/);
    let startIdx = -1;
    let headingLevel = 0;

    const targetHeadingTrimmed = heading.trim().toLowerCase();
    const targetRawTrimmed = headingRaw.trim();

    // Найти строку heading
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const m = line.match(/^(#{1,6})\s+(.+)$/);
        if (!m) continue;
        const lineHeading = m[2].trim();
        // Сравнение нечувствительно к регистру для устойчивости
        if (lineHeading.toLowerCase() === targetHeadingTrimmed
            || line.trim() === targetRawTrimmed) {
            startIdx = i;
            headingLevel = m[1].length;
            break;
        }
    }

    if (startIdx === -1) {
        // Heading не найден — возвращаем первые 5000 символов как fallback
        return content.slice(0, 5000);
    }

    // Найти следующий heading того же или более высокого уровня
    let endIdx = lines.length;
    for (let i = startIdx + 1; i < lines.length; i++) {
        const m = lines[i].match(/^(#{1,6})\s/);
        if (m && m[1].length <= headingLevel) {
            endIdx = i;
            break;
        }
    }

    return lines.slice(startIdx, endIdx).join('\n').trim();
}

/**
 * Построить chain предков для heading на основе
 * полного списка headings файла.
 *
 * Возвращает массив heading-текстов от непосредственного родителя до
 * корневого H1 (в порядке от ближайшего к дальнему).
 *
 * Пример:
 *   headings = [
 *     {level:1, heading:"Chapter 5: Pancreas"},
 *     {level:5, heading:"Pancreatic Lipase Immunoreactivity (PLI)"},
 *     {level:6, heading:"Available Assays"},  // ← target
 *     {level:6, heading:"Performance of PLI Assays"},
 *   ]
 *   targetIndex = 2 (Available Assays)
 *   → ["Pancreatic Lipase Immunoreactivity (PLI)", "Chapter 5: Pancreas"]
 *
 * Алгоритм: идём от target вверх, для каждого уровня L < target.level
 * берём ближайший heading с level < currentParentLevel.
 */
export function buildHeadingChain(
    headings: Array<{ level: number; heading: string }>,
    targetIndex: number,
): string[] {
    if (!headings || targetIndex < 0 || targetIndex >= headings.length) return [];
    const chain: string[] = [];
    let currentMaxLevel = headings[targetIndex].level;
    // Идём вверх от target
    for (let i = targetIndex - 1; i >= 0; i--) {
        const h = headings[i];
        if (h.level < currentMaxLevel) {
            chain.push(h.heading);
            currentMaxLevel = h.level;
            if (currentMaxLevel <= 1) break;  // дошли до H1
        }
    }
    return chain;
}

/**
 * Найти родительскую секцию и её page range для subheading expansion.
 * Потребитель — DeepSearch (subheading expansion через chapterMap).
 *
 * Если top-match — это heading уровня L (например ##6 "Available Assays"),
 * находим непосредственного родителя (level < L, ближайший выше) и возвращаем
 * { parentIndex, parentHeading, fromPage, toPage } — диапазон страниц,
 * покрывающий родителя и всех его дочерних headings до следующего sibling
 * родителя.
 *
 * @param headings     Полный список headings (с pages)
 * @param targetIndex  Index top-match heading
 * @param maxSpan      Лимит количества страниц (для защиты от огромных секций)
 * @returns            Parent info + page range, или null если parent не найден
 */
export function findParentSectionRange(
    headings: Array<{ level: number; heading: string; page: number | null }>,
    targetIndex: number,
    maxSpan: number,
): { parentIndex: number; parentHeading: string; fromPage: number; toPage: number } | null {
    if (!headings || targetIndex < 0 || targetIndex >= headings.length) return null;
    const targetLevel = headings[targetIndex].level;
    if (targetLevel <= 1) return null;  // target уже H1 — нет родителя

    // Найти непосредственного родителя: ближайший heading выше с level < target.level
    let parentIndex = -1;
    for (let i = targetIndex - 1; i >= 0; i--) {
        if (headings[i].level < targetLevel) {
            parentIndex = i;
            break;
        }
    }
    if (parentIndex < 0) return null;
    const parent = headings[parentIndex];
    if (parent.page == null) return null;

    // Найти конец секции родителя: ближайший heading с level <= parent.level
    // ниже parent (но выше target — не нужно, т.к. target внутри секции).
    // [S2-B / KH-6 — fix] toPage = headings[i].page (ИНКЛЮЗИВНАЯ конвенция —
    // выравнивание с chapterPageRange: верх страницы старта следующей секции
    // принадлежит текущей, если её заголовок в середине/низу). Раньше
    // `page − 1` резал секцию на страницу короче — противоположная ошибка
    // той же природы, что слепое +3 расширение TX3. Потребители конвертируются
    // через единый тип ChapterRange.
    let toPage: number | null = null;
    for (let i = parentIndex + 1; i < headings.length; i++) {
        if (headings[i].level <= parent.level && headings[i].page != null) {
            toPage = headings[i].page!;
            break;
        }
    }
    if (toPage == null || toPage - parent.page! > maxSpan) {
        toPage = parent.page! + maxSpan;
    }

    return {
        parentIndex,
        parentHeading: parent.heading,
        fromPage: parent.page!,
        toPage,
    };
}

/**
 * Извлечь headings с pages из outline файла.
 *
 * Для каждого heading в массиве находит соответствующий PDF wikilink
 * `[[file.pdf#page=N]]` в тексте и извлекает page: проверяет сам heading
 * line + до 3 следующих строк. Окно как в chapterPageRange, но пустые
 * строки пропускаются и сканируется всё окно (chapterPageRange
 * останавливается на первой непустой строке без wikilink).
 * Потребители — ExtendedPass / DomainIndex / DeepSearch (через chapterMap).
 *
 * @param headings  Список headings из metadataCache
 * @param content   Содержимое .md файла
 * @param filePath  Путь к файлу (для логирования, не используется в pure logic)
 * @returns         Массив headings с pages (page = null если wikilink не найден)
 */
export async function extractHeadingsWithPages(
    headings: Array<{ level: number; heading: string; position: { start: { offset: number }; end: { offset: number } } }>,
    content: string,
    filePath: string,
): Promise<Array<{ level: number; heading: string; page: number | null; linktext: string | null }>> {
    const result: Array<{ level: number; heading: string; page: number | null; linktext: string | null }> = [];
    const lines = content.split(/\r?\n/);

    for (const h of headings) {
        const raw = content.slice(h.position.start.offset, h.position.end.offset);
        let page: number | null = null;
        let linktext: string | null = null;

        const direct = extractPdfWikilink(raw);
        if (direct) {
            page = direct.page;
            linktext = direct.linktext;
        } else {
            // Проверяем 3 строки после heading
            const prefix = content.slice(0, h.position.start.offset);
            const startLine = prefix.split(/\r?\n/).length - 1;
            for (let li = startLine + 1; li < Math.min(startLine + 4, lines.length); li++) {
                const nl = lines[li];
                if (/^#{1,6}\s/.test(nl)) break;
                if (!nl.trim()) continue;
                const sub = extractPdfWikilink(nl);
                if (sub) { page = sub.page; linktext = sub.linktext; break; }
                // Пустые строки пропускаем и сканируем всё окно — не прерываемся
                // на первой непустой строке без wikilink.
            }
        }
        result.push({ level: h.level, heading: h.heading, page, linktext });
    }
    return result;
}

// ============================================================================
//  Outline-индекс (stateful: принимает App + State)
// ============================================================================

/**
 * Построить тонкий индекс pdfBasename → outlinePath[] (один раз за сессию).
 *
 * Двухступенчатый скан всех .md (кроме .translations.md): сначала
 * metadataCache.links (быстро), при их отсутствии — regex по cachedRead
 * (надёжнее: ловит [[...pdf#page=N]] в ЛЮБОМ месте файла — body,
 * frontmatter, callouts; metadataCache может пропускать frontmatter links).
 * На мобильном regex-ступень пропускается (полный скан содержимого волта
 * вызывает OOM).
 *
 * Cache: один раз за сессию, инвалидация через vault listeners
 * (регистрируются один раз через plugin.registerEvent).
 *
 * Мутирует `state.pdfToOutlineFileIndex`, `state.pdfToOutlineIndexBuilt`,
 * `state.pdfToOutlineListenersRegistered`.
 */
export async function ensurePdfToOutlineIndexBuilt(
    app: App,
    plugin: NoteAIAssistantPlugin,
    state: OutlineIndexState,
): Promise<Map<string, string[]> | null> {
    if (state.pdfToOutlineIndexBuilt && state.pdfToOutlineFileIndex) {
        return state.pdfToOutlineFileIndex;
    }

    // Promise-дедуп: параллельные callers await'ят один и тот же in-flight build
    // вместо повторной перестройки индекса.
    const inflight = (state as any)._pdfToOutlineBuildPromise as Promise<Map<string, string[]> | null> | undefined;
    if (inflight) return inflight;

    // Регистрируем listeners (один раз). Инвалидация — не «любое .md-событие»:
    // (1) participate-фильтр — событие релевантно только если файл УЖЕ в индексе
    //   ИЛИ в нём есть pdf-викилинки по metadataCache (без чтения файла);
    // (2) дебаунс 600ms — пачка правок схлопывается в один сброс;
    // (3) генерационный маркер — перестройка, стартовавшая ДО нового сброса,
    //   не перезапишет его результат (race-защита).
    if (!state.pdfToOutlineListenersRegistered) {
        const outlineDirty = new Set<string>();
        let outlineDirtyTimer: number | null = null;
        let outlineInvalidateGen = 0;
        const markOutlineDirty = (file: TFile) => {
            // Файл участвует, если уже в индексе ИЛИ содержит pdf-линки (по кэшу).
            const inIndex = !!state.pdfToOutlineFileIndex
                && [...state.pdfToOutlineFileIndex.values()].some(arr => arr.includes(file.path));
            if (!inIndex) {
                try {
                    const cache = app.metadataCache.getFileCache(file);
                    const hasPdfLink = !!cache?.links?.some(l => /\.pdf/i.test(l.link))
                        || !!cache?.embeds?.some(l => /\.pdf/i.test(l.link));
                    if (!hasPdfLink) return; // посторонняя заметка — игнор
                } catch { return; }
            }
            outlineDirty.add(file.path);
            // Invalidate immediately, not when the debounce timer fires: a
            // concurrent build must never publish an old index in this window.
            outlineInvalidateGen++;
            state.pdfToOutlineIndexBuilt = false;
            state.outlineParseCache.delete(file.path);
            // [KS-1 / P0-e] Сброс уровня A (pdfPath → outline-кандидаты):
            // до инвалидации мемо продолжал бы отдать кандидатов удалённого/
            // изменённого outline. Уровень B (outlineParseCache) уже сброшен
            // строкой выше; уровень C (per-page) — чистая функция.
            invalidateOutlineCandidatesMemo(state);
            if (outlineDirtyTimer !== null) window.clearTimeout(outlineDirtyTimer);
            outlineDirtyTimer = window.setTimeout(() => {
                outlineDirtyTimer = null;
                if (outlineDirty.size === 0) return;
                // Already invalidated synchronously above; this timer only
                // coalesces telemetry for a burst of modifications.
                DebugLogger.lib?.debug?.('outlineIndex: debounced invalidation', {
                    dirtyFiles: outlineDirty.size,
                });
                outlineDirty.clear();
            }, 600);
        };
        try {
            plugin.registerEvent(
                app.vault.on('create', (file) => {
                    if (!(file instanceof TFile) || !file.path.endsWith('.md')) return;
                    markOutlineDirty(file);
                })
            );
            plugin.registerEvent(
                app.vault.on('rename', (file) => {
                    if (!(file instanceof TFile) || !file.path.endsWith('.md')) return;
                    state.outlineParseCache.delete(file.path);
                    markOutlineDirty(file);
                })
            );
            plugin.registerEvent(
                app.vault.on('delete', (file) => {
                    if (!(file instanceof TFile) || !file.path.endsWith('.md')) return;
                    state.outlineParseCache.delete(file.path);
                    // [KS-1] Уровень A тоже — файл мог быть чьим-то outline-кандидатом.
                    invalidateOutlineCandidatesMemo(state);
                    // Удаление файла из индекса — всегда релевантно (если он там был).
                    if (state.pdfToOutlineFileIndex
                        && [...state.pdfToOutlineFileIndex.values()].some(arr => arr.includes(file.path))) {
                        if (outlineDirtyTimer !== null) window.clearTimeout(outlineDirtyTimer);
                        outlineInvalidateGen++;
                        state.pdfToOutlineIndexBuilt = false;
                    }
                })
            );
            plugin.registerEvent(
                app.vault.on('modify', (file) => {
                    if (!(file instanceof TFile) || !file.path.endsWith('.md')) return;
                    state.outlineParseCache.delete(file.path);
                    markOutlineDirty(file);
                })
            );
            // Генерация инвалидации видна билду — см. захват ниже.
            (state as any)._outlineInvalidateGen = () => outlineInvalidateGen;
        } catch { /* plugin may not be ready */ }
        state.pdfToOutlineListenersRegistered = true;
    }

    // Build обёрнут в IIFE; promise сохраняется для параллельных callers.
    const buildPromise = (async () => {
    // Генерация инвалидации захвачена В НАЧАЛЕ билда (сравнение в конце).
    const __outlineBuildStartGen: number =
        typeof (state as any)._outlineInvalidateGen === 'function'
            ? ((state as any)._outlineInvalidateGen() as number) : 0;
    const index = new Map<string, string[]>();
    const t0 = Date.now();

    // Regex для ВСЕХ wikilinks с .pdf#page= в ЛЮБОМ месте файла.
    const wikilinkRe = /\[\[([^\]]*?\.pdf#[^\]]*?)\]\]/gi;

    // Сначала пробуем metadataCache.links (быстро, но может пропускать frontmatter)
    const mdFiles = app.vault.getMarkdownFiles();
    let filesWithCacheLinks = 0;
    let filesWithRegexLinks = 0;

    // На мобильном — ТОЛЬКО metadataCache.links (без regex fallback по
    // cachedRead): чтение содержимого тысяч файлов + regex вызывает OOM.
    const isMobile = (plugin as any)?.isMobile === true;

    for (const f of mdFiles) {
        // Пропускаем .translations.md — они не outline-файлы
        if (f.path.endsWith('.translations.md')) continue;

        let foundAnyLink = false;

        // Способ 1: metadataCache.links (быстро)
        const cache = app.metadataCache.getFileCache(f);
        if (cache?.links || cache?.embeds) {
            for (const link of [...(cache.links ?? []), ...(cache.embeds ?? [])]) {
                if (!/\.pdf#page=\d+/i.test(link.link)) continue;
                // NFC-нормализация basename (кириллические пути)
                const pdfBasename = normalizePdfPath(link.link.split('#')[0].split('/').pop());
                if (!pdfBasename || !pdfBasename.endsWith('.pdf')) continue;
                const arr = index.get(pdfBasename) ?? [];
                if (!arr.includes(f.path)) arr.push(f.path);
                index.set(pdfBasename, arr);
                foundAnyLink = true;
            }
        }

        if (foundAnyLink) {
            filesWithCacheLinks++;
            continue;
        }

        // Способ 2: regex по content (медленно, но надёжно)
        // Только если metadataCache не нашёл links (для экономии)
        // На мобильном regex-ступень пропущена (см. выше).
        if (isMobile) continue;

        try {
            const content = await app.vault.cachedRead(f);
            const matches = [...content.matchAll(wikilinkRe)];
            if (matches.length === 0) continue;

            for (const m of matches) {
                const linkTarget = m[1]; // "path/to/Book.pdf#page=123" или "Book.pdf#page=123|alias"
                const pdfPart = linkTarget.split('|')[0].split('#')[0];
                // NFC-нормализация basename (кириллические пути)
                const pdfBasename = normalizePdfPath(pdfPart.split('/').pop());
                if (!pdfBasename || !pdfBasename.endsWith('.pdf')) continue;
                const arr = index.get(pdfBasename) ?? [];
                if (!arr.includes(f.path)) arr.push(f.path);
                index.set(pdfBasename, arr);
                foundAnyLink = true;
            }
            if (foundAnyLink) filesWithRegexLinks++;
        } catch { /* skip file */ }
    }

    // Race-guard: если во время билда пришла НОВАЯ инвалидация (gen вырос
    // относительно захвата в начале), НЕ помечаем индекс свежим — иначе
    // правка, случившаяся во время перестройки, осталась бы невидимой до
    // следующего события. Снапшот оставляем (лучше, чем ничего).
    const __outlineBuildEndGen: number =
        typeof (state as any)._outlineInvalidateGen === 'function'
            ? ((state as any)._outlineInvalidateGen() as number) : __outlineBuildStartGen;
    if (__outlineBuildEndGen !== __outlineBuildStartGen) {
        // The old snapshot may refer to deleted/renamed files. Do not publish
        // it or return it to the current caller as if it were fresh.
        DebugLogger.lib?.debug?.('outlineIndex: build raced with invalidation — discarding stale index', {});
        return null;
    } else {
        state.pdfToOutlineFileIndex = index;
        state.pdfToOutlineIndexBuilt = true;
    }
    DebugLogger.lib?.info?.(`ensurePdfToOutlineIndexBuilt: built index with ${index.size} PDFs. Sources: cache=${filesWithCacheLinks}, regex=${filesWithRegexLinks}. Sample keys: ${[...index.keys()].slice(0, 5).join(' | ')}`, {
        pdfsMapped: index.size,
        filesWithCacheLinks,
        filesWithRegexLinks,
        durationMs: Date.now() - t0,
        sampleKeys: [...index.keys()].slice(0, 10),
    });
    return index;
    })(); // end of buildPromise IIFE

    (state as any)._pdfToOutlineBuildPromise = buildPromise;
    try {
        return await buildPromise;
    } finally {
        (state as any)._pdfToOutlineBuildPromise = undefined;
    }
}

/**
 * Распарсить outline-файл (кеш по mtime).
 *
 * Возвращает headings с page/linktext (linktext — original case) в порядке
 * документа. Для каждого heading ищет PDF-wikilink: в самой строке heading
 * или в окне до 3 строк ниже (пустые строки пропускаются, сканируется всё
 * окно — в отличие от chapterPageRange, который останавливается на первой
 * непустой строке без wikilink).
 *
 * Мутирует `state.outlineParseCache`.
 */
export async function parseOutlineFile(
    app: App,
    outlinePath: string,
    state: OutlineIndexState,
): Promise<OutlineParsedHeadings | null> {
    const file = app.vault.getAbstractFileByPath(outlinePath);
    if (!(file instanceof TFile)) return null;

    const mtime = file.stat.mtime;
    const generation = outlineMemo(state).generation;
    const cached = state.outlineParseCache.get(outlinePath);
    if (cached && cached.mtime === mtime) return cached.headings;

    const cache = app.metadataCache.getFileCache(file);
    const headings = cache?.headings;
    if (!headings || headings.length === 0) return null;

    const content = await app.vault.cachedRead(file);
    if (generation !== outlineMemo(state).generation || file.stat.mtime !== mtime
        || app.vault.getAbstractFileByPath(outlinePath) !== file) return null;
    const lines = content.split(/\r?\n/);

    // [Ф2a / Low-fix гигиена outline] Невидимые пробелы (EN-SPACE U+2002,
    // NBSP U+00A0, тонкие/узкие варианты) в заголовках ломали точный
    // матчинг заголовков и викилинков: «CHAPTER\u2002117» ≠ «CHAPTER 117»,
    // пилюли деградировали до «голых» CHAPTER NNN. Нормализация — обычный
    // пробел + collapse повторов; применяется к heading и linktext (ключи
    // сравнения, НЕ к отображаемому содержимому заметок).
    const normalizeOutlineSpacing = (s: string): string =>
        s.replace(/[\u00A0\u2000-\u200B\u202F\u205F\u3000\uFEFF]/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();

    const result: OutlineParsedHeadings = [];
    for (const h of headings) {
        const raw = content.slice(h.position.start.offset, h.position.end.offset);
        const direct = extractPdfWikilink(raw);
        if (direct) {
            result.push({
                level: h.level,
                heading: normalizeOutlineSpacing(h.heading),
                page: direct.page,
                linktext: normalizeOutlineSpacing(direct.linktext),
            });
            continue;
        }
        // Проверяем 3 следующие строки
        const prefix = content.slice(0, h.position.start.offset);
        const startLine = prefix.split(/\r?\n/).length - 1;
        let found = false;
        for (let li = startLine + 1; li < Math.min(startLine + 4, lines.length); li++) {
            const nl = lines[li];
            if (/^#{1,6}\s/.test(nl)) break;
            if (!nl.trim()) continue;
            const sub = extractPdfWikilink(nl);
            if (sub) {
                result.push({
                    level: h.level,
                    heading: normalizeOutlineSpacing(h.heading),
                    page: sub.page,
                    linktext: normalizeOutlineSpacing(sub.linktext),
                });
                found = true;
                break;
            }
            // Пустые строки пропускаем и сканируем всё окно — не прерываемся
            // на первой непустой строке без wikilink.
        }
        if (!found) {
            result.push({ level: h.level, heading: normalizeOutlineSpacing(h.heading), page: null, linktext: null });
        }
    }

    state.outlineParseCache.set(outlinePath, { headings: result, mtime });
    return result;
}

/**
 * Найти outline-файл через searchLibrary — fallback, когда тонкий индекс
 * не содержит PDF (outline-файл без стандартных [[...pdf#page=N]] wikilinks
 * или metadataCache не индексировал).
 *
 * Алгоритм:
 *   1. Извлекаем book name из PDF basename (убираем .pdf, "pdf-" prefix)
 *   2. searchLibrary(null, [], [bookName]) → находит .md файлы с этим именем
 *   3. Для каждого результата — проверяем, есть ли в нём wikilink к нашему PDF
 *   4. Считаем "outline score" = количество heading'ов с pdf wikilinks
 *   5. Сортируем по score (больше = лучше), берём первого с score > 0
 */
// Мемо-кэш последнего вызова: главный вход (resolveOutlineChapterForPdfPage)
// и index-miss ветка resolveOutlineChapterDirect зовут его с теми же
// аргументами — без мемо самый дорогой путь (searchLibrary + N×cachedRead)
// дублировался бы.
// Memoization belongs to the index state/vault, not to a process-wide PDF path.
// A generation invalidates both levels and prevents older in-flight reads from
// repopulating either cache after a modify/delete event.
interface OutlineMemo {
    generation: number;
    pages: Map<string, { v: OutlineMatch; ts: number }>;
    candidates: Map<string, string[]>;
    inflight: Map<string, Promise<string[]>>;
}
const outlineMemos = new WeakMap<OutlineIndexState, OutlineMemo>();
function outlineMemo(state: OutlineIndexState): OutlineMemo {
    let memo = outlineMemos.get(state);
    if (!memo) {
        memo = { generation: 0, pages: new Map(), candidates: new Map(), inflight: new Map() };
        outlineMemos.set(state, memo);
    }
    return memo;
}
/** [TROUBLESHOOT-2026-12-01] Нормализация pdfPath для ключей мемо (уровень A
 * и page-уровень): [[…]], кавычки, |alias и #page-фрагменты дают один ключ.
 * Иначе «[[pdf-X.pdf#page=117|p.99]]» из заголовка кандидата и «pdf-X.pdf»
 * из body-поиска — два разных ключа одной книги → повторный searchLibrary. */
function outlineMemoKey(pdfPath: string): string {
    return pdfPath
        .replace(/['"]/g, '')
        .replace(/^\[\[/, '')
        .replace(/\]\]/g, '')
        .split('|')[0].split('#')[0].trim();
}
function memoKey(pdfPath: string, page: number): string { return `${outlineMemoKey(pdfPath)}::${page}`; }
function invalidateOutlineCandidatesMemo(state: OutlineIndexState): void {
    const memo = outlineMemo(state);
    memo.generation++;
    memo.pages.clear();
    memo.candidates.clear();
    memo.inflight.clear();
}

/** Resolve the heading's link in the context of its own outline, then compare
 * the actual vault paths. Basename-only inputs cannot distinguish duplicate
 * files unless Obsidian can resolve them, so use them only as a last resort. */
function headingTargetsPdf(app: App, outlinePath: string, linktext: string | null, pdfPath: string): boolean {
    if (!linktext || !pdfPath) return false;
    const clean = (s: string) => s.replace(/^\[\[/, '').replace(/\]\]$/, '').split('|')[0].split('#')[0].trim();
    const link = clean(linktext), target = clean(pdfPath);
    const normalize = (s: string) => normalizePdfPath(s.replace(/^\.\//, ''));
    const resolver = app.metadataCache?.getFirstLinkpathDest;
    const resolve = (s: string) => {
        try { return typeof resolver === 'function' ? resolver.call(app.metadataCache, s, outlinePath) : null; }
        catch { return null; }
    };
    const linkedFile = resolve(link);
    let targetFile: any = null;
    try { targetFile = app.vault.getAbstractFileByPath(target); } catch { /* unresolved */ }
    // For a bare name both sides use Obsidian's same source-relative resolution.
    if (!targetFile && !target.includes('/')) targetFile = resolve(target);
    if (linkedFile?.path && targetFile?.path) return normalize(linkedFile.path) === normalize(targetFile.path);
    if (linkedFile?.path && target.includes('/')) return normalize(linkedFile.path) === normalize(target);
    if (target.includes('/')) {
        if (normalize(link) === normalize(target)) return true;
        const dir = outlinePath.includes('/') ? outlinePath.slice(0, outlinePath.lastIndexOf('/') + 1) : '';
        return normalize(dir + link) === normalize(target);
    }
    return normalize(link.split('/').pop() ?? '') === normalize(target);
}

/**
 * [KS-1 / уровень A] Outline-кандидаты книги (pdfPath → отсортированные по
 * outline-score пути): searchLibrary + скоринг кандидатов — ОДИН раз на
 * книгу; параллельные вызовы партии делят один in-flight Promise (без
 * дублирования внешнего поиска). Живёт до vault-инвалидации (сброс в
 * ensurePdfToOutlineIndexBuilt-листенерах — markOutlineDirty/delete).
 * [TROUBLESHOOT-2026-12-01] Ключ мемо — нормализованный путь (outlineMemoKey):
 * разные написания одного PDF не порождают повторный searchLibrary.
 */
async function findOutlineCandidatesForPdf(
    app: App,
    api: LibraryPluginLike | null,
    state: OutlineIndexState,
    pdfPath: string,
): Promise<string[]> {
    if (!api) return [];
    const memo = outlineMemo(state);
    const key = outlineMemoKey(pdfPath);
    const memoHit = memo.candidates.get(key);
    if (memoHit) return memoHit;
    const inflight = memo.inflight.get(key);
    if (inflight) return inflight;
    const generation = memo.generation;
    const p = (async () => {
        const candidates = await findOutlineCandidatesForPdfInner(app, api, state, pdfPath);
        if (memo.generation !== generation) return findOutlineCandidatesForPdf(app, api, state, pdfPath);
        // Empty results include temporary API/cache failure; do not turn an
        // unknown result into a permanent negative for the rest of the session.
        if (candidates.length) memo.candidates.set(key, candidates);
        return candidates;
    })();
    memo.inflight.set(key, p);
    try {
        return await p;
    } finally {
        if (memo.inflight.get(key) === p) memo.inflight.delete(key);
    }
}

/**
 * [KS-1 / уровень A — внутренний] Скоринг outline-кандидатов книги:
 * page-НЕзависимая часть прежнего findOutlineViaLibrarySearchInner
 * (нормализация pdfPath → bookName → searchLibrary → фильтры → счёт
 * outline-score → сортировка). Мемо не делает — вызывающий кеширует.
 */
async function findOutlineCandidatesForPdfInner(
    app: App,
    api: LibraryPluginLike | null,
    state: OutlineIndexState,
    pdfPath: string,
): Promise<string[]> {
    if (!api) return [];

    // Нормализация: pdfPath может содержать ]] quotes
    const cleanPdfPath = pdfPath
        .replace(/['"]/g, '')
        .replace(/^\[\[/, '')
        .replace(/\]\]/g, '')
        .split('|')[0].split('#')[0].trim();

    // Извлечь book name из PDF basename
    const pdfBasename = cleanPdfPath.split('/').pop() || cleanPdfPath;
    const bookName = pdfBasename
        .replace(/\.pdf$/i, '')
        .replace(/^pdf-/i, '')
        .trim();

    if (!bookName || bookName.length < 3) return [];

    DebugLogger.lib?.info?.(`findOutlineViaLibrarySearch: searching for "${bookName}" (pdfBasename: "${pdfBasename}")`);

    let results: any[];
    try {
        results = await api.searchLibrary(null, [], [bookName]);
    } catch (e) {
        DebugLogger.lib?.warn?.(`findOutlineViaLibrarySearch: searchLibrary failed`, {
            error: e instanceof Error ? e.message : String(e),
        });
        return [];
    }

    if (!Array.isArray(results) || results.length === 0) {
        DebugLogger.lib?.warn?.(`findOutlineViaLibrarySearch: no results for "${bookName}"`);
        return [];
    }

    // Для каждого результата — проверить, содержит ли он wikilink к нашему PDF
    // и посчитать "outline score" (количество heading'ов с pdf wikilinks).
    const lowerPdfBasename = pdfBasename.toLowerCase();
    const lowerPdfNoExt = lowerPdfBasename.replace(/\.pdf$/i, '');

    const candidates: Array<{ filePath: string; outlineScore: number; fileBasename: string }> = [];

    for (const r of results) {
        if (!r?.filePath) continue;

        // Пропускаем .translations.md — это не outline
        if (r.filePath.endsWith('.translations.md')) continue;
        // Пропускаем "- Images" файлы — это галереи изображений, не outline
        if (/-\s*images?\.md$/i.test(r.filePath)) {
            DebugLogger.lib?.debug?.(`findOutlineViaLibrarySearch: skipping images gallery: ${r.filePath.split('/').pop()}`);
            continue;
        }

        // Проверяем, есть ли в файле wikilink к нашему PDF
        const file = app.vault.getAbstractFileByPath(r.filePath);
        if (!(file instanceof TFile)) continue;

        const cache = app.metadataCache.getFileCache(file);
        const links = cache?.links ?? [];
        const hasOurPdf = links.some(l =>
            l.link.toLowerCase().includes(lowerPdfNoExt)
        );
        const embeds = cache?.embeds ?? [];
        const hasOurPdfEmbed = embeds.some(e =>
            e.link.toLowerCase().includes(lowerPdfNoExt)
        );

        if (!hasOurPdf && !hasOurPdfEmbed) {
            // Дополнительно: regex по content
            try {
                const content = await app.vault.cachedRead(file);
                const contentLower = content.toLowerCase();
                if (!contentLower.includes(lowerPdfNoExt)) continue;
            } catch { continue; }
        }

        // Считаем "outline score": количество heading'ов с pdf wikilinks.
        // Настоящий outline имеет много heading'ов с [[...pdf#page=N]].
        // Отдельная заметка (Эритропоэз.md) имеет 2-12 headings БЕЗ wikilinks.
        const headings = await parseOutlineFile(app, r.filePath, state);
        const withPages = headings?.filter(h => h.page != null && h.linktext)?.length ?? 0;

        // Также бонус за совпадение имени файла с book name
        const fileBasename = file.basename;
        const nameMatch = fileBasename.toLowerCase().includes(bookName.toLowerCase()) ? 10 : 0;
        const outlineScore = withPages + nameMatch;

        DebugLogger.lib?.info?.(`findOutlineViaLibrarySearch: candidate "${fileBasename}" — outline score: ${outlineScore} (headings with pdf: ${withPages}, nameMatch: ${nameMatch})`);

        if (outlineScore > 0) {
            candidates.push({ filePath: r.filePath, outlineScore, fileBasename });
        }
    }

    // Сортируем по outline score (больше = лучше).
    candidates.sort((a, b) => {
        if (b.outlineScore !== a.outlineScore) return b.outlineScore - a.outlineScore;
        // При равенстве — короче basename (меньше шанс суффикса «- Images» и т.п.)
        return a.fileBasename.length - b.fileBasename.length;
    });

    return candidates.map(c => c.filePath);
}

/**
 * [KS-1 / уровень A] Публичный доступ для концентрационного резолва:
 * лучший outline-файл книги (или null) — searchLibrary ОДИН раз на книгу
 * на партию (вместо каждого (pdfPath::page)-мисса).
 */
export async function resolveOutlinePathForPdf(
    app: App,
    api: LibraryPluginLike | null,
    state: OutlineIndexState,
    pdfPath: string,
): Promise<string | null> {
    const paths = await findOutlineCandidatesForPdf(app, api, state, pdfPath);
    return paths.length > 0 ? paths[0] : null;
}

export async function findOutlineViaLibrarySearch(
    app: App,
    api: LibraryPluginLike | null,
    state: OutlineIndexState,
    pdfPath: string,
    page: number,
): Promise<OutlineMatch | null> {
    if (!api) return null;
    const memo = outlineMemo(state);
    const generation = memo.generation;
    const k = memoKey(pdfPath, page);
    const hit = memo.pages.get(k);
    if (hit && Date.now() - hit.ts < 30_000) return hit.v;
    const v = await findOutlineViaLibrarySearchInner(app, api, state, pdfPath, page);
    if (memo.generation !== generation) return findOutlineViaLibrarySearch(app, api, state, pdfPath, page);
    // Null also covers errors, unavailable metadata and index readiness.
    if (v) {
        if (memo.pages.size >= 16) {
            const first = memo.pages.keys().next().value;
            if (first !== undefined) memo.pages.delete(first);
        }
        memo.pages.set(k, { v, ts: Date.now() });
    }
    return v;
}

async function findOutlineViaLibrarySearchInner(
    app: App,
    api: LibraryPluginLike | null,
    state: OutlineIndexState,
    pdfPath: string,
    page: number,
): Promise<OutlineMatch | null> {
    if (!api) return null;
    // [KS-1 / P0-e] Кандидаты книги — через кеш УРОВНЯ A (searchLibrary и
    // скоринг кандидатов ОДИН раз на книгу, page-независимо); здесь остаётся
    // только page-зависимый резолв (resolveOutlineFromPaths, уровни B/C).
    const candidates = await findOutlineCandidatesForPdf(app, api, state, pdfPath);
    if (candidates.length === 0) {
        DebugLogger.lib?.warn?.(`findOutlineViaLibrarySearch: no candidates with outline score > 0`);
        return null;
    }
    for (const c of candidates) {
        const match = await resolveOutlineFromPaths(app, state, [c], pdfPath, page);
        if (match) return match;
    }
    return null;
}

/**
 * Helper: для списка outline-файлов — парсим каждый, ищем heading.
 *
 * Бинарный поиск: наибольший headingPage ≤ page среди headings с
 * pdf-wikilink'ами (список outline-файлов уже отфильтрован по PDF выше —
 * индексом pdfBasename или library-search'ем). Вычисляет chapterTo —
 * страницу следующего heading уровня ≤ L (fallback: fromPage + 30).
 */
export async function resolveOutlineFromPaths(
    app: App,
    state: OutlineIndexState,
    outlinePaths: string[],
    pdfPath: string,
    page: number,
): Promise<OutlineMatch | null> {
    for (const outlinePath of outlinePaths) {
        const headings = await parseOutlineFile(app, outlinePath, state);
        if (!headings || headings.length === 0) {
            DebugLogger.lib?.warn?.('resolveOutlineChapterDirect: outline file has no headings', {
                outlinePath: outlinePath.split('/').pop(),
            });
            continue;
        }

        const file = app.vault.getAbstractFileByPath(outlinePath);
        const bookName = file instanceof TFile ? file.basename : outlinePath;

        const withPages = headings.filter(h => h.page != null && headingTargetsPdf(app, outlinePath, h.linktext, pdfPath));
        if (withPages.length === 0) {
            // debug, не warn — это нормально для non-outline .md файлов
            DebugLogger.lib?.debug?.(`resolveOutlineChapterDirect: no headings with pdf wikilinks in "${outlinePath.split('/').pop()}" (total: ${headings.length})`);
            continue;
        }

        // Сортируем по page
        withPages.sort((a, b) => (a.page! - b.page!));

        // Бинарный поиск: largest headingPage ≤ page
        let lo = 0, hi = withPages.length - 1, resultIdx = -1;
        while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            if (withPages[mid].page! <= page) {
                resultIdx = mid;
                lo = mid + 1;
            } else {
                hi = mid - 1;
            }
        }
        if (resultIdx < 0) {
            DebugLogger.lib?.warn?.('resolveOutlineChapterDirect: page is BEFORE first heading', {
                outlinePath: outlinePath.split('/').pop(),
                page,
                firstHeadingPage: withPages[0].page,
            });
            continue;
        }

        // [TASK 16 / F5 — AUDIT M-1] Суб-пилюльная фрагментация легаси-резолва:
        // бинарный поиск брал ближайшую пилюлю ЛЮБОГО уровня — 226/843 якорей
        // (27%) получали «главу» из 1–2 страниц (SCHALM 74/137, SKIN 33/90,
        // Jubb7 41/113). Теперь выбор пилюли зеркалит концентрационный резолв
        // (resolveConcentrationChapter): главный уровень книги L считается на
        // лету (computeChapterLevel, pure, O(4·H)); предпочитается заголовок
        // уровня РОВНО L ≤ page; нет L-заголовка до якоря (преамбула части) —
        // объемлющий уровень < L; нет и его — прежний ближайший-любой
        // (легаси-фолбэк для книг без секционной структуры, L == null).
        let matchIdx = resultIdx;
        const bookLevel = computeChapterLevel(withPages);
        if (bookLevel != null) {
            // A more recent enclosing heading closes any previous L chapter.
            // In its preamble do not reach back across that boundary.
            for (let i = withPages.length - 1; i >= 0; i--) {
                if ((withPages[i].page as number) > page) continue;
                if (withPages[i].level <= bookLevel) { matchIdx = i; break; }
            }
        }

        const match = withPages[matchIdx];
        const L = match.level;

        // Вычислить chapterTo: ближайший heading с level <= L ниже match
        let chapterTo: number | null = null;
        const fromPage = match.page!;
        for (let j = withPages.indexOf(match) + 1; j < withPages.length; j++) {
            if (withPages[j].level > L) continue;
            if (withPages[j].page == null) continue;
            // Heading на той же странице — пропускаем: иначе to = from - 1 < from
            // (невалидный диапазон).
            if (withPages[j].page === fromPage) continue;
            // Wikilinks, указывающие назад, — пропускаем.
            if (withPages[j].page! < fromPage) continue;
            // chapterTo = страница следующего heading (включаем её): следующий
            // heading часто начинается в СЕРЕДИНЕ страницы — верхняя часть
            // страницы принадлежит текущей главе.
            chapterTo = withPages[j].page!;
            break;
        }
        // The last heading is NOT the last page of the book. With no next
        // heading, return only the observed interval through the requested
        // page; do not fabricate a future end or claim a verified boundary.
        const chapterEndKnown = chapterTo != null && chapterTo >= fromPage;
        if (!chapterEndKnown) chapterTo = Math.max(fromPage, page);

        // Валидация диапазона: без неё бинарный поиск вернул бы «последнюю»
        // главу чужого outline (тот же PDF-линк, другой диапазон — например,
        // heading на стр. 65 при запросе стр. 587), и dropdown полки показывал
        // бы неверные источники.
        if (page > chapterTo) {
            DebugLogger.lib?.debug?.('resolveOutlineFromPaths: page outside chapter range, skipping', {
                outlinePath: outlinePath.split('/').pop(),
                page,
                chapterFrom: fromPage,
                chapterTo,
            });
            continue;
        }

        const result: OutlineMatch & { chapterEndKnown: boolean } = {
            chapterEndKnown, outlinePath,
            bookName,
            heading: match.heading,
            headingRaw: extractPdfWikilink(match.heading) ? match.heading
                : `${match.heading} [[${match.linktext}#page=${match.page}]]`,
            displayParentHeading: buildHeadingChain(headings, headings.indexOf(match))[0],
            chapterFrom: match.page!,
            chapterTo,
            headingPage: match.page!,
        };

        DebugLogger.lib?.info?.('resolveOutlineChapterDirect: FOUND', {
            pdfPath: pdfPath.slice(0, 50), page,
            outlinePath: outlinePath.split('/').pop(),
            heading: match.heading.slice(0, 50),
            chapterFrom: match.page!,
            chapterTo,
        });
        return result;
    }

    return null;
}

/**
 * Прямой lookup: (pdfPath, page) → outline chapter — по тонкому индексу
 * pdfBasename → outlinePath[].
 *
 * 1. Индекс (ensurePdfToOutlineIndexBuilt), ключ — нормализованный basename
 *    (альтернативный ключ — без расширения .pdf).
 * 2. Outline-файлы парсятся (кеш по mtime) в resolveOutlineFromPaths —
 *    там бинарный поиск и chapterTo.
 * 3. При index-miss — fallback findOutlineViaLibrarySearch (searchLibrary
 *    по имени книги).
 *
 * Тонкий индекс вместо «entry на каждую страницу каждой главы»: правка
 * outline требует перечитать файл (не перестроить индекс), память O(PDFs),
 * границы главы реальные (лимит +30 — только fallback).
 */
export async function resolveOutlineChapterDirect(
    app: App,
    plugin: NoteAIAssistantPlugin,
    state: OutlineIndexState,
    libraryApi: LibraryPluginLike | null,
    pdfPath: string,
    page: number,
): Promise<OutlineMatch | null> {
    if (!pdfPath || page == null || page < 1) return null;

    // Оборонительная нормализация pdfPath.
    const cleanPdfPath = pdfPath
        .replace(/['"]/g, '')
        .replace(/^\[\[/, '')
        .replace(/\]\]/g, '')
        .split('|')[0]
        .split('#')[0]
        .trim();

    const pdfToOutline = await ensurePdfToOutlineIndexBuilt(app, plugin, state);
    if (!pdfToOutline) {
        DebugLogger.lib?.warn?.('resolveOutlineChapterDirect: pdfToOutline index is null', {
            pdfPath: cleanPdfPath.slice(0, 60), page,
        });
        return null;
    }
    if (pdfToOutline.size === 0) {
        DebugLogger.lib?.warn?.('resolveOutlineChapterDirect: pdfToOutline index is EMPTY', {
            pdfPath: cleanPdfPath.slice(0, 60), page,
        });
        return null;
    }

    // Нормализация через normalizePdfPath (NFC + lowercase + strip brackets):
    // NFD-пути на macOS иначе не матчили NFC-ключи индекса.
    const pdfBasename = cleanPdfPath.split('/').pop() || cleanPdfPath;
    const normalizedBase = normalizePdfPath(pdfBasename);
    const linktextKey = normalizedBase.endsWith('.pdf') ? normalizedBase : `${normalizedBase}.pdf`;

    // Найти outline-файлы для этого PDF
    const outlinePaths = pdfToOutline.get(linktextKey);
    if (!outlinePaths || outlinePaths.length === 0) {
        // Попробовать без .pdf расширения
        const linktextNoExt = linktextKey.replace(/\.pdf$/i, '');
        const altPaths = pdfToOutline.get(linktextNoExt);
        if (!altPaths || altPaths.length === 0) {
            // PDF basename не в индексе — searchLibrary fallback.
            DebugLogger.lib?.info?.(
                `resolveOutlineChapterDirect: PDF not in index, trying searchLibrary fallback. ` +
                `PDF basename: "${linktextKey}", index size: ${pdfToOutline.size}`
            );
            const libMatch = await findOutlineViaLibrarySearch(app, libraryApi, state, pdfPath, page);
            if (libMatch) return libMatch;

            // Текстовый лог для диагностики.
            const sampleKeys = [...pdfToOutline.keys()].slice(0, 8);
            DebugLogger.lib?.warn?.(
                `resolveOutlineChapterDirect: PDF basename NOT in index AND searchLibrary failed. ` +
                `Looking for: "${linktextKey}". ` +
                `Index size: ${pdfToOutline.size}. ` +
                `Sample keys: [${sampleKeys.map(k => `"${k}"`).join(', ')}]`
            );
            return null;
        }
        return resolveOutlineFromPaths(app, state, altPaths, pdfPath, page);
    }

    return resolveOutlineFromPaths(app, state, outlinePaths, pdfPath, page);
}

/**
 * Reverse-lookup: для (pdfPath, page) найти outline-главу.
 * Внешний вход stateful-части модуля; вызыватель —
 * BodyContour.bodyBuildShelf (через chapterMap).
 *
 * Стратегия:
 *   1. findOutlineViaLibrarySearch — searchLibrary по имени книги. Найденный
 *      диапазон валидируется (page ∈ [chapterFrom, chapterTo]); при выходе
 *      за диапазон — уточняющий резолв по этому же outline-файлу
 *      (resolveOutlineFromPaths).
 *   2. Fallback: resolveOutlineChapterDirect — тонкий индекс pdfBasename.
 *   3. Ничего не нашли → null: caller строит fallback-heading
 *      «Body match (стр. N)».
 *
 * @param app        Obsidian App
 * @param plugin     NoteAIAssistantPlugin (для registerEvent listeners)
 * @param state      OutlineIndexState
 * @param libraryApi Library Search plugin API (для fallback'а через searchLibrary)
 * @param pdfPath    pdfPath из BodyMatch (basename или полный путь — нормализуется)
 * @param page       page из BodyMatch
 */
export async function resolveOutlineChapterForPdfPage(
    app: App,
    plugin: NoteAIAssistantPlugin,
    state: OutlineIndexState,
    libraryApi: LibraryPluginLike | null,
    pdfPath: string,
    page: number,
): Promise<OutlineMatch | null> {
    if (!pdfPath || page == null || page < 1) return null;

    // Сначала — поиск по ИМЕНИ КНИГИ (searchLibrary): в индексе Library Search
    // лежат только библиотечные outline-файлы; персональные заметки с pdf-линками
    // (например «Мантийная зона.md») туда не попадают и исключаются
    // автоматически. Тонкий индекс (resolveOutlineChapterDirect) — fallback,
    // если library search ничего не вернул.
    if (libraryApi) {
        const libraryMatch = await findOutlineViaLibrarySearch(app, libraryApi, state, pdfPath, page);
        if (libraryMatch) {
            // Валидация диапазона: library search возвращает outline, но нужно
            // проверить, что page попадает в [chapterFrom, chapterTo].
            if (page >= libraryMatch.chapterFrom && page <= libraryMatch.chapterTo) {
                DebugLogger.lib?.info?.('resolveOutlineChapterForPdfPage: FOUND via library search', {
                    pdfPath: pdfPath.slice(0, 50), page,
                    outlinePath: libraryMatch.outlinePath.split('/').pop(),
                    heading: libraryMatch.heading.slice(0, 50),
                    chapterFrom: libraryMatch.chapterFrom,
                    chapterTo: libraryMatch.chapterTo,
                });
                return libraryMatch;
            } else {
                DebugLogger.lib?.debug?.('resolveOutlineChapterForPdfPage: library search found outline but page outside range', {
                    page,
                    chapterFrom: libraryMatch.chapterFrom,
                    chapterTo: libraryMatch.chapterTo,
                    outlinePath: libraryMatch.outlinePath.split('/').pop(),
                });
                // Уточняющий резолв по этому же outline-файлу (другая глава).
                const refined = await resolveOutlineFromPaths(
                    app, state, [libraryMatch.outlinePath], pdfPath, page,
                );
                if (refined) return refined;
            }
        }
    }

    // Fallback: прямой lookup по индексу pdfBasename.
    const directMatch = await resolveOutlineChapterDirect(app, plugin, state, libraryApi, pdfPath, page);
    if (directMatch) return directMatch;

    DebugLogger.lib?.warn?.('resolveOutlineChapterForPdfPage: no match found', {
        pdfPath: pdfPath.slice(0, 50), page,
    });
    return null;
}

// ============================================================================
//  [Ф2b / Р4-2] КОНЦЕНТРАЦИОННЫЙ РЕЗОЛВ: L-секция + окно заголовка [L, L+2]
// ============================================================================

/**
 * [Ф2b / Р4-2] Результат концентрационного резолва: OutlineMatch с границами
 * L-СЕКЦИИ (не ближайшей пилюли) + заголовки окна.
 *
 * - heading / resolvedTopic — заголовок ЗАПИСИ полки: ближайшая к якорю
 *   пилюля уровня из [L, L+2] (суб-секция точнее отвечает запросу —
 *   «LEUKON» для якоря внутри CH 117 SCHALM);
 * - chapterTitle — подзаголовок записи: объемлющая L-пилюля;
 * - chapterFrom/chapterTo — границы L-секции (wholeChapterMode, G, дедуп);
 * - chapterLevel — L книги (computeChapterLevel; диагностика/трейс).
 *
 * Потребитель — LibraryBodyContour.bodyBuildShelf за флагом
 * deepSearchConcentrationMode (обёртка — ChapterMapIndex).
 */
export interface ConcentrationOutlineMatch extends OutlineMatch {
    resolvedTopic: string;
    chapterTitle: string;
    chapterLevel: number;
    /** Conservative end for cross-page evidence; absent if the end is estimated. */
    evidenceTo?: number;
}

/**
 * [Ф2b / Р4-2] Резолв L-главы для страницы body-мэтча.
 *
 * Отличие от resolveOutlineChapterForPdfPage: границы и заголовки — по
 * ГЛАВНОМУ уровню книги L (computeChapterLevel: медиана секции ∈ [3, 60]
 * страниц), а не по ближайшей пилюле любого уровня. Кандидатные outline-файлы
 * собираются теми же двумя механизмами (library-search по имени книги →
 * тонкий индекс pdfBasename — переиспользуются экспортированные хелперы);
 * для каждого: parseOutlineFile (кеш по mtime) → computeChapterLevel →
 * resolveConcentrationChapter (pure, LibraryBodySearchScoring).
 *
 * Файл без секционной структуры (L == null) или якорь до первого L-заголовка
 * (секция не найдена) → null — вызывающий обрабатывает как ПСЕВДО-ГЛАВУ
 * (§4-4 спеки: файл-статья, G по всему файлу).
 *
 * @param app        Obsidian App
 * @param plugin     NoteAIAssistantPlugin
 * @param state      OutlineIndexState
 * @param libraryApi Library Search plugin API (fallback через searchLibrary)
 * @param pdfPath    pdfPath из BodyMatch (basename или полный путь)
 * @param page       страница-якорь (лучшая CD-страница)
 */
export async function resolveConcentrationChapterForPdfPage(
    app: App,
    plugin: NoteAIAssistantPlugin,
    state: OutlineIndexState,
    libraryApi: LibraryPluginLike | null,
    pdfPath: string,
    page: number,
    selectedOutlinePath?: string,
): Promise<ConcentrationOutlineMatch | null> {
    if (!pdfPath || page == null || page < 1) return null;

    // Кандидатные outline-файлы (дедуп по пути): (а) уровень A KS-1 —
    // searchLibrary ОДИН РАЗ НА КНИГУ (раньше: findOutlineViaLibrarySearch с
    // мемо (pdfPath::page) на 16 ключей — при 30 страницах книги × 100 книг
    // ≈ 3000 уникальных пар, ~0% хитов, каждый мисс — внешний поиск; 15–150 с
    // на партию); (б) тонкий индекс pdfBasename → outlinePath[] (нормализация
    // — та же, что в resolveOutlineChapterDirect).
    const candidatePaths: string[] = [];
    const seen = new Set<string>();
    if (selectedOutlinePath) {
        // A selected book already supplies its outline identity. Looking up a
        // global alternative can map the same PDF to a different note.
        seen.add(selectedOutlinePath);
        candidatePaths.push(selectedOutlinePath);
    }
    if (!selectedOutlinePath && libraryApi) {
        try {
            const outlinePath = await resolveOutlinePathForPdf(app, libraryApi, state, pdfPath);
            if (outlinePath && !seen.has(outlinePath)) {
                seen.add(outlinePath);
                candidatePaths.push(outlinePath);
            }
        } catch { /* non-fatal: индекс-путь ниже */ }
    }
    if (!selectedOutlinePath) try {
        const pdfToOutline = await ensurePdfToOutlineIndexBuilt(app, plugin, state);
        if (pdfToOutline && pdfToOutline.size > 0) {
            const cleanPdfPath = pdfPath
                .replace(/['"]/g, '')
                .replace(/^\[\[/, '')
                .replace(/\]\]/g, '')
                .split('|')[0]
                .split('#')[0]
                .trim();
            const pdfBasename = cleanPdfPath.split('/').pop() || cleanPdfPath;
            const normalizedBase = normalizePdfPath(pdfBasename);
            const linktextKey = normalizedBase.endsWith('.pdf') ? normalizedBase : `${normalizedBase}.pdf`;
            for (const p of pdfToOutline.get(linktextKey) ?? []) {
                if (p && !seen.has(p)) { seen.add(p); candidatePaths.push(p); }
            }
        }
    } catch (e) {
        DebugLogger.lib?.debug?.('resolveConcentrationChapterForPdfPage: index lookup failed (non-fatal)', {
            error: e instanceof Error ? e.message : String(e),
        });
    }

    for (const outlinePath of candidatePaths) {
        let headings: OutlineParsedHeadings | null = null;
        try {
            headings = await parseOutlineFile(app, outlinePath, state);
        } catch { headings = null; }
        if (!headings || headings.length === 0) continue;

        // [Ф2a / Р4-2] L книги — на лету из outline-кеша (computeChapterLevel
        // pure, O(4·H); свежесть по mtime outline — см. отклонение от спеки
        // §2 в BodySearchCache-шапке v6).
        const matchingHeadings = headings.filter(h => h.page != null && headingTargetsPdf(app, outlinePath, h.linktext, pdfPath));
        const L = computeChapterLevel(matchingHeadings);
        if (L == null) continue; // без секционной структуры — псевдо-глава

        const section = resolveConcentrationChapter(matchingHeadings, page, L);
        if (!section) continue; // якорь до первого L-заголовка — псевдо-глава

        const file = app.vault.getAbstractFileByPath(outlinePath);
        const bookName = file instanceof TFile ? file.basename : outlinePath;

        const result: ConcentrationOutlineMatch = {
            outlinePath,
            bookName,
            heading: section.resolvedTopic, // заголовок записи (Р4-2)
            headingRaw: `[[${pdfPath}#page=${section.from}]] ${section.resolvedTopic}`,
            displayParentHeading: buildHeadingChain(headings, headings.indexOf(matchingHeadings[section.resolvedHeadingIndex]))[0],
            chapterFrom: section.from,
            chapterTo: section.to,
            evidenceTo: section.evidenceTo,
            headingPage: section.from,
            resolvedTopic: section.resolvedTopic,
            chapterTitle: section.chapterTitle,
            chapterLevel: L,
        };
        DebugLogger.lib?.debug?.('resolveConcentrationChapterForPdfPage: FOUND', {
            pdfPath: pdfPath.slice(0, 40), page,
            outlinePath: outlinePath.split('/').pop(),
            resolvedTopic: section.resolvedTopic.slice(0, 40),
            chapterTitle: section.chapterTitle.slice(0, 40),
            level: L,
            chapterFrom: section.from,
            chapterTo: section.to,
        });
        return result;
    }

    DebugLogger.lib?.debug?.('resolveConcentrationChapterForPdfPage: no L-section (pseudo-chapter)', {
        pdfPath: pdfPath.slice(0, 50), page,
        candidates: candidatePaths.length,
    });
    return null;
}
