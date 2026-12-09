// What the tools do. Talks to Mail only through the Helper interface, so tests run it against a fake.
import { join } from 'node:path';
import type { Config } from './config.ts';
import { adoptSlotFile, contentMatchesType, createSlot, discardSlot, ensureDir, safeFileName, typeAllowed, writeNewFile } from './files.ts';
import { HelperError } from './helper.ts';
import type { Helper } from './helper.ts';
import { parseHeaders, parseSource } from './mime.ts';
import { WITHHELD_SUBJECT, isSecurityMail } from './security.ts';

/** Mail's local mailboxes are not an AppleScript account; the helper script knows them under this name. */
export const ON_MY_MAC = 'On My Mac';
/** A filtered list asks Mail for offset + limit matches; this bounds that. */
const MAX_SEARCH_WINDOW = 500;

/** An error whose message is safe and useful to show to the model. */
export class ToolError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export interface AccountInfo { name: string; type: string; enabled: boolean; allowed: boolean; note?: string }
export interface Location { account: string; mailbox: string }
export interface MessageRow { id: string; subject: string; sender: string; date: string | null; bytes: number; read: boolean }

interface LoadedAttachment {
  name: string | null;
  mimeType: string;
  bytes: number;
  inline: boolean;
  /** Present when the bytes came out of the message source intact; absent when only Mail can save it. */
  content?: Uint8Array;
  /** 1-based position in Mail's own attachment list, when the list came from Mail. */
  mailIndex?: number;
}

interface Loaded {
  id: number;
  location: Location;
  subject: string;
  from: string;
  to: string[];
  cc: string[];
  date: string | null;
  messageId: string | null;
  text: string;
  textSource: 'plain' | 'html' | 'mail' | 'none';
  attachments: LoadedAttachment[];
}

export type SaveResult =
  | { status: 'saved'; path: string; name: string; bytes: number }
  | { status: 'skipped_security_mail' | 'skipped_type_not_allowed' | 'skipped_too_large' | 'skipped_type_mismatch' | 'attachment_not_found' | 'failed' };

const fold = (s: string): string => s.trim().toLowerCase();
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : -1);
const rows = (v: unknown): unknown[][] => (Array.isArray(v) ? v.filter((r): r is unknown[] => Array.isArray(r)) : []);

export function parseId(id: string | number): number {
  const n = typeof id === 'number' ? id : /^\d+$/.test(id) ? Number(id) : NaN;
  if (!Number.isSafeInteger(n) || n < 0 || n > 2_147_483_647) throw new ToolError('BAD_ID', 'id must be a message id as returned by list_messages (digits only)');
  return n;
}

export class MailService {
  private helper: Helper;
  private config: Config;
  private accounts: { at: number; list: AccountInfo[] } | null = null;
  private locations = new Map<number, Location>();
  private last: Loaded | null = null; // get_message is usually followed by save_attachment on the same message

  constructor(helper: Helper, config: Config) {
    this.helper = helper;
    this.config = config;
  }

  // ---- accounts and mailboxes

  async listAccounts(): Promise<AccountInfo[]> {
    if (this.accounts !== null && Date.now() - this.accounts.at < 300_000) return this.accounts.list;
    const raw = rows(await this.helper.run('accounts'));
    const found = raw.map((r) => ({ name: str(r[0]), type: str(r[1]), enabled: r[2] === true }));
    found.push({ name: ON_MY_MAC, type: 'local', enabled: true });
    const list = found.map((a): AccountInfo => {
      // Mail addresses an account by name: two accounts with one name cannot be told apart, so neither is read.
      const duplicate = found.filter((b) => fold(b.name) === fold(a.name)).length > 1;
      const listed = this.config.accounts === 'all' || this.config.accounts.includes(fold(a.name));
      return { ...a, allowed: listed && !duplicate && a.name !== '', ...(duplicate ? { note: 'name is not unique in Mail' } : {}) };
    });
    this.accounts = { at: Date.now(), list };
    return list;
  }

  private async allowedNames(): Promise<string[]> {
    return (await this.listAccounts()).filter((a) => a.allowed).map((a) => a.name);
  }

