import { searchCopy } from './SearchCopy';
import { resultKey } from './ResultIdentity';
import { shelfPreview } from './ShelfPreview';
import { shelfDisplayText } from './ShelfDisplay';
import { prepareShelfNavigation } from './ShelfNavigation';
// ============================================================================
//  LibraryUIController.ts
//
//  Library UI rendering extracted from ChatView for modularity.
//
//  RESPONSIBILITY:
//    - renderLibraryFooter — pills (next/prev/summary/compare/shelf/pin)
//    - toggleBooksDropdown — shelf dropdown with Top matches section
//    - renderShelfEntry — single shelf entry with isTopMatch + matchedTerms
//    - renderHighlightedHeading — <mark> highlighting for matched terms
//
//  COMPOSITION PATTERN:
//    Controller holds a reference to ChatView (this.view).
//    All ChatView fields/methods accessed via this.view.xxx.
// ============================================================================

import { Menu, Modal, setIcon, Notice } from 'obsidian';
import type { LibraryCursor, ShelfEntry } from './LibraryRetriever';
import type { LibraryFooter } from './LibraryCore';
import type { AIChatMessage } from '../types';
// [RSVP] Ленивая проверка доступности RSVP Reading Flow (контракт v1) —
// вызывается в момент открытия меню, не при загрузке плагина (§2.2).
import { rsvpReady } from '../RsvpBridge';

/**
 * Minimal interface that ChatView must implement for the controller.
 */
export interface LibraryUIView {
    readonly app: any;
    readonly plugin: any;
    readonly messages: any[];
    readonly lastActiveFile: any;
    readonly libraryCursor: LibraryCursor | null;
    readonly lastLibraryFooter: LibraryFooter | null;
    readonly libraryContextParts: any;
    readonly inputTextArea: HTMLTextAreaElement;
    readonly isProcessing: boolean;
    readonly pageMaxChars: number;
    readonly contextMaxChars: number;
    readonly promptTemplates: any;

    set libraryCursor(v: LibraryCursor | null);
    set lastLibraryFooter(v: LibraryFooter | null);

    handleLibrarySwitchToShelfIndex(msgId: string, index: number): Promise<void>;
    handleLibraryCompareSelected(msgId: string): Promise<void>;
    handleLibraryWholeChapter(msgId: string): Promise<void>;
    handleLibraryNextContextPart(msgId: string): Promise<void>;
    handleLibraryNextPage(msgId: string): Promise<void>;
    handleLibraryPrevPage(msgId: string): Promise<void>;
    toggleShelfSelection(msgId: string, index: number): void;
    clearShelfSelection(msgId: string): void;
    forceNewTopic(): void;
    /**
     * [STICKY-MODE] Прямое переключение режима липкости курсора (sticky ↔ mobile).
     * Вызывается по ПКМ на кнопке «Новая тема» — без меню, toggle напрямую.
     */
    toggleStickiness(): void;
    /**
     * [STICKY-MODE] Обновляет tooltip на кнопке «Новая тема» (текущий режим + подсказки).
     */
    updateStickinessTooltip(): void;
    /**
     * [STICKY-MODE] Обновляет badge (📌/🔄) на кнопке «Новая тема».
     */
    updateStickinessBadge(): void;
    rerenderLastLibraryFooter(): void;
    addQuizActionButton(msgId: string, text: string): void;
    // [UX-1 FIX] Метод существует на ChatView, но отсутствовал в интерфейсе.
    handleEnrichFromContext(msgId: string, manualPresetId?: string): Promise<void>;
    showEnrichPresetMenu(msgId: string, e: MouseEvent): void;
    // [CUR-3 FIX] Recovery path для stale cursors (PDF удалён, перевод удалён, и т.д.).
    handleLibraryReopen(msgId: string): Promise<void>;
    // [FORCE-LIBRARY] Принудительный library mode — перезапуск gather с
    // ослабленными рамками и без body fallback.
    handleLibraryForceMode(msgId: string): Promise<void>;
    // [Stage 6A / FORCE-DEEP-SEARCH] Принудительный body search — перезапуск
    // gather с skip Phase 1, сразу уходит в tryBodyFallback. Кнопка «🔍» в
    // footer actionbar вызывает этот метод.
    handleForceDeepSearch(msgId: string): Promise<void>;
    // [PHASE-2-CHAPTER-MAP] Click on topic pill — load specific page as context.
    handleTopicClick(topic: string, page: number, msgId: string): void;
    // [PR-24 / Q11] Вся глава с дополнительным пользовательским вопросом.
    // Вызывается из ПКМ-меню "Вся глава с дополнительным вопросом" (Modal input).
    handleLibraryWholeChapterWithQuery(msgId: string, userQuery: string): Promise<void>;
    // [v1.2 / Phase 14.4 / D18] Whole chapter with question — focus input (no modal).
    handleLibraryWholeChapterWithQueryFocusInput?(msgId: string): Promise<void>;
    // [v1.2 / Phase 14.5 / D6/D20] Whole chapter with Chapter Action Prompt.
    handleLibraryWholeChapterWithPrompt?(msgId: string, prompt: { id: string; name: string; template: string; icon?: string }): Promise<void>;
    // [PR-23 / Q12] Свежий поиск — clears cursor, следующий запрос пойдёт через
    // ContextAssembler → fresh search. Вызывается из ПКМ-меню "Вся глава".
    handleLibraryFreshSearch(): Promise<void>;
    // [F4 FIX] Switch to shelf entry with a custom query (like "Вся глава с вопросом" but for shelf).
    handleLibrarySwitchWithQuery?(msgId: string, index: number): Promise<void>;
    // [G8 FIX] Switch to shelf entry with a custom Chapter Action Prompt template.
    handleLibrarySwitchWithPrompt?(msgId: string, index: number, prompt: { id: string; name: string; template: string; icon?: string }): Promise<void>;
    // [RSVP] Спроецировать текст главы в RSVP Reading Flow (скорочтение).
    // index задан — ПКМ на shelf entry (эта глава); index === undefined —
    // ПКМ на кнопке «Вся глава» (текущая глава курсора этого сообщения).
    // Side-effect-free: позиция чтения пользователя не меняется (cursor
    // клонируется внутри).
    handleLibraryRsvpChapter?(msgId: string, index?: number): Promise<void>;
    // [SPRINT-3] handleLibraryRefreshCursor removed from interface — method
    // was deleted from ChatView (0 callers). recomputeChapterRange is now
    // called automatically when needed.
}

export class LibraryUIController {
    constructor(private view: LibraryUIView) {}


