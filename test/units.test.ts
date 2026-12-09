import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ConfigError, loadConfig } from '../src/config.ts';
import { adoptSlotFile, contentMatchesType, createSlot, discardSlot, slotIsSound, extensionOf, safeFileName, typeAllowed, writeNewFile, DEFAULT_ATTACHMENT_TYPES } from '../src/files.ts';
import { htmlToText, parseHeaders, parseSource, suspicion } from '../src/mime.ts';
import { isSecurityMail } from '../src/security.ts';
import { MACHO, PDF, PNG, message, zipWith } from './fixtures.ts';

const tmp = (): string => realpathSync(mkdtempSync(join(tmpdir(), 'mrm-test-')));

test('config: accounts are required and defaults are safe', () => {
  assert.throws(() => loadConfig({}), ConfigError);
  assert.throws(() => loadConfig({ MAIL_READER_ACCOUNTS: ' , ' }), ConfigError);
  assert.throws(() => loadConfig({ MAIL_READER_ACCOUNTS: 'Work,*' }), ConfigError);
  const c = loadConfig({ MAIL_READER_ACCOUNTS: 'Work, Corp' }, '/Users/x');
  assert.deepEqual(c.accounts, ['work', 'corp']);
  assert.equal(c.attachmentDir, '/Users/x/Documents/MailAttachments');
  assert.equal(c.allowCheck, false);
  assert.deepEqual([c.attachmentMaxBytes, c.maxMessageBytes], [20 * 1024 * 1024, 30 * 1024 * 1024]);
  assert.equal(c.withholdSecurity, true);
  assert.equal(loadConfig({ MAIL_READER_ACCOUNTS: '*' }).accounts, 'all');
});

test('config: bad values are refused, executables can never be allowed', () => {
  const base = { MAIL_READER_ACCOUNTS: 'Work' };
  assert.throws(() => loadConfig({ ...base, MAIL_READER_ATTACHMENT_TYPES: 'pdf,sh' }), /never allowed/);
  assert.throws(() => loadConfig({ ...base, MAIL_READER_ATTACHMENT_TYPES: 'pdf,../x' }), ConfigError);
  assert.throws(() => loadConfig({ ...base, MAIL_READER_ATTACHMENT_DIR: 'relative/dir' }), ConfigError);
  assert.throws(() => loadConfig({ ...base, MAIL_READER_ALLOW_CHECK: 'yes' }), ConfigError);
  assert.throws(() => loadConfig({ ...base, MAIL_READER_ATTACHMENT_MAX_BYTES: '-5' }), ConfigError);
  assert.deepEqual(loadConfig({ ...base, MAIL_READER_ATTACHMENT_TYPES: '.PDF, zip' }).attachmentTypes, ['pdf', 'zip']);
});

test('files: names are made safe', () => {
  assert.equal(safeFileName('../../etc/passwd', 'x'), '.._.._etc_passwd'.replace(/^\.+/, ''));
  assert.equal(safeFileName('a/b\\c:d.pdf', 'x'), 'a_b_c_d.pdf');
  assert.equal(safeFileName('.hidden.pdf', 'x'), 'hidden.pdf');
  assert.equal(safeFileName('...', 'fallback'), 'fallback');
  assert.equal(safeFileName('line\nbreak.pdf', 'x'), 'line_break.pdf');
  assert.equal(safeFileName('invoice\u202efdp.exe', 'x'), 'invoice_fdp.exe'); // right-to-left override trick
  const long = safeFileName(`${'ä'.repeat(300)}.pdf`, 'x');
  assert.ok(Buffer.byteLength(long) <= 200 && long.endsWith('.pdf'));
});

test('files: type allowlist looks at the last extension only', () => {
  const t = DEFAULT_ATTACHMENT_TYPES;
  assert.equal(extensionOf('a.tar.GZ'), 'gz');
  assert.ok(typeAllowed('report.PDF', t));
  assert.ok(!typeAllowed('report.pdf.exe', t));
  assert.ok(!typeAllowed('report', t));
  assert.ok(!typeAllowed('run.sh', [...t, 'sh'])); // never allowed, whatever the list says
  assert.ok(!typeAllowed('page.html', t));
});

