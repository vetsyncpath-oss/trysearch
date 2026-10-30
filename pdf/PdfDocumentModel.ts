import type { NormalizedItem, OverlayItem } from './PdfTranslationHelperTypes';
import { isReferencesBlock, orderForReading, overlayFontSize } from './PdfOverlayProcessing';

/** Shared overlay parser for search views. Keep paragraphs attached to their source block. */
export function parsePageBlocks(section: string): OverlayItem[] {
    const blocks: OverlayItem[] = [];
    let current: OverlayItem | undefined;
    for (const line of section.split(/\r?\n/)) {
        const text = line.trim();
        if (!text || /^\[\[.*\]\]$/.test(text)) continue;
        if (text.startsWith('%%') && text.endsWith('%%')) {
            try { current = { ...JSON.parse(text.slice(2, -2)), translatedText: '' }; blocks.push(current!); }
            catch { current = undefined; }
            continue;
        }
        if (!current) { current = { translatedText: '' }; blocks.push(current); }
        current.translatedText += (current.translatedText ? '\n' : '') + text;
    }
    return blocks;
}

export function indexPageItems(section: string): NormalizedItem[] {
    return parsePageBlocks(section).map((it, index) => ({ ...it,
        id: typeof it.id === 'string' ? it.id : `${it.page ?? 0}:${index}`,
    })).filter(it => !isReferencesBlock(it) && !/^[A-Za-z]$/.test(String(it.ot ?? '').trim())).map((it, index) => ({
        id: it.id,
        text: String(it.translatedText ?? ''), ot: String(it.ot ?? ''),
        l: it.r?.l ?? it.x ?? 0, t: it.r?.t ?? it.y ?? index * .00001,
        w: it.r?.w ?? it.width ?? 0, h: it.r?.h ?? it.height ?? 0,
        fs: overlayFontSize(it), ff: it.ff,
        headingFs: Math.max(overlayFontSize(it), ...(it.ofs ?? []).filter(Number.isFinite)),
    }));
}

export function searchablePageText(section: string): { ru: string; en: string } {
    const ordered = orderForReading(indexPageItems(section));
    return { ru: ordered.map(it => it.text).filter(Boolean).join('\n\n'),
        en: ordered.map(it => it.ot).filter(Boolean).join('\n\n') };
}

/** Explicit page-label separators distinguish running titles from prose with numbers. */
export function isRunningTitle(item: NormalizedItem): boolean {
    const text = item.ot || item.text;
    return text.length < 160 && item.h < .045 &&
        (/^\s*\d+\u2003/.test(text) || /\u2003\s*\d+\s*$/.test(text));
}

const canonical = (text: string) => text.normalize('NFKC').toLowerCase()
    .replace(/<br\s*\/?\s*>/gi, ' ').replace(/[\u00ad\u200b]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, '');

export const UNCERTAIN_SECTION_NOTICE = '[Границы раздела не подтверждены: ниже приведён фрагмент страницы; он может включать соседний раздел.]';
export function uncertainSectionText(items: NormalizedItem[]): string {
    const text = orderForReading(items.filter(it => !isRunningTitle(it))).map(it => it.text).filter(Boolean).join('\n\n').trim();
    return text ? UNCERTAIN_SECTION_NOTICE + '\n\n' + text : '';
}

const stripTitlePrefix = (text: string) => text.replace(/^\s*(?:(?:ch(?:apter)?\.?|step|section|глава|шаг|раздел)\s+)?\d+(?:\.\d+)*(?:[.):—-])?\s+/i, '');

