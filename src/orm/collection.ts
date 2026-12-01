import type { AnyBuilder } from "#src/orm/builder";
import { numberToPlain } from "#src/orm/casts/casts";
import type { AggregateFn, MorphLoadMap, WithMap } from "#src/orm/relations/types";

/*
 * What get() returns: an Array, so every array method works, plus the model-collection
 * methods (load, modelKeys, find by key …) and the common collection helpers.
 */

type Key = string | number | bigint;
type KeyOf<T> = Extract<keyof T, string>;
/** A key of the items, or a function of one (declared as a method, so collections stay covariant in their items). */
type Selector<T, R> = KeyOf<T> | { selector(item: T): R }["selector"];
type Op = "=" | "==" | "===" | "!=" | "!==" | "<>" | "<" | ">" | "<=" | ">=";
/** What sum() gives for values of type V: a number for numbers, a number or exact decimal text for anything else. */
type SumOf<V> = [Exclude<V, null | undefined>] extends [number | bigint] ? number : number | string;

/** The model methods a collection calls on its items, loosely typed. */
type ModelLike = {
    getKey(): unknown;
    toJSON(): unknown;
    makeHidden(...keys: string[]): unknown;
    makeVisible(...keys: string[]): unknown;
    append(...keys: string[]): unknown;
    is(other: unknown): boolean;
    constructor: unknown;
};

/** The eager-loading functions, registered by the relations module (they import this one). */
export const eager = {} as {
    load(models: object[], paths: unknown[], missingOnly: boolean): Promise<void>;
    loadAggregate(models: object[], relations: unknown[], column: string | null, fn: AggregateFn): Promise<void>;
    loadMorph(models: object[], relation: string, map: Record<string, unknown>, counts: boolean): Promise<void>;
    fresh(models: object[], paths: unknown[]): Promise<object[]>;
    toQuery(models: object[]): unknown;
};

export class Collection<T> extends Array<T> {
    /**
     * A collection of these items.
     */
    static make<T>(items: Iterable<T> = []): Collection<T> {
        const collection = new Collection<T>();
        for (const item of items) collection.push(item);
        return collection;
    }

    /**
     * The read of a value by key or function.
     */
    private read(selector: unknown, item: unknown): unknown {
        if (selector === undefined) return item;
        return typeof selector === "function"
            ? (selector as (item: unknown) => unknown)(item)
            : (item as Record<string, unknown>)[selector as string];
    }

    // ---- model-collection methods

    /**
     * Eager-load relations onto every model, one query per relation. Paths nest.
     */
    async load(...paths: string[]): Promise<this>;
    async load(paths: WithMap): Promise<this>;
    async load(...paths: unknown[]): Promise<unknown> {
        await eager.load(this as unknown as object[], paths, false);
        return this;
    }

    /**
     * Load the relations not loaded yet on the models.
     */
    async loadMissing(...paths: string[]): Promise<this>;
    async loadMissing(paths: WithMap): Promise<this>;
    async loadMissing(...paths: unknown[]): Promise<unknown> {
        await eager.load(this as unknown as object[], paths, true);
        return this;
    }

    /**
     * Count to-many relations onto every model: `posts_count`.
     */
    async loadCount(...relations: string[]): Promise<this> {
        await eager.loadAggregate(this as unknown as object[], relations, null, "count");
        return this as never;
    }

    /**
     * Sum a column of a relation onto every model: `posts_sum_votes`.
     */
    async loadSum(relation: string, column: string): Promise<this> {
        await eager.loadAggregate(this as unknown as object[], [relation], column, "sum");
        return this as never;
    }

    /**
     * Average a column of a relation onto every model: `posts_avg_votes`.
     */
    async loadAvg(relation: string, column: string): Promise<this> {
        await eager.loadAggregate(this as unknown as object[], [relation], column, "avg");
        return this as never;
    }

    /**
     * The smallest value of a relation's column onto every model: `posts_min_votes`.
     */
    async loadMin(relation: string, column: string): Promise<this> {
        await eager.loadAggregate(this as unknown as object[], [relation], column, "min");
        return this as never;
    }

