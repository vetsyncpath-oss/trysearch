// ============================================================================
//  LibraryDomainIndex.ts — Domain-индекс: кеш глав по доменам, фоновая
//  сборка, инвалидация по vault-событиям.
//
//  Потребители:
//   - LibraryExtendedPass — getDomainChapters / discoverDomainHeadings
//     (маршруты domainPriorityMode и domainFastPath);
//   - фасад buildQueryModeVector — читает состояние кеша для трейса
//     (датчик наблюдаемости);
//   - main.ts (onload) и ThematicBookBoostSection — фоновая сборка через
//     ensureDomainBuildPromise().
//
//  Вход: домены запроса (SYMPTOM_DOMAIN_HINTS — в LibraryQueryIntake,
//  ленивый резолв) и настройки domainPriorityMode × domainFastPath.
//  Выход: списки глав домена (кеш с инвалидацией).
// ============================================================================

import { wbContainsStem } from '../TextUtils';
import { getEffectiveDomainTags } from './LibraryThematicTags';
import { librarySourceFiles } from './LibrarySearchScope';
import type { LibraryRetriever } from './LibraryRetriever';

export class LibraryDomainIndex {
    // [OVERHAUL v2 / ВОЛНА 0 — ЗАМЕР для N12 (ВП-13)]: кумулятивный счётчик
    // пересборок кеша доменных глав. До фикса N12 (волна 6) растёт на каждую
    // правку ЛЮБОГО .md (vault 'modify' → invalidateDomainChaptersCache) —
    // следующий поиск платит полную синхронную пересборку. Экспонировать в
    // диагностику: DebugLogger/GoldenRunner читает напрямую.
    public domainCacheRebuildCount = 0;

    // [N12 FIX / ВОЛНА 6] Обратный индекс путей: все файлы, попавшие хоть в
    // один домен при последней сборке. Гейтит инвалидацию domainChaptersCache
    // в main.ts (правка посторонней заметки больше не валит кеш — раньше
    // 'modify' любого .md срабатывал на каждом автосохранении и кеш доменов
    // почти всегда был холодным, прогон V2: 0 await в теле = заморозка
    // UI-потока). Сбрасывается вместе с кешем (invalidate* ниже).
    public domainFilesReverse = new Set<string>();
    private domainCacheGeneration = 0;

    constructor(public readonly host: LibraryRetriever) {}

    invalidateDomainChaptersCache(): void {
        this.domainCacheGeneration++;
        this.host.domainChaptersCache.clear();
        this.host.domainChaptersCacheBuilt = false;
        // Keep the previous membership until the replacement snapshot commits.
        // Metadata may refresh after the vault modify event; remembering old
        // members ensures that later refresh invalidates an in-flight rebuild.
        // Зануляем и in-flight промис: если invalidate срабатывает во время
        // билда, последующие getDomainChapters иначе будут await'ить уже
        // инвалидированный промис, чьи результаты не имеют смысла.
        this.host._domainBuildPromise = null;
    }

