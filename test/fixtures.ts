// Synthetic messages only. Nothing here comes from a real mailbox.
import type { Helper } from '../src/helper.ts';
import { HelperError } from '../src/helper.ts';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n', 'latin1');
export const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 73, 72, 68, 82]);
/** A ZIP local file header whose first entry is `entry`, as Office files have. */
export const zipWith = (entry: string): Buffer => Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04, 20, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, entry.length, 0, 0, 0]), Buffer.from(entry, 'latin1')]);
export const MACHO = Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 7, 0, 0, 1, 3, 0, 0, 0]);

export interface Part { type: string; name?: string; data: Buffer | string; inline?: boolean; encoding?: 'base64' | '7bit' | 'quoted-printable' }

function part(p: Part): string {
  const enc = p.encoding ?? (typeof p.data === 'string' ? '7bit' : 'base64');
  const body = enc === 'base64' ? Buffer.from(p.data).toString('base64').replace(/(.{76})/g, '$1\r\n') : String(p.data);
  const head = [`Content-Type: ${p.type}${p.name ? `; name="${p.name}"` : ''}`, `Content-Transfer-Encoding: ${enc}`];
  if (p.name) head.push(`Content-Disposition: ${p.inline ? 'inline' : 'attachment'}; filename="${p.name}"`);
  return `${head.join('\r\n')}\r\n\r\n${body}\r\n`;
}

export function message(o: { subject: string; from?: string; to?: string; parts: Part[]; extraHeaders?: string[] }): string {
  const head = [
    `From: ${o.from ?? 'Alice Example <alice@example.test>'}`,
    `To: ${o.to ?? 'Bob Example <bob@example.test>'}`,
    `Subject: ${o.subject}`,
    'Date: Tue, 01 Dec 2026 10:00:00 +0000',
    'Message-ID: <fixture-1@example.test>',
    'MIME-Version: 1.0',
    ...(o.extraHeaders ?? []),
  ];
  if (o.parts.length === 1 && o.parts[0]!.name === undefined) return `${head.join('\r\n')}\r\n${part(o.parts[0]!)}`;
  const b = 'BOUNDARY-fixture';
  return `${head.join('\r\n')}\r\nContent-Type: multipart/mixed; boundary="${b}"\r\n\r\n${o.parts.map((p) => `--${b}\r\n${part(p)}`).join('')}--${b}--\r\n`;
}

export interface FakeMessage { id: number; account: string; mailbox: string; source?: string; size?: number; headers?: string; content?: string; mailAttachments?: { name: string; type: string; data: Buffer }[] }

/** Stands in for the helper app: answers the same commands from a list of synthetic messages. */
export class FakeHelper implements Helper {
  accounts: [string, string, boolean][] = [['Work', 'imap', true], ['Corp', 'unknown', true], ['Private', 'imap', true]];
  messages: FakeMessage[] = [];
  calls: { command: string; args: unknown[] }[] = [];
  failWith: string | null = null;
  /** Makes "Mail" write the attachment under this name instead of the requested one. */
  strayName: string | null = null;
  /** Ids the helper itself withholds as security mails. */
  withheldIds: number[] = [];

  private find(a: unknown[]): FakeMessage {
    const m = this.messages.find((x) => x.account === a[0] && x.mailbox === a[1] && x.id === a[2]);
    if (m === undefined) throw new HelperError('NOT_FOUND');
    return m;
  }

  async run(command: string, args: unknown[] = []): Promise<unknown> {
    this.calls.push({ command, args });
    if (this.failWith !== null) throw new HelperError(this.failWith);
    if (['source', 'fallback', 'attachments', 'save-attachment'].includes(command) && this.withheldIds.includes(args[2] as number)) throw new HelperError('WITHHELD');
    switch (command) {
      case 'accounts': return this.accounts;
      case 'mailboxes': return [['INBOX', 2, 1], ['Archive/2026', 0, 0]];
      case 'list': {
        const all = this.messages.filter((m) => m.account === args[0] && m.mailbox === args[1]);
        const page = all.slice(args[2] as number, (args[2] as number) + (args[3] as number));
        return [all.length, page.map((m) => [m.id, m.headers ?? `subject ${m.id}`, 'Alice <alice@example.test>', '2026-12-01T10:00:00Z', m.size ?? 100, false])];
      }
      case 'search': {
        const hits = this.messages.filter((m) => m.account === args[0] && m.mailbox === args[1] && (m.headers ?? '').includes(args[3] as string));
        return [hits.length, hits.slice(0, args[4] as number).map((m) => [m.id, m.headers ?? '', 'Alice <alice@example.test>', '2026-12-01T10:00:00Z', 100, true])];
      }
      case 'locate': {
        const m = this.messages.find((x) => x.id === args[0] && (args[1] as string[]).includes(x.account));
        return m === undefined ? [] : [m.account, m.mailbox];
      }
      case 'source': {
        const m = this.find(args);
        const size = m.size ?? (m.source ?? '').length;
        if (size > (args[3] as number)) return ['too_large', size];
        return m.source === undefined ? ['no_source', size] : ['ok', size, m.source];
      }
      case 'fallback': {
        const m = this.find(args);
        return [m.headers ?? '', m.content ?? ''];
      }
      case 'attachments': return (this.find(args).mailAttachments ?? []).map((a) => [a.name, a.type, a.data.length, true]);
      case 'save-attachment': {
        const att = (this.find(args).mailAttachments ?? [])[(args[3] as number) - 1];
        if (att === undefined || att.name !== args[4]) return ['attachment_not_found'];
        const target = this.strayName === null ? (args[5] as string) : join(dirname(args[5] as string), this.strayName);
        writeFileSync(target, att.data, { flag: 'wx' });
        return ['saved'];
      }
      case 'check': return ['started'];
      default: throw new HelperError('UNKNOWN_COMMAND');
    }
  }
}