test('files: content must fit the extension; programs are refused under any name', () => {
  assert.ok(contentMatchesType('a.pdf', PDF));
  assert.ok(contentMatchesType('a.png', PNG));
  assert.ok(!contentMatchesType('a.pdf', PNG));
  assert.ok(!contentMatchesType('a.pdf', MACHO));
  assert.ok(!contentMatchesType('a.txt', MACHO));
  assert.ok(!contentMatchesType('a.txt', Buffer.from('#!/bin/sh\nrm -rf ~\n')));
  assert.ok(!contentMatchesType('a.csv', Buffer.from('MZ\u0090\u0000')));
  assert.ok(contentMatchesType('a.csv', Buffer.from('a;b\n1;2\n')));
  assert.ok(!contentMatchesType('a.txt', Buffer.from([65, 0, 66])));
  // Office files: a ZIP alone is not enough, it must hold the part every such file has.
  assert.ok(contentMatchesType('a.docx', zipWith('[Content_Types].xml')));
  assert.ok(!contentMatchesType('a.docx', zipWith('payload.command')));
  assert.ok(contentMatchesType('a.odt', zipWith('mimetypeapplication/vnd.oasis.opendocument.text')));
  assert.ok(!contentMatchesType('a.ods', zipWith('[Content_Types].xml')));
});

test('files: writing never overwrites and does not follow a symlink', () => {
  const dir = tmp();
  const first = writeNewFile(dir, 'a.pdf', PDF);
  const second = writeNewFile(dir, 'a.pdf', PNG);
  assert.equal(first, join(dir, 'a.pdf'));
  assert.equal(second, join(dir, 'a (2).pdf'));
  assert.deepEqual(readFileSync(first), PDF);
  const outside = join(tmp(), 'victim.txt');
  writeFileSync(outside, 'keep');
  symlinkSync(outside, join(dir, 'link.txt'));
  const third = writeNewFile(dir, 'link.txt', Buffer.from('new'));
  assert.equal(third, join(dir, 'link (2).txt'));
  assert.equal(readFileSync(outside, 'utf8'), 'keep');
});

test('files: a file written by Mail is checked before it gets its final name', () => {
  const dir = tmp();
  const ok = createSlot(dir);
  writeFileSync(join(ok, 'a.pdf'), PDF);
  const adopted = adoptSlotFile(ok, join(ok, 'a.pdf'), dir, 1000);
  assert.deepEqual(adopted, { path: join(dir, 'a.pdf'), bytes: PDF.length });
  discardSlot(ok);
  assert.ok(!existsSync(ok) && existsSync(join(dir, 'a.pdf')));

  const bad = createSlot(dir);
  writeFileSync(join(bad, 'b.pdf'), MACHO);
  assert.equal(adoptSlotFile(bad, join(bad, 'b.pdf'), dir, 1000), 'type_mismatch');
  assert.equal(adoptSlotFile(bad, join(bad, 'b.pdf'), dir, 4), 'too_large');
  symlinkSync(join(dir, 'a.pdf'), join(bad, 'c.pdf'));
  assert.equal(adoptSlotFile(bad, join(bad, 'c.pdf'), dir, 1000), 'invalid');
  assert.equal(adoptSlotFile(bad, join(bad, 'missing.pdf'), dir, 1000), 'invalid');
  assert.deepEqual(readdirSync(dir).filter((n) => !n.startsWith('incoming-')), ['a.pdf']);
  discardSlot(bad); // removes the slot with everything Mail left in it
  assert.deepEqual(readdirSync(dir), ['a.pdf']);
  discardSlot(dir); // not a slot: untouched
  assert.deepEqual(readFileSync(join(dir, 'a.pdf')), PDF);
});

test('files: a slot that was replaced by a symbolic link is refused and nothing behind it is touched', () => {
  const dir = tmp();
  const outside = tmp();
  writeFileSync(join(outside, 'CLAUDE.md'), 'keep');
  const slot = createSlot(dir);
  assert.ok(slotIsSound(slot, dir));
  chmodSync(slot, 0o755);
  assert.ok(!slotIsSound(slot, dir)); // wrong mode
  chmodSync(slot, 0o700);
  rmdirSync(slot);
  symlinkSync(outside, slot); // the attack: same name, now a link to another folder
  assert.ok(!slotIsSound(slot, dir));
  writeFileSync(join(outside, 'a.pdf'), PDF); // what Mail would have written through the link
  assert.equal(adoptSlotFile(slot, join(slot, 'a.pdf'), dir, 1000), 'invalid');
  discardSlot(slot);
  assert.deepEqual(readdirSync(dir), []);
  assert.deepEqual(readdirSync(outside).sort(), ['CLAUDE.md', 'a.pdf']); // only the link is gone
  const stray = join(tmp(), 'incoming-abc123');
  mkdirSync(stray, { mode: 0o700 });
  assert.ok(!slotIsSound(stray, dir)); // a real folder, but not in the attachment folder
});

