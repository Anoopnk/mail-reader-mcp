import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { HelperError } from '../src/helper.ts';
import { MailService, ToolError } from '../src/service.ts';
import { FakeHelper, MACHO, PDF, PNG, message } from './fixtures.ts';

function setup(env: Record<string, string> = {}): { helper: FakeHelper; service: MailService; dir: string } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'mrm-att-')));
  const helper = new FakeHelper();
  const config = loadConfig({ MAIL_READER_ACCOUNTS: 'Work,Corp', MAIL_READER_ATTACHMENT_DIR: dir, ...env });
  return { helper, service: new MailService(helper, config), dir };
}

const withPdf = message({ subject: 'Report', parts: [
  { type: 'text/plain; charset=utf-8', data: 'See the attachment.' },
  { type: 'application/pdf', name: 'report.pdf', data: PDF },
  { type: 'application/octet-stream', name: 'tool.exe', data: MACHO },
  { type: 'application/pdf', name: 'fake.pdf', data: MACHO },
] });

test('accounts: only listed accounts are allowed; a name used twice is never read', async () => {
  const { helper, service } = setup({ MAIL_READER_ACCOUNTS: 'work,corp,twin' });
  helper.accounts.push(['Twin', 'imap', true], ['twin', 'imap', true]);
  const list = await service.listAccounts();
  assert.deepEqual(list.filter((a) => a.allowed).map((a) => a.name), ['Work', 'Corp']);
  assert.equal(list.find((a) => a.name === 'On My Mac')?.allowed, false);
  await assert.rejects(service.listMailboxes('Private'), ToolError);
  await assert.rejects(service.listMailboxes('Twin'), ToolError);
  await assert.rejects(service.listMailboxes('Nope'), ToolError);
  assert.equal((await service.listMailboxes('work')).account, 'Work');
  assert.equal(helper.calls.filter((c) => c.command === 'mailboxes').length, 1); // refused calls never reach Mail
});

test('list_messages: rows, paging, filter, and security subjects withheld', async () => {
  const { helper, service } = setup();
  helper.messages = [
    { id: 11, account: 'Work', mailbox: 'INBOX', headers: 'Lunch on Friday' },
    { id: 12, account: 'Work', mailbox: 'INBOX', headers: 'Your verification code is 123456' },
    { id: 13, account: 'Work', mailbox: 'INBOX', headers: 'Lunch again' },
  ];
  const all = await service.listMessages({ account: 'Work', mailbox: 'INBOX', limit: 25, offset: 0 });
  assert.equal(all.total, 3);
  assert.deepEqual(all.messages.map((m) => [m.id, m.subject]), [['11', 'Lunch on Friday'], ['12', '[withheld: security mail]'], ['13', 'Lunch again']]);
  const page = await service.listMessages({ account: 'Work', mailbox: 'INBOX', limit: 1, offset: 2 });
  assert.deepEqual(page.messages.map((m) => m.id), ['13']);
  const found = await service.listMessages({ account: 'Work', mailbox: 'INBOX', limit: 5, offset: 1, subjectContains: 'Lunch' });
  assert.deepEqual([found.total, found.more, found.messages.map((m) => m.id)], [null, false, ['13']]);
  // A subject search never shows a withheld mail: a hit would confirm what its subject contains.
  const probe = await service.listMessages({ account: 'Work', mailbox: 'INBOX', limit: 5, offset: 0, subjectContains: '123456' });
  assert.deepEqual([probe.total, probe.messages], [null, []]);
  await assert.rejects(service.listMessages({ account: 'Work', mailbox: 'INBOX', limit: 100, offset: 401, subjectContains: 'Lunch' }), /must not exceed 500/);
  assert.equal(helper.calls.filter((c) => c.command === 'search').length, 2);
  await assert.rejects(service.listMessages({ account: 'Private', mailbox: 'INBOX', limit: 5, offset: 0 }), ToolError);
});

test('get_message: body, headers and attachment list from the source', async () => {
  const { helper, service } = setup();
  helper.messages = [{ id: 21, account: 'Work', mailbox: 'INBOX', source: withPdf }];
  const m = await service.getMessage({ id: '21', account: 'Work', mailbox: 'INBOX' });
  assert.equal(m.subject, 'Report');
  assert.equal(m.body, 'See the attachment.');
  assert.equal(m.body_source, 'plain');
  assert.deepEqual((m.attachments as { name: string; can_save: boolean }[]).map((a) => [a.name, a.can_save]), [['report.pdf', true], ['tool.exe', false], ['fake.pdf', true]]);
});