    /**
     * The largest value of a relation's column onto every model: `posts_max_votes`.
     */
    async loadMax(relation: string, column: string): Promise<this> {
        await eager.loadAggregate(this as unknown as object[], [relation], column, "max");
        return this as never;
    }

    /**
     * Whether each model has any related rows: `posts_exists`.
     */
    async loadExists(...relations: string[]): Promise<this> {
        await eager.loadAggregate(this as unknown as object[], relations, null, "exists");
        return this as never;
    }

    /**
     * Load relations of a polymorphic relation's targets, per target class (by its morph alias or class name). The
     * polymorphic relation is loaded first on the models that don't have it loaded yet.
     */
    async loadMorph(relation: string, map: MorphLoadMap): Promise<this> {
        if (this.length) {
            await eager.load(this as unknown as object[], [relation], true);
        }

        await eager.loadMorph(this as unknown as object[], relation, map as Record<string, unknown>, false);
        return this;
    }

    /**
     * Count relations of a polymorphic relation's targets, per target class. The polymorphic relation is loaded first
     * on the models that don't have it loaded yet.
     */
    async loadMorphCount(relation: string, map: MorphLoadMap): Promise<this> {
        if (this.length) {
            await eager.load(this as unknown as object[], [relation], true);
        }

        await eager.loadMorph(this as unknown as object[], relation, map as Record<string, unknown>, true);
        return this;
    }

    /**
     * The models' primary keys.
     */
    modelKeys(): unknown[] {
        return this.map((model) => (model as unknown as ModelLike).getKey());
    }

    /**
     * The models read again from the database (in the same order, missing ones dropped), with relations loaded.
     */
    async fresh(...paths: string[]): Promise<Collection<T>> {
        return Collection.make((await eager.fresh(this as unknown as object[], paths)) as T[]);
    }

    /**
     * A query for exactly these models, by key. The models must be of one class: the first's, or classes that extend
     * it; models of different classes throw.
     */
    toQuery(): AnyBuilder {
        const first = this[0] as object | undefined;

        if (first && this.some((model) => !(model instanceof (first.constructor as new () => object)))) {
            throw new Error("Unable to create query for collection with mixed types.");
        }

        return eager.toQuery(this as unknown as object[]) as AnyBuilder;
    }

    /**
     * Hide attributes on every model.
     */
    makeHidden(...keys: string[]): this {
        for (const model of this) (model as unknown as ModelLike).makeHidden(...keys);
        return this;
    }

    /**
     * Show hidden attributes on every model.
     */
    makeVisible(...keys: string[]): this {
        for (const model of this) (model as unknown as ModelLike).makeVisible(...keys);
        return this;
    }

    /**
     * Append accessors to every model's JSON.
     */
    append(...keys: string[]): this {
        for (const model of this) (model as unknown as ModelLike).append(...keys);
        return this;
    }

    /**
     * The item whose key is `key`, or with a predicate the first item it accepts (Array's find).
     */
    override find<S extends T>(predicate: (value: T, index: number, obj: T[]) => value is S, thisArg?: unknown): S | undefined;
    override find(predicate: (value: T, index: number, obj: T[]) => unknown, thisArg?: unknown): T | undefined;
    override find(key: Key): T | undefined;
    override find(arg: ((value: T, index: number, obj: T[]) => unknown) | Key, thisArg?: unknown): T | undefined {
        if (typeof arg === "function") return super.find(arg, thisArg);
        return super.find((model) => String((model as unknown as ModelLike).getKey()) === String(arg));
    }

    /**
     * Whether the collection holds a model (by key or instance), or an item a predicate accepts.
     */
    contains(arg: Key | object | { predicate(item: T): boolean }["predicate"]): boolean {
        if (typeof arg === "function") return this.some(arg as (item: T) => boolean);
        if (arg && typeof arg === "object" && typeof (arg as unknown as ModelLike).getKey === "function") {
            return this.some((model) => (model as unknown as ModelLike).is(arg));
        }
        return this.some((model) => String((model as unknown as ModelLike).getKey()) === String(arg));
    }

    /**
     * Every model except those with these keys.
     */
    except(keys: Key[]): Collection<T> {
        const set = new Set(keys.map(String));
        return this.filter((model) => !set.has(String((model as unknown as ModelLike).getKey())));
    }

