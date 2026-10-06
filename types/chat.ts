// ============================================================================
//  types/chat.ts
//
//  Сообщения чата (включая tool-calls). Используются в AiEngine, AgentManager,
//  ChatView, main, Orchestrator.
// ============================================================================

export interface AIChatToolCall {
    id: string;
    type: 'function';
    function: {
        name: string;
        arguments: string;
    };
}

export interface AIChatMessage {
    role: 'system' | 'user' | 'assistant' | 'tool';
    content: string;
    name?: string;
    tool_call_id?: string;
    tool_calls?: AIChatToolCall[];
    images?: string[];
}
