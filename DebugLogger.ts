// ============================================================================
//  DebugLogger.ts
//
//  Единый логгер для всего конвейера контекста. Включается через
//  plugin.settings.debugMode (или принудительно через setEnabled(true)).
//
//  Принципы:
//    • Все логи — под groupCollapsed с цветным префиксом, чтобы не засорять
//      консоль. Разворачиваешь — видишь детали.
//    • Каждый компонент пишет в свой namespace: [Ctx], [Lib], [Mentions],
//      [Pdf], [Chat], [Rag]. Фильтр по namespace — через DevTools console.
//    • Уровни: trace (всё), debug (ключевые точки), warn, error.
//    • production: только warn/error (если debugMode = false).
//
//  Что логируется:
//    [Ctx]    ContextAssembler.assemble — стадии, размеры, coverage, sources
//    [Lib]    LibraryRetriever.gather — note, search terms, candidates, score,
//             chapter range, picked pages
//    [Mentions] MentionsRetriever.gather — note resolved, hits, source
//    [Pdf]    PdfTranslationHelper.extractTextFromOverlays — table/prose,
//             items filtered, cache hit/miss
//    [Chat]   ChatView.sendMessage — path (standard/agent), system head/tail
//             sizes, messagesToSend, model, response size
//    [Rag]    RagManager.getContext — scope, results count, text size
// ============================================================================

type LogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error';

const LEVEL_ORDER: Record<LogLevel, number> = {
    trace: 0, debug: 1, info: 2, warn: 3, error: 4,
};

const LEVEL_STYLE: Record<LogLevel, string> = {
    trace: 'color: #888; font-weight: normal;',
    debug: 'color: #4a9; font-weight: bold;',
    info:  'color: #48f; font-weight: bold;',
    warn:  'color: #c80; font-weight: bold;',
    error: 'color: #c00; font-weight: bold;',
};

const NS_STYLE: Record<string, string> = {
    Ctx:      'color: #a4f; font-weight: bold;',
    Lib:      'color: #fa4; font-weight: bold;',
    Mentions: 'color: #4fa; font-weight: bold;',
    Pdf:      'color: #f4a; font-weight: bold;',
    Chat:     'color: #4af; font-weight: bold;',
    Rag:      'color: #af4; font-weight: bold;',
    Cache:    'color: #f48; font-weight: bold;',  // [C-5 FIX] BodySearchCache pipeline
};

export interface DiagnosticLogEvent {
    at: string;
    namespace: string;
    level: LogLevel;
    message: string;
    args: unknown[];
}

export class DebugLogger {
    private static diagnosticSinks = new Set<(event: DiagnosticLogEvent) => void>();

    /** Scoped file diagnostics; does not change console settings. */
    static subscribe(sink: (event: DiagnosticLogEvent) => void): () => void {
        this.diagnosticSinks.add(sink);
        return () => { this.diagnosticSinks.delete(sink); };
    }

    private static emit(ns: string, level: LogLevel, message: string, args: unknown[]): void {
        if (!this.diagnosticSinks.size) return;
        for (const sink of this.diagnosticSinks) {
            try { sink({ at: new Date().toISOString(), namespace: ns, level, message, args }); }
            catch { /* Diagnostics must not change search behavior. */ }
        }
    }

    private static enabled = false;
    private static minLevel: LogLevel = 'warn';

    /** Включить/выключить логгер. По умолчанию — plugin.settings.debugMode. */
    static setEnabled(on: boolean): void {
        DebugLogger.enabled = on;
        DebugLogger.minLevel = on ? 'trace' : 'warn';
    }

    static isEnabled(): boolean {
        return DebugLogger.enabled;
    }

    private static shouldLog(level: LogLevel): boolean {
        if (!DebugLogger.enabled) return false;
        return LEVEL_ORDER[level] >= LEVEL_ORDER[DebugLogger.minLevel];
    }

    /**
     * Логировать одно сообщение. Если enable — выводит в консоль с цветным
     * префиксом `[NS]` и уровнем.
     */
    static log(ns: string, level: LogLevel, msg: string, ...args: any[]): void {
        DebugLogger.emit(ns, level, msg, args);
        if (!DebugLogger.shouldLog(level)) return;
        const nsStyle = NS_STYLE[ns] || 'color: #888; font-weight: bold;';
        const lvlStyle = LEVEL_STYLE[level];
        const prefix = `%c[${ns}]%c ${level.toUpperCase()}%c ${msg}`;
        console.log(prefix, nsStyle, lvlStyle, 'color: inherit;', ...args);
    }

    /**
     * Открыть группу (collapsed). Возвращает функцию закрытия.
     * Использование:
     *   const end = DebugLogger.group('Ctx', 'assemble()');
     *   ...код с log()...
     *   end();
     */
    static group(ns: string, title: string, expanded = false): () => void {
        DebugLogger.emit(ns, 'trace', title, []);
        if (!DebugLogger.enabled) return () => {};
        const nsStyle = NS_STYLE[ns] || 'color: #888; font-weight: bold;';
        // [V6 FIX] expanded=true → console.group (раскрытая), false → console.groupCollapsed
        const method = expanded ? console.group : console.groupCollapsed;
        method.call(console, `%c[${ns}]%c ${title}`, nsStyle, 'color: inherit;');
        return () => { console.groupEnd(); };
    }