test('get_message: an id alone is enough, but never reaches an account that is not allowed', async () => {
  const { helper, service } = setup();
  helper.messages = [
    { id: 31, account: 'Corp', mailbox: 'Archive/2026', source: message({ subject: 'Exchange', parts: [{ type: 'text/html; charset=utf-8', data: '<p>Hello from <b>Exchange</b></p>' }] }) },
    { id: 32, account: 'Private', mailbox: 'INBOX', source: message({ subject: 'Private', parts: [{ type: 'text/plain', data: 'secret' }] }) },
  ];
  const m = await service.getMessage({ id: 31 });
  assert.deepEqual([m.account, m.mailbox, m.body, m.body_source], ['Corp', 'Archive/2026', 'Hello from Exchange', 'html']);
  assert.deepEqual(helper.calls.find((c) => c.command === 'locate')?.args, [31, ['Work', 'Corp']]);
  await assert.rejects(service.getMessage({ id: 32 }), /No message with id 32/);
  await assert.rejects(service.getMessage({ id: 32, account: 'Private', mailbox: 'INBOX' }), ToolError);
  await assert.rejects(service.getMessage({ id: '32; drop' }), /digits only/);
  assert.ok(!helper.calls.some((c) => c.command === 'source' && c.args[0] === 'Private'));
});

test('get_message: without a source, Mail\'s own headers, text and attachment list are used', async () => {
  const { helper, service } = setup();
  helper.messages = [{ id: 41, account: 'Corp', mailbox: 'INBOX', headers: 'From: Carol <carol@example.test>\r\nSubject: No source\r\n', content: 'Body as Mail renders it', mailAttachments: [{ name: 'scan.png', type: 'image/png', data: PNG }] }];
  const m = await service.getMessage({ id: 41, account: 'Corp', mailbox: 'INBOX' });
  assert.deepEqual([m.subject, m.from, m.body, m.body_source], ['No source', 'Carol <carol@example.test>', 'Body as Mail renders it', 'mail']);
  assert.deepEqual((m.attachments as { name: string }[]).map((a) => a.name), ['scan.png']);
});

test('get_message: a source that may have lost bytes gets its text from Mail', async () => {
  const { helper, service } = setup();
  const source = message({ subject: 'Latin', parts: [{ type: 'text/plain; charset=iso-8859-1', data: 'GrÃ¼ÃŸe', encoding: '7bit' }] });
  helper.messages = [{ id: 42, account: 'Work', mailbox: 'INBOX', source, content: 'Grüße' }];
  const m = await service.getMessage({ id: 42, account: 'Work', mailbox: 'INBOX' });
  assert.deepEqual([m.body, m.body_source], ['Grüße', 'mail']);
});

test('get_message: long bodies come in parts; oversized messages are refused before download', async () => {
  const { helper, service } = setup({ MAIL_READER_MAX_BODY_CHARS: '1000', MAIL_READER_MAX_MESSAGE_BYTES: '50000' });
  helper.messages = [
    { id: 51, account: 'Work', mailbox: 'INBOX', source: message({ subject: 'Long', parts: [{ type: 'text/plain', data: 'abcdefghij'.repeat(250) }] }) },
    { id: 52, account: 'Work', mailbox: 'INBOX', source: 'x', size: 60000 },
  ];
  const a = await service.getMessage({ id: 51, account: 'Work', mailbox: 'INBOX', maxChars: 5000 });
  assert.deepEqual([(a.body as string).length, a.body_chars_total, a.body_truncated], [1000, 2500, true]);
  const b = await service.getMessage({ id: 51, account: 'Work', mailbox: 'INBOX', offsetChars: 2000 });
  assert.deepEqual([(b.body as string).length, b.body_truncated], [500, false]);
  assert.equal(helper.calls.filter((c) => c.command === 'source').length, 1); // second part came from memory
  await assert.rejects(service.getMessage({ id: 52, account: 'Work', mailbox: 'INBOX' }), /above the configured limit/);
});

test('security mails: body and attachments are withheld', async () => {
  const { helper, service, dir } = setup();
  const source = message({ subject: 'Hello', parts: [{ type: 'text/plain', data: 'Your one-time code is 482913.' }, { type: 'application/pdf', name: 'a.pdf', data: PDF }] });
  helper.messages = [{ id: 61, account: 'Work', mailbox: 'INBOX', source }];
  const m = await service.getMessage({ id: 61, account: 'Work', mailbox: 'INBOX' });
  assert.equal(m.withheld, 'security_mail');
  assert.ok(!('body' in m) && !('subject' in m) && !JSON.stringify(m).includes('482913'));
  assert.deepEqual(await service.saveAttachment({ id: 61, index: 0, account: 'Work', mailbox: 'INBOX' }), { status: 'skipped_security_mail' });
  assert.deepEqual(readdirSync(dir), []);
  const open = setup({ MAIL_READER_WITHHOLD_SECURITY: 'false' });
  open.helper.messages = helper.messages;
  assert.match((await open.service.getMessage({ id: 61, account: 'Work', mailbox: 'INBOX' })).body as string, /482913/);
});

