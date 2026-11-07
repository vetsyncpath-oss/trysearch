// ============================================================================
//  settings/components/levelState.ts
//
//  Shared level state and types used by Card, LevelSelector, and other
//  components. Extracted from SettingsBase.ts to break circular dependency
//  between Card and LevelSelector.
//
//  Consumers: Card.ts, LevelSelector.ts, SettingsBase.ts (re-export).
//
//  [V7 P0-7] Module-level mutable state removed.
//  Previous design: a module-level `let _currentLevel` was set by
//  LevelSelector.create() and read by Card.create(). This created a race
//  condition when 2 SettingsTab instances (e.g. 2 Obsidian windows) rendered
//  simultaneously — both would read/write the same global, and one instance's
//  level would leak into the other's cards.
//
//  New design: level is read DIRECTLY from `plugin.settings.settingsLevel`
//  (via `normalizeLevel`) at every render site, and passed explicitly to
//  `shouldShowLevel(currentLevel, minLevel)`. No module-level mutable state.
//  `setCurrentLevel` / `getCurrentLevel` are kept as thin wrappers for
//  backward compat but are no longer used by the rendering pipeline — they
//  operate on a private fallback only, which is solely consulted by
//  `getEffectiveLevel` if no explicit level is passed.
// ============================================================================

export type SettingsLevel = 'basic' | 'advanced' | 'technical';
export type BadgeVariant = 'basic' | 'advanced' | 'technical' | 'neutral' | 'accent';

// [V7 P0-7] Private fallback — ONLY used when getEffectiveLevel is called
// without an explicit override. Real consumers must pass `currentLevel`
// explicitly (typically `normalizeLevel(plugin.settings.settingsLevel)`).
// Kept solely for backward compat with any external code that may still
// call setCurrentLevel / getCurrentLevel.
let _currentLevelFallback: SettingsLevel = 'basic';

/**
 * @deprecated [V7 P0-7 / SET-Q5] Update the module-level level fallback.
 * Real consumers should write to `plugin.settings.settingsLevel` and
 * re-render — do not call this directly from rendering code.
 *
 * Use explicit `currentLevel` parameter in `Card.create` / `Card.builder`
 * instead. The module-level fallback this function mutates races across
 * multiple Obsidian windows.
 */
export function setCurrentLevel(level: SettingsLevel): void {
    _currentLevelFallback = level;
}

/**
 * @deprecated [V7 P0-7 / SET-Q5] Read the module-level level fallback.
 * Real consumers should read from `plugin.settings.settingsLevel` via
 * `normalizeLevel(...)` instead.
 *
 * Use explicit `currentLevel` parameter in `Card.create` / `Card.builder`
 * instead. The module-level fallback this function returns races across
 * multiple Obsidian windows.
 */
export function getCurrentLevel(): SettingsLevel {
    return _currentLevelFallback;
}

/**
 * [V7 P0-7] Resolve the effective level, preferring an explicit per-instance
 * override over the deprecated module-level fallback.
 *
 * All rendering code (Card.create, section renderers, etc.) MUST pass the
 * instance-specific level explicitly — typically:
 *   `getEffectiveLevel(normalizeLevel(plugin.settings.settingsLevel))`
 * This eliminates the cross-instance race on the shared module-level state.
 */
export function getEffectiveLevel(override?: SettingsLevel): SettingsLevel {
    return override ?? _currentLevelFallback;
}

export interface LevelDef {
    id: SettingsLevel;
    name: string;
    desc: string;
}

/** Canonical level definitions — single source of truth. */
export const LEVELS: LevelDef[] = [
    {
        id: 'basic',
        name: 'Basic',
        desc: 'Быстрый запуск — необходимое для старта',
    },
    {
        id: 'advanced',
        name: 'Advanced',
        desc: 'Тонкая настройка поведения',
    },
    {
        id: 'technical',
        name: 'Technical',
        desc: 'Отладка работы плагина',
    },
];

/** Level display order (numeric — higher = more visible). */
export const LEVEL_ORDER: Record<SettingsLevel, number> = {
    basic: 0,
    advanced: 1,
    technical: 2,
};

/** Returns true if `minLevel` should be visible at `currentLevel`. */
export function shouldShowLevel(currentLevel: SettingsLevel, minLevel: SettingsLevel): boolean {
    return LEVEL_ORDER[currentLevel] >= LEVEL_ORDER[minLevel];
}

/**
 * Normalize a level string. Accepts 'expert' (legacy) and maps to 'technical'.
 * Returns 'basic' for unknown values.
 */
export function normalizeLevel(raw: string | undefined | null): SettingsLevel {
    if (!raw) return 'basic';
    if (raw === 'expert') return 'technical';  // legacy migration
    if (raw === 'basic' || raw === 'advanced' || raw === 'technical') return raw;
    return 'basic';
}
