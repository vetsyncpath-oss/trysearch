// ============================================================================
//  PdfTranslationHelperTypes.ts
//
//  Типы и интерфейсы для PdfTranslationHelper.
//  Вынесены в отдельный модуль, чтобы чистые helper-функции в
//  PdfOverlayProcessing / PdfSemanticBlock / PdfViewportDetection могли
//  использовать их без круговой зависимости с основным классом.
// ============================================================================

import type { TFile } from 'obsidian';
import type { PdfExtractionSettings } from '../types';

/** Прямоугольник overlay-item в нормализованных координатах (0..1). */
export interface OverlayRect {
    l: number;  // left
    t: number;  // top
    w: number;  // width
    h: number;  // height
}

/** A single overlay item from `parseMarkdownOverlay()`. */
export interface OverlayItem {
    translatedText?: string;
    originalText?: string;
    text?: string;
    content?: string;
    // Position/style fields — реальные данные лежат в `r` (rect) и `ofs` (font sizes).
    r?: OverlayRect;
    ofs?: number[];
    ff?: string;       // font family: "sans-serif" | "serif"
    page?: number;
    ot?: string;       // original text (обычно пустой)
    // Legacy-поля (не используются в реальных .translations.md, но оставлены
    // для back-compat со старыми форматами translation-плагина):
    x?: number;
    y?: number;
    width?: number;
    height?: number;
    fontSize?: number;
    [key: string]: any;
}

/** The result of `storage.parseMarkdownOverlay()`. */
export interface ParsedOverlay {
    pdfPath?: string;
    pageOverlays: Record<number, OverlayItem[]>;
}

/** Minimal interface for `TranslationStorage`. */
export interface TranslationStorageLike {
    findTranslationFileForPdf(pdfFile: TFile): Promise<TFile | null>;
    parseMarkdownOverlay(content: string, pdfFile: TFile): ParsedOverlay;
}

/** Minimal interface for the translation plugin. */
export interface TranslationPluginLike {
    pdfToMdMap: Map<string, string>;
    storage: TranslationStorageLike;
    getCurrentPageNumber(): number | null;
    isReady: Promise<void>;
    settings?: { debugMode?: boolean };
}

// [PR-6] Нормализованный overlay-item после фильтрации chrome и очистки текста.
export interface NormalizedItem {
    /** Stable within the document snapshot; v4 IDs are preserved. */
    id?: string;
    text: string;
    l: number;       // left (0..1)
    t: number;       // top (0..1)
    w: number;       // width (0..1)
    h: number;       // height (0..1)
    fs: number;      // font size (первый из ofs)
    /**
     * [P0-FIX-25 / bilingual-heading] Original text (en) из overlay-item.
     * Нужно для exact-match heading detection: libraryHeading часто на
     * английском (из outline-заметки), а translatedText — на русском.
     * extractSemanticBlock ищет headingWords и в text (ru), и в ot (en).
     */
    ot?: string;
    ff?: string;
    headingFs?: number;
}

// [PR-6] Колонка таблицы: l-координата центра + заголовок.
export interface TableColumn {
    l: number;
    header: string;
}

export interface TranslationContextResult {
    translationText: string;
    pageNumber: number;
    translationFile: TFile;
}

// =========================================================================
//  LAYOUT OPTIONS — обратное инжиниринг вёрстки PDF
// =========================================================================

export interface LayoutOptions {
    adaptiveHeadingDetection: boolean;
    fontFamilyHeadingSignal: boolean;
    heightHistogramHeading: boolean;
    sectionMarkersDetection: boolean;
    paragraphDetection: boolean;
    tocCrossReference: boolean;
    continuationDetection: boolean;
}

export const DEFAULT_LAYOUT_OPTIONS: LayoutOptions = {
    adaptiveHeadingDetection: true,
    fontFamilyHeadingSignal: true,
    heightHistogramHeading: true,
    sectionMarkersDetection: true,
    paragraphDetection: true,
    tocCrossReference: true,
    continuationDetection: true,
};

// Реэкспорт PdfExtractionSettings для удобства consumers, которые
// хотят импортировать всё из одного места.
export type { PdfExtractionSettings };

// [v8.1] Версия кеша structuredText. Увеличивать при ЛЮБОМ изменении алгоритма extraction.
// См. подробный changelog в PdfTranslationHelper.ts.
export const PDF_CACHE_VERSION = 16;

// [P0-FIX-25/26] Section markers — стандартные подразделы в справочниках
// (Показания, Дозировка, Противопоказания, и т.д.).
export const SECTION_MARKERS_RE = /^(Показания\s+и\s+клиническое\s+применение|Меры\s+предосторожности|Противопоказания\s+и\s+меры\s+предосторожности|Противопоказания|Побочные\s+эффекты|Нежелательные\s+реакции|Лекарственное\s+взаимодействие|Лекарственные\s+взаимодействия|Инструкции\s+по\s+применению|Фармакология\s+и\s+механизм\s+действия|Фармакология|Фармакокинетика|Дозировка\s+для\s+мелких\s+животных|Дозировка\s+для\s+крупных\s+животных|Дозировка|Мониторинг\s+пациента|Мониторинг\s+пациента\s+и\s+лабораторные\s+анализы|Стабильность\s+и\s+хранение|Лекарственные\s+формы|Торговые\s+и\s+другие\s+названия|Функциональная\s+классификация|Клиническая\s+фармакология|Показания)\s*:?\s*$/i;
