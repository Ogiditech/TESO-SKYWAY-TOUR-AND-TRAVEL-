// OWNED BY AGENT 10 (QA) — node:test custom reporter: one JSON line per finished test (used by run-all.js).
//   node --test --test-reporter=./scripts/loadtest/json-reporter.js --test-reporter-destination=out.jsonl
export default async function* jsonReporter(source) {
  for await (const event of source) {
    if (event.type !== 'test:pass' && event.type !== 'test:fail') continue;
    const d = event.data || {};
    if (d.details?.type === 'suite') continue;
    const err = d.details?.error;
    const cause = err?.cause ?? err;
    yield `${JSON.stringify({
      file: d.file || null,
      name: d.name,
      nesting: d.nesting ?? 0,
      status: event.type === 'test:pass' ? (d.skip || d.todo ? 'skip' : 'pass') : 'fail',
      durationMs: Math.round(d.details?.duration_ms ?? 0),
      error: event.type === 'test:fail' && cause ? String(cause.message || cause).split('\n').slice(0, 6).join('\n').slice(0, 800) : undefined,
    })}\n`;
  }
}
