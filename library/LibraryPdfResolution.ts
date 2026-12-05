import { awaitSearch, isSearchCancelled, type SearchExecution } from './SearchExecution';
// ============================================================================
//  LibraryPdfResolution.ts
//
//  Резолв PDF-файлов (pdfPath → TFile, 4 стратегии + кеш), извлечение
//  PDF-wikilink'ов, детекция kind файла (книга/статья — V1-эвристика и
//  V2-каскад), выборка текста страниц, границы глав в outline.
//
//  Содержит:
//    - PdfResolutionState       — mutable cache holder (кеш resolvePdfFile)
//    - resolvePdfFile           — 4 стратегии pdfPath → TFile
//    - resolvePdfFileCached     — кешированный вариант resolvePdfFile
//    - extractPdfLink           — wikilink из heading/raw/контента файла
//    - normalizeFrontmatterKindValue / detectKindFromFrontmatter — kind из
//      свойства «тип» frontmatter (курируемый ground truth)
//    - hasStandardOutlineHeadings / …In — pattern «heading + wikilink»
//    - extractPdfLinkFromFileHeadings — fallback-скан headings outline-файла
//    - readHeadCached / KindContentEntry — mtime-валидированный срез ~8 КБ
//    - detectLibraryFileKind    — V1-эвристика 'book' | 'article'
//    - detectLibraryFileKindV2  — V2-каскад kind (frontmatter → outline →
//      referenced → binary → translated-low)
//    - extractMaxReferencedPage / extractFirstPdfLinktext /
//      countPdfPagesBinary / KIND_BOOK_PAGE_THRESHOLD — шаги V2-каскада
//    - resolvePdfPage           — текст одной страницы через pdfHelper
//    - resolveChapterRelevantPages — мультивыборка страниц + pickRelevantPages
//    - chapterPageRange         — (outlinePath, link) → {from, to, nextHeading}
//    - checkNextChapterStart    — расширение границ главы: overlay-позиция
//      (приоритет) + текстовая эвристика (fallback)
//    - pickRelevantPages        — скоринг страниц по токенам, top-K
//
//  Потребители: фасад LibraryRetriever (обёртки resolvePdfFile /
//  resolvePdfFileCached / extractPdfLink / detectLibraryFileKind /
//  resolvePdfPage; detectLibraryFileKindV2 — из resolveFileKindCached с
//  kindContentCache + pdfBinaryPageCache), ShelfAssembly (chapterPageRange /
//  resolveChapterRelevantPages / checkNextChapterStart), BodySearch
//  (resolvePdfFile).
//
//  Pure: pickRelevantPages, hasStandardOutlineHeadingsIn,
//  normalizeFrontmatterKindValue, extractMaxReferencedPage,
//  extractFirstPdfLinktext.
//  Near-pure (нужен App для vault): extractPdfLink, hasStandardOutlineHeadings,
//    extractPdfLinkFromFileHeadings, detectLibraryFileKind, chapterPageRange.
//  Stateful (pdfHelper / кеши): resolvePdfFile(Cached), resolvePdfPage,
//    resolveChapterRelevantPages, checkNextChapterStart.
// ============================================================================

import { App, TFile, type CachedMetadata } from 'obsidian';
import type NoteAIAssistantPlugin from '../main';
import type { PdfTranslationHelper } from '../pdf/PdfTranslationHelper';
import { DebugLogger } from '../DebugLogger';
import { wbContains, wbCountStem, extractPdfWikilink, stripPdfWikilinks } from '../TextUtils';
import { getTranslationDocumentStore } from '../pdf/TranslationDocumentStore';
import { clip } from './LibraryScoring';
import type { ChapterRange, NextChapterCheckResult } from './LibraryRetrieverTypes';

// ============================================================================
//  Состояние (кеш резолва)
// ============================================================================

/**
 * Mutable state для PDF resolution cache. Класс LibraryRetriever держит один
 * экземпляр и передаёт в функции этого модуля.
 *
 * - `cache`: Map<"pdfPath::sourcePath", TFile | null> — кеш результатов resolvePdfFile
 * - `listenersRegistered`: boolean — register vault listeners once
 */
export interface PdfResolutionState {
    cache: Map<string, TFile | null>;
    listenersRegistered: boolean;
}

// ============================================================================
//  resolvePdfFile (4 стратегии)
// ============================================================================

/**
 * Резолв pdfPath → TFile несколькими стратегиями.
 *
 * Проблема: pdfPath (извлечённый из frontmatter .translations.md) часто
 * содержит только basename («Book.pdf»), а PDF лежит в подпапке —
 * `metadataCache.getFirstLinkpathDest` в таких случаях возвращает null.
 *
 * Стратегии по порядку:
 *   1. getFirstLinkpathDest (стандартный резолв wikilink Obsidian)
 *   2. getAbstractFileByPath (если pdfPath — полный путь)
 *   3. basename lookup по всем файлам vault (O(n) на вызов — поэтому
 *      вызыватели идут через resolvePdfFileCached)
 *   4. fuzzy prefix-match (см. ниже)
 */
export function resolvePdfFile(app: App, pdfPath: string, sourcePath: string): TFile | null {
    if (!pdfPath) return null;
    // Нормализация Windows-бэкслешей в прямые слэши.
    const cleanPath = pdfPath.split('|')[0].split('#')[0].trim().replace(/\\/g, '/');
    if (!cleanPath) return null;

    // 1. Стандартный резолв wikilink.
    const direct = app.metadataCache.getFirstLinkpathDest(cleanPath, sourcePath);
    if (direct instanceof TFile) return direct;

    // 2. Прямой lookup по пути.
    const byPath = app.vault.getAbstractFileByPath(cleanPath);
    if (byPath instanceof TFile) return byPath;

    // 3. Basename lookup (без расширения).
    const baseName = cleanPath.split('/').pop() || cleanPath;
    const baseNoExt = baseName.replace(/\.pdf$/i, '');
    const allFiles = app.vault.getFiles();
    for (const f of allFiles) {
        if (f.extension.toLowerCase() === 'pdf' && f.basename === baseNoExt) {
            return f;
        }
    }

    // 4. Строгий fuzzy: prefix-match (НЕ substring — иначе первый PDF с
    // substring-совпадением вытесняет точный: Book.pdf вместо Book 2.pdf).
    // Exact basename (case-insensitive) → prefix в любую сторону.
    const lowerBase = baseName.toLowerCase();
    const lowerBaseNoExt = lowerBase.replace(/\.pdf$/, '');
    const candidates = allFiles
        .filter(f => f.extension.toLowerCase() === 'pdf')
        .map(f => ({ f, fb: f.basename.toLowerCase() }))
        .filter(({ fb }) =>
            fb === lowerBaseNoExt                    // exact basename (case-insensitive)
            || fb.startsWith(lowerBaseNoExt)         // вход — префикс basename файла
            || lowerBaseNoExt.startsWith(fb)         // basename файла — префикс входа
        )
        .sort((a, b) => {
            // Exact-match всегда побеждает prefix-match; затем — длина
            // basename desc (длиннее = специфичнее).
            const aExact = a.fb === lowerBaseNoExt ? 1 : 0;
            const bExact = b.fb === lowerBaseNoExt ? 1 : 0;
            if (aExact !== bExact) return bExact - aExact;
            // Затем — длина desc.
            return b.fb.length - a.fb.length;
        });  // длиннейший basename = самый специфичный
    if (candidates.length > 0) return candidates[0].f;

    DebugLogger.lib?.warn?.('resolvePdfFile: all strategies failed', {
        pdfPath, sourcePath, baseNoExt,
    });
    return null;
}

