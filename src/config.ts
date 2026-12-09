// All settings come from the environment. No tool parameter can widen any of them.
import { homedir } from 'node:os';
import { DEFAULT_ATTACHMENT_TYPES, NEVER_ALLOWED } from './files.ts';

export interface Config {
  /** Lower-cased account names, or 'all'. Never empty. */
  accounts: string[] | 'all';
  saveAttachments: boolean;
  attachmentDir: string;
  attachmentMaxBytes: number;
  attachmentTypes: string[];
  maxMessageBytes: number;
  maxBodyChars: number;
  allowCheck: boolean;
  withholdSecurity: boolean;
  helperPath: string | undefined;
}

export class ConfigError extends Error {}

const MiB = 1024 * 1024;

function value(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const v = env[key]?.trim();
  return v === undefined || v === '' ? undefined : v;
}

function bool(env: NodeJS.ProcessEnv, key: string, fallback: boolean): boolean {
  const v = value(env, key);
  if (v === undefined) return fallback;
  if (v === 'true') return true;
  if (v === 'false') return false;
  throw new ConfigError(`${key} must be true or false`);
}

function int(env: NodeJS.ProcessEnv, key: string, fallback: number, min: number, max: number): number {
  const v = value(env, key);
  if (v === undefined) return fallback;
  if (!/^\d+$/.test(v) || Number(v) < min || Number(v) > max) throw new ConfigError(`${key} must be an integer between ${min} and ${max}`);
  return Number(v);
}

function list(v: string): string[] {
  return v.split(',').map((s) => s.trim().toLowerCase()).filter((s) => s !== '');
}

export function loadConfig(env: NodeJS.ProcessEnv, home = homedir()): Config {
  const rawAccounts = value(env, 'MAIL_READER_ACCOUNTS');
  if (rawAccounts === undefined) {
    throw new ConfigError('MAIL_READER_ACCOUNTS must list the Mail account names this server may read (comma-separated), or * for all');
  }
  const accounts = rawAccounts === '*' ? 'all' : list(rawAccounts);
  if (accounts !== 'all' && (accounts.length === 0 || accounts.includes('*'))) {
    throw new ConfigError('MAIL_READER_ACCOUNTS must be account names, or a single * for all');
  }

  let attachmentDir = value(env, 'MAIL_READER_ATTACHMENT_DIR') ?? '~/Documents/MailAttachments';
  if (attachmentDir.startsWith('~/')) attachmentDir = home + attachmentDir.slice(1);
  if (!attachmentDir.startsWith('/')) throw new ConfigError('MAIL_READER_ATTACHMENT_DIR must be an absolute path or start with ~/');

  const rawTypes = value(env, 'MAIL_READER_ATTACHMENT_TYPES');
  const attachmentTypes = rawTypes === undefined ? [...DEFAULT_ATTACHMENT_TYPES] : list(rawTypes).map((t) => t.replace(/^\./, ''));
  const forbidden = attachmentTypes.filter((t) => NEVER_ALLOWED.includes(t) || !/^[a-z0-9]+$/.test(t));
  if (forbidden.length > 0) throw new ConfigError(`MAIL_READER_ATTACHMENT_TYPES contains types that are never allowed: ${forbidden.join(', ')}`);

  return {
    accounts,
    saveAttachments: bool(env, 'MAIL_READER_SAVE_ATTACHMENTS', true),
    attachmentDir,
    attachmentMaxBytes: int(env, 'MAIL_READER_ATTACHMENT_MAX_BYTES', 20 * MiB, 1, 50 * MiB),
    attachmentTypes,
    maxMessageBytes: int(env, 'MAIL_READER_MAX_MESSAGE_BYTES', 30 * MiB, 1024, 75 * MiB),
    maxBodyChars: int(env, 'MAIL_READER_MAX_BODY_CHARS', 100_000, 1000, 1_000_000),
    allowCheck: bool(env, 'MAIL_READER_ALLOW_CHECK', false),
    withholdSecurity: bool(env, 'MAIL_READER_WITHHOLD_SECURITY', true),
    helperPath: value(env, 'MAIL_READER_HELPER'),
  };
}
