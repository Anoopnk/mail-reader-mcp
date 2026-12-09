// Turns a raw message (RFC 822 source as Mail hands it out) into headers, plain text and attachments.
import { convert } from 'html-to-text';
import PostalMime from 'postal-mime';
import type { Address } from 'postal-mime';

export interface ParsedAttachment {
  name: string | null;
  mimeType: string;
  inline: boolean;
  content: Uint8Array;
}

export interface ParsedMessage {
  subject: string;
  from: string;
  to: string[];
  cc: string[];
  date: string | null;
  messageId: string | null;
  text: string;
  /** Where `text` came from: the plain part, the HTML part converted, or nothing. */
  textFrom: 'plain' | 'html' | 'none';
  attachments: ParsedAttachment[];
  /**
   * Mail hands the source out as text, not bytes. For parts that are not pure ASCII and not UTF-8 the bytes may be
   * lost. When true, the text should be taken from Mail's own rendering and attachments saved through Mail.
   */
  textSuspect: boolean;
  attachmentsSuspect: boolean;
}

function formatAddress(a: Address): string[] {
  if (a.group !== undefined) return a.group.flatMap(formatAddress);
  return [a.name !== '' && a.name !== a.address ? `${a.name} <${a.address}>` : a.address];
}

export function htmlToText(html: string): string {
  return convert(html, {
    wordwrap: false,
    selectors: [
      { selector: 'img', format: 'skip' },
      { selector: 'a', options: { hideLinkHrefIfSameAsText: true } },
    ],
  }).trim();
}

/** What the text form of the source can and cannot be trusted for. Exported for tests. */
export function suspicion(source: string): { text: boolean; attachments: boolean } {
  if (!/[^\u0000-\u007f]/.test(source)) return { text: false, attachments: false }; // pure ASCII survives any text conversion
  const damaged = source.includes('\ufffd') || /\u00c3[\u0080-\u00bf]|\u00e2\u20ac/.test(source); // replacement characters, or UTF-8 that was read as Latin-1
  const charsets = [...source.matchAll(/charset\s*=\s*"?([A-Za-z0-9._-]+)/gi)].map((m) => m[1]!.toLowerCase());
  const otherCharset = charsets.some((c) => c !== 'utf-8' && c !== 'utf8' && c !== 'us-ascii' && c !== 'ascii');
  const binaryPart = /^content-transfer-encoding:\s*binary/im.test(source);
  return { text: damaged || otherCharset, attachments: damaged || otherCharset || binaryPart };
}

export async function parseSource(source: string): Promise<ParsedMessage> {
  const email = await PostalMime.parse(source, { attachmentEncoding: 'arraybuffer' });
  const plain = (email.text ?? '').trim();
  const html = email.html ?? '';
  let text = plain;
  let textFrom: ParsedMessage['textFrom'] = plain === '' ? 'none' : 'plain';
  if (plain === '' && html !== '') {
    text = htmlToText(html);
    textFrom = text === '' ? 'none' : 'html';
  }
  const suspect = suspicion(source);
  return {
    subject: email.subject ?? '',
    from: email.from === undefined ? '' : formatAddress(email.from).join(', '),
    to: (email.to ?? []).flatMap(formatAddress),
    cc: (email.cc ?? []).flatMap(formatAddress),
    date: email.date ?? null,
    messageId: email.messageId ?? null,
    text,
    textFrom,
    attachments: email.attachments.map((a) => ({
      name: a.filename,
      mimeType: a.mimeType,
      inline: a.related === true || a.disposition === 'inline',
      content: typeof a.content === 'string' ? Buffer.from(a.content, 'utf8') : new Uint8Array(a.content),
    })),
    textSuspect: suspect.text,
    attachmentsSuspect: suspect.attachments,
  };
}

/** Headers only (Mail's "all headers"), for messages whose source is not available. */
export async function parseHeaders(headers: string): Promise<Pick<ParsedMessage, 'subject' | 'from' | 'to' | 'cc' | 'date' | 'messageId'>> {
  const m = await parseSource(`${headers.trimEnd()}\r\n\r\n`);
  return { subject: m.subject, from: m.from, to: m.to, cc: m.cc, date: m.date, messageId: m.messageId };
}