/**
 * Кешированный вариант resolvePdfFile.
 *
 * Стратегия 3 resolvePdfFile — O(n) по всем файлам vault на каждый вызов;
 * для nav-кнопок (stepInBook, gatherChapterSummary) это заметная задержка
 * на каждый клик. Кеш устраняет повторные резолвы того же (pdfPath,
 * sourcePath); null тоже кешируется (отрицательный результат валиден).
 *
 * Инвалидация: vault create/delete/rename listeners (один раз через
 * plugin.registerEvent).
 *
 * Мутирует `state.cache` и `state.listenersRegistered`.
 */
export function resolvePdfFileCached(
    app: App,
    plugin: NoteAIAssistantPlugin,
    state: PdfResolutionState,
    pdfPath: string,
    sourcePath: string,
): TFile | null {
    if (!pdfPath) return null;
    const key = `${pdfPath}::${sourcePath}`;
    if (state.cache.has(key)) {
        return state.cache.get(key) ?? null;
    }

    // Регистрируем listeners для инвалидации кеша (один раз).
    if (!state.listenersRegistered) {
        try {
            plugin.registerEvent(
                app.vault.on('create', () => state.cache.clear())
            );
            plugin.registerEvent(
                app.vault.on('delete', () => state.cache.clear())
            );
            plugin.registerEvent(
                app.vault.on('rename', () => state.cache.clear())
            );
            // Флаг ставится ВНУТРИ try: если registerEvent бросит —
            // следующий вызов повторит регистрацию.
            state.listenersRegistered = true;
        } catch { /* plugin may not be ready */ }
    }

    const result = resolvePdfFile(app, pdfPath, sourcePath);
    // Кешируем даже null (отрицательный результат тоже валиден для кеша —
    // не нужно повторно пытаться резолвить несуществующий PDF).
    state.cache.set(key, result);
    return result;
}

// ============================================================================
//  extractPdfLink (heading / raw / from-file-headings)
// ============================================================================

/**
 * Извлечь PDF wikilink из heading/raw/file content.
 *
 * Сначала пробует heading/raw напрямую (extractPdfWikilink). Если не найдено —
 * сканирует headings outline-файла, ищет matching heading и его под-блок.
 *
 * Возвращает { linktext, page, raw } или null.
 */
export async function extractPdfLink(
    app: App,
    filePath: string,
    heading: string,
    headingRaw: string,
    cache: Map<string, string>,
): Promise<{ linktext: string; page: number; raw: string } | null> {
    const tryStr = (s: string): { linktext: string; page: number; raw: string } | null => {
        if (!s) return null;
        return extractPdfWikilink(s);
    };

    let link = tryStr(heading) || tryStr(headingRaw);
    if (link) return link;

    const headLower = heading.toLowerCase().trim();
    if (!headLower) return null;
    link = await extractPdfLinkFromFileHeadings(app, filePath, headLower, cache, tryStr);
    return link;
}

/**
 * Значения свойства «тип» outline-заметки, отображающиеся на kind. Свойство
 * ставит пользователь в frontmatter outline-заметок библиотеки — это
 * курируемый ground truth: каскад детекции начинается с него, а не с
 * эвристик. Единственный курируемый признак — «тип»: заметки, где размечена
 * только «книжнаяполка», идут по эвристикам каскада.
 */
export function normalizeFrontmatterKindValue(raw: unknown): 'book' | 'article' | null {
    if (raw == null) return null;
    // frontmatter YAML может дать как строку, так и массив (список) — берём
    // первый элемент; числа/булевы значения игнорируем.
    let v: unknown = raw;
    if (Array.isArray(v)) v = v[0];
    if (typeof v !== 'string') return null;
    const s = v.trim().toLowerCase();
    if (s === 'книга' || s === 'book') return 'book';
    if (s === 'статья' || s === 'article' || s === 'paper' || s === 'публикация' || s === 'publication') return 'article';
    return null;
}

/**
 * Kind из frontmatter outline-заметки: поле «тип» через metadataCache
 * (O(1), БЕЗ чтения файла). null — свойства нет/не распознано → каскад
 * идёт дальше. «книжнаяполка» не читается.
 */
export function detectKindFromFrontmatter(app: App, filePath: string): 'book' | 'article' | null {
    try {
        const file = app.vault.getAbstractFileByPath(filePath);
        if (!(file instanceof TFile)) return null;
        const fm = app.metadataCache.getFileCache(file)?.frontmatter;
        if (!fm) return null;
        return normalizeFrontmatterKindValue(fm['тип'])
            ?? null;
    } catch {
        return null;
    }
}

/**
 * Проверить, есть ли в .md файле стандартный pattern
 * heading + wikilink (на той же или следующей строке).
 *
 * Используется detectLibraryFileKind для отличия 'book' (есть стандартные
 * outline headings) от 'article' (нет).
 */
export async function hasStandardOutlineHeadings(
    app: App,
    filePath: string,
    cache: Map<string, string>,
): Promise<boolean> {
    try {
        const file = app.vault.getAbstractFileByPath(filePath);
        if (!(file instanceof TFile)) return true;
        let content = cache.get(filePath);
        if (content === undefined) {
            content = await app.vault.cachedRead(file);
            cache.set(filePath, content);
        }
        // Pattern: heading + wikilink на той же ИЛИ следующей строке.
        // Регексы — в чистой hasStandardOutlineHeadingsIn (переиспользуется
        // V2-каскадом на срезе kindContentCache).
        return hasStandardOutlineHeadingsIn(content);
    } catch { return true; }
}

