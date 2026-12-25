import { readFileSync } from 'node:fs';

const MAX_LENGTH = 76;
const COMMENT_START = /^(?:\/\*|\/\/)/;
const TRAILING_COMMENT = /\s\/\/\s/;
const VERB_FIRST = /^(?:\/\*\*?|\/\/) [A-Z][a-z]+s /;
const FUNCTION_START = /^(?:export )?(?:private )?(?:async )?(?:function\b|\w+\(.*\{$)/;

const problems: string[] = [];

const paths = ['*.ts', 'src/**/*.ts', 'src/**/*.css'].flatMap((pattern) => [...new Bun.Glob(pattern).scanSync()]);

for (const path of paths) {
  const lines = readFileSync(path, 'utf8').split('\n');
  lines.forEach((line, index) => {
    const text = line.trim();
    const isComment = COMMENT_START.test(text);
    const isValid = isComment
      ? text.length <= MAX_LENGTH && (text.startsWith('//') || text.endsWith('*/'))
      : !TRAILING_COMMENT.test(text);
    const isFunctionComment = isComment && FUNCTION_START.test(lines[index + 1]?.trim() ?? '');
    if (!isValid || (isFunctionComment && !VERB_FIRST.test(text))) {
      problems.push(`${path}:${index + 1}`);
    }
  });
}

if (problems.length > 0) {
  console.error(`Comments must be one line of ${MAX_LENGTH} characters or less and start with a verb above a function:\n${problems.join('\n')}`);
  process.exitCode = 1;
}