test('security: codes, resets and sign-in links are recognised; ordinary mail is not', () => {
  assert.ok(isSecurityMail('Your verification code'));
  assert.ok(isSecurityMail('Ihr Bestätigungscode'));
  assert.ok(isSecurityMail('Code: 482 913'));
  assert.ok(isSecurityMail('Hello', 'Click here to reset your password.'));
  assert.ok(isSecurityMail('Hello', 'Use the one-time code 123456 to sign in.'));
  assert.ok(!isSecurityMail('Lunch on Friday?', 'See you at 12:30 in room 4711.'));
  assert.ok(!isSecurityMail('Invoice 2026-1234', 'Please find the invoice attached.'));
  assert.ok(!isSecurityMail('Zip code change'));
});

test('mime: plain text, headers and addresses', async () => {
  const m = await parseSource(message({ subject: '=?UTF-8?B?R3LDvMOfZQ==?=', parts: [{ type: 'text/plain; charset=utf-8', data: 'Hello Bob,\r\nsee you.\r\n' }] }));
  assert.equal(m.subject, 'Grüße');
  assert.equal(m.from, 'Alice Example <alice@example.test>');
  assert.deepEqual(m.to, ['Bob Example <bob@example.test>']);
  assert.equal(m.text, 'Hello Bob,\nsee you.');
  assert.equal(m.textFrom, 'plain');
  assert.equal(m.messageId, '<fixture-1@example.test>');
  assert.ok(!m.textSuspect && !m.attachmentsSuspect);
});

test('mime: HTML-only mail becomes text; scripts and images are dropped', async () => {
  const html = '<html><head><style>p{color:red}</style><script>alert(1)</script></head><body><h1>Offer</h1><p>Dear <b>Bob</b>,<br>visit <a href="https://example.test/x">our page</a>.</p><img src="cid:logo" alt="logo"><table><tr><td>A</td><td>B</td></tr></table></body></html>';
  const m = await parseSource(message({ subject: 'html', parts: [{ type: 'text/html; charset=utf-8', data: html }] }));
  assert.equal(m.textFrom, 'html');
  assert.match(m.text, /OFFER/);
  assert.match(m.text, /Dear Bob,\nvisit our page \[https:\/\/example\.test\/x\]/);
  assert.doesNotMatch(m.text, /alert|color:red|cid:logo|</);
  assert.equal(htmlToText('<p>a &amp; b</p>'), 'a & b');
});

test('mime: quoted-printable and base64 parts decode; attachments keep their bytes', async () => {
  const m = await parseSource(message({ subject: 'att', parts: [
    { type: 'text/plain; charset=utf-8', data: 'Gr=C3=BC=C3=9Fe aus K=C3=B6ln', encoding: 'quoted-printable' },
    { type: 'application/pdf', name: 'report.pdf', data: PDF },
    { type: 'image/png', name: 'logo.png', data: PNG, inline: true },
  ] }));
  assert.equal(m.text, 'Grüße aus Köln');
  assert.deepEqual(m.attachments.map((a) => [a.name, a.mimeType, a.inline, a.content.length]), [['report.pdf', 'application/pdf', false, PDF.length], ['logo.png', 'image/png', true, PNG.length]]);
  assert.deepEqual(Buffer.from(m.attachments[0]!.content), PDF);
  assert.ok(!m.attachmentsSuspect); // source is pure ASCII
});

test('mime: sources that may have lost bytes on the way out of Mail are flagged', () => {
  assert.deepEqual(suspicion('Subject: a\r\n\r\nplain ascii'), { text: false, attachments: false });
  assert.deepEqual(suspicion('Content-Type: text/plain; charset=utf-8\r\n\r\nGrüße'), { text: false, attachments: false });
  assert.deepEqual(suspicion('Content-Type: text/plain; charset="iso-8859-1"\r\n\r\nGrüße'), { text: true, attachments: true });
  assert.deepEqual(suspicion('Content-Type: text/plain; charset=utf-8\r\n\r\nGrÃ¼ÃŸe'), { text: true, attachments: true });
  assert.deepEqual(suspicion('Content-Type: text/plain; charset=utf-8\r\n\r\nbad \ufffd byte'), { text: true, attachments: true });
  assert.deepEqual(suspicion('Content-Type: text/plain; charset=utf-8\r\n\r\nö\r\n--b\r\nContent-Transfer-Encoding: binary\r\n\r\nx'), { text: false, attachments: true });
  assert.deepEqual(suspicion('Content-Type: text/plain; charset=iso-8859-1\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\nGr=FC=DFe'), { text: false, attachments: false });
});

test('mime: headers alone can be parsed', async () => {
  const h = await parseHeaders('From: Carol <carol@example.test>\r\nTo: bob@example.test\r\nSubject: Only headers\r\nDate: Tue, 01 Dec 2026 10:00:00 +0000\r\n');
  assert.equal(h.subject, 'Only headers');
  assert.equal(h.from, 'Carol <carol@example.test>');
  assert.deepEqual(h.to, ['bob@example.test']);
});