    /**
     * Only the models with these keys.
     */
    only(keys: Key[]): Collection<T> {
        const set = new Set(keys.map(String));
        return this.filter((model) => set.has(String((model as unknown as ModelLike).getKey())));
    }

    /**
     * The items without duplicates: models by key, others by value or by a selected value.
     */
    unique<R>(selector?: Selector<T, R>): Collection<T> {
        const seen = new Set<unknown>();
        return this.filter((item) => {
            const value =
                selector === undefined && item && typeof (item as unknown as ModelLike).getKey === "function"
                    ? String((item as unknown as ModelLike).getKey())
                    : this.read(selector, item);
            if (seen.has(value)) return false;
            seen.add(value);
            return true;
        });
    }

    /**
     * The models not present (by key) in `others`.
     */
    diff(others: Iterable<T>): Collection<T> {
        const keys = new Set([...others].map((m) => String((m as unknown as ModelLike).getKey())));
        return this.filter((model) => !keys.has(String((model as unknown as ModelLike).getKey())));
    }

    /**
     * The models also present (by key) in `others`.
     */
    intersect(others: Iterable<T>): Collection<T> {
        const keys = new Set([...others].map((m) => String((m as unknown as ModelLike).getKey())));
        return this.filter((model) => keys.has(String((model as unknown as ModelLike).getKey())));
    }

    // ---- general collection methods

    /**
     * One value of every item; with `keyBy`, an object of value by key.
     */
    pluck<K extends KeyOf<T>>(key: K): Collection<T[K]>;
    pluck<K extends KeyOf<T>, KB extends KeyOf<T>>(key: K, keyBy: KB): Record<string, T[K]>;
    pluck(key: string, keyBy?: string): unknown {
        if (keyBy === undefined) return this.map((item) => (item as Record<string, unknown>)[key]);
        return Object.fromEntries(this.map((item) => [String((item as Record<string, unknown>)[keyBy]), (item as Record<string, unknown>)[key]]));
    }

    /**
     * The items by a key: an object of item by key value.
     */
    keyBy<R>(selector: Selector<T, R>): Record<string, T> {
        return Object.fromEntries(this.map((item) => [String(this.read(selector, item)), item]));
    }

    /**
     * The items grouped by a key: an object of collections.
     */
    groupBy<R>(selector: Selector<T, R>): Record<string, Collection<T>> {
        const groups: Record<string, Collection<T>> = {};
        for (const item of this) (groups[String(this.read(selector, item))] ??= new Collection<T>()).push(item);
        return groups;
    }

    /**
     * A sorted copy, by a key or a function, ascending. Numbers and numeric text sort by their value, exactly
     * (`"9.50"` before `"10.00"`); other values as JavaScript orders them.
     */
    sortBy<R>(selector: Selector<T, R>, descending = false): Collection<T> {
        const copy = Collection.make(this);
        return copy.sort((a, b) => {
            const order = orderOf(this.read(selector, a), this.read(selector, b));
            return descending ? -order : order;
        });
    }

    /**
     * A sorted copy, by a key or a function, descending.
     */
    sortByDesc<R>(selector: Selector<T, R>): Collection<T> {
        return this.sortBy(selector, true);
    }

    /**
     * The sum of a key, a function, or the items, leaving null and missing values out. Numbers add up to a number; once
     * any value is text, the sum is exact decimal text at the largest scale among the values (`"0.10"` and `"0.20"`
     * give `"0.30"`), a number beside it joining by the digits JavaScript prints for it. Text that isn't a number, or a
     * value beside text that isn't a finite number, is refused. With no value to add, the sum is the number 0.
     */
    sum(): SumOf<T>;
    sum<K extends KeyOf<T>>(key: K): SumOf<T[K]>;
    sum<R>(selector: { selector(item: T): R }["selector"]): SumOf<R>;
    sum<R>(selector?: Selector<T, R>): number | string {
        const values = this.present(selector);

        if (!values.some((value) => typeof value === "string")) {
            return values.reduce((total: number, value) => total + Number(value), 0);
        }

        return sumExactly(values);
    }