  /** The account's name as Mail spells it, or an error. Unknown and not-allowed accounts get the same answer. */
  private async requireAccount(name: string): Promise<string> {
    const hit = (await this.allowedNames()).find((a) => fold(a) === fold(name));
    if (hit === undefined) throw new ToolError('ACCOUNT_NOT_AVAILABLE', `Account "${name}" does not exist or is not enabled for this server. Use list_accounts.`);
    return hit;
  }

  async listMailboxes(account: string): Promise<{ account: string; mailboxes: { name: string; messages: number; unread: number }[] }> {
    const acct = await this.requireAccount(account);
    const raw = rows(await this.helper.run('mailboxes', [acct]));
    return { account: acct, mailboxes: raw.map((r) => ({ name: str(r[0]), messages: num(r[1]), unread: num(r[2]) })) };
  }

  // ---- message lists

  /**
   * Rows of a list. A security mail keeps its row but loses its subject. In a subject search such rows are dropped
   * instead: showing them would confirm that the withheld subject contains the searched words.
   */
  private toRows(account: string, mailbox: string, raw: unknown, dropWithheld = false): MessageRow[] {
    const out: MessageRow[] = [];
    for (const r of rows(raw)) {
      const id = num(r[0]);
      let subject = str(r[1]);
      if (subject === WITHHELD_SUBJECT || (this.config.withholdSecurity && isSecurityMail(subject))) {
        if (dropWithheld) continue;
        subject = WITHHELD_SUBJECT;
      }
      this.remember(id, { account, mailbox });
      out.push({ id: String(id), subject, sender: str(r[2]), date: typeof r[3] === 'string' ? r[3] : null, bytes: num(r[4]), read: r[5] === true });
    }
    return out;
  }

  private remember(id: number, location: Location): void {
    if (this.locations.size >= 5000) this.locations.clear();
    this.locations.set(id, location);
  }

  /** `total` is the mailbox's message count; with a filter it is null and `more` says whether further matches may exist. */
  async listMessages(q: { account: string; mailbox: string; limit: number; offset: number; subjectContains?: string; senderContains?: string }): Promise<{ account: string; mailbox: string; total: number | null; more: boolean; offset: number; messages: MessageRow[] }> {
    const account = await this.requireAccount(q.account);
    const needle = q.subjectContains ?? q.senderContains;
    if (needle !== undefined) {
      if (q.subjectContains !== undefined && q.senderContains !== undefined) throw new ToolError('BAD_FILTER', 'Use subject_contains or sender_contains, not both.');
      const window = q.offset + q.limit;
      if (window > MAX_SEARCH_WINDOW) throw new ToolError('BAD_FILTER', `With a filter, offset + limit must not exceed ${MAX_SEARCH_WINDOW}. Narrow the filter instead.`);
      const bySubject = q.subjectContains !== undefined;
      const out = (await this.helper.run('search', [account, q.mailbox, bySubject ? 'subject' : 'sender', needle, window])) as unknown[];
      const fetched = rows(out[1]).length;
      const messages = this.toRows(account, q.mailbox, out[1], bySubject).slice(q.offset);
      return { account, mailbox: q.mailbox, total: null, more: fetched >= window, offset: q.offset, messages };
    }
    const out = (await this.helper.run('list', [account, q.mailbox, q.offset, q.limit])) as unknown[];
    const total = num(out[0]);
    return { account, mailbox: q.mailbox, total, more: q.offset + q.limit < total, offset: q.offset, messages: this.toRows(account, q.mailbox, out[1]) };
  }

  // ---- one message

  /** Where the message is. Uses account and mailbox when both are given, else what a list returned, else asks Mail. */
  private async locate(id: number, account?: string, mailbox?: string): Promise<Location> {
    if (account !== undefined && mailbox !== undefined) return { account: await this.requireAccount(account), mailbox };
    const known = this.locations.get(id);
    if (known !== undefined && account === undefined) return { account: await this.requireAccount(known.account), mailbox: known.mailbox };
    const where = account !== undefined ? [await this.requireAccount(account)] : await this.allowedNames();
    const hit = (await this.helper.run('locate', [id, where])) as unknown[];
    if (!Array.isArray(hit) || hit.length < 2) throw new ToolError('NOT_FOUND', `No message with id ${id} in the accounts enabled for this server.`);
    const location = { account: await this.requireAccount(str(hit[0])), mailbox: str(hit[1]) };
    this.remember(id, location);
    return location;
  }