    // ════════ renderLibraryFooter — [P3.1 INLINE REDESIGN] ════════
    //
    // Option B: Compact Inline — emoji + label buttons that fill the row.
    //
    // Design principles:
    //   1. Emojis as primary icon (always visible, colorful, platform-consistent)
    //   2. Obsidian theme variables (--text-normal, --interactive-accent, etc.) — NOT hardcoded --nai-color-*
    //   3. Soft-bg badges (is-body / is-vault / is-page) using theme variables
    //   4. Buttons with flex:1 to fill the actionbar row
    //   5. Native tooltip via title attribute (no custom CSS ::after — avoids duplicate tooltips)
    //   6. Stale notice does NOT replace footer — source stays visible
    private renderLibraryFooter(msgDiv: HTMLElement, footer: LibraryFooter, msgId: string): void {
        // [v6] Защита от дублирования footer'а.
        if (msgDiv.querySelector('.ai-lib-footer')) return;

        const footerEl = msgDiv.createDiv({ cls: 'ai-lib-footer ai-lib-footer-inline' });

        // [CUR-3 FIX] Stale cursor notice — inline warning, НЕ заменяя footer.
        const navStatus = footer.navStatus;
        const isStale = navStatus && this.isStaleNavStatus(navStatus);

        if (isStale) {
            this.renderStaleInline(footerEl, navStatus!, msgId);
        }

        // ─── Source line ─────────────────────────────────────────
        const sourceLine = footerEl.createDiv({ cls: 'ai-lib-source' });
        sourceLine.createSpan({ cls: 'ai-lib-source-icon', text: '📖' });

        if (footer.cursor?.shelfOnly) {
            sourceLine.createSpan({ cls: 'ai-lib-source-label', text: 'Нет проверенного ответа' });
            const actionbar = footerEl.createDiv({ cls: 'ai-lib-actionbar' });
            const group = actionbar.createDiv({ cls: 'ai-lib-group cat-source' });
            const button = group.createEl('button', { cls: 'ai-lib-pill-btn is-standalone',
                attr: { title: `Кандидаты для проверки: ${footer.shelfSize}. Соответствие запросу может быть неполным.` } });
            button.createSpan({ cls: 'pill-emoji', text: '📚' });
            button.createSpan({ cls: 'pill-label', text: this.shelfCoverageLabel(footer) });
            button.onclick = (e: MouseEvent) => { e.stopPropagation(); this.toggleBooksDropdown(footerEl, footer, msgId); };
            this.makeLabeledButton(group, 'search', '', searchCopy.deepAction,
                () => this.view.handleForceDeepSearch(msgId));
            return;
        }

        // [Q1 FIX] Source link tooltip with chapter range.
        const chapterRangeText = (footer.chapterFrom && footer.chapterTo && footer.chapterFrom !== footer.chapterTo)
            ? ` (глава ${footer.chapterFrom}-${footer.chapterTo})`
            : '';
        const sourceLink = sourceLine.createEl('a', {
            cls: 'ai-lib-source-link',
            attr: {
                'data-href': footer.rawCite.replace(/^\[\[|\]\]$/g, ''),
                href: footer.rawCite.replace(/^\[\[|\]\]$/g, ''),
                'title': `Открыть PDF на стр. ${footer.page}${chapterRangeText}`,
            },
            text: `${footer.bookName} · стр. ${footer.page}`,
        });
        sourceLink.onclick = async (e) => {
            e.preventDefault();
            e.stopPropagation();
            try {
                await this.view.app.workspace.openLinkText(
                    footer.rawCite.replace(/^\[\[|\]\]$/g, ''),
                    footer.outlinePath || this.view.lastActiveFile?.path || '',
                );
            } catch (error) {
                console.warn('Unable to open library source:', error);
                new Notice('Не удалось открыть источник — см. консоль');
            }
        };

        // Path badge — soft-bg badge, not string suffix
        const searchPath = footer.cursor?.searchPath;
        if (searchPath === 'body') {
            sourceLine.createSpan({ cls: 'ai-lib-source-badge is-body', text: 'Текст PDF',
                attr: { title: searchCopy.fromTranslations },
            });
        } else if (searchPath === 'obsidian') {
            sourceLine.createSpan({ cls: 'ai-lib-source-badge is-vault', text: 'Заметки',
                attr: { title: searchCopy.fromNotes },
            });
        } else if (searchPath === 'domain') {
            sourceLine.createSpan({ cls: 'ai-lib-source-badge is-domain', text: 'Книги по теме',
                attr: { title: 'Совпадение в тексте книги по теме запроса.' },
            });
        } else if (searchPath === 'chapter-explosion') {
            sourceLine.createSpan({ cls: 'ai-lib-source-badge is-explosion', text: 'Связанные главы',
                attr: { title: 'Глава найдена при поиске по связанным темам.' },
            });
        }

        // Page badge (e.g. "3/12") — only if cursor exists
        if (footer.cursor && footer.pagesTotal > 0) {
            sourceLine.createSpan({
                cls: 'ai-lib-source-badge is-page',
                text: `${footer.page}/${footer.pagesTotal}`,
                attr: { title: `Стр. ${footer.page}, всего в главе ${footer.pagesTotal} страниц.` },
            });
        }

        // ─── Nav note (if any) ───────────────────────────────────
        const c: any = footer.cursor;
        if (c) {
            const isChapterExhausted = !c.beyondChapter && footer.pagesRemaining === 0 && c.hasMoreInBook;
            if (isChapterExhausted || c.navNote) {
                const noteLine = footerEl.createDiv({ cls: 'ai-lib-note' });
                noteLine.createSpan({ cls: 'ai-lib-note-icon', text: 'ℹ️' });
                noteLine.createSpan({
                    cls: 'ai-lib-note-text',
                    text: isChapterExhausted
                        ? 'Глава исчерпана — используйте полку для других источников'
                        : c.navNote,
                });
            }
        }

        // [v6] Pills только если есть cursor (deep mode).
        if (!footer.cursor) return;

        // ─── [v3.3.3.3] Action bar — regrouped into 2 toolbars ───
        // Group 1: Navigation (labeled pill buttons inside shared-border group)
        // Group 2: Source actions (Shelf labeled + Enrich icon + Pin icon)
        const actionbar = footerEl.createDiv({ cls: 'ai-lib-actionbar' });

        // ═══ Group 1: Navigation ═══
        const navGroup = actionbar.createDiv({ cls: 'ai-lib-group cat-nav' });
        navGroup.createSpan({ cls: 'ai-lib-group-label', text: 'Навигация' });

        // [F-10 / CRIT-4 FIX / ВОЛНА 0] Раньше: `c.hasMoreInBook ?? (pagesRemaining > 0)`
        // — ?? срабатывает только на null/undefined, поэтому hasMoreInBook===false
        // (что означает «не вычислено», а не «точно нет») прятал кнопку «Дальше»
        // даже при pagesRemaining>0 — навигация пропадала посреди последней главы
        // (тройное подтверждение S2/S3/S4). Теперь кнопка видна, если хотя бы
        // один сигнал говорит «есть дальше»; ?? 0 страхует undefined-страницы.
        const hasMore = c.hasMoreInBook === true || (footer.pagesRemaining ?? 0) > 0;
        // [Q7 FIX] Navigation buttons with page info in tooltip.
        const prevPage = footer.page > 1 ? footer.page - 1 : null;
        const nextPage = hasMore ? footer.page + 1 : null;
        this.makeLabeledButton(navGroup, 'chevron-left', 'Назад',
            prevPage ? `Предыдущая страница (${prevPage}). Текущая: ${footer.page}, глава: ${footer.chapterFrom}-${footer.chapterTo}.` : 'Предыдущая страница',
            () => this.view.handleLibraryPrevPage(msgId));
        if (hasMore) {
            this.makeLabeledButton(navGroup, 'chevron-right', 'Дальше',
                nextPage ? `Следующая страница (${nextPage}). Текущая: ${footer.page}, глава: ${footer.chapterFrom}-${footer.chapterTo}.` : 'Следующая страница',
                () => this.view.handleLibraryNextPage(msgId));
        }
        // [PR-24] "Вся глава" button — ЛКМ = default summary, ПКМ = context menu
        // with "Вся глава с дополнительным вопросом" (показывает Modal с input).
        const wholeChapterBtn = this.makeLabeledButton(navGroup, 'book-open', 'Вся глава',
            // [E5 FIX] Понятный tooltip для Whole Chapter.
            'Вся глава: загрузить все страницы текущей главы целиком.\n' +
            'ЛКМ — summary (краткое содержание), ПКМ — с дополнительным вопросом.',
            () => this.view.handleLibraryWholeChapter(msgId));
        // [PR-24 / Q11] Right-click → context menu with "с дополнительным вопросом".
        wholeChapterBtn.addEventListener('contextmenu', (e: MouseEvent) => {
            e.preventDefault();
            e.stopPropagation();
            this.showWholeChapterContextMenu(e, msgId);
        });
        // Mobile: long-press → context menu.
        let wcTouchTimer: ReturnType<typeof setTimeout> | null = null;
        wholeChapterBtn.addEventListener('touchstart', (e: TouchEvent) => {
            wcTouchTimer = setTimeout(() => {
                if (wcTouchTimer) {
                    wcTouchTimer = null;
                    const touch = e.touches[0] || e.changedTouches[0];
                    const fakeEvent = {
                        preventDefault: () => {},
                        stopPropagation: () => {},
                        clientX: touch.clientX,
                        clientY: touch.clientY,
                    } as any as MouseEvent;
                    this.showWholeChapterContextMenu(fakeEvent, msgId);
                }
            }, 500);
        });
        wholeChapterBtn.addEventListener('touchend', () => {
            if (wcTouchTimer) { clearTimeout(wcTouchTimer); wcTouchTimer = null; }
        });
        wholeChapterBtn.addEventListener('touchmove', () => {
            if (wcTouchTimer) { clearTimeout(wcTouchTimer); wcTouchTimer = null; }
        });

        // [FIX 2] Кнопка "Обновить границы главы" убрана — recomputeChapterRange
        // вызывается автоматически в gatherChapterSummary/stepInBook (PR-11).

        // Group 2: Next part (if multi-part) — inside nav group, separator-less
        const msg = this.view.messages.find(m => m.id === msgId);
        const msgParts = msg?.libraryContext?.contextParts;
        if (msgParts && msgParts.index < msgParts.slices.length - 1) {
            const p = msgParts;
            this.makeLabeledButton(navGroup, 'chevrons-right', `Часть ${p.index + 2}`,
                `Следующая часть (${p.index + 2}/${p.slices.length})`,
                () => this.view.handleLibraryNextContextPart(msgId));
        }

        // ═══ Vertical divider between groups ═══
        actionbar.createDiv({ cls: 'ai-lib-group-divider' });

        // ═══ Group 2: Source actions (Shelf + Enrich + Pin) ═══
        const sourceGroup = actionbar.createDiv({ cls: 'ai-lib-group cat-source' });
        sourceGroup.createSpan({ cls: 'ai-lib-group-label', text: 'Источник' });

        // Shelf — standalone labeled pill with emoji 📚
        if (footer.shelf?.length || footer.cursor?.searchCoverage) {
            // [Stage 4.5 / Q7+Q18+Q19] Shelf button tooltip:
            //   - Заголовок «По этой теме найдено —» (Q7, вариант Г — просто показываем)
            //   - Расширенный tooltip про страницу перед началом главы (Q18 вариант A, Q19 формулировка)
            const shelfBtn = sourceGroup.createEl('button', {
                cls: 'ai-lib-pill-btn is-standalone',
                attr: {
                    // [Q10/Q16 FIX] Single tooltip — removed data-tooltip (was duplicating).
                    'title': `📚 Полка: ${footer.shelfSize} глав (посещено ${footer.shelfVisitedCount}).\nЛКМ — открыть, ПКМ — меню (открыть/сравнить/поиск).\nЕсли попалась страница перед началом главы — попробуйте «Вся глава».`,
                },
            });
            shelfBtn.createSpan({ cls: 'pill-emoji', text: '📚' });
            shelfBtn.createSpan({ cls: 'pill-label', text: this.shelfCoverageLabel(footer) });

            shelfBtn.onclick = (e: MouseEvent) => {
                e.stopPropagation();
                this.toggleBooksDropdown(footerEl, footer, msgId);
            };

            // Counter badge
            const count = footer.shelfSelectedCount > 0
                ? footer.shelfSelectedCount
                : footer.shelfVisitedCount;
            if (count > 0) {
                const countBadge = shelfBtn.createSpan({ cls: 'ai-lib-count' });
                countBadge.setText(String(count));
                if (footer.shelfSelectedCount > 0) {
                    countBadge.addClass('is-selected');
                }
            }
        }

        // Enrich — original 'sparkles' icon, .ai-lib-pill-btn class (key fix).
        // [RESTORED] Original icon 'sparkles' + original --nai-tonal-enrich color.
        // The KEY fix from v9: using .ai-lib-pill-btn class (not .ai-lib-icon-btn)
        // so the SVG gets explicit color rules. Previously .ai-lib-icon-btn had
        // NO explicit svg color — relied on inheritance which was blocked by theme.
        const enrichBtn = sourceGroup.createEl('button', {
            cls: 'ai-lib-pill-btn is-enrich',
            attr: {
                'title': '✨ Обогатить заметку: добавить теги/свойства из контекста библиотеки.\nЛКМ — авто-режим, ПКМ — выбор пресета (фармакология, патология, и т.д.).',
            },
        });
        setIcon(enrichBtn, 'sparkles');
        enrichBtn.onclick = (e: MouseEvent) => {
            e.stopPropagation();
            this.view.handleEnrichFromContext(msgId);
        };

        // ПКМ — контекстное меню пресетов
        enrichBtn.addEventListener('contextmenu', (e: MouseEvent) => {
            e.preventDefault();
            e.stopPropagation();
            this.view.showEnrichPresetMenu(msgId, e);
        });

        // Mobile: long-press → context menu
        let touchTimer: ReturnType<typeof setTimeout> | null = null;
        enrichBtn.addEventListener('touchstart', (e: TouchEvent) => {
            touchTimer = setTimeout(() => {
                if (touchTimer) {
                    touchTimer = null;
                    const touch = e.touches[0] || e.changedTouches[0];
                    const fakeEvent = {
                        preventDefault: () => {},
                        stopPropagation: () => {},
                        clientX: touch.clientX,
                        clientY: touch.clientY,
                    } as any as MouseEvent;
                    this.view.showEnrichPresetMenu(msgId, fakeEvent);
                }
            }, 500);
        });
        enrichBtn.addEventListener('touchend', () => {
            if (touchTimer) { clearTimeout(touchTimer); touchTimer = null; }
        });
        enrichBtn.addEventListener('touchmove', () => {
            if (touchTimer) { clearTimeout(touchTimer); touchTimer = null; }
        });

        // Pin — original 'pin'/'pin-off' icons, .ai-lib-pill-btn class (key fix).
        // [RESTORED] Original pin/pin-off icons + original --nai-tonal-pin color.
        // [Q12 FIX] New topic button with context info in tooltip.
        // [STICKY-MODE] Added .ai-new-topic-btn class + ПКМ toggle (без меню).
        // Tooltip полностью управляется из ChatView.updateStickinessTooltip() —
        // здесь НЕ задаём title/aria-label при создании, чтобы избежать
        // дублирования tooltip'ов (нативный HTML title + что-то ещё).
        // ChatView.updateStickinessTooltip() вызывается после рендера footer
        // (см. rerenderLastLibraryFooter → updateStickinessTooltip).
        const pinBtn = sourceGroup.createEl('button', {
            cls: 'ai-lib-pill-btn is-pin ai-new-topic-btn',
        });
        // [E1 FIX] Заменена иконка refresh-cw → square-pen (символизирует «новый лист»/«новая тема»).
        setIcon(pinBtn, 'square-pen');
        pinBtn.onclick = (e: MouseEvent) => {
            e.stopPropagation();
            this.view.forceNewTopic();
        };
        // [STICKY-MODE] ПКМ — прямое переключение режима липкости (без меню).
        pinBtn.addEventListener('contextmenu', (e: MouseEvent) => {
            e.preventDefault();
            e.stopPropagation();
            this.view.toggleStickiness();
        });
        // [STICKY-MODE] После создания кнопки — обновить tooltip через ChatView,
        // чтобы он содержал актуальный режим липкости.
        // setTimeout(0) — т.к. кнопка только что создана и нужно дать DOM
        // отрендериться перед поиском через querySelector.
        setTimeout(() => {
            (this.view as any).updateStickinessTooltip?.();
            (this.view as any).updateStickinessBadge?.();
        }, 0);

        // ── [Stage 6A] Force Deep Search ──────────────────────────────────
        // [FORCE-DEEP-SEARCH] Принудительный body search — пропускает Phase 1
        // (library search по outline-заметкам) и сразу уходит в tryBodyFallback
        // (TranslationIndex.findRareTerms — поиск по полному тексту переводов
        // PDF). Используется когда обычный library search дал нерелевантные
        // результаты (или ничего) и пользователь явно просит глубокий поиск.
        //
        // [FIX 3] Force Deep Search — lucide иконка (как другие кнопки).
        // [v1.2 / Phase 13.1 / D14] Removed label text — icon only.
        // Pill was too wide with text. Tooltip provides description.
        this.makeLabeledButton(sourceGroup, 'search', '',
            searchCopy.deepAction,
            () => this.view.handleForceDeepSearch(msgId));

        // ── Gallery Backdoor ──────────────────────────────────────────────
        // [GALLERY-BACKDOOR] Opens gallery plugin with keywords from library
        // cursor (heading + bookName + outlineTags + shelf.matchedTerms).
        // LLM auto-expand translates medical terms (ru↔en + synonyms).
        // Opens in a new tab (like QuizView) — doesn't compete with library
        // pane for sidebar space.
        //
        // Button is only shown if:
        //   1. Gallery plugin is installed (has openGalleryWithKeywords API)
        //   2. Library cursor is active (we need keywords)
        const galleryPlugin = this.getGalleryPlugin();
        if (galleryPlugin && this.view.libraryCursor) {
            // [H8 FIX] Gallery button with keywords preview tooltip.
            const cursor = this.view.libraryCursor;
            const mainTerms = cursor.mainConcept?.flatMap(c => c.terms).filter(t => t.length >= 3) ?? [];
            const addTerms = cursor.additionalConcepts?.flatMap(c => c.terms).filter(t => t.length >= 3) ?? [];
            const allKeywords = [...mainTerms, ...addTerms].slice(0, 5);
            const keywordsPreview = allKeywords.length > 0 ? allKeywords.join(', ') : '(нет ключевых слов)';
            const moreCount = (mainTerms.length + addTerms.length) - 5;
            const moreText = moreCount > 0 ? ` +${moreCount}` : '';

            const galleryBtn = sourceGroup.createEl('button', {
                cls: 'ai-lib-pill-btn is-gallery',
                attr: {
                    'title': `🖼 Открыть галерею по словам: ${keywordsPreview}${moreText}\nЛКМ — открыть, ПКМ — изменить keywords.`,
                },
            });
            setIcon(galleryBtn, 'image');
            galleryBtn.onclick = (e: MouseEvent) => {
                e.stopPropagation();
                this.openGalleryBackdoor();
            };
            // [H8 FIX] ПКМ — modal for editing keywords
            galleryBtn.addEventListener('contextmenu', (e: MouseEvent) => {
                e.preventDefault();
                e.stopPropagation();
                this.showGalleryKeywordsModal(allKeywords, cursor);
            });
        }

        // ── [PHASE-2-CHAPTER-MAP] Compact pills ───────────────────────────
        // Small clickable pills below actionbar, each loads a specific page.
        // Collapsible: shows first N, rest under "▼" button.
        //
        // [Stage 5C] Если cursor существует — всегда вызываем renderChapterMap.
        // Внутри метода: если chapterMap ещё не построен (buildChapterMapInBackground
        // асинхронно работает в фоне после первого library search) — показываем
        // spinner «Загружаю карту главы...» вместо pills. Раньше: spinner не
        // показывался, pills просто отсутствовали — пользователь не понимал,
        // грузится ли что-то ещё.
        if (footer.cursor) {
            this.renderChapterMap(footerEl, footer.cursor, msgId);
        }
    }

    /**
     * [PHASE-2-CHAPTER-MAP] Render compact topic pills.
     * Each pill = one term on one page. Click → loadSinglePage.
     * Collapsible: first MAX_VISIBLE shown, rest toggled by ▼/▲ button.
     *
     * [Stage 5C] Если cursor.chapterMap отсутствует или пуст — показываем
     * spinner «Загружаю карту главы...» вместо pills. chapterMap строится
     * асинхронно в buildChapterMapInBackground (после первого library search),
     * к моменту первого рендера footer'а он может быть ещё не готов.
     */
    private renderChapterMap(
        footerEl: HTMLElement,
        cursor: LibraryCursor,
        msgId: string,
    ): void {
        const container = footerEl.createDiv({ cls: 'ai-lib-chapter-map' });

        // [FIX spinner] Различать "loading" (undefined) от "empty" ([]).
        // undefined → chapterMap ещё не построена → spinner.
        // [] → chapterMap построена, но 0 keywords → ничего не показываем.
        // length > 0 → pills.
        if (cursor.chapterMap === undefined || cursor.chapterMap === null) {
            // Still loading
            const spinner = container.createDiv({ cls: 'ai-lib-chapter-map-loading' });
            spinner.createSpan({ text: 'Загружаю карту главы...' });
            return;
        }

        const chapterMap = cursor.chapterMap;
        if (chapterMap.length === 0) {
            // Loading complete, no topics found — don't show anything.
            return;
        }

        // Build deduplicated pills: { label, page }.
        const seen = new Set<string>();
        const pills: Array<{ label: string; page: number }> = [];
        for (const entry of chapterMap) {
            for (const topic of (entry.topics || [])) {
                const key = topic.toLowerCase();
                if (!seen.has(key)) { seen.add(key); pills.push({ label: topic, page: entry.page }); }
            }
            for (const kw of (entry.keywords || [])) {
                if (!seen.has(kw)) { seen.add(kw); pills.push({ label: kw, page: entry.page }); }
            }
        }
        if (pills.length === 0) return;

        const currentPage = cursor.currentPage;
        const MAX_VISIBLE = 6;
        const visible = pills.slice(0, MAX_VISIBLE);
        const hidden = pills.slice(MAX_VISIBLE);
        const pillsRow = container.createDiv({ cls: 'ai-lib-chapter-map-pills' });
        pillsRow.createSpan({ cls: 'ai-lib-chapter-map-label', text: 'ещё в главе:' });

        const renderPill = (p: { label: string; page: number }) => {
            const pill = pillsRow.createEl('button', {
                cls: 'ai-lib-chapter-map-pill' + (p.page === currentPage ? ' is-current' : ''),
            });
            pill.createSpan({ text: p.label });
            pill.createSpan({ cls: 'pg', text: String(p.page) });
            // [Stage 4.5 / Q18+P3-2.8] Chapter map pill tooltip — guidance про subject
            // recognition и «страница перед началом главы». Если отрывок нерелевантен,
            // подсказываем попробовать другой раздел главы.
            pill.title = `Стр. ${p.page}: ${p.label}. Навигация по разделам главы. Если отрывок нерелевантен, попробуйте другой раздел.`;
            pill.onclick = (e: MouseEvent) => {
                e.stopPropagation();
                this.view.handleTopicClick(p.label, p.page, msgId);
            };
        };

        visible.forEach(renderPill);

        // Toggle button — same style as pills, placed inline at end of list.
        // [BUG-2 FIX] Раньше collapse-branch делал pillsRow.empty() + пересоздавал
        // toggleBtn, что ломало замыкание: новый newToggle.onclick ссылался на
        // отсоединённый старый toggleBtn → insertBefore бросал DOMException →
        // pills накапливались вместо переключения.
        // Фикс: (1) expanded хранится в data-expanded атрибуте на toggleBtn
        //       (переживает re-renders), (2) hidden pills помечены
        //       data-hidden-pill="true", (3) collapse удаляет только их,
        //       не трогая toggleBtn.
        if (hidden.length > 0) {
            const toggleBtn = pillsRow.createEl('button', { cls: 'ai-lib-chapter-map-pill ai-lib-chapter-map-toggle' });
            toggleBtn.createSpan({ text: `+${hidden.length}` });
            toggleBtn.title = `Показать ещё ${hidden.length}`;
            toggleBtn.setAttribute('data-expanded', 'false');
            toggleBtn.onclick = (e: MouseEvent) => {
                e.stopPropagation();
                const expanded = toggleBtn.getAttribute('data-expanded') === 'true';
                if (!expanded) {
                    // Expand: insert hidden pills BEFORE the toggle button
                    for (const p of hidden) {
                        const pill = pillsRow.createEl('button', {
                            cls: 'ai-lib-chapter-map-pill' + (p.page === currentPage ? ' is-current' : ''),
                            attr: { 'data-hidden-pill': 'true' },
                        });
                        pill.createSpan({ text: p.label });
                        pill.createSpan({ cls: 'pg', text: String(p.page) });
                        // [Stage 4.5 / Q18+P3-2.8] Same guidance в expanded pills.
                        pill.title = `Стр. ${p.page}: ${p.label}. Навигация по разделам главы. Если отрывок нерелевантен, попробуйте другой раздел.`;
                        pill.onclick = (ev: MouseEvent) => {
                            ev.stopPropagation();
                            this.view.handleTopicClick(p.label, p.page, msgId);
                        };
                        pillsRow.insertBefore(pill, toggleBtn);
                    }
                    toggleBtn.querySelector('span')!.textContent = '−';
                    toggleBtn.title = 'Свернуть';
                    toggleBtn.setAttribute('data-expanded', 'true');
                } else {
                    // Collapse: remove only hidden pills, keep toggleBtn alive
                    const hiddenPills = pillsRow.querySelectorAll('[data-hidden-pill="true"]');
                    hiddenPills.forEach(el => el.remove());
                    toggleBtn.querySelector('span')!.textContent = `+${hidden.length}`;
                    toggleBtn.title = `Показать ещё ${hidden.length}`;
                    toggleBtn.setAttribute('data-expanded', 'false');
                }
            };
        }
    }