    /**
     * The average of a key, a function, or the items, leaving null and missing values out; null when there is no value.
     */
    avg<R>(selector?: Selector<T, R>): number | null {
        const values = this.present(selector);

        if (!values.length) {
            return null;
        }

        return values.reduce((total: number, value) => total + Number(value), 0) / values.length;
    }

    /**
     * The smallest value of a key, a function, or the items, leaving null and missing values out; null when there is
     * no value. Numbers and numeric text compare by their value, exactly.
     */
    min<R>(selector?: Selector<T, R>): unknown {
        const values = this.present(selector);
        return values.length ? values.reduce((a, b) => (orderOf(b, a) < 0 ? b : a)) : null;
    }

    /**
     * The largest value of a key, a function, or the items, leaving null and missing values out; null when there is
     * no value. Numbers and numeric text compare by their value, exactly.
     */
    max<R>(selector?: Selector<T, R>): unknown {
        const values = this.present(selector);
        return values.length ? values.reduce((a, b) => (orderOf(b, a) > 0 ? b : a)) : null;
    }

    /**
     * The values of a key, a function, or the items that aren't null or missing.
     */
    private present<R>(selector?: Selector<T, R>): unknown[] {
        return Array.from(this, (item) => this.read(selector, item)).filter((value) => value !== null && value !== undefined);
    }

    /**
     * The first item, or the first a predicate accepts; undefined when there is none.
     */
    first(predicate?: (item: T, index: number) => boolean): T | undefined {
        return predicate ? super.find(predicate) : this[0];
    }

    /**
     * The last item, or the last a predicate accepts; undefined when there is none.
     */
    last(predicate?: (item: T, index: number) => boolean): T | undefined {
        if (!predicate) return this[this.length - 1];
        for (let i = this.length - 1; i >= 0; i--) if (predicate(this[i]!, i)) return this[i];
        return undefined;
    }

    /**
     * The items whose key compares to a value (`where("votes", ">", 3)`, `where("active", true)`). Numbers and numeric
     * text compare by their value, exactly, so `"10.00"` is more than `"9.50"` and equal to `"10"`.
     */
    where<K extends KeyOf<T>>(key: K, value: unknown): Collection<T>;
    where<K extends KeyOf<T>>(key: K, operator: Op, value: unknown): Collection<T>;
    where(key: string, operator: unknown, value?: unknown): Collection<T> {
        const [op, expected] =
            value === undefined && !["=", "==", "===", "!=", "!==", "<>", "<", ">", "<=", ">="].includes(operator as string)
                ? ["=", operator]
                : [operator as Op, value];
        return this.filter((item) => compare((item as Record<string, unknown>)[key], op as Op, expected));
    }

    /**
     * The first item whose key compares to a value.
     */
    firstWhere<K extends KeyOf<T>>(key: K, operatorOrValue: unknown, value?: unknown): T | undefined {
        return (value === undefined ? this.where(key, operatorOrValue) : this.where(key, operatorOrValue as Op, value))[0];
    }

    /**
     * The items whose key is one of the values: a value matches its text, and numbers and numeric text match by their
     * value (`"10.00"` matches 10 and `"10"`).
     */
    whereIn<K extends KeyOf<T>>(key: K, values: unknown[]): Collection<T> {
        const set = new Set(values.map(matchKey));
        return this.filter((item) => set.has(matchKey((item as Record<string, unknown>)[key])));
    }

    /**
     * The items whose key is none of the values, matched as whereIn() matches them.
     */
    whereNotIn<K extends KeyOf<T>>(key: K, values: unknown[]): Collection<T> {
        const set = new Set(values.map(matchKey));
        return this.filter((item) => !set.has(matchKey((item as Record<string, unknown>)[key])));
    }

    /**
     * Whether there are no items.
     */
    isEmpty(): boolean {
        return this.length === 0;
    }

    /**
     * Whether there are items.
     */
    isNotEmpty(): boolean {
        return this.length > 0;
    }

    /**
     * The items in collections of `size`, the last one shorter; an empty collection for a size of 0 or less. A size
     * that isn't a whole number is refused.
     */
    chunk(size: number): Collection<Collection<T>> {
        if (!Number.isInteger(size)) {
            throw new Error(`chunk() takes a whole number of items, not ${size}.`);
        }

        const chunks = new Collection<Collection<T>>();

        if (size <= 0) {
            return chunks;
        }

        for (let i = 0; i < this.length; i += size) {
            chunks.push(Collection.make(this.slice(i, i + size)));
        }

        return chunks;
    }

