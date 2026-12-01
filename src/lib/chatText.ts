/* AI replies sometimes carry simple Markdown (**bold**, *italic*, `code`, lists, headings).
   The chat shows it as formatting and the voice reads it as plain text - no stray stars.
   Underscores are left alone on purpose: they are the blanks of exercises ("I ___ happy"). */

export interface ChatSpan {
  text: string;
  bold: boolean;
  italic: boolean;
}

const MARK = /(\*{1,3})(?=\S)([^\n]*?\S)\1(?!\*)|`([^`\n]+)`/;

function spans(text: string, bold: boolean, italic: boolean): ChatSpan[] {
  const m = MARK.exec(text);
  if (!m) return text ? [{ text, bold, italic }] : [];
  const stars = m[1]?.length ?? 0;
  return [
    ...(m.index ? [{ text: text.slice(0, m.index), bold, italic }] : []),
    ...(m[3] !== undefined
      ? [{ text: m[3], bold, italic }]
      : spans(m[2], bold || stars >= 2, italic || stars !== 2)),
    ...spans(text.slice(m.index + m[0].length), bold, italic),
  ];
}

export function chatSpans(content: string): ChatSpan[] {
  const lines = content
    .replace(/\r\n/g, '\n')
    .replace(/^#{1,6}[ \t]+/gm, '')
    .replace(/^([ \t]*)[*-][ \t]+/gm, '$1• ');
  return spans(lines, false, false);
}

export const chatPlain = (content: string) => chatSpans(content).map(s => s.text).join('');