/**
 * Fallback: просканировать headings outline-файла, найти matching heading
 * и извлечь wikilink из него или под-блока (строки до следующего heading).
 */
export async function extractPdfLinkFromFileHeadings(
    app: App,
    filePath: string,
    headLower: string,
    cache: Map<string, string>,
    tryStr: (s: string) => { linktext: string; page: number; raw: string } | null,
): Promise<{ linktext: string; page: number; raw: string } | null> {
    try {
        const file = app.vault.getAbstractFileByPath(filePath);
        if (!(file instanceof TFile)) return null;

        let content = cache.get(filePath);
        if (content === undefined) {
            content = await app.vault.cachedRead(file);
            cache.set(filePath, content);
        }

        const lines = content.split(/\r?\n/);

        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            if (!/^#{1,6}\s/.test(line)) continue;

            const headingFromLine = line.replace(/^#{1,6}\s+/, '').trim().toLowerCase();

            if (!wbContains(headingFromLine, headLower) && !wbContains(headLower, headingFromLine)) {
                continue;
            }

            const directHit = tryStr(line);
            if (directHit) return directHit;

            const headingLevel = (line.match(/^#{1,6}/) || [''])[0].length;
            // Скан до 4 под-строк (или до следующего heading) — не только
            // первая непустая строка.
            let scannedSubLines = 0;
            for (let j = i + 1; j < lines.length && scannedSubLines < 4; j++) {
                const next = lines[j];
                const nextHeadingMatch = next.match(/^(#{1,6})\s/);
                if (nextHeadingMatch && nextHeadingMatch[1].length <= headingLevel) break;
                if (!next.trim()) continue;
                scannedSubLines++;
                const subHit = tryStr(next);
                if (subHit) return subHit;
            }
        }
    } catch (e) {
        DebugLogger.lib?.debug?.('non-fatal error suppressed', { error: e instanceof Error ? e.message : String(e) });
    }
    return null;
}

/**
 * Тип значения kindContentCache (V2-каскада): mtime для инвалидации
 * изменённых заметок + срез начала файла (~8 КБ). Детекциям каскада
 * достаточно frontmatter, заголовков и первых page-ссылок.
 */
export type KindContentEntry = { mtime: number; head: string };

/** Размер среза содержимого в kindContentCache (символы). */
const KIND_CONTENT_HEAD_CHARS = 8192;

/**
 * Прочитать срез начала файла через mtime-валидированный кеш.
 * Изменённая заметка (mtime не совпал) перечитывается; существование файла
 * отдельно не проверяется — callers каскада работают с живыми путями.
 * Фактический вызыватель один (detectLibraryFileKindV2).
 */
async function readHeadCached(
    app: App,
    filePath: string,
    cache: Map<string, KindContentEntry>,
): Promise<string> {
    let mtime = 0;
    const f = app.vault.getAbstractFileByPath(filePath);
    if (f instanceof TFile) mtime = f.stat.mtime;
    const cached = cache.get(filePath);
    if (cached && cached.mtime === mtime) return cached.head;
    let head = '';
    if (f instanceof TFile) {
        const full = await app.vault.cachedRead(f);
        head = full.slice(0, KIND_CONTENT_HEAD_CHARS);
    }
    cache.set(filePath, { mtime, head });
    return head;
}

/**
 * Чистая проверка «стандартных outline-заголовков»: heading + wikilink на
 * той же ИЛИ следующей строке. V1-путь (hasStandardOutlineHeadings) гоняет
 * её на полном содержимом, V2-каскад — на срезе из kindContentCache.
 */
export function hasStandardOutlineHeadingsIn(content: string): boolean {
    if (!content) return false;
    const headingWithLinkSameLine = /^#{1,6}\s+.+\[\[[^\]]+\]\]\s*$/m;
    const headingWithLinkNextLine = /^#{1,6}\s+.+\n\[\[[^\]]+\]\]\s*$/m;
    return headingWithLinkSameLine.test(content) || headingWithLinkNextLine.test(content);
}

/**
 * V1-детекция типа файла library: 'book' (есть стандартные outline headings)
 * или 'article' (нет и мало переведённых страниц). Шаг (0) — курируемое
 * свойство «тип». Вызывается фасадом detectLibraryFileKind при
 * kindAwareCollection=false (базовое поведение).
 */
export async function detectLibraryFileKind(
    app: App,
    filePath: string,
    link: { linktext: string; page: number },
    availPagesCount: number,
    cache: Map<string, string>,
): Promise<'book' | 'article'> {
    try {
        // Шаг (0): курируемое свойство заметки — O(1) без чтения файла;
        // для заметок с явным «тип» эвристики не участвуют (они ошибались на
        // непереведённых статьях без #page-ссылок).
        const fmKind = detectKindFromFrontmatter(app, filePath);
        if (fmKind) return fmKind;
        const hasStandardHeadings = await hasStandardOutlineHeadings(app, filePath, cache);
        if (hasStandardHeadings) return 'book';
        if (availPagesCount > 0 && availPagesCount < 30) return 'article';
        return 'book';
    } catch { return 'book'; }
}

// ── V2-каскад детекции kind ────────────────────
// Каскад НЕ зависит от полноты перевода: availPagesCount — это ПЕРЕВЕДЁННЫЕ
// страницы, и частично переведённая книга (25/465 стр.) детектируется V1 как
// 'article' → двойной штраф в целевой системе (группа статей + недоступные
// L1/L2). Хелпера «полное число страниц PDF» в кодовой базе нет — pdfHelper
// работает только с translation-заметками; каскад строится из существующих
// сигналов.

/** Уверенность каскада (для kind-кэша и лога «файлы, сменившие kind»). */
export type LibraryFileKindConfidence = 'frontmatter' | 'outline' | 'referenced' | 'binary' | 'translated-low';

export interface LibraryFileKindResult {
    kind: 'book' | 'article';
    confidence: LibraryFileKindConfidence;
    /** Шаг (б): максимальный номер страницы в ссылках заметки. */
    maxReferencedPage?: number;
    /** Шаг (в): подсчитанные бинарно страницы PDF (null — не считали/не нашли). */
    binaryPageCount?: number | null;
}

/** Порог «книга» — общий для всех шагов каскада (устойчив к аппроксимациям). */
export const KIND_BOOK_PAGE_THRESHOLD = 30;

/**
 * Шаг (б): максимальный номер страницы в ссылках `[[PDF#page=N]]`
 * заметки. Чистая функция, БЕЗ нового I/O (файл уже читается каскадом).
 * ≥30 → book; >0 и <30 → article; 0 → сигнала нет.
 */
export function extractMaxReferencedPage(content: string): number {
    if (!content) return 0;
    let max = 0;
    const re = /\[\[[^\]\[]*#page=(\d+)[^\]\[]*\]\]/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(content)) !== null) {
        const n = parseInt(m[1], 10);
        if (Number.isFinite(n) && n > max) max = n;
    }
    // Маркеры страниц вида «стр. N» / «— N —» в строке заголовка не парсим:
    // это шаг (б) только по викилинкам (дешево и однозначно).
    return max;
}

/**
 * Первый PDF-linktext из содержимого заметки — для binary-шага, когда link
 * не передан (детекция на этапе collectCandidates).
 */
export function extractFirstPdfLinktext(content: string): string | null {
    if (!content) return null;
    const m = content.match(/\[\[([^\]\[]+\.pdf)(?:[|\]#][^\]\[]*)?\]\]/i);
    if (!m) return null;
    // Отрезаем alias/якорь — оставляем путь к PDF
    return m[1].trim();
}

/**
 * Шаг (в): ленивый бинарный подсчёт страниц PDF — `/Type /Page` (не /Pages)
 * по сырым байтам. Современные PDF могут держать объекты в сжатых
 * object-стримах — тогда счёт 0 → каскад идёт дальше (не ошибка).
 * Результат кэшируется в переданном Map (ключ — pdf path).
 */
export async function countPdfPagesBinary(
    app: App,
    linktext: string,
    sourcePath: string,
    pageCache: Map<string, number>,
): Promise<number | null> {
    if (!linktext) return null;
    try {
        const dest = app.metadataCache.getFirstLinkpathDest(linktext, sourcePath);
        const file = dest && dest.extension === 'pdf' ? dest : null;
        if (!file) return null;
        if (pageCache.has(file.path)) return pageCache.get(file.path)!;

        const buf = await app.vault.adapter.readBinary(file.path);
        // latin1 (windows-1252) — побайтовое отображение; паттерн ASCII.
        const decoder = new TextDecoder('latin1');
        const text = decoder.decode(buf);
        const count = (text.match(/\/Type\s*\/Page(?![s])/g) || []).length;
        pageCache.set(file.path, count);
        return count;
    } catch {
        return null; // чтение не удалось → каскад продолжается
    }
}

/**
 * V2-каскад детекции kind:
 *   (0) свойство «тип» из frontmatter → ['frontmatter'];
 *   (а) структурный признак outline (heading+wikilink) → book ['outline'];
 *   (б) maxReferencedPage по ссылкам заметки → ['referenced'];
 *   (в) ленивый бинарный подсчёт /Type /Page через vault.adapter.readBinary
 *       (кеш — переданный pdfPageCache) → ['binary'];
 *   (г) fallback на переведённые страницы → ['translated-low'].
 * V1 (detectLibraryFileKind выше) не тронута: при kindAwareCollection=false
 * фасад detectLibraryFileKind вызывает её (обратимость).
 */
export async function detectLibraryFileKindV2(
    app: App,
    filePath: string,
    link: { linktext: string; page: number } | null,
    availPagesCount: number,
    cache: Map<string, KindContentEntry>,
    pdfPageCache: Map<string, number>,
): Promise<LibraryFileKindResult> {
    try {
        // (0) Курируемое свойство заметки — ПЕРВЫЙ и авторитетный шаг:
        // пользователь разметил «тип: книга|статья» — доверяем этому больше,
        // чем любой эвристике каскада. O(1) через metadataCache, БЕЗ чтения
        // файла. Не задано/не распознано → каскад идёт дальше.
        const fmKind = detectKindFromFrontmatter(app, filePath);
        if (fmKind) return { kind: fmKind, confidence: 'frontmatter' };

        // Кеш каскада — mtime-валидированный срез начала файла
        // (readHeadCached): изменённая заметка перечитывается, память ~8 КБ
        // на файл. Все шаги ниже работают по срезу — frontmatter, заголовки
        // и первые page-ссылки покрываются им с запасом.
        const content = await readHeadCached(app, filePath, cache);

        // (а) структурный признак outline (регексы —
        // hasStandardOutlineHeadingsIn, на срезе).
        const hasStandardHeadings = hasStandardOutlineHeadingsIn(content);
        if (hasStandardHeadings) return { kind: 'book', confidence: 'outline' };

        // (б) maxReferencedPage — максимальный номер страницы в ссылках заметки.
        const maxRef = extractMaxReferencedPage(content);
        if (maxRef >= KIND_BOOK_PAGE_THRESHOLD) return { kind: 'book', confidence: 'referenced', maxReferencedPage: maxRef };
        if (maxRef > 0) return { kind: 'article', confidence: 'referenced', maxReferencedPage: maxRef };

        // (в) бинарный подсчёт страниц PDF (лениво; linktext из параметра или
        // первый PDF-linktext заметки).
        const linktext = link?.linktext || extractFirstPdfLinktext(content);
        if (linktext) {
            const count = await countPdfPagesBinary(app, linktext, filePath, pdfPageCache);
            if (count !== null && count > 0) {
                return count >= KIND_BOOK_PAGE_THRESHOLD
                    ? { kind: 'book', confidence: 'binary', binaryPageCount: count }
                    : { kind: 'article', confidence: 'binary', binaryPageCount: count };
            }
        }

        // (г) fallback: переведённые страницы с пометкой низкой уверенности
        // (частичные переводы — источник ложных статей в V1).
        const kind = (availPagesCount > 0 && availPagesCount < KIND_BOOK_PAGE_THRESHOLD)
            ? 'article' : 'book';
        return { kind, confidence: 'translated-low' };
    } catch {
        return { kind: 'book', confidence: 'translated-low' };
    }
}

// ============================================================================
//  Текст страниц
// ============================================================================

/**
 * Загрузить текст одной страницы PDF через pdfHelper.
 *
 * @param app                  Obsidian App
 * @param plugin               NoteAIAssistantPlugin (для registerEvent listeners)
 * @param pdfHelper            PdfTranslationHelper instance
 * @param pdfResolutionState   Кеш resolvePdfFile
 * @param sourcePath           Путь к outline-файлу (для linkpath resolution)
 * @param linktext             PDF linktext (basename или путь)
 * @param page                 Номер страницы (1-based)
 * @returns                    Текст страницы, или null при ошибке
 */
export async function resolvePdfPage(
    app: App,
    plugin: NoteAIAssistantPlugin,
    pdfHelper: PdfTranslationHelper,
    pdfResolutionState: PdfResolutionState,
    sourcePath: string,
    linktext: string,
    page: number,
): Promise<string | null> {
    try {
        if (!pdfHelper.isAvailable()) {
            pdfHelper.reconnect();
            if (!pdfHelper.isAvailable()) return null;
        }

        const pdfFile = resolvePdfFileCached(app, plugin, pdfResolutionState, linktext, sourcePath);
        if (!(pdfFile instanceof TFile)) return null;

        const transFile = await pdfHelper.findTranslationFile(pdfFile);
        if (!transFile) return null;

        return await pdfHelper.getTranslationForPage(transFile, page, pdfFile);
    } catch { return null; }
}

/**
 * Загрузить страницы главы PDF, выбрать наиболее релевантные через pickRelevantPages.
 *
 * @param app                  Obsidian App
 * @param plugin               NoteAIAssistantPlugin (для registerEvent)
 * @param pdfHelper            PdfTranslationHelper instance
 * @param pdfResolutionState   Кеш resolvePdfFile
 * @param outlinePath          Путь к outline-файлу
 * @param link                 { linktext, page } — PDF link
 * @param scoreTokens          Tokens для scoring страниц (pickRelevantPages)
 * @param cache                Content cache (Map<path, content>)
 * @param constants            { maxChapterSpan, relevantPagesK, pdfPageMaxChars }
 * @returns                    { text, pickedPages } или null
 */
export async function resolveChapterRelevantPages(
    app: App,
    plugin: NoteAIAssistantPlugin,
    pdfHelper: PdfTranslationHelper,
    pdfResolutionState: PdfResolutionState,
    outlinePath: string,
    link: { linktext: string; page: number },
    scoreTokens: string[],
    cache: Map<string, string>,
    constants: { maxChapterSpan: number; relevantPagesK: number; pdfPageMaxChars: number },
    execution?: SearchExecution,
): Promise<{ text: string; pickedPages: number[] } | null> {
    try {
        execution?.check();
        if (!pdfHelper.isAvailable()) {
            pdfHelper.reconnect();
            if (!pdfHelper.isAvailable()) return null;
        }

        const pdfFile = resolvePdfFileCached(app, plugin, pdfResolutionState, link.linktext, outlinePath);
        if (!(pdfFile instanceof TFile)) return null;

        const transFile = await pdfHelper.findTranslationFile(pdfFile, execution);
        if (!transFile) return null;

        const range = await awaitSearch(execution, () => chapterPageRange(app, outlinePath, link, cache, undefined, constants.maxChapterSpan));
        let from = range?.from ?? link.page;
        let to   = range?.toInclusive ?? (link.page + constants.maxChapterSpan);
        if (to < from) to = from;
        if (to - from > constants.maxChapterSpan) to = from + constants.maxChapterSpan;

        const availArr = await pdfHelper.getAvailablePages(transFile, execution);
        const avail = new Set(availArr);
        const wanted: number[] = [];
        for (let p = from; p <= to; p++) if (avail.size === 0 || avail.has(p)) wanted.push(p);
        if (wanted.length === 0) return null;

        const pageText = await pdfHelper.getTranslationForPages(transFile, wanted, pdfFile, undefined, false, execution);
        if (pageText.size === 0) return null;

        const picked = pickRelevantPages(pageText, scoreTokens, constants.relevantPagesK);
        if (picked.length === 0) return null;

        const text = picked
            .map(p => `[стр. ${p}]\n${clip(pageText.get(p) || '', constants.pdfPageMaxChars)}`)
            .join('\n\n');
        return { text, pickedPages: picked };
    } catch (error) { if (isSearchCancelled(error)) throw error; execution?.check(); return null; }
}

/**
 * Определить, нужно ли расширить границы текущей главы за счёт следующей
 * страницы (exact-match reverse).
 *
 * [S2-B / KH-6 — fix] ДВУХФАЗНАЯ честность (раньше — одна семантика с
 * тройным конфликтом конвенций, TX3: чекер искал следующую главу на
 * to+1…to+3, но по инклюзивной модели toInclusive она уже НА toInclusive
 * → «не найден» → слепое расширение до 3 страниц СЛЕДУЮЩЕЙ главы):
 *
 *   ФАЗА 1 (проверка границы): getHeadingPosition(transFile, toInclusive) —
 *     - заголовок найден на toInclusive (ЛЮБАЯ позиция) → граница
 *       подтверждена → расширение 0 страниц;
 *     - найден в самом верху (t < 0.15) → глава фактически кончается на
 *       toInclusive − 1 → корректирующий сигнал correctedTo (без расширения);
 *   ФАЗА 2 (протухший outline — заголовок не найден на toInclusive): скан
 *   toInclusive+1…+3 как раньше (найден вверху → стоп; в середине/низу →
 *   включить страницу); НЕ НАЙДЕН нигде → STOP, не расширять —
 *   неопределённость ≠ потребление (раньше — слепое расширение).
 * Потребность пользователя в хвосте покрывают ±2-окно и «расширить»
 * (Спринт 1 §6.5, 10.4). Телеметрия boundaryCorrections (фаза 1 верх /
 * фаза 2 стоп) — в лог.
 *
 * Проверяет до 3 страниц после `toInclusive` (фаза 2):
 *   - ПРИОРИТЕТ — overlay-позиция: pdfHelper.getHeadingPosition возвращает
 *     вертикальную позицию (0..1) heading следующей главы на странице:
 *       - t < 0.15 → heading в самом верху → текущая глава заканчивается
 *         на предыдущей странице → НЕ расширяем (STOP);
 *       - t >= 0.15 → heading ниже верха → текущая глава занимает часть
 *         этой страницы → расширяем на 1 страницу (STOP).
 *   - FALLBACK (getHeadingPosition вернул null: overlay недоступен / heading
 *     не найден / текст пуст) — текстовая эвристика через
 *     getTranslationForPage с libraryHeading = nextHeading.heading:
 *       - pageText начинается с "## " → следующая глава начинается на этой
 *         странице → текущая заканчивается на N-1 → НЕ расширяем; если при
 *         этом pageText < 500 символов → heading в НИЗУ страницы → текущая
 *         глава занимает верх → расширяем на 1 страницу;
 *       - heading не найден → страница принадлежит текущей главе → расширяем
 *         (СОХРАНЕНО только внутри фазы 2 — скан протухшего outline; итог
 *         сбрасывается, если заголовок не найден НИГДЕ).
 *
 * @param pdfHelper  PdfTranslationHelper instance
 * @param range      ChapterRange { from, toInclusive, nextHeading } из chapterPageRange
 * @param transFile  Translation file
 * @param pdfFile    PDF file
 * @returns          NextChapterCheckResult: { extendedPages, correctedTo? }
 *                   (extendedPages пуст = не расширять)
 */
export async function checkNextChapterStart(
    pdfHelper: PdfTranslationHelper,
    range: ChapterRange,
    transFile: TFile,
    pdfFile: TFile,
): Promise<NextChapterCheckResult> {
    if (!range.nextHeading) return { extendedPages: [] };

    // Проверяем до 3 страниц после `toInclusive` (фаза 2).
    const MAX_PAGES_TO_CHECK = 3;
    const extendedPages: number[] = [];
    // [S2-B / KH-6] Был ли заголовок следующей главы найден ХОТЬ ГДЕ-ТО:
    // «не найден нигде» → слепое расширение недопустимо → STOP.
    let headingFoundAnywhere = false;

    // ── ФАЗА 1: проверка самой границы toInclusive ─────────────────────────
    // По инклюзивной конвенции chapterPageRange следующая глава начинается
    // ИМЕННО на toInclusive (to = страница следующего heading). Проверяем
    // заголовок там, где он должен быть по outline, — до всякого расширения.
    try {
        const pos = await pdfHelper.getHeadingPosition(
            transFile, range.toInclusive, pdfFile, range.nextHeading.heading,
        );
        if (pos !== null) {
            headingFoundAnywhere = true;
            if (pos.t < 0.15) {
                // Заголовок в самом ВЕРХУ toInclusive → верх страницы уже
                // принадлежит следующей главе → глава фактически кончается
                // на toInclusive − 1. Корректирующий сигнал, БЕЗ расширения.
                DebugLogger.lib?.info?.('checkNextChapterStart: [KH-6 phase1] heading at top of toInclusive, boundary correction', {
                    toInclusive: range.toInclusive,
                    correctedTo: range.toInclusive - 1,
                    t: pos.t,
                });
                return {
                    extendedPages: [],
                    // Клампа ≥ from: глава сохраняет минимум 1 страницу
                    // (вырожденный случай «заголовок след. главы вверху
                    // страницы старта текущей» — граница совпадает).
                    correctedTo: Math.max(range.from, range.toInclusive - 1),
                };
            }
            // Заголовок на toInclusive в середине/низу → верх страницы
            // принадлежит текущей главе → граница подтверждена → расширение 0.
            DebugLogger.lib?.info?.('checkNextChapterStart: [KH-6 phase1] heading on toInclusive, boundary confirmed', {
                toInclusive: range.toInclusive, t: pos.t,
            });
            return { extendedPages: [] };
        }
        // pos === null → заголовок НЕ на toInclusive → фаза 2 (протухший
        // outline: heading мог сдвинуться вперёд).
        DebugLogger.lib?.debug?.('checkNextChapterStart: [KH-6 phase1] heading NOT on toInclusive, stale outline? scanning +1..+3', {
            toInclusive: range.toInclusive,
            nextHeading: range.nextHeading.heading.slice(0, 50),
        });
    } catch {
        // Ошибка проверки границы НЕ означает «заголовка нет» — фаза 2
        // продолжит скан (лучшая доступная честность).
    }

    // ── ФАЗА 2: протухший outline — скан toInclusive+1…+3 как раньше ─────
    for (let delta = 1; delta <= MAX_PAGES_TO_CHECK; delta++) {
        const checkPage = range.toInclusive + delta;
        try {
            // 1. Overlay-позиция (ПРИОРИТЕТ): getHeadingPosition грузит overlay
            // страницы, строит NormalizedItem[], ищет heading-элемент по
            // headingWords (та же логика, что exact-match ветка
            // extractSemanticBlock) и возвращает его top-позицию (0..1).
            // null — если overlay недоступен (нет плагина/оверлеев, файл не
            // читается), heading не найден или не распознан → переход
            // к текстовой эвристике ниже.
            const pos = await pdfHelper.getHeadingPosition(
                transFile, checkPage, pdfFile, range.nextHeading.heading,
            );
            if (pos !== null) {
                headingFoundAnywhere = true;
                if (pos.t < 0.15) {
                    // Heading в самом верху → текущая глава заканчивается
                    // на предыдущей странице → STOP.
                    DebugLogger.lib?.info?.('checkNextChapterStart: heading at top, stop', {
                        checkPage, t: pos.t,
                    });
                    break;
                } else {
                    // Heading ниже верха → текущая глава занимает часть этой
                    // страницы (хвост вверху, следующая глава внизу) → включаем
                    // страницу → STOP.
                    extendedPages.push(checkPage);
                    DebugLogger.lib?.info?.('checkNextChapterStart: heading mid/bottom, include page', {
                        checkPage, t: pos.t,
                    });
                    break;
                }
            }

            // 2. Fallback: текстовая эвристика. exact-match: передаём
            // nextHeading.heading как libraryHeading — extractSemanticBlock
            // находит heading и возвращает текст начиная с него (префикс "## ").
            const pageText = await pdfHelper.getTranslationForPage(
                transFile, checkPage, pdfFile, range.nextHeading.heading,
            );

            if (!pageText || !pageText.trim()) {
                // Страница пустая — пропускаем, не расширяем.
                break;
            }

            // Эвристика: если pageText начинается с "## " И длина < 500 символов
            // → heading в НИЗУ страницы → включаем эту страницу (хвост текущей
            // главы вверху) → расширяем, потом STOP.
            if (pageText.startsWith('## ')) {
                headingFoundAnywhere = true;
                if (pageText.length < 500) {
                    extendedPages.push(checkPage);
                    DebugLogger.lib?.info?.('checkNextChapterStart: text heuristic, heading at bottom, include', {
                        checkPage, delta, textLength: pageText.length,
                    });
                }
                DebugLogger.lib?.info?.('checkNextChapterStart: text heuristic, heading found, stop', {
                    checkPage, delta,
                });
                break;
            }

            // Heading следующей главы НЕ найден → [S2-B / KH-6] внутри фазы 2
            // сохранена прежняя семантика «страница, возможно, принадлежит
            // текущей главе» (outline протух, heading мог уехать дальше) —
            // НО итог проверяется headingFoundAnywhere после скана: если
            // заголовок не найден НИГДЕ, расширение сбрасывается (STOP).
            extendedPages.push(checkPage);
            DebugLogger.lib?.info?.('checkNextChapterStart: extending chapter (phase2, unconfirmed)', {
                checkPage,
                delta,
                reason: 'next heading not found on this page',
            });
        } catch {
            break;
        }
    }

    // [S2-B / KH-6] «Не найден нигде» → STOP: неопределённость ≠ потребление.
    // Слепые расширения (до 3 страниц СЛЕДУЮЩЕЙ главы — TX3) недопустимы.
    if (!headingFoundAnywhere && extendedPages.length > 0) {
        DebugLogger.lib?.info?.('checkNextChapterStart: [KH-6 phase2] heading not found anywhere, dropping unconfirmed extension', {
            toInclusive: range.toInclusive,
            droppedPages: extendedPages,
            boundaryCorrections: 'stale-outline-stop',
        });
        return { extendedPages: [] };
    }

    return { extendedPages };
}

// ============================================================================
//  chapterPageRange
// ============================================================================

export interface StrictChapterRangeOptions {
    strict: true;
    pdfPath: string;
}

type ChapterOutlineItem = {
    level: number;
    heading: string;
    page: number | null;
    linktext: string | null;
};

type ChapterOutlineHeadings = NonNullable<CachedMetadata['headings']>;
type ChapterOutlineSnapshot = {
    headings: ChapterOutlineHeadings;
    current: () => boolean;
    pending: Promise<ChapterOutlineItem[]>;
};

const chapterOutlines = new WeakMap<App, Map<string, ChapterOutlineSnapshot>>();

function parseChapterOutline(content: string, headings: ChapterOutlineHeadings): ChapterOutlineItem[] {
    const lines = content.split(/\r?\n/);
    return headings.map(({ level, heading, position }) => {
        const start = position.start;
        let link = extractPdfWikilink(content.slice(start.offset, position.end.offset));
        const row = Number.isInteger(start.line)
            ? start.line : content.slice(0, start.offset).split(/\r?\n/).length - 1;
        // A standalone PDF link can follow the heading before the first body line.
        for (let i = row + 1; !link && i < Math.min(row + 4, lines.length); i++) {
            if (/^#{1,6}\s/.test(lines[i])) break;
            if (!lines[i].trim()) continue;
            link = extractPdfWikilink(lines[i]);
            break;
        }
        return { level, heading, page: link?.page ?? null, linktext: link?.linktext ?? null };
    });
}

function getChapterOutline(app: App, file: TFile, path: string, headings: ChapterOutlineHeadings): ChapterOutlineSnapshot {
    let snapshots = chapterOutlines.get(app);
    if (!snapshots) chapterOutlines.set(app, snapshots = new Map());
    const cached = snapshots.get(path);
    if (cached?.headings === headings && cached.current()) {
        snapshots.delete(path);
        snapshots.set(path, cached);
        return cached;
    }

    const fileCurrent = getTranslationDocumentStore(app).captureVersion(file);
    const current = () => fileCurrent() && app.metadataCache.getFileCache(file)?.headings === headings;
    const pending = Promise.resolve().then(async () => parseChapterOutline(await app.vault.cachedRead(file), headings));
    const snapshot = { headings, current, pending };
    snapshots.delete(path);
    snapshots.set(path, snapshot);
    if (snapshots.size > 32) snapshots.delete(snapshots.keys().next().value!);
    void pending.catch(() => {
        if (snapshots!.get(path) === snapshot) snapshots!.delete(path);
    });
    return snapshot;
}

async function strictChapterPageRange(
    app: App, file: TFile, headings: ChapterOutlineHeadings, page: number,
    headingText: string | undefined, maxChapterSpan: number, pdfPath: string,
): Promise<(ChapterRange & { current?: () => boolean }) | null> {
    if (!headingText || !pdfPath) return null;
    const outlinePath = file.path;
    const snapshot = getChapterOutline(app, file, outlinePath, headings);
    const items = await snapshot.pending;
    if (!snapshot.current()) return null;

    const title = (s: string) => stripPdfWikilinks(s).replace(/\s+/gu, ' ').trim().toLowerCase();
    const expected = title(headingText);
    if (!expected) return null;
    const targetsPdf = (linktext: string | null): boolean => {
        if (!linktext) return false;
        const path = linktext.replace(/\\/g, '/').replace(/^\.\//, '');
        if (path === pdfPath) return true;
        const linked = app.metadataCache.getFirstLinkpathDest(path, outlinePath);
        return linked instanceof TFile && linked.path === pdfPath;
    };
    const anchors = items.filter(item => item.page === page && title(item.heading) === expected && targetsPdf(item.linktext));
    if (anchors.length !== 1) return null;

    const anchor = anchors[0];
    const boundary = items.slice(items.indexOf(anchor) + 1).find(item => item.level <= anchor.level && item.page != null);
    if (!boundary || boundary.page! <= page || boundary.page! - page > maxChapterSpan
        || !targetsPdf(boundary.linktext)) {
        return { from: page, toInclusive: page, fallback: true, current: snapshot.current };
    }
    return { from: page, toInclusive: boundary.page!, current: snapshot.current,
        nextHeading: { heading: boundary.heading, page: boundary.page!, level: boundary.level } };
}

/**
 * Найти границы главы в outline-файле для данного PDF link.
 *
 * 1. Извлекает headings из metadataCache + wikilinks из content (до 3 строк
 *    после heading, до первой непустой строки без wikilink).
 * 2. Приоритет matching: exact headingText → (page, linktext) → слова
 *    linktext в heading → page only → linktext only.
 * 3. chapterTo: ближайший heading с level ≤ L ниже match (включая его
 *    страницу; fallback from + maxChapterSpan).
 *
 * [S2-B / KH-6 — fix] Возвращает типизированный ChapterRange: toInclusive —
 * ИНКЛЮЗИВНАЯ семантика (семантика ЗНАЧЕНИЙ не меняется — прежний to),
 * поле fallback: true — когда to получен из клампа from + maxChapterSpan,
 * а не из реального заголовка (граница не подтверждена данными).
 *
 * @param app          Obsidian App
 * @param outlinePath  Путь к outline .md файлу
 * @param link         { linktext, page } — PDF link
 * @param cache        Content cache (Map<path, content>)
 * @param headingText  [optional] Heading text для disambiguation (multi-heading-same-page)
 * @param maxChapterSpan [optional] Лимит количества страниц в главе (default 30)
 */
export async function chapterPageRange(
    app: App,
    outlinePath: string,
    link: { linktext: string; page: number },
    cache: Map<string, string>,
    headingText?: string,
    maxChapterSpan: number = 30,
    strict?: StrictChapterRangeOptions,
): Promise<(ChapterRange & { current?: () => boolean }) | null> {
    const file = app.vault.getAbstractFileByPath(outlinePath);
    if (!(file instanceof TFile)) return null;
    const headings = app.metadataCache.getFileCache(file)?.headings;
    if (!headings || headings.length === 0) return null;

    if (strict) return strictChapterPageRange(app, file, headings, link.page, headingText, maxChapterSpan, strict.pdfPath);

    let content = cache.get(outlinePath);
    if (content === undefined) {
        content = await app.vault.cachedRead(file);
        cache.set(outlinePath, content);
    }

    const normalizeLinktext = (lt: string | null): string | null => lt?.split('/').pop()?.toLowerCase() ?? null;
    const items = parseChapterOutline(content, headings).map(item => ({
        ...item, linktext: normalizeLinktext(item.linktext),
    }));

    // wantLink тоже нормализован к basename — для консистентности.
    const wantLink = normalizeLinktext(link.linktext) ?? link.linktext.toLowerCase();
    // Priority 0: точное совпадение heading text.
    let i = -1;
    if (headingText) {
        const htLower = headingText.toLowerCase().trim();
        i = items.findIndex(it =>
            it.page === link.page && it.heading.toLowerCase().trim() === htLower
        );
        if (i >= 0) {
            DebugLogger.lib?.debug?.('chapterPageRange: exact headingText match', {
                headingText: headingText.slice(0, 50), page: link.page,
            });
        }
    }
    // Priority 1: точное совпадение (page, linktext).
    if (i === -1) {
        i = items.findIndex(it => it.page === link.page && it.linktext === wantLink);
    }
    if (i === -1) {
        // Несколько headings на одной странице — пробуем match по словам
        // linktext (длина ≥4) в heading text.
        const linkWords = wantLink
            .replace(/\.pdf$/, '')
            .split(/[-_\s]+/)
            .filter(w => w.length >= 4);
        if (linkWords.length > 0) {
            i = items.findIndex(it =>
                it.page === link.page &&
                linkWords.some(w => it.heading.toLowerCase().includes(w))
            );
        }
    }
    if (i === -1) i = items.findIndex(it => it.page === link.page);
    if (i === -1) i = items.findIndex(it => it.linktext === wantLink);
    if (i === -1) return null;

    const L = items[i].level;
    const from = items[i].page as number;

    let to: number | null = null;
    let nextHeading: { heading: string; page: number; level: number } | undefined;
    for (let j = i + 1; j < items.length; j++) {
        const it = items[j];
        if (it.level > L) continue;
        if (it.page == null) continue;
        // Wikilink, указывающий назад (it.page < from), — пропускаем: heading
        // в конце документа может ссылаться на раннюю страницу (например ##
        // Appendix [[file.pdf#page=10]] при chapter start=100) → to < from.
        if (it.page < from) continue;
        // Следующий heading на той же странице (page === from): to = from − 1
        // < from → clamp съел бы главу до 1 страницы (часто «no available
        // pages» → body fallback). Пропускаем этот heading и ищем следующий —
        // глава расширяется минимум до from+1.
        if (it.page === from) {
            continue;
        } else {
            // to = it.page (включая страницу): следующий heading часто
            // начинается в СЕРЕДИНЕ страницы — верхняя часть принадлежит
            // текущей главе (ИНКЛЮЗИВНАЯ конвенция, KH-6).
            to = it.page;
        }
        nextHeading = { heading: it.heading, page: it.page, level: it.level };
        break;
    }
    // Если после всех пропусков to < from — fallback на from + maxChapterSpan.
    // [TASK 16 / F6 — AUDIT M-2] Окно не выходит за последнюю известную
    // страницу книги (мин(from+span, lastKnownPage)) — прежний «from+30» мог
    // выступать за конец книги и подсвечивал пилюли соседних глав в
    // map-rescue-окнах (T1/T2-бусты).
    const lastKnownPage = items.reduce((m, it) =>
        it.page != null && (it.page as number) > m ? (it.page as number) : m, from);
    // [S2-B / KH-6] fallback: true — граница из клампа, не из реального
    // заголовка (потребители/checkNextChapterStart знают, что подтверждения нет).
    let rangeFallback: boolean | undefined;
    if (to == null || to < from || to - from > maxChapterSpan) {
        to = Math.max(from, Math.min(from + maxChapterSpan, lastKnownPage));
        rangeFallback = true;
    }
    return { from, toInclusive: to, nextHeading, fallback: rangeFallback };
}

// ============================================================================
//  pickRelevantPages (pure)
// ============================================================================

/**
 * Скоринг страниц по токенам, top-K релевантных страниц.
 *
 * Токен-скоринг (стем-совместимый, wbCountStem):
 *   - 3× за попадания в первой трети страницы (зона heading/интро);
 *   - 1× за остальные;
 *   - RU-токены ≥6 символов находят склоняемые формы («дозировка» →
 *     «дозировке/дозировки»); EN и короткие токены — exact; прилагательные-
 *     производные отсекаются (isAdjectiveEnding).
 *
 * Нет токенов или нет попаданий — первые K страниц (по номеру).
 *
 * @param pageText  Map<page, text>
 * @param tokens    Tokens to search (lowercase, ≥3 chars filtered)
 * @param k         Max pages to return
 * @returns         Sorted array of page numbers (ascending)
 */
export function pickRelevantPages(pageText: Map<number, string>, tokens: string[], k: number): number[] {
    const pages = [...pageText.keys()].sort((a, b) => a - b);
    if (pages.length <= k) return pages;
    if (!tokens || tokens.length === 0) return pages.slice(0, k);

    const score = (txt: string): number => {
        const low = txt.toLowerCase();
        const len = low.length;
        const firstThirdEnd = Math.floor(len / 3);
        let s = 0;
        for (const t of tokens) {
            const tl = t.toLowerCase();
            if (tl.length < 3) continue;
            // wbCountStem (не wbCountOccurrences): не-deep выбор страниц
            // (resolveChapterRelevantPages) видит морфологию так же, как
            // deep-путь (findBestPagesForTerms) и body-контур.
            const allCount = wbCountStem(low, tl);
            if (allCount === 0) continue;
            // Считаем сколько в первой трети
            const firstThird = low.slice(0, firstThirdEnd);
            const firstThirdCount = wbCountStem(firstThird, tl);
            s += firstThirdCount * 3 + (allCount - firstThirdCount) * 1;
        }
        return s;
    };

    const scored = pages.map(p => ({ p, s: score(pageText.get(p) || '') }));
    const hits = scored.filter(x => x.s > 0).sort((a, b) => b.s - a.s).slice(0, k).map(x => x.p);
    if (hits.length > 0) return hits.sort((a, b) => a - b);
    return pages.slice(0, k);
}