    /**
     * Two collections: the items a predicate accepts, and the rest.
     */
    partition(predicate: (item: T, index: number) => boolean): [Collection<T>, Collection<T>] {
        const yes = new Collection<T>();
        const no = new Collection<T>();
        this.forEach((item, i) => (predicate(item, i) ? yes : no).push(item));
        return [yes, no];
    }

    /**
     * Run fn for each item, stopping when it returns false.
     */
    each(fn: (item: T, index: number) => unknown): this {
        for (let i = 0; i < this.length; i++) if (fn(this[i]!, i) === false) break;
        return this;
    }

    /**
     * The items as a plain array.
     */
    all(): T[] {
        return Array.from(this);
    }

    /**
     * The items as they serialise: each model's toJSON().
     */
    toJSON(): unknown[] {
        return Array.from(this, (item) =>
            item && typeof (item as unknown as ModelLike).toJSON === "function" ? (item as unknown as ModelLike).toJSON() : item
        );
    }

    /**
     * The items as plain data: the same as toJSON().
     */
    toArray(): unknown[] {
        return this.toJSON();
    }

    // ---- array methods that keep the collection type

    /**
     * Array's map, giving a collection.
     */
    override map<U>(fn: (value: T, index: number, array: T[]) => U, thisArg?: unknown): Collection<U> {
        return super.map(fn, thisArg) as Collection<U>;
    }

    /**
     * Array's filter, giving a collection.
     */
    override filter<S extends T>(predicate: (value: T, index: number, array: T[]) => value is S, thisArg?: unknown): Collection<S>;
    override filter(predicate: (value: T, index: number, array: T[]) => unknown, thisArg?: unknown): Collection<T>;
    override filter(predicate: (value: T, index: number, array: T[]) => unknown, thisArg?: unknown): Collection<T> {
        return super.filter(predicate, thisArg) as Collection<T>;
    }

    /**
     * Array's slice, giving a collection.
     */
    override slice(start?: number, end?: number): Collection<T> {
        return super.slice(start, end) as Collection<T>;
    }
}

/**
 * Compare for the collection's where(): `=` and `!=` compare loosely (1 matches "1"), `===` and `!==` strictly. Two
 * numbers or numeric texts compare by their value, exactly, for every operator but the strict ones.
 */
function compare(actual: unknown, op: Op, expected: unknown): boolean {
    const a = actual as never;
    const b = expected as never;
    const numeric = numericOrder(actual, expected);

    switch (op) {
        case "=":
        case "==":
            return numeric === null ? a == b : numeric === 0; // loose on purpose: 1 matches "1"
        case "===":
            return a === b;
        case "!=":
        case "<>":
            return numeric === null ? a != b : numeric !== 0; // loose on purpose
        case "!==":
            return a !== b;
        case "<":
            return numeric === null ? a < b : numeric < 0;
        case ">":
            return numeric === null ? a > b : numeric > 0;
        case "<=":
            return numeric === null ? a <= b : numeric <= 0;
        case ">=":
            return numeric === null ? a >= b : numeric >= 0;
    }
}

/**
 * The order of two values for sorting, min() and max(): by value for numbers and numeric text, otherwise as
 * JavaScript's `<` and `>` order them (0 when neither is less).
 */
function orderOf(a: unknown, b: unknown): number {
    const numeric = numericOrder(a, b);

    if (numeric !== null) {
        return numeric;
    }

    return (a as never) < (b as never) ? -1 : (a as never) > (b as never) ? 1 : 0;
}

/** A number in decimal text: digits with an optional sign and decimal point, as a decimal column reads. */
const NUMERIC_TEXT = /^([+-]?)(\d*)(?:\.(\d*))?$/;

/** A decimal number's parts: its sign, and its digits before and after the point. */
type DecimalParts = { negative: boolean; whole: string; fraction: string };

/**
 * A number, a bigint or numeric text as its decimal parts as written (a number as JavaScript prints it), or null for
 * any other value (NaN and the infinities included).
 */
