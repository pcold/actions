import { annotation, checkRepository, linesOf } from './check.ts';

function required(name: string): string {
  const value = process.env[name]?.trim() ?? '';
  if (!value) {
    throw new Error(`${name} is empty`);
  }
  return value;
}

const findings = checkRepository(process.cwd(), required('BASE_SHA'), required('HEAD_SHA'), {
  generatedPaths: linesOf(process.env.GENERATED_PATHS),
  excludePaths: linesOf(process.env.EXCLUDE_PATHS),
});

for (const finding of findings) {
  console.log(annotation(finding));
}

if (findings.length === 0) {
  console.log('No comments: none');
} else {
  console.log(`No comments: ${findings.length} added comment${findings.length === 1 ? '' : 's'}`);
  process.exitCode = 1;
}