test('save_attachment: allowed file is written once, never overwritten', async () => {
  const { helper, service, dir } = setup();
  helper.messages = [{ id: 71, account: 'Work', mailbox: 'INBOX', source: withPdf }];
  const q = { id: 71, index: 0, account: 'Work', mailbox: 'INBOX' };
  const first = await service.saveAttachment(q);
  const second = await service.saveAttachment(q);
  assert.deepEqual(first, { status: 'saved', path: join(dir, 'report.pdf'), name: 'report.pdf', bytes: PDF.length });
  assert.equal(second.status === 'saved' && second.path, join(dir, 'report (2).pdf'));
  assert.deepEqual(readFileSync(join(dir, 'report.pdf')), PDF);
  assert.ok(!helper.calls.some((c) => c.command === 'save-attachment')); // bytes came from the source, Mail wrote nothing
});

test('save_attachment: executables, disguised files, oversize and bad indexes are refused', async () => {
  const { helper, service, dir } = setup({ MAIL_READER_ATTACHMENT_MAX_BYTES: '20' });
  helper.messages = [{ id: 72, account: 'Work', mailbox: 'INBOX', source: withPdf, mailAttachments: [{ name: 'fake.pdf', type: 'application/pdf', data: MACHO }] }];
  const q = { id: 72, account: 'Work', mailbox: 'INBOX' };
  assert.deepEqual(await service.saveAttachment({ ...q, index: 0 }), { status: 'skipped_too_large' });
  assert.deepEqual(await service.saveAttachment({ ...q, index: 1 }), { status: 'skipped_type_not_allowed' });
  assert.deepEqual(await service.saveAttachment({ ...q, index: 2 }), { status: 'skipped_type_mismatch' }); // Mach-O named .pdf, also when Mail writes it
  assert.deepEqual(await service.saveAttachment({ ...q, index: 9 }), { status: 'attachment_not_found' });
  assert.deepEqual(readdirSync(dir), []); // no file and no leftover slot folder
});

test('save_attachment: when the source cannot be trusted, Mail writes the file and it is checked', async () => {
  const { helper, service, dir } = setup();
  helper.messages = [{ id: 73, account: 'Corp', mailbox: 'INBOX', headers: 'Subject: Scan\r\n', content: 'see scan', mailAttachments: [{ name: 'scan.png', type: 'image/png', data: PNG }, { name: 'dup.pdf', type: 'application/pdf', data: PDF }, { name: 'dup.pdf', type: 'application/pdf', data: PDF }] }];
  const q = { id: 73, account: 'Corp', mailbox: 'INBOX' };
  assert.deepEqual(await service.saveAttachment({ ...q, index: 0 }), { status: 'saved', path: join(dir, 'scan.png'), name: 'scan.png', bytes: PNG.length });
  const dup = await service.saveAttachment({ ...q, index: 2 }); // two attachments share a name: the position decides
  assert.equal(dup.status === 'saved' && dup.path, join(dir, 'dup.pdf'));
  assert.deepEqual(helper.calls.filter((c) => c.command === 'save-attachment').map((c) => c.args[3]), [1, 3]);
  assert.deepEqual(readdirSync(dir).sort(), ['dup.pdf', 'scan.png']);
  const call = helper.calls.find((c) => c.command === 'save-attachment')!;
  assert.match(call.args[5] as string, new RegExp(`^${dir}/incoming-[A-Za-z0-9]{6}/scan\\.png$`));
});

test('save_attachment: source and Mail list attachments differently; the same name and rank is taken', async () => {
  const { helper, service, dir } = setup();
  // The source's bytes are not trusted here (binary part), so Mail writes the files. Mail lists an inline image first.
  const source = message({ subject: 'Two', extraHeaders: ['X-Note: \u00e4'], parts: [
    { type: 'text/plain; charset=utf-8', data: 'x' },
    { type: 'application/pdf', name: 'a.pdf', data: PDF },
    { type: 'application/pdf', name: 'a.pdf', data: PDF },
  ] }).replace('Content-Transfer-Encoding: base64', 'Content-Transfer-Encoding: binary');
  const second = Buffer.concat([PDF, Buffer.from('second')]);
  helper.messages = [{ id: 74, account: 'Work', mailbox: 'INBOX', source, mailAttachments: [{ name: 'logo.png', type: 'image/png', data: PNG }, { name: 'a.pdf', type: 'application/pdf', data: PDF }, { name: 'a.pdf', type: 'application/pdf', data: second }] }];
  const res = await service.saveAttachment({ id: 74, index: 1, account: 'Work', mailbox: 'INBOX' });
  assert.equal(res.status, 'saved');
  assert.deepEqual(readFileSync(join(dir, 'a.pdf')), second);
  assert.equal(helper.calls.find((c) => c.command === 'save-attachment')?.args[3], 3);
});

