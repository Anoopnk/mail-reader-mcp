// Tests of the real helper app, built here with a test policy. Only commands that are refused or answered BEFORE
// the helper would contact Mail are run; none of them reaches Mail.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { before, test } from 'node:test';
import { AppHelper, HelperError } from '../src/helper.ts';
import { isSecurityMail } from '../src/security.ts';

const root = join(import.meta.dirname, '..');
const work = realpathSync(mkdtempSync(join(tmpdir(), 'mrm-helper-')));
const attachmentDir = join(work, 'attachments');
const app = join(work, 'build', 'Mail Reader MCP Helper.app');
const exe = join(app, 'Contents', 'MacOS', 'mail-reader-helper');
const canBuild = existsSync('/Library/Developer/CommandLineTools/usr/bin/swiftc');
const skip = canBuild ? false : 'needs the Xcode command line tools';

function run(command: string, args: unknown[], env: NodeJS.ProcessEnv = {}): { ok: boolean; code?: string; result?: unknown } {
  const out = spawnSync(exe, [command], { input: JSON.stringify({ args }), env: { ...process.env, ...env }, encoding: 'utf8' });
  return JSON.parse(out.stdout);
}

before(() => {
  if (!canBuild) return;
  mkdirSync(attachmentDir);
  execFileSync('bash', [join(root, 'helper', 'build.sh')], {
    env: { ...process.env, HELPER_BUILD_DIR: join(work, 'build'), MAIL_READER_ACCOUNTS: 'Work,Corp', MAIL_READER_ATTACHMENT_DIR: attachmentDir, MAIL_READER_ATTACHMENT_TYPES: 'pdf,png' },
    stdio: 'ignore',
  });
});

test('helper build: hardened runtime, one entitlement, nothing loadable beside the executable', { skip }, () => {
  const info = spawnSync('codesign', ['-d', '--verbose=2', '--entitlements', '-', app], { encoding: 'utf8' });
  const text = info.stdout + info.stderr;
  assert.match(text, /flags=0x10002\(adhoc,runtime\)/);
  assert.match(text, /com\.apple\.security\.automation\.apple-events/);
  assert.doesNotMatch(text, /allow-dyld|disable-library-validation|get-task-allow|allow-unsigned/);
  assert.ok(!existsSync(join(app, 'Contents', 'Resources'))); // the script is inside the executable, not a file
});

test('helper policy is the one of the build; the environment at run time cannot change it', { skip }, () => {
  const hello = run('hello', [], { MAIL_READER_ACCOUNTS: '*', MAIL_READER_ALLOW_CHECK: 'true', MAIL_READER_ATTACHMENT_DIR: '/tmp' }).result as { policy: Record<string, unknown> };
  assert.deepEqual(hello.policy, { accounts: ['work', 'corp'], allowCheck: false, withholdSecurity: true, saveAttachments: true, attachmentDir, attachmentTypes: ['pdf', 'png'] });
});