function writtenParts(value: unknown): DecimalParts | null {
    let text: string;

    if (typeof value === "number") {
        if (!Number.isFinite(value)) {
            return null;
        }

        text = numberToPlain(value);
    } else if (typeof value === "bigint") {
        text = value.toString();
    } else if (typeof value === "string") {
        text = value;
    } else {
        return null;
    }

    const match = NUMERIC_TEXT.exec(text);

    // a sign or a point alone isn't a number
    if (!match || !/\d/.test(text)) {
        return null;
    }

    return { negative: match[1] === "-", whole: match[2]!, fraction: match[3] ?? "" };
}

/**
 * A number, a bigint or numeric text as its exact decimal parts, without the zeros that add nothing, or null for any
 * other value.
 */
function decimalParts(value: unknown): DecimalParts | null {
    const parts = writtenParts(value);

    if (!parts) {
        return null;
    }

    const whole = parts.whole.replace(/^0+/, "");
    const fraction = parts.fraction.replace(/0+$/, "");

    // zero has no sign, so "-0" equals "0"
    return { negative: parts.negative && (whole !== "" || fraction !== ""), whole, fraction };
}

/**
 * The exact sum of numbers and numeric text, as text at the largest scale among them: each value is made a whole
 * number of that scale's units and the units are added as bigints, so no digit goes through a float.
 */
function sumExactly(values: readonly unknown[]): string {
    const terms = values.map((value) => {
        const parts = writtenParts(value);

        if (!parts) {
            throw new Error(
                `sum() adds numbers and numeric text, and ${typeof value === "string" ? JSON.stringify(value) : String(value)} is neither.`
            );
        }

        return parts;
    });

    const scale = terms.reduce((largest, term) => Math.max(largest, term.fraction.length), 0);
    let total = 0n;

    for (const term of terms) {
        const units = BigInt(`${term.whole || "0"}${term.fraction.padEnd(scale, "0")}`);
        total += term.negative ? -units : units;
    }

    const negative = total < 0n;
    const digits = (negative ? -total : total).toString().padStart(scale + 1, "0");
    const whole = scale ? digits.slice(0, -scale) : digits;

    return `${negative ? "-" : ""}${whole}${scale ? `.${digits.slice(-scale)}` : ""}`;
}

/**
 * How two numbers or numeric texts compare by their exact value (-1, 0 or 1), or null when either isn't one.
 */
function numericOrder(a: unknown, b: unknown): number | null {
    // two numbers compare exactly as they are; NaN compares as JavaScript compares it
    if (typeof a === "number" && typeof b === "number") {
        if (Number.isNaN(a) || Number.isNaN(b)) {
            return null;
        }

        return a < b ? -1 : a > b ? 1 : 0;
    }

    const x = decimalParts(a);
    const y = decimalParts(b);

    if (!x || !y) {
        return null;
    }

    if (x.negative !== y.negative) {
        return x.negative ? -1 : 1;
    }

    const magnitude = compareMagnitude(x, y);

    return x.negative ? -magnitude : magnitude;
}

/**
 * How the sizes of two decimal numbers compare, sign left aside: more whole digits is larger, then digit by digit.
 */
function compareMagnitude(x: DecimalParts, y: DecimalParts): number {
    if (x.whole.length !== y.whole.length) {
        return x.whole.length < y.whole.length ? -1 : 1;
    }

    if (x.whole !== y.whole) {
        return x.whole < y.whole ? -1 : 1;
    }

    const width = Math.max(x.fraction.length, y.fraction.length);
    const xf = x.fraction.padEnd(width, "0");
    const yf = y.fraction.padEnd(width, "0");

    return xf === yf ? 0 : xf < yf ? -1 : 1;
}

/**
 * What whereIn() matches a value by: a number or numeric text by its value written one way (`"10.00"`, 10 and `"10"`
 * all as `"10"`), anything else by its text.
 */
function matchKey(value: unknown): string {
    const parts = decimalParts(value);

    if (!parts) {
        return String(value);
    }

    return `${parts.negative ? "-" : ""}${parts.whole || "0"}${parts.fraction ? `.${parts.fraction}` : ""}`;
}
