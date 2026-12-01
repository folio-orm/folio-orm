import { databaseText, PreciseDate } from "#src/database/precise-date";

/**
 * A Date as a new Date with the same time (the database's own text kept for one read finer than a millisecond, and
 * SQL Server's time past the millisecond, which its driver puts on the Date), so changing what's given back changes
 * nothing kept; any other value as it is.
 */
export function copyDate(value: unknown): unknown {
    if (!(value instanceof Date)) {
        return value;
    }

    const text = databaseText(value);
    const copy = text === null ? new Date(value.getTime()) : new PreciseDate(value.getTime(), text);
    const nanos = (value as Date & { nanosecondsDelta?: number }).nanosecondsDelta;

    if (nanos !== undefined) {
        (copy as Date & { nanosecondsDelta?: number }).nanosecondsDelta = nanos;
    }

    return copy;
}

/**
 * A copy of an attribute's value that can be changed without changing the value: a Date, binary data, and a list,
 * plain object, Map or Set with all it holds (each object once, so one that holds itself is fine). An object of any
 * other class, like a cast's value object, is given as it is: only its own class knows how to make another.
 */
export function copyValue(value: unknown, known?: Map<unknown, unknown>): unknown {
    if (value === null || typeof value !== "object") {
        return value;
    }

    const copies = known ?? new Map<unknown, unknown>();

    if (copies.has(value)) {
        return copies.get(value);
    }

    if (value instanceof Date) {
        return copyDate(value);
    }

    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
        return Buffer.isBuffer(value) ? Buffer.from(value) : structuredClone(value);
    }

    const prototype: unknown = Object.getPrototypeOf(value);

    if (prototype === Map.prototype) {
        const copy = new Map<unknown, unknown>();

        copies.set(value, copy);
        (value as Map<unknown, unknown>).forEach((held, key) => copy.set(copyValue(key, copies), copyValue(held, copies)));

        return copy;
    }

    if (prototype === Set.prototype) {
        const copy = new Set<unknown>();

        copies.set(value, copy);
        (value as Set<unknown>).forEach((held) => copy.add(copyValue(held, copies)));

        return copy;
    }

    if (Array.isArray(value) || prototype === Object.prototype || prototype === null) {
        // slice() keeps a list's class, a Collection's say
        const copy = (Array.isArray(value) ? value.slice() : { ...value }) as Record<string, unknown>;

        copies.set(value, copy);

        for (const key of Object.keys(copy)) {
            copy[key] = copyValue(copy[key], copies);
        }

        return copy;
    }

    return value;
}

/**
 * Attributes with a copy of each value: what values set up once for many models (defaults, pivot values) go through on
 * their way to each model, so a model that changes its own value changes no other's.
 */
export function copyValues(attributes: Readonly<Record<string, unknown>>): Record<string, unknown> {
    const copy = { ...attributes };

    for (const key of Object.keys(copy)) {
        copy[key] = copyValue(copy[key]);
    }

    return copy;
}