/** Match the title identity, not generic descriptive words anywhere in a paragraph. */
export function findSectionAnchor(items: NormalizedItem[], heading: string): NormalizedItem | null {
    const clean = stripTitlePrefix(heading.replace(/\[\[[^\]]*\]\]/g, '').replace(/^#+\s*/, '').trim());
    const title = clean.split(/Trade and other names:|Functional classification:|Торговые и другие названия:/i)[0].trim();
    const queries = [title, title.replace(/\s*\([^)]*[А-Яа-яЁё][^)]*\)\s*$/u, '')].map(canonical).filter(Boolean);
    const candidates: Array<{ item: NormalizedItem; score: number }> = [];
    for (const item of items) {
        // Running titles with page labels are not section anchors.
        if (item.h < .045 && /^\s*\d+\s|\s\d+\s*$/.test(item.ot || item.text)) continue;
        let score = 0;
        for (const source of [item.ot ?? '', item.text]) {
            const value = canonical(stripTitlePrefix(source));
            for (const q of queries) {
                if (q.length < 3 || !value.startsWith(q)) continue;
                const ratio = q.length / Math.max(value.length, 1);
                const prominence = (item.headingFs ?? item.fs) / Math.max(item.fs, 1);
                // Long body paragraphs beginning with a drug name cannot establish a boundary.
                if (ratio < .12 && prominence < 1.15) continue;
                score = Math.max(score, ratio + (prominence >= 1.15 ? 1 : 0));
            }
        }
        if (score > 0) candidates.push({ item, score });
    }
    candidates.sort((a, b) => b.score - a.score);
    if (!candidates.length) return null;
    if (candidates.length > 1 && Math.abs(candidates[0].score - candidates[1].score) < .01) return null;
    return candidates[0].item;
}

export interface SectionWindow {
    from: number;
    heading: string;
    end?: { page: number; heading: string };
    /** Outline snapshot participates in the extraction cache key. */
    revision?: string;
}
export interface PageFragment {
    status: 'confirmed' | 'ambiguous' | 'outside';
    items: NormalizedItem[];
    reason?: string;
}
/** Half-open interval in the page's shared reading order. Never fall back to the whole page. */
export function sliceSectionPage(items: NormalizedItem[], page: number, window: SectionWindow): PageFragment {
    if (page < window.from || (window.end && page > window.end.page)) return { status: 'outside', items: [] };
    const ordered = orderForReading(items.filter(it => !isRunningTitle(it)));
    const start = page === window.from ? findSectionAnchor(items, window.heading) : null;
    const end = page === window.end?.page ? findSectionAnchor(items, window.end.heading) : null;
    if ((page === window.from && !start) || (page === window.end?.page && !end)) {
        return { status: 'ambiguous', items: [], reason: 'boundary-not-resolved' };
    }
    const from = start ? ordered.indexOf(start) : 0, to = end ? ordered.indexOf(end) : ordered.length;
    if (to < from) return { status: 'ambiguous', items: [], reason: 'reversed-boundaries' };
    return { status: 'confirmed', items: ordered.slice(from, to) };
}

/** Extraction may recover page text, while evidence verification remains strict. */
export function recoverSectionText(items: NormalizedItem[], page: number, window: SectionWindow): string {
    const ordered = orderForReading(items.filter(it => !isRunningTitle(it)));
    const start = page === window.from ? findSectionAnchor(ordered, window.heading) : null;
    const end = page === window.end?.page ? findSectionAnchor(ordered, window.end.heading) : null;
    const from = start ? ordered.indexOf(start) : 0;
    const to = end ? ordered.indexOf(end) : ordered.length;
    // Preserve every boundary that was resolved; reversed bounds remain unavailable.
    return to < from ? '' : uncertainSectionText(ordered.slice(from, to));
}

/** Text verification uses the same bounded blocks as answer extraction. */
export function sectionEvidencePages(content: string, window: SectionWindow, from: number, to: number): {
    pages: Map<number, { ru: string; en: string }>; verified: boolean;
} {
    const pages = new Map<number, { ru: string; en: string }>();
    const markers = [...content.matchAll(/^##\s+Page\s+(\d+).*$/gm)];
    let verified = true;
    for (let i = 0; i < markers.length; i++) {
        const page = Number(markers[i][1]);
        if (page < from || page > to) continue;
        const section = content.slice(markers[i].index! + markers[i][0].length, markers[i + 1]?.index ?? content.length);
        const fragment = sliceSectionPage(indexPageItems(section), page, window);
        if (fragment.status === 'ambiguous') { verified = false; continue; }
        pages.set(page, { ru: fragment.items.map(it => it.text).join('\n\n'),
            en: fragment.items.map(it => it.ot).join('\n\n') });
    }
    return { pages, verified };
}