    /** [N12 FIX] Файл релевантен домен-кешу (гейт инвалидации для main.ts). */
    public isDomainCacheRelevant(path: string): boolean {
        if (this.domainFilesReverse.has(path)) return true;
        // A file can become a domain member after the last snapshot. Metadata
        // change notifications arrive after Obsidian has refreshed its cache.
        try {
            const file = this.host.app.vault.getAbstractFileByPath(path);
            const registry = this.host.aliasState?.domainRegistry;
            if (!file || !registry) return false;
            const tags = (this.host.readTagsByPath(path) ?? []).map(t => t.replace(/^#/, '').toLowerCase());
            const basename = String((file as any).basename ?? '').toLowerCase();
            const headings = this.host.app.metadataCache.getFileCache(file as any)?.headings ?? [];
            const custom = (this.host.plugin as any)?.settings?.customDomainTagMapping;
            for (const [domain, def] of registry.entries()) {
                const domainTags = getEffectiveDomainTags(domain, registry, custom).map(t => t.replace(/^#/, '').toLowerCase());
                if (tags.some(t => domainTags.includes(t))) return true;
                for (const pattern of def.chapterPatterns) {
                    const term = pattern.toLowerCase();
                    if (wbContainsStem(basename, term) || headings.some(h => wbContainsStem(h.heading.toLowerCase(), term))) return true;
                }
            }
        } catch { /* Unknown metadata is not a reason to break a vault event. */ }
        return false;
    }


    async getDomainChapters(domain: string): Promise<string[]> {
        while (!this.host.domainChaptersCacheBuilt) {
            // Параллельные вызовы делят один build (см. ensureDomainBuildPromise).
            const buildPromise = this.ensureDomainBuildPromise();
            try {
                await buildPromise;
            } finally {
                // Сравниваем с замкнутым buildPromise, а не с текущим
                // host._domainBuildPromise: если между await и finally кто-то
                // (invalidate или другой вызов) успел заменить промис — не
                // зануляем чужой новый промис, иначе следующий caller
                // стартует лишний повторный build.
                if (this.host._domainBuildPromise === buildPromise) {
                    this.host._domainBuildPromise = null;
                }
            }
        }
        return this.host.domainChaptersCache.get(domain) ?? [];
    }


    /**
     * Единая точка входа для запуска domain cache build: промис шарится
     * между всеми concurrent caller'ами (main.ts onload, getDomainChapters,
     * ThematicBookBoostSection), второй параллельный build не запускается.
     *
     * @returns Promise, который резолвится когда кеш построен (или уже построен).
     */
    public ensureDomainBuildPromise(): Promise<void> {
        if (this.host.domainChaptersCacheBuilt) {
            return Promise.resolve();
        }
        if (!this.host._domainBuildPromise) {
            this.host._domainBuildPromise = this.buildDomainChaptersCache();
        }
        return this.host._domainBuildPromise;
    }

    // Публичный: фоновую сборку запускает main.ts при старте плагина.

    async buildDomainChaptersCache(): Promise<void> {
        // [OVERHAUL v2 / ВОЛНА 0 — ЗАМЕР N12]: считаем КАЖДУЮ пересборку
        // (в т.ч. холодные после инвалидации). ДО фикса N12 каждая правка
        // любого .md обнуляет кеш → счётчик растёт примерно с частотой
        // автосохранений; ПОСЛЕ — только по делу (переводы/члены домена).
        this.domainCacheRebuildCount++;
        const generation = this.domainCacheGeneration;
        // Домены и их теги — из центрального domainRegistry (LibraryAliasDictionary).
        // getEffectiveDomainTags учитывает settings.customDomainTagMapping —
        // единый источник эффективных тегов, общий с thematic-бустом: смена
        // маппинга в настройках одинаково влияет и на scope body-поиска,
        // и на тематический буст.
        const customDomainTagMapping = (this.host.plugin as any)?.settings?.customDomainTagMapping;
        const domainMetadata = new Map<string, { tags: Set<string>, patterns: Set<string> }>();
        if (this.host.aliasState.domainRegistry) {
            for (const [domainKey, def] of this.host.aliasState.domainRegistry.entries()) {
                const effectiveTags = getEffectiveDomainTags(
                    domainKey, this.host.aliasState.domainRegistry, customDomainTagMapping,
                );
                domainMetadata.set(domainKey, {
                    tags: new Set(effectiveTags.map(t => t.toLowerCase())),
                    patterns: new Set(def.chapterPatterns.map(p => p.toLowerCase())),
                });
            }
        }
        // Build privately. Readers must see either the old complete snapshot or
        // the new one, never a partially populated map.
        const nextCache = new Map<string, string[]>([...domainMetadata.keys()].map(domain => [domain, []]));
        const nextReverse = new Set<string>();
        const allFiles = librarySourceFiles(this.host);
        // [N12 FIX / ВОЛНА 6] Порциями по ~100 файлов с yieldToEventLoop:
        // тело имело модификатор async и НОЛЬ await (прогон V2; S4/L-36
        // «мёртвый защитный код») — обход getMarkdownFiles/тегов/стем-матчинга
        // выполнялся синхронно в потоке запроса и замораживал UI на больших
        // vault. Функция теперь честно async (yield — единственное ожидание).
        const BATCH = 100;
        for (let fi = 0; fi < allFiles.length; fi++) {
            const file = allFiles[fi];
            if (fi > 0 && fi % BATCH === 0) {
                await new Promise<void>(r => setTimeout(r, 0));
            }
            if (generation !== this.domainCacheGeneration) return;
            if (file.path.includes('.translations.md') || file.path.startsWith('Templates/')) continue;
            try {
                const tags = this.host.readTagsByPath(file.path) ?? [];
                const tagsLower = tags.map(t => t.toLowerCase());
                const basename = file.basename?.toLowerCase() ?? '';
                const matchedDomains = new Set<string>();
                for (const [domain, meta] of domainMetadata.entries()) {
                    let matches = false;
                    for (const tag of tagsLower) {
                        for (const domainTag of meta.tags) {
                            const tagNorm = tag.startsWith('#') ? tag : `#${tag}`;
                            const domainTagNorm = domainTag.startsWith('#') ? domainTag : `#${domainTag}`;
                            if (tagNorm === domainTagNorm || tag === domainTag) { matches = true; break; }
                        }
                        if (matches) break;
                    }
                    if (!matches) {
                        for (const pattern of meta.patterns) {
                            // [N17 FIX / ВОЛНА 6] Basename — стем-матчинг (заявленный
                            // стандарт :141 «Матчинг по стему (не подстроке)»), не
                            // подстрока: «Физиотерапия.md» больше не попадает в
                            // 'therapy' по подстроке «терап» — составные слова
                            // типа «гемотерапия» больше не расширяют домен (S4/
                            // стр.297). Заголовки/теги при их матче — ниже как
                            // раньше (стем там уже был).
                            if (wbContainsStem(basename, pattern)) { matches = true; break; }
                        }
                    }
                    if (matches) {
                        matchedDomains.add(domain);
                    }
                }
                // A tag for one domain does not suppress headings belonging to
                // another; later headings can also introduce additional domains.
                try {
                    const headings = this.host.app.metadataCache.getFileCache(file)?.headings ?? [];
                    for (const h of headings) {
                        const headingLow = h.heading.toLowerCase();
                        for (const [domain, meta] of domainMetadata) {
                            if (!matchedDomains.has(domain) && [...meta.patterns].some(pattern => wbContainsStem(headingLow, pattern)))
                                matchedDomains.add(domain);
                        }
                        if (matchedDomains.size === domainMetadata.size) break;
                    }
                } catch { /* tags and basename may still identify the file */ }
                for (const domain of matchedDomains) nextCache.get(domain)!.push(file.path);
                if (matchedDomains.size) nextReverse.add(file.path);
            } catch { /* skip */ }
        }
        if (generation !== this.domainCacheGeneration) return;
        this.host.domainChaptersCache.clear();
        for (const [domain, paths] of nextCache) this.host.domainChaptersCache.set(domain, paths);
        this.domainFilesReverse.clear();
        for (const path of nextReverse) this.domainFilesReverse.add(path);
        this.host.domainChaptersCacheBuilt = true;
    }


    /**
     * Поиск заголовков внутри доменных файлов, совпадающих с chapterPatterns
     * домена: возвращает главы (путь + заголовок + страница), где текст
     * заголовка матчится с образцом из registry домена.
     *
     * Назначение — «прокладка» между поиском по главам и полным body-поиском:
     * когда поиск по главам ничего не нашёл, вместо полного body-поиска по
     * ВСЕМ .translations.md (медленно и шумно) находим конкретные главы по
     * заголовкам (напр., «Лечение и контроль» матчится с образцом «лечение»)
     * и запускаем body-поиск только в их страничных диапазонах.
     *
     * @param domains  домены запроса (из detectDomainsFromConcepts)
     * @returns совпавшие заголовки; пусто → вызывающий откатывается на
     *          полный body-поиск.
     */
    // [N17 FIX / ВОЛНА 6] Кеш заголовков доменных файлов: файл в двух доменах
    // читался ДВАЖДЫ (внешний цикл — по доменам), а cachedRead+extract —
    // повторялся на каждый запрос. Теперь: уникальные файлы (Set) читаются по
    // одному разу; извлечённые заголовки кешруются с mtime — при правке файла
    // запись перезагружается (расхождение mtime → полная перечитка записи).
    private domainHeadingsCache = new Map<string, { mtime: number; headingsWithPages: Array<{ heading: string; page: number | null }> }>();

    private async getDomainHeadingsWithPages(
        filePath: string,
        domainPatterns: Map<string, string[]>,
    ): Promise<Array<{ heading: string; page: number | null }>> {
        const file = this.host.app.vault.getAbstractFileByPath(filePath);
        if (!file || !('extension' in file)) return [];
        const mtime = (file as any).stat?.mtime ?? 0;
        const cachedEntry = this.domainHeadingsCache.get(filePath);
        if (cachedEntry && cachedEntry.mtime === mtime) {
            return cachedEntry.headingsWithPages; // кеш жив (mtime совпадает)
        }
        const cache = this.host.app.metadataCache.getFileCache(file as any);
        const headings = cache?.headings;
        if (!headings || headings.length === 0) return [];
        const content = await this.host.app.vault.cachedRead(file as any);
        const headingsWithPages = (await this.host.chapterMap.extractHeadingsWithPages(
            headings as any,
            content,
            filePath,
        )).map(h => ({ heading: h.heading, page: h.page }));
        this.domainHeadingsCache.set(filePath, { mtime, headingsWithPages });
        return headingsWithPages;
    }

    public async discoverDomainHeadings(
        domains: string[],
    ): Promise<Array<{ filePath: string; heading: string; page: number | null; domain: string }>> {
        const results: Array<{ filePath: string; heading: string; page: number | null; domain: string }> = [];
        if (domains.length === 0 || !this.host.aliasState.domainRegistry) return results;

        // Собрать chapterPatterns запрошенных доменов.
        const domainPatterns = new Map<string, string[]>();
        for (const domain of domains) {
            const def = this.host.aliasState.domainRegistry.get(domain);
            if (def && def.chapterPatterns.length > 0) {
                domainPatterns.set(domain, def.chapterPatterns.map(p => p.toLowerCase()));
            }
        }
        if (domainPatterns.size === 0) return results;

        // [N17 FIX / ВОЛНА 6] Сначала — уникальные файлы по ВСЕМ запрошенным
        // доменам (Set): файл в двух доменах обрабатывается ОДИН раз; затем
        // фильтрация по доменам в памяти (раньше внешний цикл по доменам
        // читал/парсил файл по разу на каждый домен).
        const uniqueFiles = new Set<string>();
        for (const domain of domainPatterns.keys()) {
            const domainFiles = await this.getDomainChapters(domain);
            for (const p of domainFiles) uniqueFiles.add(p);
        }
        const perFileHeadings = new Map<string, Array<{ heading: string; page: number | null }>>();
        for (const filePath of uniqueFiles) {
            try {
                perFileHeadings.set(filePath, await this.getDomainHeadingsWithPages(filePath, domainPatterns));
            } catch { /* пропустить файл при ошибке */ }
        }
        // Матчинг по стему (wbContainsStem), не по подстроке.
        for (const [domain, patterns] of domainPatterns.entries()) {
            for (const [filePath, headingsWithPages] of perFileHeadings) {
                for (const h of headingsWithPages) {
                    const headingLow = h.heading.toLowerCase();
                    for (const pattern of patterns) {
                        if (wbContainsStem(headingLow, pattern)) {
                            results.push({
                                filePath,
                                heading: h.heading,
                                page: h.page,
                                domain,
                            });
                            break; // одного совпадения с образцом на заголовок достаточно
                        }
                    }
                }
            }
        }
        return results;
    }

}