    /**
     * [BUG-1 FIX] Incrementally refresh ONLY the chapter-map section of a
     * message's footer. Does NOT destroy the footer element itself — this
     * preserves any open shelf dropdown (which is a sibling of chapter-map
     * inside footerEl).
     *
     * [SPRINT-4.3] Called from ChatView.subscribeChapterMapReady event handler
     * (replaced the old checkChapterMap retry-loop + scheduleChapterMapReCheck).
     * Previously these called rerenderMessageRow which destroyed the entire
     * msgDiv, taking the shelf dropdown with it (~10s disappearance while retry
     * loop ran). Now event-driven: footer updates instantly when chapterMap is ready.
     *
     * Pre-conditions:
     *   - footerEl must be an existing .ai-lib-footer in DOM
     *   - footer must contain the updated cursor with chapterMap
     */
    refreshChapterMapInFooter(footerEl: HTMLElement, footer: LibraryFooter, msgId: string): void {
        // Remove old chapter-map section (if any) — spinner or pills.
        const oldChapterMap = footerEl.querySelector('.ai-lib-chapter-map');
        if (oldChapterMap) oldChapterMap.remove();
        // Re-render chapter-map if cursor exists (may show spinner, pills, or nothing).
        if (footer.cursor) {
            this.renderChapterMap(footerEl, footer.cursor, msgId);
        }
    }

    /**
     * [v3.3.3.3] Helper: creates a labeled pill button with lucide icon + text label.
     * Used inside .ai-lib-group containers (navigation, etc.).
     */
    private makeLabeledButton(
        parent: HTMLElement,
        icon: string,
        label: string,
        tooltip: string,
        onClick: (e: MouseEvent) => void,
    ): HTMLElement {
        const btn = parent.createEl('button', {
            cls: 'ai-lib-pill-btn',
            attr: {
                // [FIX P3-7 / OVERHAUL] Дубль тултипов снят: и title, и
                // data-tooltip давали ДВЕ всплывающие подсказки (нативную +
                // стилевую) — «Single tooltip — removed data-tooltip»
                // (UIController:303/1672) не выполнялся. Нативный title —
                // единый канал (доступность + касания в Obsidian).
                'title': tooltip,
            },
        });
        setIcon(btn, icon);
        // [v1.2 / Phase 13.1] Only create label span if label is non-empty.
        // Allows icon-only buttons (e.g. deep search pill).
        if (label) {
            btn.createSpan({ cls: 'pill-label', text: label });
        }
        btn.onclick = (e: MouseEvent) => onClick(e);
        return btn;
    }

    /**
     * [PR-24 / Q11] Show context menu for "Вся глава" button (right-click).
     *
     * [v1.2 / Phase 14.1 / D15] Unified with shelf entry context menu.
     * Both now call showChapterContextMenu() — same command set.
     * The "Вся глава" variant passes the current cursor's chapter as the entry.
     */
    private showWholeChapterContextMenu(e: MouseEvent, msgId: string): void {
        // [FIX P2-18 / OVERHAUL] Сессия сообщения ПРИОРИТЕТНЕЕ глобальной: П KM
        // «Вся глава» вызывается у конкретного сообщения, а читал
        // lastLibraryFooter — ГЛОБАЛЬНЫЙ футер (последняя сессия ЧУЖОГО
        // сообщения): два library-ответа в чате — меню msg1 отражало главу
        // msg2, «Открыть с доп. вопросом» открывал запись полки msg2 в
        // контексте msg1. Теперь: курсор сообщения (msg.libraryContext),
        // глобал — только фолбэк без своей сессии.
        const msg = this.view.messages.find(m => m.id === msgId);
        const msgCursor = msg?.libraryContext?.cursor ?? null;
        const footer = msgCursor ? null : this.view.lastLibraryFooter;
        const cursor = msgCursor ?? footer?.cursor ?? null;
        const currentIndex = msgCursor
            ? (msgCursor.currentIndex ?? 0)
            : (footer?.shelfCurrentIndex ?? 0);
        const entry = cursor?.shelf?.[currentIndex] || null;

        this.showChapterContextMenu(e, msgId, currentIndex, entry, null, null);
    }

    /**
     * [v1.2 / Phase 14.1 / D15] Unified chapter context menu.
     *
     * Called from BOTH:
     *   - "Вся глава" ПКМ (showWholeChapterContextMenu) — entry from cursor
     *   - Shelf entry ПКМ (showShelfEntryContextMenu) — entry from shelf
     *
     * Command set:
     *   1. [D16] Parental section header (disabled, informational)
     *   2. Open chapter (summary or switch to shelf entry)
     *   3. Open with question (focus input, no modal — D18)
     *   4. [Chapter Action Prompts] — from settings.chapterActionPrompts
     *   5. Toggle selection for comparison (shelf entry only, not whole chapter)
     *   6. Fresh search (reset context)
     *
     * [D17] Icons are smaller via CSS (see .menu-item-icon svg rule in styles.css).
     */
    private showChapterContextMenu(
        e: MouseEvent,
        msgId: string,
        index: number,
        entry: any,
        footerEl: HTMLElement | null,
        dropdown: HTMLElement | null,
    ): void {
        const menu = new Menu();

        // [v1.2.1] Parental section header REMOVED — user requested removal.
        // Item 1: Open chapter
        // For shelf entry: switch to that shelf entry
        // For whole chapter: load whole chapter summary
        if (dropdown) {
            // Shelf entry context — switch to this entry
            menu.addItem(item => item
                .setTitle('Открыть главу')
                .setIcon('book-open')
                .onClick(() => {
                    this.closeShelfDropdown(dropdown);
                    this.switchShelfEntry(msgId, entry);
                })
            );
        } else {
            // Whole chapter context — load summary
            menu.addItem(item => item
                .setTitle('Вся глава (краткое содержание)')
                .setIcon('book-open')
                .onClick(() => {
                    void this.view.handleLibraryWholeChapter(msgId);
                })
            );
        }

        // Item 2: Open with question
        // [D18] Focus input instead of modal — user types question themselves
        if (dropdown) {
            // Shelf entry — switch + focus input
            menu.addItem(item => item
                .setTitle('Открыть с доп. вопросом')
                .setIcon('message-circle')
                .onClick(() => {
                    this.closeShelfDropdown(dropdown);
                    // [D18] Instead of modal, switch to chapter then focus input
                    const target = prepareShelfNavigation(this.view, msgId, entry);
                    if (target >= 0) this.view.handleLibrarySwitchWithQuery?.(msgId, target);
                })
            );
        } else {
            // Whole chapter — load chapter context then focus input
            menu.addItem(item => item
                .setTitle('Вся глава с доп. вопросом')
                .setIcon('message-circle')
                .onClick(() => {
                    // [D18] Focus input instead of modal
                    this.view.handleLibraryWholeChapterWithQueryFocusInput?.(msgId);
                })
            );
        }

        // [HOTFIX-14 / OPEN-DIRECT → ВОЛНА 22 / ARTICLE-OPEN] Открыть источник
        // ПРЯМО на позиции записи, минуя запрос к LLM (без gather/сообщения).
        // Работает только для shelf entry (у «Вся глава» PDF открыт уже
        // текущим курсором). Ссылка — из wikilink заголовка записи
        // ([[pdf-….pdf#page=N&offset=…]]) либо pdfLinktext + page.
        // [ВОЛНА 22] Для kind='article' пункт становится «Открыть статью»:
        // статья = сам .md-файл → та же механика openShelfEntryDirect, но с
        // article-веткой (PDF-каналы → фолбэк на заметку статьи, см. ниже).
        if (dropdown && entry) {
            const isArticleEntry = entry.kind === 'article';
            menu.addItem(item => item
                .setTitle(isArticleEntry ? 'Открыть статью (без ИИ)' : 'Открыть книгу на главе (без ИИ)')
                .setIcon(isArticleEntry ? 'file-text' : 'external-link')
                .onClick(() => {
                    this.closeShelfDropdown(dropdown);
                    void this.openShelfEntryDirect(entry);
                })
            );
        }

        // [RSVP] Спроецировать главу в RSVP Reading Flow (скорочтение).
        // Пункт гейтится на доступность ридера В МОМЕНТ открытия меню —
        // контекстные меню строятся заново на каждый ПКМ, поэтому проверка
        // всегда свежая (enable/disable ридера mid-session подхватывается).
        // Работает для обеих веток: shelf entry (index) и «Вся глава» (undefined).
        if (rsvpReady(this.view.app)) {
            menu.addItem(item => item
                .setTitle('▶ Читать в RSVP')
                .setIcon('zap')
                .onClick(() => {
                    const target = dropdown ? prepareShelfNavigation(this.view, msgId, entry) : undefined;
                    if (target === -1) return;
                    if (dropdown) this.closeShelfDropdown(dropdown);
                    void this.view.handleLibraryRsvpChapter?.(msgId, target);
                })
            );
        }

        // [v1.3.1] Chapter action prompts now live in customPrompts with
        // runnableBy: ['librarian']. Read from there instead of chapterActionPrompts.
        const allPrompts = (this.view as any).plugin?.settings?.customPrompts || [];
        const actionPrompts = allPrompts.filter((p: any) =>
            Array.isArray(p.runnableBy) && p.runnableBy.includes('librarian')
        );
        if (actionPrompts.length > 0) {
            menu.addSeparator();
            for (const prompt of actionPrompts) {
                menu.addItem(item => item
                    .setTitle(prompt.name)
                    .setIcon(prompt.icon || 'file-text')
                    .onClick(() => {
                        if (dropdown) this.closeShelfDropdown(dropdown);
                        if (dropdown) {
                            // Shelf entry context
                            const target = prepareShelfNavigation(this.view, msgId, entry);
                            if (target >= 0) this.view.handleLibrarySwitchWithPrompt?.(msgId, target, prompt);
                        } else {
                            // Whole chapter context — use whole chapter version
                            this.view.handleLibraryWholeChapterWithPrompt?.(msgId, prompt);
                        }
                    })
                );
            }
        }

        menu.addSeparator();

        // Toggle selection for comparison (shelf entry only — not for whole chapter)
        if (dropdown && entry) {
            const isSelected = !!entry.selected;
            menu.addItem(item => item
                .setTitle(isSelected ? '✕ Убрать из сравнения' : '⊕ Выбрать для сравнения')
                .setIcon(isSelected ? 'square' : 'check-square')
                .onClick(() => {
                    // [HOTFIX-14 / SEL-KEEP-DROPDOWN] Dropdown НЕ закрывается и
                    // НЕ пересоздаётся: toggleShelfSelection обновляет его
                    // инкрементально (renderList + панель действий + бейдж полки)
                    // — можно выделять главы ПОДРЯД, не переоткрывая полку.
                    // Раньше: dropdown.remove() + toggleBooksDropdown(footerEl,…)
                    // после rerenderLastLibraryFooter — footerEl был уже
                    // откреплён, новый dropdown рождался в отсоединённом дереве.
                    const target = prepareShelfNavigation(this.view, msgId, entry);
                    if (target >= 0) this.view.toggleShelfSelection(msgId, target);
                })
            );
        }

        // Fresh search (reset context)
        menu.addItem(item => item
            .setTitle('Свежий поиск')
            .setIcon('search')
            .onClick(() => {
                if (dropdown) this.closeShelfDropdown(dropdown);
                this.view.handleLibraryFreshSearch();
            })
        );

        menu.showAtMouseEvent(e);
    }

    // [PHASE 1-В] showWholeChapterQueryModal REMOVED — dead code (0 callers;
    // verified by grep across the whole project). Superseded by the D18
    // "focus input" flow: handleLibraryWholeChapterWithQueryFocusInput
    // (registered at the actionbar builder, see handleLibraryWholeChapter*).

    // [SPRINT-3] makeIconButton and makeInlineIconButton removed — 0 callers.
    // Were helper methods for icon-only buttons, but never used (all callers
    // use makeLabeledButton instead). Removed to reduce dead code.

    // =========================================================================
    //  [GALLERY-BACKDOOR] Gallery plugin integration
    // =========================================================================

