import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './config.ts';

export interface InstantRule {
  key: string;
  kind: 'battlecard' | 'objection';
  title: string;
  patterns: string[];
  points: string[];
}

export interface Playbook {
  seller: string;
  product: string;
  vocabulary: string[];
  checklist: { key: string; label: string; hint: string }[];
  instant: InstantRule[];
  /** The markdown files, joined. This is the only source of facts the model may use. */
  facts: string;
  matchers: { rule: InstantRule; re: RegExp }[];
}

const DIR = path.join(ROOT, 'playbook');

export function loadPlaybook(): Playbook {
  const json = JSON.parse(fs.readFileSync(path.join(DIR, 'playbook.json'), 'utf8')) as Omit<Playbook, 'facts' | 'matchers'>;
  const facts = fs
    .readdirSync(DIR)
    .filter((f) => f.endsWith('.md'))
    .sort()
    .map((f) => fs.readFileSync(path.join(DIR, f), 'utf8').trim())
    .join('\n\n');
  const matchers = json.instant.map((rule) => ({ rule, re: new RegExp(rule.patterns.join('|'), 'i') }));
  return { ...json, facts, matchers };
}

/** Instant cards whose patterns appear in the text. No model involved, so they cost no latency. */
export function matchInstant(pb: Playbook, text: string): InstantRule[] {
  return pb.matchers.filter((m) => m.re.test(text)).map((m) => m.rule);
}

export function watchPlaybook(onChange: () => void): void {
  let timer: NodeJS.Timeout | null = null;
  fs.watch(DIR, () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(onChange, 300);
  });
}
