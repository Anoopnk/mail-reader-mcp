// Recognises security mails (one-time codes, password resets, sign-in links) so they can be withheld.
// Ported from redpop/apple-mail-mcp 0.4.0, src/securityMail.ts and src/fold.ts (MIT, (c) 2026 Martin Alker).
// It is a heuristic and a safety net, not a guarantee. helper/Security.swift is the same matcher; keep them alike.
import { readFileSync } from 'node:fs';

// One word list for this matcher and for the helper app (helper/Security.swift), which applies the same rules.
const words = JSON.parse(readFileSync(new URL('../shared/security-words.json', import.meta.url), 'utf8')) as { keywords: string[]; subjectCodeWords: string[] };
const SECURITY_KEYWORDS = words.keywords;
const SUBJECT_CODE_WORDS = words.subjectCodeWords;
export const WITHHELD_SUBJECT = '[withheld: security mail]';

/** Folds text for comparison: lower case, NFC, ß as ss. */
export function fold(s: string): string {
  return s.toLowerCase().normalize('NFC').replaceAll('ß', 'ss');
}

type Span = [start: number, end: number];

const WORD_START = '(?<![\\p{L}\\p{N}])';
const WORD_END = '(?![\\p{L}\\p{N}])';
const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Hyphens count as spaces (same length, so match positions stay valid).
const unhyphen = (s: string): string => s.replace(/[-\u2010-\u2015]/g, ' ');

// One keyword as a pattern: any amount of white space, '*' = up to two words in between.
function keywordSource(kw: string): string {
  let out = '';
  for (const tok of unhyphen(fold(kw)).split(/\s+/)) {
    if (tok === '*') out += '(?:\\s+[\\p{L}\\p{N}]+){0,2}';
    else out += (out === '' ? '' : '\\s+') + esc(tok);
  }
  return out;
}

function wordsRe(words: string[]): RegExp {
  const sources = [...new Set(words)].sort((a, b) => b.length - a.length).map(keywordSource);
  return new RegExp(`${WORD_START}(?:${sources.join('|')})${WORD_END}`, 'gu');
}

const KEYWORD_RE = wordsRe(SECURITY_KEYWORDS);
const CODE_WORD_RE = wordsRe(SUBJECT_CODE_WORDS);
// A run of digits, also grouped (482 913, 48-29-13).
const DIGITS_RE = /(?<![\p{L}\p{N}])[0-9]+(?:[ -][0-9]+)*(?![\p{L}\p{N}])/gu;

// 4 to 8 digits in total; when grouped, every group has 2 to 4 digits.
function isCode(groups: string[]): boolean {
  const total = groups.reduce((n, g) => n + g.length, 0);
  if (total < 4 || total > 8) return false;
  return groups.length === 1 || groups.every((g) => g.length >= 2 && g.length <= 4);
}

function spans(re: RegExp, s: string): Span[] {
  return [...s.matchAll(re)].map((m) => [m.index, m.index + m[0].length]);
}

// Codes inside each digit run: from the left the longest valid group sequence, else move on.
function codeSpans(s: string): Span[] {
  const out: Span[] = [];
  for (const run of s.matchAll(DIGITS_RE)) {
    const groups = [...run[0].matchAll(/[0-9]+/g)].map((g) => ({ text: g[0], start: run.index + g.index, end: run.index + g.index + g[0].length }));
    let i = 0;
    while (i < groups.length) {
      let j = groups.length;
      while (j > i && !isCode(groups.slice(i, j).map((g) => g.text))) j--;
      if (j > i) {
        out.push([groups[i]!.start, groups[j - 1]!.end]);
        i = j;
      } else i++;
    }
  }
  return out;
}

/** True when the subject, or the text if given, looks like a security mail. */
export function isSecurityMail(subject: string, text?: string): boolean {
  const s = fold(subject);
  const subjectWords = unhyphen(s);
  if (spans(KEYWORD_RE, subjectWords).length > 0) return true;
  if (codeSpans(s).length > 0 && spans(CODE_WORD_RE, subjectWords).length > 0) return true;
  if (text === undefined) return false;
  return spans(KEYWORD_RE, unhyphen(fold(text))).length > 0;
}