    // ── namespace shortcuts ────────────────────────────────────────────────

    static ctx = {
        trace: (msg: string, ...args: any[]) => DebugLogger.log('Ctx', 'trace', msg, ...args),
        debug: (msg: string, ...args: any[]) => DebugLogger.log('Ctx', 'debug', msg, ...args),
        info:  (msg: string, ...args: any[]) => DebugLogger.log('Ctx', 'info', msg, ...args),
        warn:  (msg: string, ...args: any[]) => DebugLogger.log('Ctx', 'warn', msg, ...args),
        group: (title: string) => DebugLogger.group('Ctx', title),
    };

    static lib = {
        trace: (msg: string, ...args: any[]) => DebugLogger.log('Lib', 'trace', msg, ...args),
        debug: (msg: string, ...args: any[]) => DebugLogger.log('Lib', 'debug', msg, ...args),
        info:  (msg: string, ...args: any[]) => DebugLogger.log('Lib', 'info', msg, ...args),
        warn:  (msg: string, ...args: any[]) => DebugLogger.log('Lib', 'warn', msg, ...args),
        group: (title: string) => DebugLogger.group('Lib', title),
    };

    static mentions = {
        trace: (msg: string, ...args: any[]) => DebugLogger.log('Mentions', 'trace', msg, ...args),
        debug: (msg: string, ...args: any[]) => DebugLogger.log('Mentions', 'debug', msg, ...args),
        info:  (msg: string, ...args: any[]) => DebugLogger.log('Mentions', 'info', msg, ...args),
        warn:  (msg: string, ...args: any[]) => DebugLogger.log('Mentions', 'warn', msg, ...args),
        group: (title: string) => DebugLogger.group('Mentions', title),
    };

    static pdf = {
        trace: (msg: string, ...args: any[]) => DebugLogger.log('Pdf', 'trace', msg, ...args),
        debug: (msg: string, ...args: any[]) => DebugLogger.log('Pdf', 'debug', msg, ...args),
        info:  (msg: string, ...args: any[]) => DebugLogger.log('Pdf', 'info', msg, ...args),
        warn:  (msg: string, ...args: any[]) => DebugLogger.log('Pdf', 'warn', msg, ...args),
        group: (title: string) => DebugLogger.group('Pdf', title),
    };

    static chat = {
        trace: (msg: string, ...args: any[]) => DebugLogger.log('Chat', 'trace', msg, ...args),
        debug: (msg: string, ...args: any[]) => DebugLogger.log('Chat', 'debug', msg, ...args),
        info:  (msg: string, ...args: any[]) => DebugLogger.log('Chat', 'info', msg, ...args),
        warn:  (msg: string, ...args: any[]) => DebugLogger.log('Chat', 'warn', msg, ...args),
        group: (title: string) => DebugLogger.group('Chat', title),
    };

    static rag = {
        trace: (msg: string, ...args: any[]) => DebugLogger.log('Rag', 'trace', msg, ...args),
        debug: (msg: string, ...args: any[]) => DebugLogger.log('Rag', 'debug', msg, ...args),
        info:  (msg: string, ...args: any[]) => DebugLogger.log('Rag', 'info', msg, ...args),
        warn:  (msg: string, ...args: any[]) => DebugLogger.log('Rag', 'warn', msg, ...args),
        group: (title: string) => DebugLogger.group('Rag', title),
    };

    /**
     * [C-5 FIX] Cache namespace — для BodySearchCache pipeline.
     *
     * Раньше BodySearchCache.ts содержал 90+ вызовов DebugLogger.cache?.info?.(...)
     * и DebugLogger.cache?.error?.(...), но namespace 'cache' НЕ существовал.
     * Optional chaining (?.) молча проглатывал все вызовы.
     *
     * Теперь: 6 уровней (trace, debug, info, warn, error, group).
     * 'error' — единственный namespace с error-уровнем (другие имеют только trace-warn).
     * Это намеренно: cache pipeline имеет критические ошибки, которые нужно логировать.
     *
     * Что логируется через [Cache]:
     *   - load(): cache loaded / starting fresh / parse error
     *   - save(): cache saved / failed
     *   - markDirty(): debounced save scheduled / failed
     *   - rebuildFile(): entry cached / build failed
     *   - rebuildAll(): starting / complete / aborted
     *   - preloadIfStale(): cache fresh / stale / dict changed
     *   - invalidateFile(): entry removed
     *   - scheduleRebuild(): queued / batch complete
     *   - ensureDictionarySet(): dictionary loaded / failed
     */
    static cache = {
        trace: (msg: string, ...args: any[]) => DebugLogger.log('Cache', 'trace', msg, ...args),
        debug: (msg: string, ...args: any[]) => DebugLogger.log('Cache', 'debug', msg, ...args),
        info:  (msg: string, ...args: any[]) => DebugLogger.log('Cache', 'info',  msg, ...args),
        warn:  (msg: string, ...args: any[]) => DebugLogger.log('Cache', 'warn',  msg, ...args),
        error: (msg: string, ...args: any[]) => DebugLogger.log('Cache', 'error', msg, ...args),
        group: (title: string) => DebugLogger.group('Cache', title),
    };
}