  /** The message, or null when the helper itself withheld it as a security mail. */
  private async load(id: number, location: Location): Promise<Loaded | null> {
    try {
      return await this.loadUnguarded(id, location);
    } catch (e) {
      if (e instanceof HelperError && e.code === 'WITHHELD') return null;
      throw e;
    }
  }

  private async loadUnguarded(id: number, location: Location): Promise<Loaded> {
    if (this.last !== null && this.last.id === id && this.last.location.account === location.account && this.last.location.mailbox === location.mailbox) return this.last;
    const { account, mailbox } = location;
    const res = (await this.helper.run('source', [account, mailbox, id, this.config.maxMessageBytes])) as unknown[];
    if (res[0] === 'too_large') {
      throw new ToolError('MESSAGE_TOO_LARGE', `The message is ${num(res[1])} bytes, above the configured limit of ${this.config.maxMessageBytes}.`);
    }
    const source = res[0] === 'ok' ? str(res[2]) : '';
    let loaded: Loaded;
    if (source.trim() !== '') {
      const p = await parseSource(source);
      let text = p.text;
      let textSource: Loaded['textSource'] = p.textFrom;
      if (p.textSuspect || p.textFrom === 'none') {
        // The source's text form cannot be trusted for this message: take the text as Mail renders it.
        const fb = (await this.helper.run('fallback', [account, mailbox, id])) as unknown[];
        const content = str(fb[1]).trim();
        if (content !== '') {
          text = content;
          textSource = 'mail';
        }
      }
      loaded = {
        id, location, subject: p.subject, from: p.from, to: p.to, cc: p.cc, date: p.date, messageId: p.messageId, text, textSource,
        attachments: p.attachments.map((a) => ({ name: a.name, mimeType: a.mimeType, bytes: a.content.length, inline: a.inline, ...(p.attachmentsSuspect ? {} : { content: a.content }) })),
      };
    } else {
      // No source (Mail could not provide it): headers and text as Mail has them, attachments as Mail lists them.
      const fb = (await this.helper.run('fallback', [account, mailbox, id])) as unknown[];
      const h = await parseHeaders(str(fb[0]));
      const text = str(fb[1]).trim();
      const atts = rows(await this.helper.run('attachments', [account, mailbox, id]));
      loaded = {
        id, location, ...h, text, textSource: text === '' ? 'none' : 'mail',
        attachments: atts.map((r, i) => ({ name: str(r[0]) === '' ? null : str(r[0]), mimeType: str(r[1]), bytes: num(r[2]), inline: false, mailIndex: i + 1 })),
      };
    }
    this.last = loaded;
    return loaded;
  }

  private withheld(m: Loaded): boolean {
    return this.config.withholdSecurity && isSecurityMail(m.subject, m.text);
  }

  async getMessage(q: { id: string | number; account?: string; mailbox?: string; maxChars?: number; offsetChars?: number }): Promise<Record<string, unknown>> {
    const id = parseId(q.id);
    const location = await this.locate(id, q.account, q.mailbox);
    const m = await this.load(id, location);
    const head = { id: String(id), account: location.account, mailbox: location.mailbox };
    if (m === null || this.withheld(m)) {
      return { ...head, withheld: 'security_mail', note: 'This looks like a security mail (login code, password reset or sign-in link). Its content is not available through this server.' };
    }
    const max = Math.min(q.maxChars ?? 20_000, this.config.maxBodyChars);
    const offset = q.offsetChars ?? 0;
    const body = m.text.slice(offset, offset + max);
    return {
      ...head,
      subject: m.subject, from: m.from, to: m.to, cc: m.cc, date: m.date, message_id: m.messageId,
      body, body_source: m.textSource, body_chars_total: m.text.length, body_offset: offset, body_truncated: offset + body.length < m.text.length,
      attachments: m.attachments.map((a, index) => ({
        index, name: a.name, type: a.mimeType, bytes: a.bytes, inline: a.inline,
        can_save: this.config.saveAttachments && a.name !== null && typeAllowed(safeFileName(a.name, ''), this.config.attachmentTypes),
      })),
    };
  }

  // ---- attachments

