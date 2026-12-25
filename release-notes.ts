import { readFileSync } from 'node:fs';

import { version } from './package.json';

const FILE = 'CHANGELOG.md';

const sections = readFileSync(FILE, 'utf8').replaceAll('\r\n', '\n').split(/^## /m).slice(1);
const section = sections.find((text) => text.split('\n', 1)[0]!.trim() === version);
const notes = section?.slice(section.indexOf('\n')).trim();

if (notes) {
  console.log(notes);
} else {
  console.error(`${FILE} has no text for version ${version}`);
  process.exitCode = 1;
}