    /**
     * Find gallery plugin via cross-plugin duck-typing.
     * Gallery plugin exposes openGalleryWithKeywords() method.
     * Returns null if gallery plugin is not installed or outdated.
     */
    private getGalleryPlugin(): any | null {
        try {
            const plugins = (this.view.app as any).plugins?.plugins;
            if (!plugins) return null;
            for (const id of Object.keys(plugins)) {
                const p = plugins[id];
                if (p && typeof p.openGalleryWithKeywords === 'function') {
                    return p;
                }
            }
        } catch (e) {
            console.warn('[gallery-backdoor] failed to find gallery plugin', e);
        }
        return null;
    }

    /**
     * Open gallery with keywords from library cursor.
     * Keywords: heading + bookName + outlineTags + matchedTerms from shelf.
     * Auto-expand: through medical translator LLM (utilityModel).
     * Opens in a new tab (like QuizView) — doesn't compete with library pane.
     */
    private async openGalleryBackdoor(): Promise<void> {
        const gallery = this.getGalleryPlugin();
        if (!gallery) {
            new Notice('Gallery plugin not installed or outdated (needs openGalleryWithKeywords API)');
            return;
        }

        const cursor = this.view.libraryCursor;
        if (!cursor) {
            new Notice('No library context active');
            return;
        }

        // Collect keywords from cursor.
        const keywords: string[] = [];
        if (cursor.heading) keywords.push(cursor.heading);
        if (cursor.bookName) keywords.push(cursor.bookName);
        if (cursor.outlineTags) keywords.push(...cursor.outlineTags);
        // matchedTerms from shelf (top 3 entries).
        const shelf = cursor.shelf || [];
        for (const entry of shelf.slice(0, 3)) {
            if (entry.matchedTerms) keywords.push(...entry.matchedTerms);
        }

        // Deduplicate.
        const uniqueKeywords = [...new Set(
            keywords.map(k => k.toLowerCase().trim()).filter(Boolean)
        )];
        if (uniqueKeywords.length === 0) {
            new Notice('No keywords available from library context');
            return;
        }

        const sourceLabel = `Library: ${cursor.heading} (${cursor.bookName})`;

        // LLM expander callback — uses medical translator via agentManager.
        const llmExpander = async (term: string): Promise<string[]> => {
            return await this.expandMedicalTerm(term);
        };

        new Notice(`🔍 Opening gallery for: ${uniqueKeywords.slice(0, 3).join(', ')}...`, 3000);

        try {
            await gallery.openGalleryWithKeywords({
                keywords: uniqueKeywords,
                autoExpand: true,
                llmExpander,
                sourceLabel,
                openInTab: true,
            });
        } catch (e: any) {
            new Notice(`Gallery error: ${e.message}`);
            console.error('[gallery-backdoor] failed', e);
        }
    }

