/*
| Teardown that does not stop at the first problem: every step is attempted, the leftover check always runs, and the one
| error thrown at the end lists everything that failed and everything still there.
*/
export interface CleanupStep { label: string; run: () => Promise<unknown> }

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** `leftovers` returns one line per thing that should be gone and is not. */
export async function cleanupAll(steps: CleanupStep[], leftovers: () => Promise<string[]>): Promise<void> {
    const problems: string[] = [];
    for (const step of steps) {
        try { await step.run(); }
        catch (e) { problems.push(`${step.label} failed: ${message(e)}`); }
    }
    try { problems.push(...(await leftovers()).map(left => `left behind: ${left}`)); }
    catch (e) { problems.push(`leftover check failed: ${message(e)}`); }
    if (!problems.length) return;
    // Node 22 reports a failing `after` hook but still exits 0, so set the status here. It only reaches the shell when the test
    // file is executed directly (as `test:s6-6` does); under `--test` the runner ignores it.
    process.exitCode = 1;
    throw new Error(`Cleanup incomplete:\n- ${problems.join("\n- ")}`);
}
