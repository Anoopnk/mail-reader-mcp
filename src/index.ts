#!/usr/bin/env node
// Entry point. No argument: the MCP server on stdio. "doctor": setup check. "grant": ask macOS for the Mail permission.
import { existsSync } from 'node:fs';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { ConfigError, loadConfig } from './config.ts';
import type { Config } from './config.ts';
import { AppHelper, HelperError, helperExecutable } from './helper.ts';
import { createServer } from './server.ts';
import { MailService } from './service.ts';

function config(): Config {
  try {
    return loadConfig(process.env);
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    console.error(`mail-reader-mcp: configuration error: ${e.message}`);
    process.exit(2);
  }
}

/** Prints the setup state. Shows account names and types only; never touches a message. */
async function doctor(cfg: Config, helper: AppHelper): Promise<void> {
  const line = (label: string, value: string): void => console.log(`${label.padEnd(22)} ${value}`);
  line('helper app', existsSync(helper.executable) ? helper.executable : `MISSING (${helper.executable}) - run: npm run build:helper`);
  line('attachment folder', `${cfg.attachmentDir}${cfg.saveAttachments ? '' : ' (saving is off)'}`);
  line('attachment types', cfg.attachmentTypes.join(', '));
  line('check_new_mail', cfg.allowCheck ? 'on' : 'off');
  line('security mails', cfg.withholdSecurity ? 'withheld' : 'NOT withheld');
  try {
    const hello = (await helper.run('hello')) as { version?: string; policy?: Record<string, unknown> };
    line('helper version', String(hello.version));
    // The helper's policy was fixed when it was built. The server's comes from the environment. They should agree;
    // where they differ, the stricter one wins at run time.
    const mine: Record<string, unknown> = {
      accounts: cfg.accounts, allowCheck: cfg.allowCheck, withholdSecurity: cfg.withholdSecurity,
      saveAttachments: cfg.saveAttachments, attachmentDir: cfg.attachmentDir, attachmentTypes: cfg.attachmentTypes,
    };
    const differing = Object.keys(mine).filter((k) => JSON.stringify(mine[k]) !== JSON.stringify(hello.policy?.[k]));
    line('helper policy', differing.length === 0 ? 'same as this configuration' : `DIFFERS in ${differing.join(', ')} - rebuild the helper with the server's MAIL_READER_* values`);
    const perm = (await helper.run('permission')) as { automation?: string; mailRunning?: boolean };
    line('Mail running', String(perm.mailRunning));
    line('Mail permission', `${perm.automation}${perm.automation === 'granted' ? '' : '  (run: mail-reader-mcp grant)'}`);
    if (perm.automation !== 'granted') return;
    const accounts = await new MailService(helper, cfg).listAccounts();
    for (const a of accounts) line(a.allowed ? 'account (allowed)' : 'account (not read)', `${a.name} [${a.type}]${a.note ? ` - ${a.note}` : ''}`);
  } catch (e) {
    line('helper', `FAILED: ${e instanceof HelperError ? e.code : 'unexpected error'}`);
    process.exitCode = 1;
  }
}

const cfg = config();
const helper = new AppHelper(helperExecutable(cfg.helperPath));
const mode = process.argv[2];

if (mode === 'doctor') {
  await doctor(cfg, helper);
} else if (mode === 'grant') {
  // Starts Mail hidden if needed and makes macOS show its consent dialog for the helper app.
  const perm = (await helper.run('request-permission')) as { automation?: string };
  console.log(`Mail permission: ${perm.automation}`);
} else if (mode === undefined) {
  const server = createServer(new MailService(helper, cfg), cfg);
  await server.connect(new StdioServerTransport());
} else {
  console.error('usage: mail-reader-mcp [doctor|grant]');
  process.exit(2);
}
