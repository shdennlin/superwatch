// Minimal sequential runner inside the extension host (no test framework dependency).
// SUPERWATCH_SUITE selects the case list: `commands` (trusted) or `trust` (restricted).
export async function run(): Promise<void> {
  const suite = process.env.SUPERWATCH_SUITE === 'trust'
    ? await import('./trust.test')
    : { cases: [
      ...(await import('./commands.test')).cases,
      ...(await import('./dashboard.test')).cases,
      ...(await import('./transfer.test')).cases,
    ] };
  const failures: string[] = [];
  for (const [name, body] of suite.cases) {
    try {
      await body();
      console.log(`ok - ${name}`);
    } catch (error) {
      failures.push(name);
      console.error(`not ok - ${name}\n${error instanceof Error ? error.stack : String(error)}`);
    }
  }
  console.log(`# pass ${suite.cases.length - failures.length}\n# fail ${failures.length}`);
  if (failures.length) throw new Error(`${failures.length} extension test(s) failed`);
}