    /**
     * [H8 FIX] Show modal for editing gallery keywords before opening gallery.
     */
    private showGalleryKeywordsModal(currentKeywords: string[], cursor: any): void {
        const modal = new Modal(this.view.app);
        modal.titleEl.setText('Gallery keywords');

        const desc = modal.contentEl.createEl('p', {
            text: 'Текущие keywords из контекста библиотеки. Измените и нажмите «Открыть».',
            cls: 'setting-item-description',
        });

        // Current keywords as editable chips
        const chipsContainer = modal.contentEl.createDiv({ cls: 'ai-gallery-chips' });
        const keywords: string[] = [...currentKeywords];

        const renderChips = () => {
            chipsContainer.empty();
            for (let i = 0; i < keywords.length; i++) {
                const chip = chipsContainer.createSpan({ cls: 'ai-gallery-chip' });
                chip.createSpan({ text: keywords[i] });
                const removeBtn = chip.createEl('span', { cls: 'ai-gallery-chip-remove', text: '✕' });
                removeBtn.onclick = () => {
                    keywords.splice(i, 1);
                    renderChips();
                };
            }
        };
        renderChips();

        // Input for new keywords
        const inputRow = modal.contentEl.createDiv({ cls: 'ai-gallery-input-row' });
        const input = inputRow.createEl('input', {
            type: 'text',
            attr: { placeholder: 'Добавить keyword...' },
        });
        input.style.cssText = 'flex:1; margin-right:8px;';
        const addBtn = inputRow.createEl('button', { text: '+', cls: 'mod-cta' });
        addBtn.onclick = () => {
            const val = input.value.trim();
            if (val && !keywords.includes(val)) {
                keywords.push(val);
                input.value = '';
                renderChips();
            }
        };
        input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') addBtn.click();
        });

        // Buttons
        const btnRow = modal.contentEl.createDiv({ cls: 'ai-gallery-btn-row' });
        btnRow.style.cssText = 'display:flex; justify-content:flex-end; gap:8px; margin-top:16px;';
        const cancelBtn = btnRow.createEl('button', { text: 'Отмена' });
        cancelBtn.onclick = () => modal.close();
        const openBtn = btnRow.createEl('button', { text: 'Открыть', cls: 'mod-cta' });
        openBtn.onclick = async () => {
            modal.close();
            if (keywords.length === 0) {
                new Notice('Нет keywords для поиска');
                return;
            }
            const gallery = this.getGalleryPlugin();
            if (!gallery) return;
            new Notice(`🔍 Opening gallery for: ${keywords.slice(0, 3).join(', ')}...`, 3000);
            try {
                const llmExpander = async (term: string): Promise<string[]> => {
                    return await this.expandMedicalTerm(term);
                };
                await gallery.openGalleryWithKeywords({
                    keywords,
                    autoExpand: true,
                    llmExpander,
                    sourceLabel: `Library: ${cursor.heading} (${cursor.bookName})`,
                    openInTab: true,
                });
            } catch (e: any) {
                new Notice(`Gallery error: ${e.message}`);
            }
        };
        modal.open();
        input.focus();
    }

    /**
     * Expand a medical term through LLM — returns aliases (ru + en + abbreviations).
     * Cached in medicalTermCache to avoid repeated LLM calls for the same term.
     * Falls back to [term] on any error.
     *
     * [SPRINT-3] LRU-bounded to 100 entries — was unbounded, risked memory
     * growth on long sessions with many unique medical terms.
     */
    private medicalTermCache = new Map<string, string[]>();
    private static readonly MEDICAL_TERM_CACHE_MAX = 100;

    private async expandMedicalTerm(term: string): Promise<string[]> {
        const key = term.toLowerCase().trim();
        const cached = this.medicalTermCache.get(key);
        if (cached) {
            // [SPRINT-3] LRU touch: delete + re-insert to move to end (most-recent).
            this.medicalTermCache.delete(key);
            this.medicalTermCache.set(key, cached);
            return cached;
        }

        const plugin = this.view.plugin;
        const am = plugin?.agentManager;
        if (!am?.processUserRequest) return [term];

        const prompt = `Ты — медицинский переводчик. Для термина "${term}" верни массив синонимов и переводов в формате JSON: {"aliases": ["term1", "term2", ...]}. Включи: оригинал, английский перевод (если термин русский), русский перевод (если английский), общепринятые аббревиатуры, синонимы в ветеринарной патологии. Верни ТОЛЬКО JSON, без markdown.`;

        try {
            const modelId = plugin.settings?.utilityModel || plugin.settings?.apiProvider || '';
            const response = await am.processUserRequest(
                'standard',
                [{ role: 'user', content: prompt }],
                null,
                modelId,
                () => {},
            );
            // Parse JSON from response.
            const match = response.match(/\{[\s\S]*\}/);
            if (!match) return [term];
            const parsed = JSON.parse(match[0]);
            const aliases = Array.isArray(parsed.aliases)
                ? parsed.aliases.map(String).filter(Boolean)
                : [term];
            if (aliases.length > 0) {
                // [SPRINT-3] LRU eviction: if at capacity, evict oldest entry.
                if (this.medicalTermCache.size >= LibraryUIController.MEDICAL_TERM_CACHE_MAX) {
                    const oldestKey = this.medicalTermCache.keys().next().value;
                    if (oldestKey !== undefined) this.medicalTermCache.delete(oldestKey);
                }
                this.medicalTermCache.set(key, aliases);
            }
            return aliases;
        } catch (e) {
            console.warn('[gallery-backdoor] LLM expand failed for', term, e);
            return [term];
        }
    }

    /**
     * [P3.0 INLINE] Stale notice — inline warning, does NOT replace footer.
     */
    private renderStaleInline(footerEl: HTMLElement, navStatus: string, msgId: string): void {
        // [Stage 4.5 / Q6] navStatus messages — inline tooltip (НЕ Notice popup):
        // подсказываем, что отрывок может быть нерелевантным, и предлагаем
        // actionable recovery. Раньше — голые технические формулировки без guidance.
        // Сообщения отображаются как видимый text в .ai-lib-stale-text (inline warning
        // в footer, НЕ Notice popup) — это и есть «tooltip на footer» per Q6 решению.
        const messages: Record<string, string> = {
            'cursor-version-mismatch': 'Отрывок может быть нерелевантным — устаревший cursor. Переформулируйте запрос.',
            'cursor-pdf-unavailable': 'Отрывок может быть нерелевантным — плагин перевода PDF не загружен. Активируйте плагин перевода или выберите другую главу на полке (📚).',
            'cursor-pdf-missing': 'Отрывок может быть нерелевантным — PDF не найден. Попробуйте «вся глава».',
            'cursor-translation-page-empty': 'Файл перевода найден, но текст выбранной страницы не удалось извлечь. Попробуйте другую страницу или главу.',
            'cursor-translation-missing': 'Отрывок может быть нерелевантным — перевод не найден. Попробуйте другую главу.',
        };
        const text = messages[navStatus] ?? '⚠️ Ошибка навигации по курсору';

        const staleLine = footerEl.createDiv({ cls: 'ai-lib-stale' });
        staleLine.createSpan({ cls: 'ai-lib-stale-icon', text: '⚠️' });
        staleLine.createSpan({ cls: 'ai-lib-stale-text', text });

        const reopenBtn = staleLine.createEl('button', {
            cls: 'ai-lib-stale-btn',
            text: 'Переоткрыть',
            attr: { title: 'Переоткрыть источник' },
        });
        reopenBtn.onclick = () => { void this.view.handleLibraryReopen(msgId); };
    }

    // ════════ toggleBooksDropdown ════════
    private activeShelfDropdown: {
        footerEl: HTMLElement;
        dropdownEl: HTMLElement;
        renderList: () => void;
        queueRefresh: (footer: LibraryFooter, shelfChanged: boolean) => void;
        isInteracting: () => boolean;
        close: () => void;
    } | null = null;

    public closeShelfDropdown(dropdown?: Element): void {
        const active = this.activeShelfDropdown;
        if (active && (!dropdown || active.dropdownEl === dropdown)) {
            active.close();
        } else {
            dropdown?.remove();
        }
    }

    public isShelfInteracting(): boolean {
        const active = this.activeShelfDropdown;
        return !!active?.dropdownEl.isConnected && active.isInteracting();
    }

    private shelfCoverageLabel(footer: LibraryFooter): string {
        const coverage = footer.cursor?.searchCoverage;
        if (!coverage) return 'Полка';
        if (coverage.status === 'running') return coverage.filesTotal
            ? `Полка · ${coverage.filesFinished}/${coverage.filesTotal}`
            : 'Полка · поиск идёт';
        if (coverage.status === 'partial') return 'Полка · неполный обход';
        if (coverage.status === 'cancelled') return 'Полка · обход остановлен';
        return 'Полка';
    }

    private updateShelfCoverageStatus(element: HTMLElement, coverage: LibraryCursor['searchCoverage']): void {
        element.hidden = !coverage;
        if (!coverage) return;
        const { status, filesFinished, filesTotal, bodyUnavailable } = coverage;
        const phase = status === 'complete' ? 'Обход завершён'
            : status === 'partial' ? 'Обход завершён частично'
            : status === 'cancelled' ? 'Обход остановлен' : 'Идёт обход переводов';
        const files = filesTotal ? ` · обработано ${filesFinished}/${filesTotal}`
            : status === 'running' ? ' · подготовка списка' : ' · нет файлов переводов';
        const unavailable = bodyUnavailable ? ` · не удалось проверить ${bodyUnavailable}` : '';
        const text = phase + files + unavailable;
        if (element.textContent !== text) element.textContent = text;
    }

    /** Queue a repaint of the open shelf and update the footer badge immediately. */
    refreshShelfInFooter(footerEl: HTMLElement, footer: LibraryFooter, msgId: string, addedCount: number, shelfChanged = true): void {
        try {
            const active = this.activeShelfDropdown;
            if (active && !active.dropdownEl.isConnected) active.close();
            if (active?.footerEl === footerEl && active.dropdownEl.isConnected) {
                active.queueRefresh(footer, shelfChanged);
            }
            // (2) Бейдж «+N» на кнопке полки (единственный .is-standalone в футере).
            const shelfBtn = footerEl.querySelector('.ai-lib-pill-btn.is-standalone');
            // [FIX P3-26 / OVERHAUL] Кумулятивный счётчик подгрузки: считается
            // ДО бейджа и tooltip'а — раунд 2 прежде затирал «+3» раунда 1
            // на «+2» (и в бейдже, и в tooltip'е).
            const prevBadge = shelfBtn instanceof HTMLElement
                ? parseInt((shelfBtn.querySelector(':scope > .ai-lib-count.is-expansion')?.getText() ?? '').replace(/^\+/, ''), 10)
                : NaN;
            const totalAdded = (Number.isFinite(prevBadge) && prevBadge > 0 ? prevBadge : 0) + addedCount;
            if (shelfBtn instanceof HTMLElement && addedCount > 0) {
                let badge = shelfBtn.querySelector(':scope > .ai-lib-count.is-expansion') as HTMLSpanElement | null;
                if (!badge) {
                    badge = shelfBtn.createSpan({ cls: 'ai-lib-count is-expansion' });
                }
                badge.setText(`+${totalAdded}`);
            }
            // (3) Обновить tooltip кнопки (размер полки изменился).
            if (shelfBtn instanceof HTMLElement && footer.shelf) {
                const label = shelfBtn.querySelector('.pill-label');
                if (label) {
                    const text = this.shelfCoverageLabel(footer);
                    if (label.textContent !== text) label.textContent = text;
                }
                // [ITER-2] Честный статус автоцепочки волн в tooltip: пока
                // волны идут — «полка ещё растёт»; цепочка кончилась без
                // порога — «больше автоматически не добавится» (порт идеи
                // searchIncomplete из search-fixes в форме без новых полей
                // бандла: подписчик читает retriever.expansionWaveStatus).
                const waveStatus = (this.view.plugin?.libraryRetriever as { expansionWaveStatus?: 'running' | 'settled' } | undefined)
                    ?.expansionWaveStatus;
                const coverage = footer.cursor?.searchCoverage;
                const coverageNote = coverage
                    ? `Обход переводов: ${coverage.filesFinished}/${coverage.filesTotal}`
                        + (coverage.status === 'running' ? ' (идёт)' : coverage.status === 'partial' ? ' (неполный)' : coverage.status === 'cancelled' ? ' (отменён)' : '')
                        + (coverage.bodyUnavailable ? `, недоступно: ${coverage.bodyUnavailable}` : '')
                        + '\n'
                    : '';
                const waveNote = coverage ? coverageNote : waveStatus === 'running'
                    ? `⏳ Автоподгрузка ещё идёт — полка может дорасти сама.\n`
                    : waveStatus === 'settled'
                    ? `⚠️ Автоподгрузка завершена: полнота не достигнута, новых глав автоматически не добавится.\n`
                    : '';
                shelfBtn.setAttribute('title',
                    `📚 Полка: ${footer.shelf.length} глав (посещено ${footer.shelfVisitedCount}).\n` +
                    `🔎+ ${totalAdded} подгружено расширенным поиском (фоном).\n` +
                    waveNote +
                    `ЛКМ — открыть, ПКМ — меню (открыть/сравнить/поиск).\n` +
                    `Если попалась страница перед началом главы — попробуйте «Вся глава».`);
            }
        } catch (e) {
            console.warn('[HOTFIX-11] refreshShelfInFooter failed (non-fatal)', e);
        }
    }

    /**
     * [HOTFIX-14 / SEL-KEEP-DROPDOWN] Инкрементальное обновление полки при
     * ИЗМЕНЕНИИ ВЫДЕЛЕНИЯ (toggleShelfSelection / clearShelfSelection в
     * ChatView). НЕ пересоздаёт footer — открытый dropdown остаётся открытым:
     *   1. активный dropdown — перерисовка списка (⊕-иконки, is-selected,
     *      счётчик заголовка) + панели действий («Сравнить выбранные (N)»);
     *   2. бейдж на кнопке 📚 полки — количество выделенных (is-selected),
     *      при 0 — посещённые (прежняя логика).
     * Раньше toggleShelfSelection вызывал rerenderLastLibraryFooter, который
     * УНИЧТОЖАЛ весь футер вместе с dropdown — выделение каждой следующей
     * главы требовало переоткрытия полки (баг пользователя).
     */
    onShelfSelectionChanged(footerEl: HTMLElement | null): void {
        try {
            // (1) Открытый dropdown — перерисовка (список + панель действий).
            const active = this.activeShelfDropdown;
            if (active && !active.dropdownEl.isConnected) active.close();
            const activeOpen = !!(active && active.dropdownEl.isConnected);
            if (activeOpen) {
                active!.renderList();
            }
            // (2) Бейджи полки — в футере открытого dropdown и/или в переданном.
            const targets = new Set<HTMLElement>();
            if (activeOpen) targets.add(active!.footerEl);
            if (footerEl) targets.add(footerEl);
            for (const el of targets) {
                this.updateShelfBadgeInFooter(el);
            }
        } catch (e) {
            console.warn('[HOTFIX-14] onShelfSelectionChanged failed (non-fatal)', e);
        }
    }

    /**
     * [HOTFIX-14] Обновить бейдж-счётчик на кнопке 📚 полки в указанном футере.
     * Показывает выделенные (is-selected) или, при их отсутствии, посещённые —
     * логика рендера футера (renderLibraryFooter), но инкрементально.
     */
    private updateShelfBadgeInFooter(footerEl: HTMLElement): void {
        const footer = this.view.lastLibraryFooter;
        if (!footer?.shelf) return;
        const shelfBtn = footerEl.querySelector('.ai-lib-pill-btn.is-standalone');
        if (!(shelfBtn instanceof HTMLElement)) return;
        // Убираем только счётчик выделения/посещения — бейдж «+N» (is-expansion,
        // HOTFIX-11) не трогаем.
        shelfBtn.querySelectorAll(':scope > .ai-lib-count:not(.is-expansion)').forEach(el => el.remove());
        const count = footer.shelfSelectedCount > 0
            ? footer.shelfSelectedCount
            : footer.shelfVisitedCount;
        if (count > 0) {
            const countBadge = shelfBtn.createSpan({ cls: 'ai-lib-count' });
            countBadge.setText(String(count));
            if (footer.shelfSelectedCount > 0) {
                countBadge.addClass('is-selected');
            }
        }
    }

    private toggleBooksDropdown(footerEl: HTMLElement, footer: LibraryFooter, msgId: string): void {
        const existing = footerEl.querySelector('.ai-lib-shelf-dropdown');
        if (existing) {
            this.closeShelfDropdown(existing);
            return;
        }
        const shelf = footer.shelf || [];
        if (shelf.length === 0 && !footer.cursor?.searchCoverage) return;

        this.closeShelfDropdown();
        const dropdown = footerEl.createDiv({ cls: 'ai-lib-shelf-dropdown' });
        const ownerDocument = dropdown.ownerDocument ?? document;
        const ownerWindow = ownerDocument.defaultView ?? window;
        let latestFooter = footer;
        const getFooter = (): LibraryFooter => {
            const live = this.view.lastLibraryFooter;
            const cursor = latestFooter.cursor;
            if (live?.shelf && cursor && (cursor === live.cursor
                || (cursor.cursorId && cursor.cursorId === live.cursor?.cursorId))) return live;
            return this.view.messages?.find(message => message.id === msgId)?.libraryFooter ?? latestFooter;
        };
        const getShelf = (): ShelfEntry[] => getFooter().shelf ?? [];

        // [Stage 4.5 / Q7] Shelf header — «По этой теме найдено —» (вариант Г):
        // просто показываем счётчик, без визуального разделения Primary/Additional,
        // без показа score. markTopMatches(5) сохраняется в LibraryRetriever.ts.
        const header = dropdown.createDiv({ cls: 'ai-lib-shelf-dropdown-header' });
        const shelfTitle = header.createSpan({
            cls: 'ai-lib-shelf-dropdown-title',
            text: `Записей на полке: ${shelf.length} (${footer.shelfVisitedCount} посещено)`
        });

        // [PDF-MINI-SEARCH] Мини-итеративный поиск по shelf entries.
        // Фильтрация по bookName + heading (case-insensitive substring match).
        // Re-render только списка entries, без пересоздания dropdown.
        const searchInput = header.createEl('input', {
            cls: 'ai-lib-shelf-search-input',
            attr: {
                type: 'text',
                placeholder: 'Фильтр по книге или главе',
                'aria-label': 'Фильтр записей полки',
            },
        });

        const coverageStatus = dropdown.createDiv({
            cls: 'ai-lib-shelf-coverage ai-lib-shelf-dropdown-title',
            attr: { role: 'status', 'aria-atomic': 'true' },
        });
        this.updateShelfCoverageStatus(coverageStatus, getFooter().cursor?.searchCoverage);

        // Контейнер для list entries — будет re-render'иться при поиске.
        const listContainer = dropdown.createDiv({ cls: 'ai-lib-shelf-list-container' });

        // [PDF-MINI-SEARCH] State для фильтрации и keyboard nav.
        const searchState: {
            query: string;
            filteredIndices: number[];
            selectedIdx: number;
            debounceTimer: number | null;
        } = {
            query: '',
            filteredIndices: [],
            selectedIdx: -1,
            debounceTimer: null,
        };
        let emptyState: HTMLElement | undefined;
        const updateEmptyStateText = () => {
            if (!emptyState) return;
            const text = searchState.query ? searchCopy.shelfFilterEmpty
                : getFooter().cursor?.searchCoverage?.status === 'running' ? searchCopy.shelfPendingEmpty
                : searchCopy.shelfEmpty;
            if (emptyState.textContent !== text) emptyState.setText(text);
        };
        let renderedShelf: ShelfEntry[] = [];
        const pageSize = 40;
        const liveBatchSize = 3;
        let visibleCount = pageSize;
        const entryIdentity = (entry: ShelfEntry): string => resultKey(entry.outlinePath, entry.heading, entry.headingRaw);
        const filterScore = (entry: ShelfEntry, query: string): number => {
            if (!query) return 1;
            if (entry.heading.toLowerCase().includes(query) || shelfDisplayText(entry.heading).toLowerCase().includes(query)) return 2;
            return entry.bookName.toLowerCase().includes(query) ? 1 : 0;
        };
        const updateShelfTitle = (total: number, visited: number) => {
            shelfTitle.setText(searchState.query
                ? `По фильтру: ${searchState.filteredIndices.length} из ${total}`
                : `Записей на полке: ${total} (${visited} посещено)`);
        };
        let moreButton: HTMLButtonElement | undefined;
        const groups = new Map<string, HTMLElement>();
        const groupKey = (entry: ShelfEntry) => JSON.stringify([
            entry.hasTranslation === false ? 'untranslated' : entry.kind === 'article' ? 'article' : 'book',
            entry.outlinePath || entry.bookName,
        ]);
        const Observer = ownerWindow.IntersectionObserver;
        let arrivalObserver: IntersectionObserver | undefined;
        const revealWhenVisible = (row: HTMLElement) => {
            if (ownerWindow.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
            if (!Observer) {
                row.classList.add('ai-lib-shelf-arrival');
                return;
            }
            arrivalObserver ??= new Observer(items => {
                for (const item of items) {
                    if (!item.isIntersecting) continue;
                    item.target.classList.remove('ai-lib-shelf-awaiting-reveal');
                    item.target.classList.add('ai-lib-shelf-arrival');
                    arrivalObserver?.unobserve(item.target);
                }
            }, { root: listContainer });
            row.classList.add('ai-lib-shelf-awaiting-reveal');
            arrivalObserver.observe(row);
        };
        const updatePagination = () => {
            const remaining = searchState.filteredIndices.length - visibleCount;
            if (remaining <= 0) {
                moreButton?.remove();
                moreButton = undefined;
                return;
            }
            if (!moreButton) {
                moreButton = listContainer.createEl('button', {
                    cls: 'ai-lib-shelf-show-more',
                    attr: { type: 'button' },
                });
                moreButton.onclick = event => {
                    event.stopPropagation();
                    visibleCount += pageSize;
                    renderList();
                };
            }
            moreButton.setText(`Показать ещё (осталось ${remaining})`);
        };
        const indexOfEntry = (shelf: ShelfEntry[], entry: ShelfEntry): number => {
            const index = shelf.indexOf(entry);
            if (index >= 0) return index;
            const key = entryIdentity(entry);
            return shelf.findIndex(candidate => entryIdentity(candidate) === key);
        };

        // Find the first visible row in DOM order, including duplicate top matches.
        const firstVisibleRow = (): HTMLElement | undefined => {
            if (!listContainer.scrollTop) return undefined;
            const rows = listContainer.querySelectorAll<HTMLElement>('.ai-lib-shelf-entry');
            const top = listContainer.getBoundingClientRect().top;
            let lo = 0, hi = rows.length;
            while (lo < hi) {
                const mid = (lo + hi) >>> 1;
                if (rows[mid].getBoundingClientRect().bottom > top) hi = mid;
                else lo = mid + 1;
            }
            return rows[lo];
        };

        let refreshTimer: number | undefined;
        let focusTimer: number | undefined;
        let lastInteraction = -Infinity;
        let pendingRefresh = false;
        let pointerDown = false;
        const interactionDelay = 180;
        const isInteracting = () => pointerDown || searchState.debounceTimer !== null
            || Date.now() - lastInteraction < interactionDelay;

        const clearRefreshTimer = () => {
            if (refreshTimer !== undefined) ownerWindow.clearTimeout(refreshTimer);
            refreshTimer = undefined;
        };

        const renderBookHeader = (parent: any, outlinePath: string, bookName: string) => {
            const header = parent.createDiv({ cls: 'ai-lib-shelf-group-header ai-lib-shelf-book-header' });
            header.createDiv({ cls: 'ai-lib-shelf-group-name ai-lib-shelf-book-name', text: bookName });
            if (!outlinePath) return;
            // [ITER-3] Guard сохранён из codex-варианта: view частичного
            // репо может не иметь prepareBookSearch (тестовый DOM и т.п.).
            if (typeof (this.view as any).prepareBookSearch !== 'function') return;
            // Только native title: aria-label в Obsidian даёт вторую, собственную подсказку.
            const button = header.createEl('button', { cls: 'ai-lib-shelf-book-search clickable-icon',
                attr: { type: 'button', title: 'Искать в этой книге' } });
            // Не лупа: лупа уже у фильтра полки и у глубокого поиска.
            setIcon(button, 'crosshair');
            button.onclick = (event: MouseEvent) => {
                event.stopPropagation();
                (this.view as any).prepareBookSearch(outlinePath, bookName);
                close();
            };
        };

        // User-driven filtering renders immediately. A background flush preserves
        // the visible row and never scrolls to the keyboard selection.
        const renderList = (preserveScroll = true) => {
            clearRefreshTimer();
            pendingRefresh = false;
            const liveFooter = getFooter();
            const current = liveFooter.shelf ?? [];
            const byKey = new Map(current.map(entry => [entryIdentity(entry), entry]));
            const shelf: ShelfEntry[] = [];
            for (const entry of renderedShelf) {
                const key = entryIdentity(entry);
                const latest = byKey.get(key);
                if (latest) shelf.push(latest);
                byKey.delete(key);
            }
            shelf.push(...byKey.values());
            const currentEntry = current[liveFooter.shelfCurrentIndex];
            const footer = { ...liveFooter, shelfCurrentIndex: currentEntry ? shelf.indexOf(currentEntry) : -1 };
            const selected = renderedShelf[searchState.filteredIndices[searchState.selectedIdx]];
            const previousScrollTop = listContainer.scrollTop;
            const anchorRow = preserveScroll ? firstVisibleRow() : undefined;
            const anchor = anchorRow && renderedShelf[Number(anchorRow.dataset.shelfIndex)];
            const anchorTop = anchorRow?.getBoundingClientRect().top;
            const anchorWasTopMatch = !!anchorRow?.closest('.ai-lib-shelf-top-section');
            const queryLow = searchState.query.toLowerCase();
            searchState.filteredIndices = queryLow ? shelf.map((entry, index) => ({
                index,
                score: filterScore(entry, queryLow),
            })).filter(item => item.score > 0)
                .sort((a, b) => b.score - a.score)
                .map(item => item.index) : shelf.map((_, index) => index);
            searchState.selectedIdx = selected
                ? searchState.filteredIndices.indexOf(indexOfEntry(shelf, selected))
                : queryLow && searchState.filteredIndices.length ? 0 : -1;
            renderedShelf = shelf;
            arrivalObserver?.disconnect();
            groups.clear();
            listContainer.empty();
            emptyState = moreButton = undefined;

            // [SHELF-DD-REDESIGN] Заголовок с иконкой темы (lucide) вместо
            // эмодзи: цвет и размер следуют теме Obsidian и единому стилю
            // action-бара (overlay-ветка).
            const titleWithIcon = (parent: any, cls: string, icon: string, text: string) => {
                const el = parent.createDiv({ cls });
                setIcon(el.createSpan({ cls: 'ai-lib-shelf-title-icon' }), icon);
                el.createSpan({ cls: 'ai-lib-shelf-title-text', text });
                return el;
            };

            updateShelfTitle(shelf.length, footer.shelfVisitedCount);

            // Если нет результатов — показываем empty state.
            if (searchState.filteredIndices.length === 0) {
                emptyState = listContainer.createDiv({ cls: 'ai-lib-shelf-search-empty' });
                updateEmptyStateText();
                updateActionsBar();
                return;
            }

            // [NEW] Top matches секция — только если нет активного поиска.
            // При поиске top-matches не имеют смысла (порядок меняется).
            if (!searchState.query) {
                const topMatches = shelf
                    .map((entry, index) => ({ entry, index }))
                    .filter(({ entry }) => entry.isTopMatch === true)
                    .sort((a, b) => b.entry.score - a.entry.score);

                if (topMatches.length > 0 && shelf.length > 10) {
                    const topSection = listContainer.createDiv({ cls: 'ai-lib-shelf-top-section' });
                    titleWithIcon(topSection, 'ai-lib-shelf-top-title', 'star',
                        `Топ-${topMatches.length} по релевантности`);
                    for (const { entry, index } of topMatches) {
                        this.renderShelfEntry(topSection, entry, index, footer, msgId, dropdown, footerEl, searchState.query);
                    }
                }
            }

            // Фильтруем shelf по query и hasTranslation.
            // [SHELF-DD-REDESIGN] Пагинация: рендерится только visibleCount
            // записей; «Показать ещё» внизу списка догружает порцию.
            const anchorPosition = anchor ? searchState.filteredIndices.indexOf(indexOfEntry(shelf, anchor)) : -1;
            if (anchorPosition >= visibleCount) visibleCount = Math.ceil((anchorPosition + 1) / pageSize) * pageSize;
            const visibleIndices = searchState.filteredIndices.slice(0, visibleCount);
            const filteredEntries = visibleIndices
                .map(idx => ({ entry: shelf[idx], index: idx }))
                .filter(({ entry }) => entry.hasTranslation !== false);
            const filteredNoTrans = visibleIndices
                .map(idx => ({ entry: shelf[idx], index: idx }))
                .filter(({ entry }) => entry.hasTranslation === false);

            // [Ф2 / Док. 5, III.3.4] Верхний уровень группировки полки:
            // «Книги» (существующие book-группы) → «Статьи» (плоский список).
            // Data-driven гейтинг: секции появляются ТОЛЬКО когда записи несут
            // kind (заполняется при kindAwareCollection=ON); старые курсоры и
            // флаг OFF → kind undefined → единый список, как в базовой линии.
            const kindSplitEnabled = shelf.some(e => e.kind !== undefined);
            const bookEntries = kindSplitEnabled
                ? filteredEntries.filter(({ entry }) => entry.kind !== 'article')
                : filteredEntries;
            const articleEntries = kindSplitEnabled
                ? filteredEntries.filter(({ entry }) => entry.kind === 'article')
                : [];

            if (kindSplitEnabled && bookEntries.length > 0) {
                titleWithIcon(listContainer, 'ai-lib-shelf-kind-title', 'library',
                    `Книги (${bookEntries.length})`);
            }

            // Группировка по книге (outlinePath) — только для записей с переводом.
            const byBook = new Map<string, { bookName: string; entries: Array<{ entry: typeof shelf[0]; index: number }> }>();
            bookEntries.forEach(({ entry, index }) => {
                const key = entry.outlinePath;
                if (!byBook.has(key)) {
                    byBook.set(key, { bookName: entry.bookName, entries: [] });
                }
                byBook.get(key)!.entries.push({ entry, index });
            });

            // Рендеринг по книгам.
            // [SHELF-DD-REDESIGN] Два уровня иерархии: метка секции (kind-title)
            // и заголовок группы (group-header, sticky при прокрутке).
            // «Поиск в книге» — ghost-иконка справа, видимая по hover/focus
            // (на touch всегда). Эмодзи 📖 в имени заменены lucide-иконкой
            // секции: цвет и размер следуют теме Obsidian.
            for (const [outlinePath, group] of byBook) {
                const bookGroup = listContainer.createDiv({ cls: 'ai-lib-shelf-book-group' });
                renderBookHeader(bookGroup, outlinePath, group.bookName);
                groups.set(groupKey(group.entries[0].entry), bookGroup);
                for (const { entry, index } of group.entries) {
                    this.renderShelfEntry(bookGroup, entry, index, footer, msgId, dropdown, footerEl, searchState.query);
                }
            }

            // [Ф2 / III.3.4 → ВОЛНА 22 / ARTICLE-GROUP] Секция «Статьи» —
            // ПОД-группировка по имени статьи (зеркало книжной byBook):
            // каждая статья = своя группа (визуально отделена от книг
            // teal-стилем group-header), внутри — её найденные записи.
            // Deep-путь даёт несколько записей на статью (filename/frontmatter-
            // канал = «статья целиком», heading-канал = внутренние разделы);
            // shelf-путь (groupAndSelectByBook top-1 на файл) — одну. Записи
            // внутри групп — полнофункциональные items полки (ЛКМ/ПКМ/выделение),
            // статья остаётся самостоятельной единицей просмотра.
            if (articleEntries.length > 0) {
                const articleSection = listContainer.createDiv({ cls: 'ai-lib-shelf-article-section' });
                titleWithIcon(articleSection, 'ai-lib-shelf-kind-title', 'file-text',
                    `Статьи (${articleEntries.length})`);
                // Группировка по статье: outlinePath = путь .md-файла статьи
                // (статья = сам файл; bookName = её basename без .md = имя).
                const byArticle = new Map<string, { articleName: string; entries: Array<{ entry: typeof shelf[0]; index: number }> }>();
                articleEntries.forEach(({ entry, index }) => {
                    const key = entry.outlinePath || entry.bookName;
                    if (!byArticle.has(key)) {
                        byArticle.set(key, { articleName: entry.bookName || entry.heading, entries: [] });
                    }
                    byArticle.get(key)!.entries.push({ entry, index });
                });
                for (const [, group] of byArticle) {
                    const articleGroup = articleSection.createDiv({ cls: 'ai-lib-shelf-article-group' });
                    articleGroup.createDiv({
                        cls: 'ai-lib-shelf-group-header ai-lib-shelf-group-name ai-lib-shelf-article-name',
                        text: group.articleName,
                    });
                    groups.set(groupKey(group.entries[0].entry), articleGroup);
                    for (const { entry, index } of group.entries) {
                        this.renderShelfEntry(articleGroup, entry, index, footer, msgId, dropdown, footerEl, searchState.query);
                    }
                }
            }

            // Секция "Без перевода PDF" — внизу.
            if (filteredNoTrans.length > 0) {
                const noTransSection = listContainer.createDiv({ cls: 'ai-lib-shelf-no-trans-section' });
                titleWithIcon(noTransSection, 'ai-lib-shelf-kind-title ai-lib-shelf-no-trans-title', 'file-x',
                    `Без перевода PDF (${filteredNoTrans.length})`);
                const byBookNoTrans = new Map<string, { bookName: string; entries: Array<{ entry: typeof shelf[0]; index: number }> }>();
                filteredNoTrans.forEach(({ entry, index }) => {
                    const key = entry.outlinePath;
                    if (!byBookNoTrans.has(key)) {
                        byBookNoTrans.set(key, { bookName: entry.bookName, entries: [] });
                    }
                    byBookNoTrans.get(key)!.entries.push({ entry, index });
                });
                for (const [outlinePath, group] of byBookNoTrans) {
                    const bookGroup = noTransSection.createDiv({ cls: 'ai-lib-shelf-book-group ai-lib-shelf-book-group-no-trans' });
                    renderBookHeader(bookGroup, outlinePath, group.bookName);
                    groups.set(groupKey(group.entries[0].entry), bookGroup);
                    for (const { entry, index } of group.entries) {
                        this.renderShelfEntry(bookGroup, entry, index, footer, msgId, dropdown, footerEl, searchState.query);
                    }
                }
            }

            updatePagination();
            updateActionsBar();
            this.highlightSelectedShelfEntry(listContainer,
                searchState.filteredIndices[searchState.selectedIdx] ?? -1, false);
            if (preserveScroll) {
                const anchorIndex = anchor ? indexOfEntry(shelf, anchor) : -1;
                if (anchorIndex >= 0 && anchorTop !== undefined) {
                    const replacements = listContainer.querySelectorAll<HTMLElement>(
                        `.ai-lib-shelf-entry[data-shelf-index="${anchorIndex}"]`);
                    const replacement = Array.from<HTMLElement>(replacements).find(row =>
                        !!row.closest('.ai-lib-shelf-top-section') === anchorWasTopMatch) ?? replacements[0];
                    if (replacement) {
                        listContainer.scrollTop += replacement.getBoundingClientRect().top - anchorTop;
                        return;
                    }
                }
                listContainer.scrollTop = previousScrollTop;
            }
        };

        const appendLiveMatches = () => {
            const footer = getFooter();
            const shelf = footer.shelf ?? [];
            const rank = new Map(shelf.map((entry, index) => [entryIdentity(entry), index]));
            const existingKeys = new Set(renderedShelf.map(entryIdentity));
            // A replaced or removed result must not remain actionable.
            if (renderedShelf.some(entry => !rank.has(entryIdentity(entry)))) {
                renderList();
                return;
            }
            const additions = shelf.filter(entry => !existingKeys.has(entryIdentity(entry)));
            const query = searchState.query.toLowerCase();
            const chooseFirstMatch = !!query && searchState.filteredIndices.length === 0;
            const selected = searchState.filteredIndices[searchState.selectedIdx];
            pendingRefresh = additions.length > liveBatchSize;
            const incoming: Array<{ entry: ShelfEntry; index: number }> = [];
            for (const entry of additions.slice(0, liveBatchSize)) {
                const index = renderedShelf.push(entry) - 1;
                if (!filterScore(entry, query)) continue;
                searchState.filteredIndices.push(index);
                if (searchState.filteredIndices.length <= visibleCount) incoming.push({ entry, index });
            }

            // Take a single layout snapshot before inserting up to three rows.
            const viewportBottom = incoming.length ? listContainer.getBoundingClientRect().bottom : 0;
            const rows = incoming.length ? listContainer.querySelectorAll<HTMLElement>('.ai-lib-shelf-entry') : [];
            const lastRow = rows[rows.length - 1];
            const targets = new Map<string, { group?: HTMLElement; before?: Element }>();
            for (const { entry } of incoming) {
                const key = groupKey(entry);
                if (targets.has(key)) continue;
                const group = groups.get(key);
                if (group && ((lastRow && group.contains(lastRow)) || group.getBoundingClientRect().bottom >= viewportBottom)) {
                    targets.set(key, { group });
                    continue;
                }
                const newRank = rank.get(entryIdentity(entry)) ?? Infinity;
                const before = Array.from(listContainer.children).find(child => {
                    const firstRow = child.querySelector<HTMLElement>('.ai-lib-shelf-entry');
                    const first = firstRow && renderedShelf[Number(firstRow.dataset.shelfIndex)];
                    return first && (rank.get(entryIdentity(first)) ?? Infinity) > newRank
                        && child.getBoundingClientRect().top >= viewportBottom;
                });
                targets.set(key, { before });
            }

            for (const { entry, index } of incoming) {
                emptyState?.remove();
                emptyState = undefined;
                const shownFooter = {
                    ...footer,
                    shelfCurrentIndex: shelf[footer.shelfCurrentIndex] === entry ? index : -1,
                };
                const key = groupKey(entry);
                const target = targets.get(key)!;
                let group = target.group;
                if (!group) {
                    const cls = entry.hasTranslation === false
                        ? 'ai-lib-shelf-book-group ai-lib-shelf-book-group-no-trans'
                        : entry.kind === 'article' ? 'ai-lib-shelf-article-group' : 'ai-lib-shelf-book-group';
                    group = listContainer.createDiv({ cls });
                    if (entry.kind === 'article' && entry.hasTranslation !== false) {
                        group.createDiv({
                            cls: 'ai-lib-shelf-group-header ai-lib-shelf-group-name ai-lib-shelf-article-name',
                            text: entry.bookName || entry.heading,
                        });
                    } else {
                        renderBookHeader(group, entry.outlinePath, entry.bookName);
                    }
                    target.group = group;
                    groups.set(key, group);
                    if (target.before) listContainer.insertBefore(group, target.before);
                }
                const row = this.renderShelfEntry(group, entry, index, shownFooter, msgId, dropdown, footerEl, searchState.query);
                revealWhenVisible(row);
            }
            if (incoming.length) {
                // Keep keyboard navigation consistent with on-screen order.
                // Top matches duplicate ordinary rows, so count each index once.
                const inDomOrder = new Set(Array.from(listContainer.querySelectorAll<HTMLElement>('.ai-lib-shelf-entry'))
                    .filter(row => !row.closest('.ai-lib-shelf-top-section'))
                    .map(row => Number(row.dataset.shelfIndex)));
                searchState.filteredIndices = [
                    ...inDomOrder,
                    ...searchState.filteredIndices.filter(index => !inDomOrder.has(index)),
                ];
                if (selected !== undefined) searchState.selectedIdx = searchState.filteredIndices.indexOf(selected);
            }
            if (chooseFirstMatch && searchState.filteredIndices.length) {
                searchState.selectedIdx = 0;
                this.highlightSelectedShelfEntry(listContainer, searchState.filteredIndices[0], false);
            }
            updateShelfTitle(shelf.length, footer.shelfVisitedCount);
            updatePagination();
        };

        const scheduleRefresh = () => {
            if (!pendingRefresh || pointerDown || refreshTimer !== undefined) return;
            const delay = Math.max(80, interactionDelay - (Date.now() - lastInteraction));
            refreshTimer = ownerWindow.setTimeout(() => {
                refreshTimer = undefined;
                if (!dropdown.isConnected) { close(); return; }
                if (pointerDown || searchState.debounceTimer !== null) return;
                if (Date.now() - lastInteraction < interactionDelay) { scheduleRefresh(); return; }
                try {
                    appendLiveMatches();
                    scheduleRefresh();
                } catch (e) {
                    pendingRefresh = false;
                    console.warn('Could not refresh the library shelf', e);
                }
            }, delay);
        };

        const noteInteraction = () => { lastInteraction = Date.now(); };
        listContainer.addEventListener('wheel', noteInteraction, { passive: true });
        listContainer.addEventListener('scroll', noteInteraction, { passive: true });
        dropdown.addEventListener('pointerdown', () => {
            pointerDown = true;
            noteInteraction();
        });

        const performSearch = (query: string) => {
            searchState.query = query.trim();
            searchState.selectedIdx = -1;
            visibleCount = pageSize;
            renderList(false);
            this.highlightSelectedShelfEntry(listContainer,
                searchState.filteredIndices[searchState.selectedIdx] ?? -1);
        };

        searchInput.addEventListener('input', () => {
            noteInteraction();
            if (searchState.debounceTimer !== null) {
                ownerWindow.clearTimeout(searchState.debounceTimer);
            }
            searchState.debounceTimer = ownerWindow.setTimeout(() => {
                searchState.debounceTimer = null;
                if (dropdown.isConnected) performSearch(searchInput.value);
                else close();
            }, 150);
        });

        // [PDF-MINI-SEARCH] Keyboard navigation.
        searchInput.addEventListener('keydown', (e: KeyboardEvent) => {
            noteInteraction();
            // Never apply Enter/arrows to results from the previous query.
            if (searchState.debounceTimer !== null &&
                (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === 'Escape')) {
                ownerWindow.clearTimeout(searchState.debounceTimer);
                searchState.debounceTimer = null;
                if (e.key !== 'Escape') performSearch(searchInput.value);
            }
            if (e.key === 'ArrowDown') {
                e.preventDefault();
                if (searchState.filteredIndices.length === 0) return;
                searchState.selectedIdx = Math.min(
                    searchState.selectedIdx + 1,
                    searchState.filteredIndices.length - 1,
                );
                if (searchState.selectedIdx >= visibleCount) {
                    visibleCount += pageSize;
                    renderList();
                }
                this.highlightSelectedShelfEntry(listContainer,
                searchState.filteredIndices[searchState.selectedIdx] ?? -1);
            } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                if (searchState.filteredIndices.length === 0) return;
                searchState.selectedIdx = Math.max(searchState.selectedIdx - 1, 0);
                this.highlightSelectedShelfEntry(listContainer,
                searchState.filteredIndices[searchState.selectedIdx] ?? -1);
            } else if (e.key === 'Enter') {
                e.preventDefault();
                if (searchState.selectedIdx >= 0 && searchState.selectedIdx < searchState.filteredIndices.length) {
                    const selectedShelfIdx = searchState.filteredIndices[searchState.selectedIdx];
                    const entry = renderedShelf[selectedShelfIdx];
                    if (entry) {
                        this.switchShelfEntry(msgId, entry, getFooter().cursor);
                    }
                }
            } else if (e.key === 'Escape') {
                e.preventDefault();
                if (searchInput.value) {
                    searchInput.value = '';
                    performSearch('');
                } else {
                    close();
                }
            }
        });

        // [SHELF-SEL / HOTFIX-14] Кнопки управления выделением — внизу dropdown.
        // Определяются ДО первого renderList: renderList вызывает updateActionsBar
        // в конце каждого рендера — счётчик выделения всегда актуален (раньше
        // он захватывался один раз при открытии — после выделения глав кнопка
        // «Сравнить выбранные (N)» показывала устаревший счётчик, а открытый до
        // первого выделения dropdown оставался с «мёртвой» is-disabled кнопкой).
        const actionsBar = dropdown.createDiv({ cls: 'ai-lib-shelf-actions' });
        const updateActionsBar = () => {
            actionsBar.empty();
            const shelfNow = getShelf();
            const selectedCount = shelfNow.filter(s => s.selected).length;
            // [FIX SHELF-SEL-G] Не используем атрибут disabled — даже disabled="false"
            // воспринимается некоторыми браузерами как disabled. Вместо этого —
            // CSS-класс is-disabled + проверка счётчика в onclick.
            const compareBtn = actionsBar.createEl('button', {
                cls: 'ai-lib-shelf-action-btn' + (selectedCount === 0 ? ' is-disabled' : ''),
            });
            compareBtn.createSpan({ text: selectedCount > 0 ? `⚖ Сравнить выбранные (${selectedCount})` : '⚖ Сравнить выбранные' });
            compareBtn.onclick = async (e) => {
                // [FIX SHELF-SEL-G / Audit-7] preventDefault + stopImmediatePropagation.
                // stopImmediatePropagation останавливает и всплытие, и same-element listeners.
                // На практике достаточно stopPropagation, но stopImmediatePropagation безопаснее
                // (гарантирует, что никакой другой onclick на кнопке не сработает).
                // onClickOutside на document НЕ сработает, потому что мы вручную делаем
                // removeEventListener сразу после dropdown.remove().
                e.preventDefault();
                e.stopImmediatePropagation();
                // [HOTFIX-14] Проверка по СВЕЖЕМУ состоянию полки, а не по счётчику
                // на момент последнего рендера кнопки.
                const freshCount = getShelf().filter(s => s.selected).length;
                if (freshCount === 0) {
                    new Notice('Нет выбранных глав для сравнения — выделите главы (Ctrl+ЛКМ или ПКМ → «Выбрать для сравнения»).', 4000);
                    return;
                }
                close();
                await this.view.handleLibraryCompareSelected(msgId);
            };
            // Кнопка «Очистить выделение».
            if (selectedCount > 0) {
                const clearBtn = actionsBar.createEl('button', { cls: 'ai-lib-shelf-action-btn ai-lib-shelf-action-clear' });
                clearBtn.createSpan({ text: '✕ Очистить' });
                clearBtn.onclick = (e) => {
                    e.preventDefault();
                    e.stopImmediatePropagation();
                    // [HOTFIX-14 / SEL-KEEP-DROPDOWN] Dropdown остаётся ОТКРЫТЫМ:
                    // clearShelfSelection обновляет его инкрементально
                    // (onShelfSelectionChanged → renderList → updateActionsBar) —
                    // снятие выделения видно сразу, без переоткрытия.
                    this.view.clearShelfSelection(msgId);
                };
            }
        };

        const onClickOutside = (e: MouseEvent) => {
            if (!dropdown.contains(e.target as Node)) close();
        };
        const releasePointer = () => {
            if (!pointerDown) return;
            pointerDown = false;
            noteInteraction();
            scheduleRefresh();
        };
        const close = () => {
            arrivalObserver?.disconnect();
            clearRefreshTimer();
            if (searchState.debounceTimer !== null) ownerWindow.clearTimeout(searchState.debounceTimer);
            if (focusTimer !== undefined) ownerWindow.clearTimeout(focusTimer);
            ownerDocument.removeEventListener('click', onClickOutside);
            ownerDocument.removeEventListener('pointerup', releasePointer, true);
            ownerDocument.removeEventListener('pointercancel', releasePointer, true);
            if (this.activeShelfDropdown?.dropdownEl === dropdown) this.activeShelfDropdown = null;
            dropdown.remove();
        };

        renderList();
        this.activeShelfDropdown = {
            footerEl, dropdownEl: dropdown, renderList,
            queueRefresh: (next, shelfChanged) => {
                latestFooter = next;
                this.updateShelfCoverageStatus(coverageStatus, next.cursor?.searchCoverage);
                updateEmptyStateText();
                if (shelfChanged) {
                    pendingRefresh = true;
                    scheduleRefresh();
                }
            },
            isInteracting, close,
        };
        ownerDocument.addEventListener('pointerup', releasePointer, true);
        ownerDocument.addEventListener('pointercancel', releasePointer, true);
        focusTimer = ownerWindow.setTimeout(() => {
            focusTimer = undefined;
            if (!dropdown.isConnected) { close(); return; }
            ownerDocument.addEventListener('click', onClickOutside);
            searchInput.focus();
        }, 0);
    }

    // ════════ renderShelfEntry ════════
    private renderShelfEntry(
        container: HTMLElement,
        entry: any,
        index: number,
        footer: LibraryFooter,
        msgId: string,
        dropdown: HTMLElement,
        footerEl: HTMLElement,
        searchQuery?: string,
    ): HTMLElement {
        const isCurrent = index === footer.shelfCurrentIndex;
        const isVisited = !!entry.visited;
        const isSelected = !!entry.selected;
        const isTopMatch = entry.isTopMatch === true;
        // [AUDIT UX-1] Body-shelf entry — из TranslationIndex fallback.
        // Отличаем визуально: border-left accent + 🔎 badge.
        const isBodyShelf = footer.cursor?.isBodyShelf === true;
        // [AUDIT UX-7] hasTranslation flag — из preResolveShelfTranslations
        // или из gatherSwitchBook (после первой попытки чтения).
        // undefined — статус ещё не проверен, не показываем no-translation стиль.
        const hasNoTranslation = entry.hasTranslation === false;
        // [Ф4 / III.5.3] Доменный приоритет — метка на полке (по образцу
        // is-no-translation). Data-driven: тег ставят body-fallback v2 (полный
        // обход) и E6-подпасс; флаг OFF → тегов нет → стиль не применяется.
        const isDomainPriority = entry.domainPriority === true;
        const isParentCandidate = entry.parentCandidate === true; // [Ф3] метка
        const isPriority = entry.priority === true;               // [Ф7 / H1+H2] тег
        const isAnchorNote = entry.anchorNote === true;           // [Ф7 / A2+A3] якорь
        // [HOTFIX-11] Запись подгружена фоновым расширенным пассом (после
        // старта ответа) — визуальная метка «🔎+», как у body/no-trans бейджей.
        const isExtendedPass = entry.extendedPass === true;
        // [Ф1c / Р5-3] Якорная страница записи — список литературы
        // (isLikelyReferences: плотность годов ≥ 3/КБ). Дисплей-метка
        // «[литература]»; скоринг/порядок НЕ затрагивает (пометка без штрафа).
        const isReferences = entry.isReferences === true;

        const item = container.createDiv({
            cls: `ai-lib-shelf-entry${isCurrent ? ' is-current' : ''}${isVisited ? ' is-visited' : ''}${isSelected ? ' is-selected' : ''}${hasNoTranslation ? ' is-no-translation' : ''}${isTopMatch ? ' is-top-match' : ''}${isBodyShelf ? ' is-body-shelf' : ''}${isDomainPriority ? ' is-domain-priority' : ''}${isParentCandidate ? ' is-parent-candidate' : ''}${isPriority ? ' is-priority' : ''}${isAnchorNote ? ' is-anchor-note' : ''}${isExtendedPass ? ' is-extended-pass' : ''}${isReferences ? ' is-references' : ''}`
        });
        // [PDF-MINI-SEARCH] data-attribute для keyboard nav highlight.
        item.setAttribute('data-shelf-index', String(index));

        // [Q16 FIX / SHELF-TOOLTIP-MIN] Single tooltip — use ONLY native title attribute.
        // Removed data-tooltip (custom CSS ::after) — was creating duplicate tooltips.
        // Removed all child title attributes (body badge, no-trans badge, score, pages).
        //
        // [SHELF-TOOLTIP-MIN] Tooltip сильно урезан — раньше он застилал сам dropdown:
        // book name + chapter name дублировали то, что и так видно в списке.
        // Оставлены только: parental section (ближайший родитель, 1 строка),
        // pages / status / actions. Book name и heading НЕ показываем — они и так
        // видны в самой строке dropdown.
        //
        // [v1.1.1 / SHELF-PARENT-RESTORE] Восстановлена parental section (кратко —
        // только ближайший родитель, без полного breadcrumb). Это даёт контекст, в
        // какой секции находится глава, не раздувая tooltip.
        const preview = shelfPreview(entry, footer.cursor?.searchRequirements ?? []);
        const displayHeading = shelfDisplayText(entry.heading);
        const tooltipParts: string[] = [];
        if (!entry.isWeakAlternative && entry.retrievalQuality?.status === 'partial') {
            tooltipParts.push(`Частичное совпадение. Не подтверждены: ${entry.retrievalQuality.missing.join(', ')}`);
        }

        // Parental section — ближайший родитель (headingChain[0]), 1 строка.
        // headingChain[length-1] = H1 (корневой, слишком общий) — не показываем.
        // Breadcrumb с ← убран — был избыточен.
        const parent = entry.headingChain?.[0] || entry.displayParentHeading || entry.chapterTitle;
        const cleanParent = shelfDisplayText(parent || '');
        if (cleanParent && cleanParent.toLowerCase() !== displayHeading.toLowerCase()) {
            tooltipParts.push(`📁 ${cleanParent}`);
        }

        // Pages (1 line)
        if (entry.pageCount != null && entry.pageCount > 0) {
            tooltipParts.push(`📄 Стр. ${entry.pageFrom}–${entry.pageTo} (${entry.pageCount} стр.)`);
        }

        // Source preview is inline; tooltip keeps navigation and status only.

        // Status indicators (1 line)
        // [v1.2.1] Removed "★ топ-матч" from tooltip — user doesn't want it here.
        const statusParts: string[] = [];
        if (isBodyShelf) statusParts.push('🔎 body search');
        if (hasNoTranslation) statusParts.push('⚠ Нет перевода PDF');
        if (isExtendedPass) statusParts.push('🔎+ подгружено расширенным поиском');
        if (isReferences) statusParts.push('📚 страница литературы');
        if (statusParts.length > 0) tooltipParts.push(statusParts.join(' · '));

        // Actions (1 line)
        // [v1.2.1] Simplified: "больше действий/информации" → "больше действий".
        tooltipParts.push('ЛКМ — перейти на данную главу · ПКМ — больше действий');

        item.setAttribute('title', tooltipParts.join('\n'));

        // Иконка статуса. Для top match — ★, иначе стандартная.
        // Приоритет: ★ top match > ⊕ selected > ▶ current > ✓ visited > • unvisited
        const icon = isTopMatch ? '★' : (isSelected ? '⊕' : (isCurrent ? '▶' : (isVisited ? '✓' : '•')));
        item.createSpan({ cls: 'ai-lib-shelf-entry-icon', text: icon });

        // [AUDIT UX-1] Body-shelf badge — 🔎 после иконки статуса.
        // [Q16 FIX] No title on child — parent title covers everything.
        if (isBodyShelf) {
            item.createSpan({
                cls: 'ai-lib-shelf-entry-body-badge',
                text: '🔎',
            });
        }

        // [HOTFIX-11] Extended-pass badge — 🔎+ после иконки статуса: запись
        // подгружена ФОНОВЫМ расширенным поиском после старта ответа.
        if (isExtendedPass) {
            item.createSpan({
                cls: 'ai-lib-shelf-entry-extended-badge',
                text: '🔎+',
            });
        }

        // [Ф1c / Р5-3] References badge — 📚 после иконки статуса: якорная
        // страница записи — список литературы (пометка, скор не меняется).
        // Текст — через textContent (createSpan text), как у всех бейджей —
        // пользовательский ввод сюда не попадает, XSS-поверхность отсутствует.
        if (isReferences) {
            item.createSpan({
                cls: 'ai-lib-shelf-entry-refs-badge',
                text: '📚',
            });
        }

        // Heading с подсветкой matchedTerms (если есть) или searchQuery.
        const headingEl = item.createSpan({ cls: 'ai-lib-shelf-entry-heading' });
        if (entry.matchedTerms && Array.isArray(entry.matchedTerms) && entry.matchedTerms.length > 0) {
            this.renderHighlightedHeading(headingEl, displayHeading, entry.matchedTerms);
        } else if (searchQuery) {
            // [PDF-MINI-SEARCH] Highlight поискового запроса в heading.
            this.renderSearchHighlight(headingEl, displayHeading, searchQuery);
        } else {
            headingEl.setText(displayHeading);
        }
        if (entry.retrievalQuality?.reason === 'related-heading') {
            headingEl.createSpan({ cls: 'ai-lib-shelf-entry-partial', text: 'Близкая тема' });
        } else if (!entry.isWeakAlternative && !entry.needsSourceCheck && entry.retrievalQuality?.status === 'partial') {
            headingEl.createSpan({ cls: 'ai-lib-shelf-entry-partial', text: 'Частичное совпадение' });
        }
        if (hasNoTranslation) {
            headingEl.createSpan({ cls: 'ai-lib-shelf-entry-no-trans-badge', text: 'Нет перевода PDF' });
        }

        if (preview && preview.label === 'Фрагмент') {
            const previewEl = headingEl.createSpan({ cls: 'ai-lib-shelf-entry-preview' });
            this.renderHighlightedHeading(previewEl, preview.text, preview.matchedTerms);
        }

        // Score индикатор (опционально, для отладки релевантности).
        // [Q16 FIX] No title on child — parent title covers everything.
        if (entry.score > 0) {
            item.createSpan({
                cls: 'ai-lib-shelf-entry-score',
                text: entry.score.toFixed(1),
            });
        }

        // Количество страниц в главе — показываем если резолвнуто.
        // [Q16 FIX] No title on child — parent title covers everything.
        if (entry.pageCount != null && entry.pageCount > 0) {
            item.createSpan({
                cls: 'ai-lib-shelf-entry-pages',
                text: `${entry.pageCount} стр.`,
            });
        }

        // Левый клик — переход на главу.
        item.onclick = (e) => {
            if (e.ctrlKey || e.metaKey) {
                e.preventDefault();
                e.stopImmediatePropagation();
                // [HOTFIX-14 / SEL-KEEP-DROPDOWN] Ctrl+ЛКМ — toggle выделения;
                // dropdown остаётся ОТКРЫТЫМ (инкрементальное обновление в
                // toggleShelfSelection: renderList + панель действий + бейдж).
                // Раньше: dropdown.remove() + toggleBooksDropdown(footerEl,…) с
                // уже откреплённым после rerenderLastLibraryFooter элементом —
                // dropdown «закрывался» на каждом выделении.
                const target = prepareShelfNavigation(this.view, msgId, entry, footer.cursor);
                if (target >= 0) this.view.toggleShelfSelection(msgId, target);
                return;
            }
            e.preventDefault();
            e.stopImmediatePropagation();
            this.closeShelfDropdown(dropdown);
            this.switchShelfEntry(msgId, entry, footer.cursor);
        };

        // [F4 FIX] Правый клик — context menu (вместо toggle selection).
        // Toggle selection теперь только через Ctrl+ЛКМ.
        item.oncontextmenu = (e) => {
            e.preventDefault();
            e.stopImmediatePropagation();
            this.showShelfEntryContextMenu(e, msgId, index, entry, footerEl, footer, dropdown);
        };

        return item;
    }

    // ════════ [F4] Shelf Entry Context Menu ════════

    private showShelfEntryContextMenu(
        e: MouseEvent,
        msgId: string,
        index: number,
        entry: ShelfEntry,
        footerEl: HTMLElement,
        footer: LibraryFooter,
        dropdown: HTMLElement,
    ): void {
        // [v1.2 / Phase 14.1 / D15] Delegates to unified showChapterContextMenu.
        // Same command set as "Вся глава" ПКМ — user gets consistent menu.
        this.showChapterContextMenu(e, msgId, index, entry, footerEl, dropdown);
    }

    /**
     * [HOTFIX-14 / OPEN-DIRECT] Открыть книгу прямо на странице главы —
     * БЕЗ запроса к LLM (без gather, без сообщения в чат).
     *
     * Источник ссылки (по приоритету):
     *   1. Wikilink в заголовке записи — headingRaw/heading несут
     *      [[pdf-….pdf#page=N&offset=M]] (сегмент заголовка outline-заметки).
     *      Берём ПОЛНОЕ содержимое скобок — сохраняется и page, и offset
     *      (глава, начинающаяся среди страницы).
     *   2. pdfLinktext записи + номер страницы (page / pageFrom / 1).
     *
     * Открытие — workspace.openLinkText (как у source-link футера): Obsidian
     * резолвит ссылку в PDF-файл и открывает его на указанной странице.
     *
     * [ВОЛНА 22 / ARTICLE-OPEN] Для kind='article' добавлен третий канал:
     *   3. Сама заметка статьи — outlinePath (= путь .md-файла статьи) с
     *      подссылкой «#<heading>» для внутренних разделов (heading-канал).
     *      Каналы 1–2 сохраняют приоритет: PDF-backed статьи (заметка со
     *      wikilink на PDF) открываются как книги — на странице. Обычные
     *      статьи (filename/frontmatter-каналы, без wikilink/pdfLinktext)
     *      раньше получали отказ «Не удалось определить PDF-ссылку» — теперь
     *      открывается сама статья, «как книга на главе»: курсор — на
     *      заголовке совпавшего раздела (или начало заметки).
     */
    private switchShelfEntry(msgId: string, entry: ShelfEntry, cursor?: LibraryCursor): void {
        const index = prepareShelfNavigation(this.view, msgId, entry, cursor);
        if (index < 0) { new Notice('Полка изменилась: откройте список глав заново.'); return; }
        void this.view.handleLibrarySwitchToShelfIndex(msgId, index);
    }

    private async openShelfEntryDirect(entry: any): Promise<void> {
        try {
            if (!entry) return;
            const raw = String(entry.headingRaw || entry.heading || '');
            let link: string | null = null;

            // (1) Полный wikilink из заголовка (сохраняет #page=N&offset=M).
            const wlMatch = raw.match(/\[\[([^\]]+)\]\]/);
            if (wlMatch && wlMatch[1]) {
                link = wlMatch[1].trim();
            }

            // (2) Fallback: pdfLinktext + страница.
            if (!link && entry.pdfLinktext) {
                const page = entry.page ?? entry.pageFrom ?? 1;
                link = `${String(entry.pdfLinktext).trim()}#page=${page}`;
            }

            // (3) [ВОЛНА 22 / ARTICLE-OPEN] Статья: сама заметка (последний
            // приоритет — PDF-каналы выше). Подссылка #<heading> — только для
            // внутреннего раздела (heading ≠ имя статьи): у filename/
            // frontmatter-каналов heading = basename = имя статьи, такого
            // заголовка в файле нет → чистый путь (начало статьи).
            if (!link && entry.kind === 'article') {
                const notePath = String(entry.outlinePath || '').trim();
                if (!notePath) {
                    new Notice('Не удалось определить путь этой статьи (outlinePath пуст).', 5000);
                    return;
                }
                const heading = String(entry.heading || '').trim();
                const articleName = String(entry.bookName || '').trim();
                const isInternalSection = heading !== ''
                    && articleName !== ''
                    && heading.toLowerCase() !== articleName.toLowerCase();
                link = isInternalSection ? `${notePath}#${heading}` : notePath;
                const cleanLink = link.split('|')[0].trim();
                const sourcePath = entry.outlinePath || this.view.lastActiveFile?.path || '';
                await this.view.app.workspace.openLinkText(cleanLink, sourcePath);
                new Notice(`Открываю статью «${(articleName || heading).slice(0, 60)}»${isInternalSection ? ` — раздел «${heading.slice(0, 50)}»` : ''}…`, 3000);
                return;
            }

            if (!link) {
                new Notice('Не удалось определить PDF-ссылку этой главы (в заголовке нет wikilink и pdfLinktext пуст).', 5000);
                return;
            }

            // Убираем алиасную часть |… — openLinkText принимает её, но чистая
            // ссылка надёжнее для PDF-навигации.
            const cleanLink = link.split('|')[0].trim();
            const sourcePath = entry.outlinePath || this.view.lastActiveFile?.path || '';
            await this.view.app.workspace.openLinkText(cleanLink, sourcePath);
            new Notice(`Открываю книгу на странице главы «${String(entry.heading || '').replace(/\[\[[^\]]*\]\]/g, '').slice(0, 60)}»…`, 3000);
        } catch (e) {
            console.warn('[HOTFIX-14] openShelfEntryDirect failed:', e);
            new Notice('Не удалось открыть книгу на главе — см. консоль');
        }
    }


    // ════════ renderHighlightedHeading ════════
    private renderHighlightedHeading(container: HTMLElement, heading: string, matchedTerms: string[]): void {
        if (!heading) {
            container.setText('');
            return;
        }
        if (!matchedTerms || matchedTerms.length === 0) {
            container.setText(heading);
            return;
        }

        const low = heading.toLowerCase();
        const matches: { start: number; end: number }[] = [];
        const isLetter = (ch: string): boolean => /[a-zа-яё0-9]/i.test(ch);

        for (const term of matchedTerms) {
            const tl = term.toLowerCase();
            if (tl.length < 3) continue;

            // 1. Exact word-boundary match
            let from = 0;
            while (true) {
                const idx = low.indexOf(tl, from);
                if (idx === -1) break;
                const before = idx > 0 ? low[idx - 1] : ' ';
                const after = idx + tl.length < low.length ? low[idx + tl.length] : ' ';
                if (!isLetter(before) && !isLetter(after)) {
                    matches.push({ start: idx, end: idx + tl.length });
                }
                from = idx + tl.length;
            }

            // 2. Stem prefix match для русских слов ≥6 символов
            if (tl.length >= 6 && /[а-яё]/i.test(tl)) {
                const stem = tl.slice(0, -2);
                if (stem.length >= 4) {
                    from = 0;
                    while (true) {
                        const idx = low.indexOf(stem, from);
                        if (idx === -1) break;
                        const before = idx > 0 ? low[idx - 1] : ' ';
                        if (!isLetter(before)) {
                            // Найти конец слова
                            let wordEnd = idx + stem.length;
                            while (wordEnd < low.length && isLetter(low[wordEnd])) wordEnd++;
                            // Проверяем что это не exact match (уже добавлен)
                            const word = low.slice(idx, wordEnd);
                            if (word !== tl) {
                                matches.push({ start: idx, end: wordEnd });
                            }
                        }
                        from = idx + stem.length;
                    }
                }
            }
        }

        if (matches.length === 0) {
            container.setText(heading);
            return;
        }

        // Сортируем по start, удаляем перекрытия
        matches.sort((a, b) => a.start - b.start);
        const filtered: { start: number; end: number }[] = [];
        let lastEnd = -1;
        for (const m of matches) {
            if (m.start >= lastEnd) {
                filtered.push(m);
                lastEnd = m.end;
            }
        }

        // Рендерим с <mark>
        let pos = 0;
        for (const m of filtered) {
            if (m.start > pos) {
                container.appendText(heading.slice(pos, m.start));
            }
            const mark = container.createEl('mark', { cls: 'ai-lib-shelf-entry-mark' });
            mark.setText(heading.slice(m.start, m.end));
            pos = m.end;
        }
        if (pos < heading.length) {
            container.appendText(heading.slice(pos));
        }
    }

    // ════════ [CUR-3 FIX] Stale cursor notice ════════

    /**
     * [CUR-3 FIX] Проверяет, сигнализирует ли navStatus о проблеме с курсором.
     * Если да — footer рендерится как notice с кнопкой «Переоткрыть».
     */
    private isStaleNavStatus(navStatus: string): boolean {
        return navStatus === 'cursor-version-mismatch'
            || navStatus === 'cursor-pdf-unavailable'
            || navStatus === 'cursor-pdf-missing'
            || navStatus === 'cursor-translation-missing'
            || navStatus === 'cursor-translation-page-empty';
    }

    // [P3.0 INLINE] Старый renderStaleFooter удалён — заменён на renderStaleInline
    // выше, который показывает warning inline, не заменяя footer целиком.
    // Source link и action bar остаются видимы, чтобы пользователь мог
    // переоткрыть источник или переключиться на другой.

    // ════════ [PDF-MINI-SEARCH] Helper methods ════════

    /**
     * [PDF-MINI-SEARCH] Подсветка поискового запроса в heading.
     *
     * Разбивает heading на части вокруг совпадений query, обёртывает совпадения в <mark>.
     */
    private renderSearchHighlight(container: HTMLElement, heading: string, query: string): void {
        if (!query || !heading) {
            container.setText(heading);
            return;
        }

        const queryLow = query.toLowerCase();
        const headingLow = heading.toLowerCase();
        const parts: { text: string; isMatch: boolean }[] = [];
        let pos = 0;

        while (pos < heading.length) {
            const idx = headingLow.indexOf(queryLow, pos);
            if (idx === -1) {
                parts.push({ text: heading.slice(pos), isMatch: false });
                break;
            }
            if (idx > pos) {
                parts.push({ text: heading.slice(pos, idx), isMatch: false });
            }
            parts.push({ text: heading.slice(idx, idx + query.length), isMatch: true });
            pos = idx + query.length;
        }

        for (const part of parts) {
            if (part.isMatch) {
                container.createEl('mark', { cls: 'ai-lib-search-highlight', text: part.text });
            } else {
                container.appendText(part.text);
            }
        }
    }

    /**
     * [PDF-MINI-SEARCH] Подсветка выбранной entry при keyboard nav.
     *
     * Снимает .is-search-selected со всех entries, ставит на entry по data-shelf-index.
     * Скроллит в видимую область.
     */
    private highlightSelectedShelfEntry(listContainer: HTMLElement, originalIndex: number, scroll = true): void {
        // Снимаем предыдущую подсветку.
        const allEntries = listContainer.querySelectorAll('.ai-lib-shelf-entry.is-search-selected');
        allEntries.forEach(el => el.removeClass('is-search-selected'));

        if (originalIndex < 0) return;

        // [FIX P2-14 = M4.4 / OVERHAUL] Подсветка по data-shelf-index
        // (оригинальный индекс в shelf) — ДОХЛОЕ «упрощение» снято: прежний
        // код подсвечивал N-й .ai-lib-shelf-entry в DOM, но DOM-порядок ≠
        // filteredIndices (секция «★ Топ-N» дублирует записи, book/article-
        // группы, секция «Без перевода») — ArrowDown×2 подсвечивал один
        // топ-матч, а Enter открывал filteredIndices[1] — ДРУГУЮ главу
        // (обычно другую книгу). Теперь подсветка и Enter читают ОДИН
        // источник истины: filteredIndices[selectedIdx] → data-shelf-index.
        // Дубликаты (top-секция + книжная группа) подсвечиваются оба —
        // косметика; скролл — к первому видимому.
        const targets = listContainer.querySelectorAll<HTMLElement>(
            `.ai-lib-shelf-entry[data-shelf-index="${originalIndex}"]`);
        if (targets.length > 0) {
            targets.forEach(el => el.addClass('is-search-selected'));
            if (scroll) targets[0].scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        }
    }
}