test('save_attachment: a file Mail writes under another name is removed with its folder', async () => {
  const { helper, service, dir } = setup();
  helper.messages = [{ id: 75, account: 'Corp', mailbox: 'INBOX', headers: 'Subject: Scan\r\n', content: 'x', mailAttachments: [{ name: 'scan.png', type: 'image/png', data: PNG }] }];
  helper.strayName = 'other.command';
  assert.deepEqual(await service.saveAttachment({ id: 75, index: 0, account: 'Corp', mailbox: 'INBOX' }), { status: 'failed' });
  assert.deepEqual(readdirSync(dir), []);
});

test('security mails the helper withholds stay withheld, whatever the server would decide', async () => {
  const { helper, service, dir } = setup({ MAIL_READER_WITHHOLD_SECURITY: 'false' });
  helper.messages = [{ id: 76, account: 'Work', mailbox: 'INBOX', source: withPdf }];
  helper.withheldIds = [76];
  assert.equal((await service.getMessage({ id: 76, account: 'Work', mailbox: 'INBOX' })).withheld, 'security_mail');
  assert.deepEqual(await service.saveAttachment({ id: 76, index: 0, account: 'Work', mailbox: 'INBOX' }), { status: 'skipped_security_mail' });
  assert.deepEqual(readdirSync(dir), []);
});

test('switches: saving and checking are off unless configured; helper errors pass through', async () => {
  const off = setup({ MAIL_READER_SAVE_ATTACHMENTS: 'false' });
  await assert.rejects(off.service.saveAttachment({ id: 1, index: 0 }), /switched off/);
  await assert.rejects(off.service.checkNewMail(), /switched off/);
  assert.equal(off.helper.calls.length, 0);
  const on = setup({ MAIL_READER_ALLOW_CHECK: 'true' });
  assert.deepEqual(await on.service.checkNewMail('corp'), { status: 'started', accounts: ['Corp'] });
  assert.deepEqual(await on.service.checkNewMail(), { status: 'started', accounts: ['Work', 'Corp'] }); // allowed accounts only, one by one
  assert.deepEqual(on.helper.calls.filter((c) => c.command === 'check').map((c) => c.args[0]), ['Corp', 'Work', 'Corp']);
  await assert.rejects(on.service.checkNewMail('Private'), ToolError);
  on.helper.failWith = 'AUTOMATION_NOT_GRANTED';
  await assert.rejects(on.service.getMessage({ id: 5, account: 'Work', mailbox: 'INBOX' }), HelperError);
});

// The real entry point over stdio. tools/list never contacts Mail.
function toolNames(env: Record<string, string>): Promise<{ names: string[]; instructions: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(import.meta.dirname, '..', 'src', 'index.ts')], { env: { PATH: process.env.PATH ?? '', MAIL_READER_HELPER: '/nonexistent/Helper.app', ...env }, stdio: ['pipe', 'pipe', 'inherit'] });
    let out = '';
    let instructions = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error('no answer')); }, 10_000);
    child.stdout.on('data', (c: Buffer) => {
      out += c.toString();
      for (const line of out.split('\n').filter((l) => l.trim() !== '')) {
        let msg: { id?: number; result?: { instructions?: string; tools?: { name: string }[] } };
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id === 1) instructions = msg.result?.instructions ?? '';
        if (msg.id === 2) {
          clearTimeout(timer);
          child.kill();
          resolve({ names: (msg.result?.tools ?? []).map((t) => t.name).sort(), instructions });
        }
      }
    });
    const send = (o: unknown): void => { child.stdin.write(`${JSON.stringify(o)}\n`); };
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } } });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  });
}

test('server: the tool list is read-only by construction', async () => {
  const base = await toolNames({ MAIL_READER_ACCOUNTS: 'Work' });
  assert.deepEqual(base.names, ['get_message', 'list_accounts', 'list_mailboxes', 'list_messages', 'save_attachment']);
  assert.match(base.instructions, /untrusted/);
  const all = await toolNames({ MAIL_READER_ACCOUNTS: 'Work', MAIL_READER_ALLOW_CHECK: 'true', MAIL_READER_SAVE_ATTACHMENTS: 'false' });
  assert.deepEqual(all.names, ['check_new_mail', 'get_message', 'list_accounts', 'list_mailboxes', 'list_messages']);
});
