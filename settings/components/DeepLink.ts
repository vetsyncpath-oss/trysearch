// ============================================================================
//  settings/components/DeepLink.ts
//
//  Deep-linking mechanism — allows opening a specific settings tab from
//  anywhere in the plugin (chat, commands, etc.).
//
//  Replaces v1 behavior where RMB on 📖 in chat just called
//  `setting.open()` + `openTabById(plugin.manifest.id)` and landed on
//  whatever tab was last active.
//
//  Usage:
//    // From ChatView RMB menu on 📖:
//    DeepLink.openTab(plugin, 'library');
//
//    // From chat model dropdown → "Model settings":
//    DeepLink.openTab(plugin, 'models');
//
//    // From agent tool error → "Configure agent tools":
//    DeepLink.openTab(plugin, 'agent', { scrollTo: 'agent-marked-prompts' });
//
//    // From companion greeting → "Librarian settings":
//    DeepLink.openTab(plugin, 'librarian');
//
//  Storage: uses a session-scoped pendingTab field on the plugin.
//  SettingsTab.display() checks this field on render and clears it.
// ============================================================================

import type NoteAIAssistantPlugin from '../../main';

export interface DeepLinkOptions {
    /** Tab id to open ('chat' | 'prompts' | 'models' | 'library' | 'librarian' | 'agent' | 'troubleshooting'). */
    tab: string;
    /** Optional: scroll target (section anchor id or 'top'). */
    scrollTo?: string;
    /** Optional: sub-section to expand (e.g. 'advanced' to open the advanced details). */
    expandSection?: string;
}

export class DeepLink {
    /**
     * Open a specific settings tab. The plugin's settings tab must be
     * registered; this method opens it and sets the pending tab.
     */
    static openTab(plugin: NoteAIAssistantPlugin, tab: string, opts?: { scrollTo?: string; expandSection?: string }): void {
        // Set pending deep-link on the plugin (read by SettingsTab.display())
        (plugin as any)._pendingDeepLink = {
            tab,
            scrollTo: opts?.scrollTo,
            expandSection: opts?.expandSection,
            timestamp: Date.now(),
        };

        // Open the settings tab

        try {
            // Try the standard Obsidian API
            (app as any).setting.openTabById(plugin.manifest.id);
        } catch {
            // Fallback: open settings and find our tab
            (app as any).setting.open();
            setTimeout(() => {
                const tabEl = document.querySelector(`[data-tab-id="${plugin.manifest.id}"]`) as HTMLElement;
                if (tabEl) tabEl.click();
            }, 100);
        }
    }

    /**
     * Read and clear the pending deep-link. Called by SettingsTab.display()
     * at the start of rendering.
     *
     * Returns null if no pending deep-link or if it's stale (>5s old).
     */
    static consumePending(plugin: NoteAIAssistantPlugin): DeepLinkOptions | null {
        const pending = (plugin as any)._pendingDeepLink as (DeepLinkOptions & { timestamp: number }) | undefined;
        if (!pending) return null;

        // Stale check — if older than 5 seconds, ignore
        if (Date.now() - pending.timestamp > 5000) {
            (plugin as any)._pendingDeepLink = null;
            return null;
        }

        (plugin as any)._pendingDeepLink = null;
        return {
            tab: pending.tab,
            scrollTo: pending.scrollTo,
            expandSection: pending.expandSection,
        };
    }

    /**
     * Check if there's a pending deep-link without consuming it.
     */
    static peekPending(plugin: NoteAIAssistantPlugin): DeepLinkOptions | null {
        const pending = (plugin as any)._pendingDeepLink as (DeepLinkOptions & { timestamp: number }) | undefined;
        if (!pending) return null;
        if (Date.now() - pending.timestamp > 5000) return null;
        return {
            tab: pending.tab,
            scrollTo: pending.scrollTo,
            expandSection: pending.expandSection,
        };
    }

    /**
     * Convenience: open Chat tab.
     */
    static openChat(plugin: NoteAIAssistantPlugin): void {
        DeepLink.openTab(plugin, 'chat');
    }

    /**
     * Convenience: open Prompts tab.
     */
    static openPrompts(plugin: NoteAIAssistantPlugin, scrollTo?: string): void {
        DeepLink.openTab(plugin, 'prompts', { scrollTo });
    }

    /**
     * Convenience: open Models & Generation tab.
     */
    static openModels(plugin: NoteAIAssistantPlugin): void {
        DeepLink.openTab(plugin, 'models');
    }

    /**
     * Convenience: open Library & RAG tab.
     */
    static openLibrary(plugin: NoteAIAssistantPlugin): void {
        DeepLink.openTab(plugin, 'library');
    }

    /**
     * Convenience: open Librarian (Библиотекарь) tab.
     */
    static openLibrarian(plugin: NoteAIAssistantPlugin): void {
        DeepLink.openTab(plugin, 'librarian');
    }

    /**
     * Convenience: open Agent tab.
     */
    static openAgent(plugin: NoteAIAssistantPlugin): void {
        DeepLink.openTab(plugin, 'agent');
    }

    /**
     * Convenience: open Troubleshooting tab.
     */
    static openTroubleshooting(plugin: NoteAIAssistantPlugin): void {
        DeepLink.openTab(plugin, 'troubleshooting');
    }
}

/**
 * ChatView integration patch:
 *
 * In ChatView.ts, replace the "Все настройки…" RMB menu item handler:
 *
 *   FIND:
 *     item.onClick(() => {
 *         app.setting.open();
 *         app.setting.openTabById(this.plugin.manifest.id);
 *     });
 *
 *   REPLACE WITH:
 *     item.onClick(() => {
 *         DeepLink.openTab(this.plugin, 'librarian');
 *     });
 *
 * And add at top of ChatView.ts:
 *   import { DeepLink } from './settings/components/DeepLink';
 *
 * Similarly for other RMB menu items:
 *   - RMB on 📖 (library footer) → DeepLink.openLibrary(plugin)
 *   - RMB on model dropdown → DeepLink.openModels(plugin)
 *   - RMB on agent button → DeepLink.openAgent(plugin)
 */
