/**
 * SettingsBase.ts — v4 (barrel)
 *
 * Точка реэкспорта для всех UI-компонентов settings.
 *
 * Файл был раздроблен на отдельные компоненты в подкаталоге ./components/
 * для удобства навигации и редактирования. Все импорты
 * `from './SettingsBase'` продолжают работать без изменений.
 *
 * Содержимое (по компонентам):
 *   levelState          — _currentLevel, setCurrentLevel,
 *                          SettingsLevel type, BadgeVariant, LEVELS, LEVEL_ORDER,
 *                          shouldShowLevel, normalizeLevel
 *   Card                — Card class, CardBuilder, CardOptions, CardParts
 *   LevelSelector       — LevelSelector class, LevelSelectorOptions
 *   InfoBox             — InfoBox class, InfoBoxVariant, InfoBoxOptions
 *   LucideIcons         — LucideIcons class, IconName
 *   DeepLink            — DeepLink class, DeepLinkOptions
 *   OnboardingModal     — OnboardingModal class, OnboardingStep
 *   FusionEditor        — FusionEditor class
 *   SidebarOutline      — SidebarOutline class, SidebarItem, SidebarGroup,
 *                          SidebarOutlineOptions, buildPromptsSidebarGroups
 *   DomainModuleEditor  — DomainModuleEditor class, DomainModuleDef,
 *                          DomainModuleEditorOptions
 *   EnrichPresetEditor  — EnrichPresetEditor class, EnrichPresetEditorOptions
 *
 * [P0.3] BottomSheet removed (dead code + infinite recursion bug) — не возвращать.
 */

// Shared level state and types — must come first, others depend on it.
export {
    type SettingsLevel,
    type BadgeVariant,
    type LevelDef,
    LEVELS,
    LEVEL_ORDER,
    shouldShowLevel,
    normalizeLevel,
    setCurrentLevel,
} from './components/levelState';

export {
    Card,
    CardBuilder,
    type CardOptions,
    type CardParts,
} from './components/Card';

export {
    LevelSelector,
    type LevelSelectorOptions,
} from './components/LevelSelector';

export {
    InfoBox,
    type InfoBoxVariant,
    type InfoBoxOptions,
} from './components/InfoBox';

export {
    LucideIcons,
    type IconName,
} from './components/LucideIcons';

export {
    DeepLink,
    type DeepLinkOptions,
} from './components/DeepLink';

export {
    OnboardingModal,
    type OnboardingStep,
} from './components/OnboardingModal';

export {
    FusionEditor,
} from './components/FusionEditor';

export {
    SidebarOutline,
    type SidebarItem,
    type SidebarGroup,
    type SidebarOutlineOptions,
    buildPromptsSidebarGroups,
} from './components/SidebarOutline';

export {
    DomainModuleEditor,
    type DomainModuleDef,
    type DomainModuleEditorOptions,
} from './components/DomainModuleEditor';

export {
    EnrichPresetEditor,
    type EnrichPresetEditorOptions,
} from './components/EnrichPresetEditor';
