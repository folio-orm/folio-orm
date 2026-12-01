import { AsyncLocalStorage } from "node:async_hooks";

/*
 * Switches that hold for one piece of code (Model.withoutEvents(fn), Model.unguarded(fn) …). A global flag set for the
 * duration of the callback would leak into other requests running at the same time, so the flags are carried by
 * AsyncLocalStorage and hold only inside fn and what it awaits.
 */

type Flags = {
    withoutEvents: boolean;
    withoutTimestamps: Set<unknown> | "all" | null;
    unguarded: boolean;
    withoutTouching: Set<unknown> | "all" | null;
};

const NONE: Flags = { withoutEvents: false, withoutTimestamps: null, unguarded: false, withoutTouching: null };
const store = new AsyncLocalStorage<Flags>();

/**
 * The flags in force here.
 */
export function flags(): Flags {
    return store.getStore() ?? NONE;
}

/**
 * Run fn with some flags changed, the rest as they are around it.
 */
export function withFlags<R>(changes: Partial<Flags>, fn: () => R): R {
    return store.run({ ...flags(), ...changes }, fn);
}

/**
 * Whether a set-or-"all" flag covers this model class.
 */
export function covers(flag: Set<unknown> | "all" | null, model: unknown): boolean {
    if (flag === "all") return true;
    if (!flag) return false;
    for (const entry of flag) {
        if (
            entry === model ||
            (typeof model === "function" && typeof entry === "function" && model.prototype instanceof (entry as new () => unknown))
        )
            return true;
    }
    return false;
}

/** Process-wide strictness switches, set at boot. */
export const strictness = {
    discardingAttributes: false,
    missingAttributes: false,
    lazyLoading: true
};
