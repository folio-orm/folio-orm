import { TestRunner } from "vitest";

/*
 * The SQL review's test runner: vitest's own, noting which part of a test runs now (its beforeEach hooks, its body or
 * its afterEach hooks), so the recorder (recorder.ts) keeps only the statements a test's body sends. vitest runs each
 * part through the runner's trace(), named test.beforeEach, test.callback and test.afterEach.
 */

/** Where the runner leaves the part of the test running now, for the recorder to read. */
export const PHASE = Symbol.for("folio-orm.sql-review.phase");

/** The part of a test running now. */
export type Phase = "setup" | "test" | "teardown";

/** The trace names of a test's parts, and which part each is. */
const PARTS: Record<string, Phase> = {
    "test.beforeEach": "setup",
    "test.callback": "test",
    "test.afterEach": "teardown",
    "test.cleanup": "teardown"
};

/**
 * vitest's runner, noting each part of a test as it starts.
 */
export default class SqlReviewRunner extends TestRunner {
    /**
     * The runner, with its trace() noting the part of the test it runs.
     */
    constructor(...args: ConstructorParameters<typeof TestRunner>) {
        super(...args);

        const trace = this.trace;

        this.trace = ((name: string, attributes: unknown, callback?: unknown) => {
            const part = PARTS[name];

            if (part) {
                (globalThis as Record<symbol, Phase>)[PHASE] = part;
            }

            return (trace as (...args: unknown[]) => unknown)(name, attributes, callback);
        }) as typeof trace;
    }
}
