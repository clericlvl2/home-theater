import { readFileSync } from 'node:fs';

import { version } from './package.json';

const FILE = 'CHANGELOG.md';
const MAX_LENGTH = 80;
const TITLE = '# Changelog';
const SECTION = /^## (\d+\.\d+\.\d+)$/;
const CHANGE = /^- (?:Added|Changed|Fixed|Removed): \S.*\.$/;
const FORBIDDEN = /[!@]|\b(?:I|me|my|we|us|our|you|your)\b/i;

const problems: string[] = [];
const changes = new Map<string, string[]>();
let section: string[] | null = null;

for (const [index, line] of readFileSync(FILE, 'utf8').split(/\r?\n/).entries()) {
  const name = SECTION.exec(line)?.[1];
  if (name) {
    section = [];
    changes.set(name, section);
  } else if (section && CHANGE.test(line) && line.length <= MAX_LENGTH && !FORBIDDEN.test(line)) {
    section.push(line);
  } else if (line !== '' && !(index === 0 && line === TITLE)) {
    problems.push(`${FILE}:${index + 1}`);
  }
}

const notes = changes.get(version) ?? [];
if (problems.length > 0) {
  console.error(`These lines break the rules for release notes in CONTRIBUTING.md:\n${problems.join('\n')}`);
  process.exitCode = 1;
} else if (notes.length === 0) {
  console.error(`${FILE} has no changes for version ${version}`);
  process.exitCode = 1;
} else {
  console.log(notes.join('\n'));
}
