// ============================================================================
//  LibraryRetrieverInterfaces.ts — узкие контракты потребителей.
//  Вместо зависимости от целого класса LibraryRetriever потребитель зависит
//  только от нужного контура:
//
//    Retriever       — gather-контур (поиск и сборка бандлов)
//    ShelfNavigator  — курсорная навигация (переключение полки/книги)
//    ChapterReader   — in-chapter чтение и сводки (ChatView/Navigator)
//    CacheAdmin      — администрирование кешей (настройки/UI/vault-listeners)
//
//  Фасад реализует все четыре (implements — compile-time проверка поверхности).
//  Потребители узких контуров: ContextAssembler (Retriever + ChapterReader),
//  CompanionService (Retriever), ThematicBookBoostSection (CacheAdmin).
//  Измерительные контуры (GoldenRunner, LexicalSweepRunner) сознательно
//  получают полный класс — это harness, не потребитель.
// ============================================================================

import type { TFile } from 'obsidian';
import type {
    LibraryBundle,
    LibraryCursor,
    LibraryGatherOptions,
    LibraryDeepOptions,
    ShelfEntry,
} from './LibraryRetrieverTypes';
import type { QueryTrace } from './SearchTrace';
import type { QueryState } from './LibraryQueryState';
import type { AliasState } from './LibraryAliasDictionary';
import type { ClassifierCache } from '../concepts/ConceptClassifier';

/** Поиск по библиотеке и сборка бандлов (gather-контур). */
export interface Retriever {
    cancelSearch?(channel?: string): void;
    gather(input: TFile | string, opts?: LibraryGatherOptions): Promise<LibraryBundle>;
    available(): boolean;
    readonly lastTrace: QueryTrace | null;
    generateEnglishAliases(term: string): Promise<string[]>;
}

/** Курсорная навигация по полке/книге и фоновые расширения. */
export interface ShelfNavigator {
    gatherSwitchToShelfIndex(cursor: LibraryCursor, targetIndex: number, opts?: LibraryDeepOptions): Promise<LibraryBundle>;
    gatherBodySwitchToIndex(cursor: LibraryCursor, targetIndex: number, opts?: LibraryDeepOptions, qs?: QueryState): Promise<LibraryBundle>;
    getLastExpansionFor(cursorId: string | number | undefined): { addedCount: number; shelf: ShelfEntry[] } | null;
    readonly activeExpansionCursorId: string | number | undefined;
    onExpansionReady(cb: (cursor: LibraryCursor, addedCount: number) => void): () => void;
    deferredBodyStatus?(cursorId?: string): 'running' | 'paused' | undefined;
    resumeDeferredBodySearch?(cursorId?: string): boolean;
}

/** Чтение внутри главы, сводки, grounding-текст. */
export interface ChapterReader {
    searchWithinChapter(cursor: LibraryCursor, query: string, callOpts?: { collectTrace?: boolean }): Promise<{ found: boolean; page?: number; pageText?: string; allMatchingPages?: number[] }>;
    gatherWithinCursorMultiPage(cursor: LibraryCursor, query: string, opts?: LibraryDeepOptions): Promise<LibraryBundle>;
    loadSinglePage(cursor: LibraryCursor, page: number): Promise<string | null>;
    loadMultiplePages(cursor: LibraryCursor, pages: number[]): Promise<Map<number, string>>;
    gatherChapterSummary(cursor: LibraryCursor, opts?: { pageMaxChars?: number; maxPagesThreshold?: number; maxChapterChars?: number }): Promise<LibraryBundle>;
    gatherMultipleShelfChapters(cursor: LibraryCursor, indices: number[], opts?: { pageMaxChars?: number; maxTotalChars?: number }): Promise<LibraryBundle>;
    asGroundingText(bundle: LibraryBundle, maxChars?: number): string;
    listOutlineFiles(): Promise<TFile[]>;
    buildChapterMapInBackground(cursor: LibraryCursor, signal?: AbortSignal): Promise<void>;
    onChapterMapReady(cb: (cursor: LibraryCursor) => void): () => void;
}

/** Кеши, состояние алиасов, UI-события. */
export interface CacheAdmin {
    invalidateAliasCache(): void;
    invalidateChapterCache(): void;
    invalidateClassifierCache(): void;
    invalidateKindContentCache(file?: { path: string }): void;
    invalidateDomainChaptersCache(): void;
    getAliasState(): AliasState | null;
    getClassifierCache(): ClassifierCache;
    ensureAliasStateLoaded(): Promise<void>;
    ensureDomainBuildPromise(): Promise<void>;
    onUiNotice(cb: (message: string) => void): () => void;
}
