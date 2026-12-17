/**
 * Telegram HTML helpers for command replies (`parse_mode: 'HTML'`). Telegram only needs
 * `&`, `<` and `>` escaped in text; quotes are escaped too so a value is also safe inside an
 * attribute.
 */

/** Telegram's limit is 4096 characters after entity parsing; keep a margin. */
export const TELEGRAM_REPLY_MAX_LENGTH = 3_900;

export function escapeTelegramHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Drops the tags and decodes the entities: the plain-text fallback of an HTML reply. */
export function htmlToPlainText(html: string): string {
  return html
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');
}
