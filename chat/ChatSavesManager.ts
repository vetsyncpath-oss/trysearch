// ============================================================================
//  ChatSavesManager.ts
//
//  Saved Chats — manually saved chat sessions with 3-day TTL.
//
//  PRINCIPLES:
//    1. Manual only — user clicks "💾 Save" to save current chat.
//    2. 3-day TTL — saved chats auto-expire after 3 days.
//    3. Separate file — chat-saves.json (NOT in data.json).
//    4. Max 20 saves — oldest removed if limit exceeded.
//    5. libraryContext.cursor stored per-message — shelf navigation works after load.
//
//  FILE: .obsidian/plugins/note-ai-assistant/chat-saves.json
//  Format:
//    {
//      "version": 1,
//      "saves": [
//        {
//          "id": "uuid",
//          "title": "Преднизолон дозировка...",
//          "savedAt": 1691234567890,
//          "expiresAt": 1691493767890,
//          "messages": [...],
//          "apiHistory": [...],
//          "selectedModel": "gpt-4o-mini",
//          "isHistoryEnabled": true,
//          "lastRoutedSources": [...]
//        }
//      ]
//    }
// ============================================================================

import { App, TFile } from 'obsidian';
import { DebugLogger } from '../DebugLogger';

const SAVES_FILENAME = 'chat-saves.json';
const SAVES_VERSION = 1;
const TTL_MS = 3 * 24 * 60 * 60 * 1000; // 3 days
const MAX_SAVES = 20;

export interface SavedChat {
    id: string;
    title: string;
    savedAt: number;
    expiresAt: number;
    messages: any[];
    apiHistory: any[];
    selectedModel: string;
    isHistoryEnabled: boolean;
    lastRoutedSources: any[];
}

export interface ChatSavesData {
    version: number;
    saves: SavedChat[];
}

export class ChatSavesManager {
    private app: App;
    private plugin: any;
    private data: ChatSavesData | null = null;

    constructor(app: App, plugin: any) {
        this.app = app;
        this.plugin = plugin;
    }

    private get savesPath(): string {
        return `${this.plugin.manifest.dir}/${SAVES_FILENAME}`;
    }

    private createEmpty(): ChatSavesData {
        return { version: SAVES_VERSION, saves: [] };
    }

    async load(): Promise<void> {
        try {
            const exists = await this.app.vault.adapter.exists(this.savesPath);
            if (!exists) {
                this.data = this.createEmpty();
                return;
            }
            const content = await this.app.vault.adapter.read(this.savesPath);
            const parsed = JSON.parse(content);
            if (parsed.version !== SAVES_VERSION) {
                this.data = this.createEmpty();
                return;
            }
            this.data = {
                version: parsed.version,
                saves: Array.isArray(parsed.saves) ? parsed.saves : [],
            };
            DebugLogger.lib?.info?.('ChatSavesManager: loaded', {
                savesCount: this.data.saves.length,
            });
        } catch (e) {
            DebugLogger.lib?.warn?.('ChatSavesManager: load failed, starting fresh', {
                error: e instanceof Error ? e.message : String(e),
            });
            this.data = this.createEmpty();
        }
    }

    async save(): Promise<void> {
        if (!this.data) return;
        const tmpPath = `${this.savesPath}.tmp`;
        const json = JSON.stringify(this.data);
        try {
            await this.app.vault.adapter.write(tmpPath, json);
            try {
                await this.app.vault.adapter.remove(this.savesPath);
            } catch { /* ok if not exists */ }
            await this.app.vault.adapter.rename(tmpPath, this.savesPath);
        } catch (e) {
            DebugLogger.lib?.warn?.('ChatSavesManager: save failed', {
                error: e instanceof Error ? e.message : String(e),
            });
            try { await this.app.vault.adapter.remove(tmpPath); } catch { /* ignore */ }
        }
    }

    async addSave(opts: {
        messages: any[];
        apiHistory: any[];
        selectedModel: string;
        isHistoryEnabled: boolean;
        lastRoutedSources: any[];
    }): Promise<SavedChat | null> {
        if (!this.data) await this.load();
        if (opts.messages.length === 0) return null;

        const now = Date.now();
        const title = this.generateTitle(opts.messages);
        const savedChat: SavedChat = {
            id: this.generateId(),
            title,
            savedAt: now,
            expiresAt: now + TTL_MS,
            messages: opts.messages.map(m => ({ ...m })),
            apiHistory: opts.apiHistory.map(m => ({ ...m })),
            selectedModel: opts.selectedModel,
            isHistoryEnabled: opts.isHistoryEnabled,
            lastRoutedSources: opts.lastRoutedSources.map(s => ({ ...s })),
        };

        this.data!.saves.unshift(savedChat);

        // Enforce max saves — remove oldest
        while (this.data!.saves.length > MAX_SAVES) {
            this.data!.saves.pop();
        }

        await this.save();
        DebugLogger.lib?.info?.('ChatSavesManager: chat saved', {
            id: savedChat.id, title: title.slice(0, 50),
            messageCount: opts.messages.length,
        });
        return savedChat;
    }

    async removeSave(id: string): Promise<void> {
        if (!this.data) await this.load();
        const before = this.data!.saves.length;
        this.data!.saves = this.data!.saves.filter(s => s.id !== id);
        if (this.data!.saves.length < before) {
            await this.save();
            DebugLogger.lib?.info?.('ChatSavesManager: save removed', { id });
        }
    }

    getSaves(): SavedChat[] {
        if (!this.data) return [];
        return this.data.saves.filter(s => s.expiresAt > Date.now());
    }

    getSave(id: string): SavedChat | null {
        if (!this.data) return null;
        const save = this.data.saves.find(s => s.id === id);
        if (!save || save.expiresAt <= Date.now()) return null;
        return save;
    }

    async cleanupExpired(): Promise<number> {
        if (!this.data) await this.load();
        const now = Date.now();
        const before = this.data!.saves.length;
        this.data!.saves = this.data!.saves.filter(s => s.expiresAt > now);
        const removed = before - this.data!.saves.length;
        if (removed > 0) {
            await this.save();
            DebugLogger.lib?.info?.('ChatSavesManager: cleaned up expired saves', { removed });
        }
        return removed;
    }

    private generateTitle(messages: any[]): string {
        const firstUser = messages.find(m => m.role === 'user');
        if (!firstUser) return 'Без названия';
        const text = firstUser.content.replace(/^тема:\s*/i, '').trim();
        return text.length > 60 ? text.slice(0, 60) + '…' : text;
    }

    private generateId(): string {
        return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    }
}