  async saveAttachment(q: { id: string | number; index: number; account?: string; mailbox?: string }): Promise<SaveResult> {
    if (!this.config.saveAttachments) throw new ToolError('SAVING_DISABLED', 'Saving attachments is switched off in this server\'s configuration.');
    const id = parseId(q.id);
    const location = await this.locate(id, q.account, q.mailbox);
    const m = await this.load(id, location);
    if (m === null || this.withheld(m)) return { status: 'skipped_security_mail' };
    const att = m.attachments[q.index];
    if (att === undefined) return { status: 'attachment_not_found' };
    const name = att.name === null ? '' : safeFileName(att.name, '');
    if (!typeAllowed(name, this.config.attachmentTypes)) return { status: 'skipped_type_not_allowed' };
    const dir = ensureDir(this.config.attachmentDir);

    if (att.content !== undefined) {
      if (att.content.length > this.config.attachmentMaxBytes) return { status: 'skipped_too_large' };
      if (contentMatchesType(name, att.content)) {
        return { status: 'saved', path: writeNewFile(dir, name, att.content), name, bytes: att.content.length };
      }
      // The bytes do not look like the type: possibly damaged on the way out of Mail. Let Mail write the file itself.
    }
    const mailIndex = att.mailIndex ?? (await this.mailIndexOf(location, id, m.attachments, q.index));
    if (mailIndex === null) return { status: 'attachment_not_found' };
    return this.saveThroughMail(location, id, mailIndex, att.name!, name, dir);
  }

  /**
   * Position of an attachment in Mail's own list. Mail may list attachments differently from the source (inline
   * images), so the match is: same name, and the same rank among the attachments with that name.
   */
  private async mailIndexOf(location: Location, id: number, parsed: LoadedAttachment[], index: number): Promise<number | null> {
    const name = parsed[index]!.name;
    const rank = parsed.slice(0, index).filter((a) => a.name === name).length;
    const inMail = rows(await this.helper.run('attachments', [location.account, location.mailbox, id]));
    const positions = inMail.map((r, i) => (str(r[0]) === name ? i + 1 : 0)).filter((i) => i > 0);
    return positions[rank] ?? null;
  }

  /** Mail writes the attachment into a fresh slot folder; the file is checked and only then given its final name. */
  private async saveThroughMail(location: Location, id: number, mailIndex: number, originalName: string, name: string, dir: string): Promise<SaveResult> {
    const slot = createSlot(dir);
    const file = join(slot, name);
    try {
      const res = (await this.helper.run('save-attachment', [location.account, location.mailbox, id, mailIndex, originalName, file])) as unknown[];
      if (res[0] !== 'saved') return { status: res[0] === 'attachment_not_found' ? 'attachment_not_found' : 'failed' };
      const adopted = adoptSlotFile(slot, file, dir, this.config.attachmentMaxBytes);
      if (adopted === 'too_large') return { status: 'skipped_too_large' };
      if (adopted === 'type_mismatch') return { status: 'skipped_type_mismatch' };
      if (adopted === 'invalid') return { status: 'failed' };
      return { status: 'saved', path: adopted.path, name, bytes: adopted.bytes };
    } catch (e) {
      if (e instanceof HelperError && e.code === 'WITHHELD') return { status: 'skipped_security_mail' };
      if (e instanceof HelperError && ['AUTOMATION_NOT_GRANTED', 'MAIL_LAUNCH_FAILED', 'ACCOUNT_NOT_ALLOWED', 'SAVE_PATH_REFUSED'].includes(e.code)) throw e;
      return { status: 'failed' };
    } finally {
      discardSlot(slot); // also removes a file that Mail wrote under another name
    }
  }

  // ---- fetch

  /** Without an account: every allowed account, one by one. Mail is never asked to check "all accounts". */
  async checkNewMail(account?: string): Promise<{ status: 'started'; accounts: string[] }> {
    if (!this.config.allowCheck) throw new ToolError('CHECK_DISABLED', 'Checking for new mail is switched off in this server\'s configuration.');
    let accounts: string[];
    if (account !== undefined) {
      accounts = [await this.requireAccount(account)];
      if (accounts[0] === ON_MY_MAC) throw new ToolError('BAD_ACCOUNT', `"${ON_MY_MAC}" has no server to check.`);
    } else {
      accounts = (await this.listAccounts()).filter((a) => a.allowed && a.enabled && a.name !== ON_MY_MAC).map((a) => a.name);
    }
    for (const name of accounts) await this.helper.run('check', [name]);
    return { status: 'started', accounts };
  }
}
