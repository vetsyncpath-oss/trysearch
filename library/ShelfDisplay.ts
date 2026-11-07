/** Plain, display-only text for shelf headings and excerpts. The source used
 * for navigation and retrieval remains untouched. */
export function shelfDisplayText(value: string, multiline = false): string {
    const text = String(value ?? '')
        .replace(/%%[\s\S]*?%%/g, '')
        .replace(/<!--[^]*?-->/g, '')
        .replace(/!?\[\[([^\]\n]+)\]\]/g, (_link, body: string) => {
            const separator = body.indexOf('|');
            const target = (separator < 0 ? body : body.slice(0, separator)).trim();
            const alias = separator < 0 ? '' : body.slice(separator + 1).trim();
            if (alias) return alias;
            if (/\.pdf(?:#|$)/i.test(target)) {
                const page = target.match(/(?:#|&)page=(\d+)/i)?.[1];
                return page ? `стр. ${page}` : target.split('/').pop()?.replace(/\.pdf$/i, '') ?? '';
            }
            const [path, anchor] = target.split('#');
            return anchor || path.split('/').pop() || '';
        })
        .replace(/!?\[([^\]\n]+)\]\([^\n)]*\)/g, '$1')
        .replace(/\*\*([^\n]+?)\*\*|__([^\n]+?)__/g, (_m, a: string, b: string) => a ?? b)
        .replace(/(^|[^\p{L}\p{N}])\*([^*\n]+)\*(?![\p{L}\p{N}])/gu, '$1$2')
        .replace(/(^|[^\p{L}\p{N}])_([^_\n]+)_(?![\p{L}\p{N}])/gu, '$1$2')
        .replace(/`+([^`\n]+)`+/g, '$1')
        .replace(/~~([^\n]+?)~~/g, '$1')
        .replace(/^[ \t]{0,3}(?:#{1,6}[ \t]+|>[ \t]?)/gm, '')
        .replace(/^[ \t]*[-*+][ \t]+/gm, '• ')
        .replace(/\r\n?/g, '\n');
    return (multiline
        ? text.replace(/[^\S\n]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n')
        : text.replace(/\s+/g, ' ')).trim();
}
