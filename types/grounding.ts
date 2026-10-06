// ============================================================================
//  types/grounding.ts
//
//  Структурированные ссылки на источники и настройки извлечения PDF.
//  Используются в ContextAssembler, LibraryRetriever, PdfTranslationHelper,
//  ChatView, AgentManager.
// ============================================================================

import type { Editor, MarkdownView, TFile, View } from 'obsidian';

/**
 * Структурированная ссылка на источник для цитирования.
 *
 * `raw` хранит ДОСЛОВНЫЙ wikilink из outline (например,
 * `[[pdf-Veterinary....pdf#page=32&offset=,,|p.8]]`) — НЕ переписывается и
 * НЕ нормализуется, чтобы цитата в ответе LLM совпадала с тем, что реально
 * лежит в vault. Синтез `[[path#page=N]]` делается только для источников
 * без оригинальной ссылки (например, RAG-reference-чанк).
 */
export interface SourceRef {
    /** Путь к файлу-источнику (заметка, PDF или .translations.md). */
    path: string;
    /** Первая релевантная страница (для PDF). */
    page?: number;
    // [XC-7] pages?: number[] удалён — deadcode, нигде не заполнялся.
    /**
     * Дословный wikilink из outline. Если есть — выводится как есть.
     * Сохраняет `#page=`, `&offset=`, `|alias`.
     */
    raw?: string;
    /** Человеческий ярлык источника (для отладки / подсказок). */
    label?: string;
}

// ==========================================================================
// PDF EXTRACTION SETTINGS (PR-6: table-aware extraction)
// ==========================================================================
//
// [P1.4 ROLLBACK] 2026-07-09 — интерфейс и константа были удалены в P1.4 на
// основании аудита, утверждавшего «0 runtime readers». Аудит был неполным:
// PdfTranslationHelper.ts (не входил в архив) импортирует
// DEFAULT_PDF_EXTRACTION_SETTINGS — без него сборка падает.
//
// Сейчас:
//   - Интерфейс и константа ВОССТАНОВЛЕНЫ.
//   - Поле pdfExtractionConfig? добавлено в NoteAIAssistantSettings (раньше
//     UI писал через `(s as any).pdfExtractionSettings` — теперь типизировано).
//   - main.ts.applyPdfLayoutOptions() прокидывает pdfExtractionSettings в
//     pdfTranslationHelper.setLayoutOptions() — пользовательские значения
//     доходят до runtime (раньше не доходили, UI был декорацией).
//   - UI в ProviderSection.ts ОСТАЁТСЯ УДАЛЁННЫМ (см. P1.4) — пользователь
//     пока не может редактировать эти значения. Если потребуется — UI
//     восстановить с типизированной привязкой и passing через setLayoutOptions.

/**
 * Настройки извлечения текста из `.translations.md` overlay-ов.
 *
 * Реальные `.translations.md` содержат `%% {"r":{l,t,w,h},"page":N,"ot":"","ff":"...","ofs":[...]} %%`
 * overlay-items. Текст таблиц (E-Таблицы) в таком формате превращается в кашу —
 * ячейки разных колонок идут потоком, LLM не может связать название с прогнозом.
 *
 * Эти настройки управляют эвристическим восстановлением структуры:
 *   • фильтрация page chrome (header'ы «ГЛАВА 17», «РАЗДЕЛ II», номера страниц);
 *   • определение таблиц (по упоминанию «Таблица» / по t-близости нескольких
 *     overlay-items / по l-кластерам);
 *   • рендеринг в «flat table» формате: `[Строка N] Колонка: значение`;
 *   • конверсия `<br>` → `\n`.
 *
 * Настройки вынесены отдельно, чтобы можно было тюнить per-book: некоторые
 * книги имеют «глючный» OCR, для них table-detection можно отключить
 * (tableDetectionEnabled: false → fallback к running prose).
 *
 * Дефолты рассчитаны на типичный учебник ветеринарной патоморфологии
 * (Pathologic Basis of Veterinary Disease) и подобные.
 */
export interface PdfExtractionSettings {
    /** Master switch: фильтровать ли page chrome (header'ы/footers/номера). */
    chromeFilterEnabled: boolean;
    /** Порог l (right edge) для chrome: items с l > этого значения считаются краем. */
    chromeLEdge: number;
    /** Порог t (top zone) для chrome: items с t < этого значения И l > chromeLEdge. */
    chromeTTop: number;
    /** Порог t (bottom zone) для chrome: items с t > этого значения И l > chromeLEdge. */
    chromeTBottom: number;
    /** Master switch: пытаться ли восстанавливать таблицы. False → всегда prose. */
    tableDetectionEnabled: boolean;
    /** t-толерант для группировки overlay-items в одну строку таблицы (0.015 = 1.5% высоты). */
    tableRowTolerance: number;
    /** Минимальный font-size (из ofs[0]) для кандидата в заголовки колонок. */
    tableHeaderMinFs: number;
    /** Максимальная длина текста кандидата в заголовки колонок (символы). */
    tableHeaderMaxLength: number;
    /** t-порог для поиска заголовков колонок (верхняя зона страницы, 0..1). */
    tableHeaderMaxT: number;
    /** Минимум колонок для признания таблицы (после detection). */
    tableMinColumns: number;
    /** Минимум строк (после заголовков) для рендеринга flat table. Иначе prose. */
    tableMinRows: number;
    /** Конвертировать `<br>` в `\n` в тексте ячеек и prose. */
    brConversionEnabled: boolean;
    /** Конвертировать множественные пробелы/табы в один пробел. */
    whitespaceNormalization: boolean;
}

export const DEFAULT_PDF_EXTRACTION_SETTINGS: PdfExtractionSettings = {
    chromeFilterEnabled: true,
    chromeLEdge: 0.93,
    chromeTTop: 0.10,
    chromeTBottom: 0.85,
    tableDetectionEnabled: true,
    tableRowTolerance: 0.015,
    tableHeaderMinFs: 8.97,
    tableHeaderMaxLength: 60,
    tableHeaderMaxT: 0.20,
    tableMinColumns: 2,
    tableMinRows: 1,
    brConversionEnabled: true,
    whitespaceNormalization: true,
};

// ==========================================================================
// EDITOR CONTEXT
// ==========================================================================

// Used inside RagWorkflow to pass editor state around
export interface EditorContext {
    editor: Editor;
    view?: MarkdownView | View;
    file: TFile | null;
}
