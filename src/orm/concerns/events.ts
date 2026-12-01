import { afterCommit, transactionLevel } from "#src/database/connection";
import { flags } from "#src/orm/concerns/context";

/*
 * Model events and observers. Listeners are registered per model class and run in order; any of them may be async,
 * except a replicating listener: replicate() is synchronous, so its listeners run and finish before it returns.
 * Returning false from creating, updating, saving, deleting, restoring or forceDeleting cancels the operation;
 * replicating can't be cancelled.
 */

export const MODEL_EVENTS = [
    "retrieved",
    "creating",
    "created",
    "updating",
    "updated",
    "saving",
    "saved",
    "deleting",
    "deleted",
    "trashed",
    "forceDeleting",
    "forceDeleted",
    "restoring",
    "restored",
    "replicating"
] as const;

export type ModelEvent = (typeof MODEL_EVENTS)[number];

/** A listener: gets the model; false from a "…ing" event that can be cancelled cancels it. */
export type Listener<M = unknown> = (model: M) => unknown;

/** An observer: a method per event it handles; `afterCommit = true` defers them until the transaction commits. */
export type Observer<M = unknown> = { [E in ModelEvent]?: Listener<M> } & { afterCommit?: boolean };

type Registered = { fn: Listener; afterCommit: boolean; connection: string | null };

const listeners = new WeakMap<object, Map<ModelEvent, Registered[]>>();

/** The events a synchronous method fires, with that method: their listeners can't be async. */
const SYNCHRONOUS: Partial<Record<ModelEvent, string>> = { replicating: "replicate()" };

/** The listeners registered while each class booted, so forgetting the boot can take them away again. */
const bootListeners = new WeakMap<object, { model: object; event: ModelEvent; entry: Registered }[]>();

/** The classes booting right now, the innermost last: a listener registered meanwhile belongs to its boot. */
const booting: object[] = [];

/**
 * Add a listener for one event of one model class. An async listener for an event a synchronous method fires
 * (replicating) is refused.
 */
export function listen(model: object, event: ModelEvent, fn: Listener, options: { afterCommit?: boolean; connection?: string | null } = {}): void {
    const method = SYNCHRONOUS[event];

    if (method && fn.constructor?.name === "AsyncFunction") {
        throw new Error(`A ${event} listener of [${nameOf(model)}] is async, and ${method} can't wait for it: make the listener synchronous.`);
    }

    let events = listeners.get(model);

    if (!events) {
        listeners.set(model, (events = new Map()));
    }

    const list = events.get(event) ?? [];
    const entry = { fn, afterCommit: Boolean(options.afterCommit), connection: options.connection ?? null };

    list.push(entry);
    events.set(event, list);

    const owner = booting.at(-1);

    if (owner) {
        let registered = bootListeners.get(owner);

        if (!registered) {
            bootListeners.set(owner, (registered = []));
        }

        registered.push({ model, event, entry });
    }
}

/**
 * Run a class's boot, noting the listeners it registers (forgetBootListeners() takes them away again).
 */
export function whileBooting<R>(model: object, fn: () => R): R {
    booting.push(model);

    try {
        return fn();
    } finally {
        booting.pop();
    }
}

/**
 * Take away the listeners a class's boot registered, so booting it again registers them once.
 */
export function forgetBootListeners(model: object): void {
    for (const { model: target, event, entry } of bootListeners.get(model) ?? []) {
        const list = listeners.get(target)?.get(event);
        const at = list ? list.indexOf(entry) : -1;

        if (list && at !== -1) {
            list.splice(at, 1);
        }
    }

    bootListeners.delete(model);
}

/**
 * Register every event method an observer has (a class is instantiated once).
 */
export function observe(model: object, observer: Observer | (new () => Observer), connection: string | null): void {
    const instance = typeof observer === "function" ? new observer() : observer;
    for (const event of MODEL_EVENTS) {
        const method = instance[event];
        if (typeof method === "function")
            listen(model, event, method.bind(instance) as Listener, { afterCommit: Boolean(instance.afterCommit), connection });
    }
}

/**
 * Forget every listener of a model class, mostly for tests.
 */
export function flushListeners(model: object): void {
    listeners.delete(model);
}

/**
 * Whether a model class has any listener for an event.
 */
export function hasListeners(model: object, event: ModelEvent): boolean {
    return Boolean(listeners.get(model)?.get(event)?.length);
}

/**
 * Fire an event for a model of class `model`. With `halt`, the first listener returning false stops the rest and the
 * result is false (the operation is cancelled). Skipped entirely inside withoutEvents().
 */
export async function fire(model: object, event: ModelEvent, instance: unknown, halt: boolean): Promise<boolean> {
    if (flags().withoutEvents) return true;
    const list = listeners.get(model)?.get(event);
    if (!list?.length) return true;
    for (const { fn, afterCommit: deferred, connection } of list) {
        if (deferred && !halt) {
            await afterCommit(() => fn(instance), connection ?? undefined);
            continue;
        }
        const result = await fn(instance);
        if (halt && result === false) return false;
    }
    return true;
}

/**
 * Fire an event of a synchronous method (replicating) and finish it before returning: each listener runs in order,
 * and its value is ignored, so nothing is cancelled. A listener registered to wait for the commit waits inside a
 * transaction, and runs now outside one. A listener that returns a promise is refused, since nothing can wait for it.
 * Skipped entirely inside withoutEvents().
 */
export function fireSynchronously(model: object, event: ModelEvent, instance: unknown): void {
    if (flags().withoutEvents) {
        return;
    }

    const list = listeners.get(model)?.get(event);

    if (!list?.length) {
        return;
    }

    for (const { fn, afterCommit: deferred, connection } of [...list]) {
        if (deferred && transactionLevel(connection ?? undefined) > 0) {
            void afterCommit(() => fn(instance), connection ?? undefined);
            continue;
        }

        const result = fn(instance);

        if (result !== null && typeof result === "object" && typeof (result as PromiseLike<unknown>).then === "function") {
            // its own failure is the error below, not a second, unhandled one
            Promise.resolve(result).catch(() => undefined);

            throw new Error(
                `A ${event} listener of [${nameOf(model)}] returned a promise, and ${SYNCHRONOUS[event] ?? "the method"} can't wait for one: make the listener synchronous.`
            );
        }
    }
}

/**
 * A model class's name, for messages.
 */
function nameOf(model: object): string {
    return (model as { name?: string }).name ?? "model";
}