test('helper refuses other accounts, mail checks and foreign save paths itself', { skip }, () => {
  const refused = (command: string, args: unknown[], env: NodeJS.ProcessEnv = {}): string | undefined => {
    const out = run(command, args, env);
    assert.equal(out.ok, false);
    return out.code;
  };
  for (const [command, args] of [
    ['mailboxes', ['Private']], ['list', ['Private', 'INBOX', 0, 10]], ['search', ['Private', 'INBOX', 'subject', 'x', 10]],
    ['source', ['Private', 'INBOX', 1, 1000]], ['fallback', ['Private', 'INBOX', 1]], ['attachments', ['On My Mac', 'INBOX', 1]],
    ['locate', [1, ['Work', 'Private']]], ['locate', [1, []]],
  ] as [string, unknown[]][]) {
    assert.equal(refused(command, args, { MAIL_READER_ACCOUNTS: '*' }), 'ACCOUNT_NOT_ALLOWED', command);
  }
  assert.equal(refused('check', ['Work'], { MAIL_READER_ALLOW_CHECK: 'true' }), 'CHECK_DISABLED');

  const slot = join(attachmentDir, 'incoming-abc123');
  mkdirSync(slot);
  chmodSync(slot, 0o700);
  const elsewhere = join(work, 'incoming-abc123');
  mkdirSync(elsewhere);
  chmodSync(elsewhere, 0o700);
  const linked = join(attachmentDir, 'incoming-sym123'); // a slot name that is a symbolic link to another folder
  symlinkSync(elsewhere, linked);
  const open = join(attachmentDir, 'incoming-open12'); // a real folder, but not private
  mkdirSync(open);
  chmodSync(open, 0o755);
  writeFileSync(join(slot, 'dangling.pdf'), '');
  symlinkSync(join(work, 'nowhere.pdf'), join(slot, 'link.pdf'));
  writeFileSync(join(slot, 'taken.pdf'), 'x');
  for (const path of [
    join(elsewhere, 'a.pdf'), // right folder name, wrong place
    join(attachmentDir, 'a.pdf'), // not in a slot
    join(slot, 'a.command'), join(slot, 'a.docx'), // type not in the build's list
    join(slot, 'taken.pdf'), // exists
    join(slot, 'link.pdf'), // a dangling link: Mail would write through it
    join(linked, 'a.pdf'), join(open, 'a.pdf'),
    join(slot, '..', 'incoming-abc123', '..', '..', 'a.pdf'),
    join(attachmentDir, 'incoming-zzzzzz', 'a.pdf'), // slot does not exist
  ]) {
    assert.equal(refused('save-attachment', ['Work', 'INBOX', 1, 1, 'a.pdf', path]), 'SAVE_PATH_REFUSED', path);
  }
  assert.equal(refused('save-attachment', ['Private', 'INBOX', 1, 1, 'a.pdf', join(slot, 'a.pdf')]), 'ACCOUNT_NOT_ALLOWED');
  assert.deepEqual(readdirSync(elsewhere), []);
});

test('helper refuses malformed and oversized requests and unknown commands', { skip }, () => {
  assert.equal(run('send', []).code, 'UNKNOWN_COMMAND');
  assert.equal(run('delete', []).code, 'UNKNOWN_COMMAND');
  assert.equal(run('list', ['Work', 'INBOX', 0, 101]).code, 'BAD_REQUEST');
  assert.equal(run('search', ['Work', 'INBOX', 'subject', 'x', 501]).code, 'BAD_REQUEST');
  assert.equal(run('list', ['Work', 'INBOX', -1, 10]).code, 'BAD_REQUEST');
  assert.equal(run('list', ['Work', 'INBOX']).code, 'BAD_REQUEST');
  assert.equal(run('source', ['Work', 'INBOX', '1 or true', 10]).code, 'BAD_REQUEST');
});

test('helper and server recognise the same security mails', { skip }, () => {
  const cases: [string, string | null][] = [
    ['Your verification code', null], ['Ihr Bestätigungscode', null], ['Code: 482 913', null], ['PIN 48-29-13', null],
    ['Hello', 'Click here to reset your password.'], ['Hello', 'Use the one-time code 123456 to sign in.'], ['Reset your Example password', null],
    ['Lunch on Friday?', 'See you at 12:30 in room 4711.'], ['Invoice 2026-1234', 'Please find the invoice attached.'], ['Zip code change', null],
    ['Passwort zurücksetzen', null], ['STRASSE und Straße', 'kein Treffer'], ['Two‐factor is on', null], ['code 123456789', null], ['', ''],
  ];
  for (const [subject, text] of cases) {
    assert.equal(run('classify', [subject, text]).result, isSecurityMail(subject, text ?? undefined), `${subject} / ${text}`);
  }
});

test('a helper that does not answer is stopped together with the process it started', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mrm-slow-'));
  const fake = join(dir, 'slow-helper');
  const pidFile = join(dir, 'child.pid');
  writeFileSync(fake, `#!/bin/sh\nsleep 30 &\necho $! > "${pidFile}"\nwait\n`);
  chmodSync(fake, 0o755);
  await assert.rejects(new AppHelper(fake, 500).run('hello'), (e: unknown) => e instanceof HelperError && e.code === 'TIMEOUT');
  await new Promise((r) => setTimeout(r, 200));
  const child = Number(execFileSync('cat', [pidFile], { encoding: 'utf8' }).trim());
  assert.throws(() => process.kill(child, 0), /ESRCH/); // the grandchild is gone too
});
