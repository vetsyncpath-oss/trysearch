// ============================================================================
//  types/index.ts  —  Barrel / Public API
//
//  Единая точка импорта для всех типов плагина.
//  Все импорты `from './types'` (или `from '../types'`) продолжают работать
//  без изменений — TypeScript разрешает `./types` в `./types/index.ts`.
//
//  Файл НЕ содержит логики — только реэкспорт. Подмодули:
//    grounding       — SourceRef, PdfExtractionSettings, EditorContext
//    providers       — ChatProvider, EmbeddingProvider, ChatAdvancedSettings, ...
//    rag             — RagScope, EmbeddingSettings, VectorNode, ChunkMetadata, ...
//    chat            — AIChatMessage, AIChatToolCall
//    prompt          — PromptSetting, CustomPrompt, ArchivePrompt, PromptTemplates, ...
//    agent           — AgentTool, AgentContext, AgentSettings, DEFAULT_AGENT_SYSTEM_RULES
//    enrich          — EnrichPreset, EnrichPresetConfig
//    quiz            — QuizCard, QuizOption, QUIZ_INSTRUCTION_BLOCK
//    companion       — CompanionSettings, OrchestratorTrigger, SettingsLevel, ...
//    archive-presets — DEFAULT_ARCHIVE_PRESETS
//    settings        — NoteAIAssistantSettings, DEFAULT_SETTINGS, get/set helper'ы
// ============================================================================

export * from './grounding';
export * from './providers';
export * from './rag';
export * from './chat';
export * from './prompt';
export * from './agent';
export * from './enrich';
export * from './quiz';
export * from './companion';
export * from './archive-presets';
export * from './settings';
