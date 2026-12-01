import { AbstractPaginator, CursorPaginator, LengthAwarePaginator, Paginator } from "#src/pagination/paginator";

/*
 * API resources: a class per output shape, whose toArray() picks what
 * leaves the API. Conditional values (`when`, `whenLoaded` …) that don't apply are left out of the output, and the
 * output's type is worked out from toArray(): such keys are optional, nested resources are their own output.
 */

declare const MISSING: unique symbol;

export class MissingValue {
    declare readonly [MISSING]: true;

    /**
     * Whether a value is the missing marker (it is left out of the output).
     */
    static is(value: unknown): value is MissingValue {
        return value instanceof MissingValue;
    }
}

const missing = new MissingValue();

/** What a resource's toArray() value becomes in the output. */
type Value<V> = V extends MissingValue
    ? never
    : V extends JsonResource<unknown, unknown>
      ? ResolvedOf<V>
      : V extends Date
        ? string
        : V extends { toJSON(): infer J }
          ? J
          : V extends readonly (infer E)[]
            ? Value<E>[]
            : V extends object
              ? Output<V>
              : V;

type Required_<O> = { [K in keyof O as MissingValue extends O[K] ? never : K]: Value<O[K]> };
type Optional_<O> = { [K in keyof O as MissingValue extends O[K] ? K : never]?: Value<Exclude<O[K], MissingValue>> };

/** What a resource resolves to: its toArray() as output; a collection: its items' outputs. */
export type ResolvedOf<R> = R extends { readonly collects: new (resource: never) => infer T }
    ? ResolvedOf<T>[]
    : R extends { toArray: () => infer O }
      ? Output<O>
      : never;

/** A toArray() object as it leaves the API: missing values dropped (their keys optional), resources resolved. */
export type Output<O> = { [K in keyof (Required_<O> & Optional_<O>)]: (Required_<O> & Optional_<O>)[K] };

type ModelLike = {
    relationLoaded?(name: string): boolean;
    getRelation?(name: string): unknown;
    getAttribute?(key: string): unknown;
    getAttributes?(): Record<string, unknown>;
    toJSON?(): unknown;
};

/**
 * A resource of R, whose response body (toJSON()) is a B: an object for one resource; an object or, with wrapping off,
 * the list itself for a collection.
 */
export class JsonResource<R = unknown, B = Record<string, unknown>> {
    /** The top-level key the output is wrapped in (null: not wrapped). */
    static wrap: string | null = "data";
    readonly resource: R;
    protected extra: Record<string, unknown> = {};

    /**
     * A resource around one value (usually a model).
     */
    constructor(resource: R) {
        this.resource = resource;
    }

    /**
     * A resource around one value: `UserResource.make(user)`.
     */
    static make<T, V>(this: new (resource: V) => T, resource: V): T {
        return new this(resource);
    }

    /**
     * A collection of this resource over models, a collection, or a page: `UserResource.collection(users)`.
     */
    static collection<T, V>(this: new (resource: V) => T, resources: Iterable<V> | AbstractPaginator<V>): ResourceCollection<T>;
    static collection<T, V>(this: new (resource: V) => T, resources: MissingValue): MissingValue;
    static collection<T, V>(
        this: new (resource: V) => T,
        resources: Iterable<V> | AbstractPaginator<V> | MissingValue
    ): ResourceCollection<T> | MissingValue;
    static collection(this: new (resource: never) => unknown, resources: unknown): unknown {
        if (MissingValue.is(resources)) return resources;
        return new ResourceCollection(this as never, resources as never);
    }

    /**
     * Turn wrapping off for every resource (one that didn't set its own key with wrapWith()): a resource's output is the
     * output itself, and a collection's the list, unless there is top-level data to add beside it (with(),
     * additional(), a page's links and meta), which keeps it in `data`.
     */
    static withoutWrapping(): void {
        JsonResource.wrap = null;
    }

    /**
     * Wrap the output in this key.
     */
    static wrapWith(key: string | null): void {
        this.wrap = key;
    }

    /**
     * The output: by default the resource's own toJSON() (a model's attributes and loaded relations).
     */
    toArray(): object {
        const resource = this.resource as ModelLike | null;
        if (resource && typeof resource.toJSON === "function") return resource.toJSON() as object;
        return (resource ?? {}) as object;
    }

    /**
     * Top-level data to add next to the wrapped output.
     */
    with(): Record<string, unknown> {
        return {};
    }

    /**
     * More top-level data for this response, merged with what earlier calls added (a key given again takes the later
     * value).
     */
    additional(data: Record<string, unknown>): this {
        this.extra = { ...this.extra, ...data };
        return this;
    }

    /**
     * The output, missing values dropped, nested resources resolved.
     */
    resolve(): ResolvedOf<this> {
        if (this.resource === null || this.resource === undefined) return null as never;
        return resolveValue(this.toArray()) as never;
    }

    /**
     * The response body: the output wrapped (unless turned off), with with() and additional().
     */
    toJSON(): B {
        return wrap(this.resolve(), (this.constructor as typeof JsonResource).wrap, { ...this.with(), ...this.extra }) as B;
    }

    /**
     * A value only when the condition holds; otherwise left out, or `otherwise` (called when it is a function).
     */
    protected when<V, D = MissingValue>(condition: unknown, value: V | (() => V), otherwise?: D | (() => D)): V | D {
        if (condition) return typeof value === "function" ? (value as () => V)() : value;
        return fallbackTo(otherwise);
    }

    /**
     * A value only when it isn't null; otherwise left out, or `otherwise` (called when it is a function).
     */
    protected whenNotNull<V, D = MissingValue>(value: V, otherwise?: D | (() => D)): NonNullable<V> | NoInfer<D> {
        if (value === null || value === undefined) {
            return fallbackTo(otherwise);
        }

        return value as NonNullable<V>;
    }

    /**
     * The model's attribute (or a value) only when the model holds it: one it was read or set with, not a column it
     * only casts or an accessor. A value function is handed the attribute, null included. Otherwise left out, or
     * `otherwise` (called when it is a function).
     */
    protected whenHas<V = unknown, D = MissingValue>(attribute: string, value?: V | ((v: unknown) => V), otherwise?: D | (() => D)): V | NoInfer<D> {
        const resource = this.resource as ModelLike;
        const has = typeof resource.getAttributes === "function" ? attribute in resource.getAttributes() : attribute in (resource as object);

        if (!has) {
            return fallbackTo(otherwise);
        }

        const current =
            typeof resource.getAttribute === "function" ? resource.getAttribute(attribute) : (resource as Record<string, unknown>)[attribute];
        if (value === undefined) return current as V;
        return typeof value === "function" ? (value as (v: unknown) => V)(current) : value;
    }

    /**
     * The loaded relation (or a value made from it) only when it's loaded: `PostResource.collection(this.whenLoaded("posts"))`.
     * Otherwise left out, or `otherwise` (called when it is a function).
     */
    protected whenLoaded<V = never, D = MissingValue>(
        relation: string,
        value?: V | ((loaded: never) => V),
        otherwise?: D | (() => D)
    ): V | NoInfer<D> {
        const resource = this.resource as ModelLike;

        if (!resource?.relationLoaded?.(relation)) {
            return fallbackTo(otherwise);
        }

        const loaded = resource.getRelation!(relation);
        if (value === undefined) return loaded as never;
        if (loaded === null) return null as never;
        return typeof value === "function" ? (value as (l: unknown) => V)(loaded) : value;
    }

    /**
     * A relation's count (`withCount`) only when it was counted; a count that is null gives null without the value
     * function being called. Otherwise left out, or `otherwise` (called when it is a function).
     */
    protected whenCounted<V = number, D = MissingValue>(
        relation: string,
        value?: V | ((count: number) => V),
        otherwise?: D | (() => D)
    ): V | NoInfer<D> {
        const count = this.whenHas<number>(`${relation}_count`);

        if (MissingValue.is(count)) {
            return fallbackTo(otherwise);
        }

        if (value === undefined) return count as V;

        // withCount never gives null; a count set to null by hand stays null
        if (count === null) {
            return null as never;
        }

        return typeof value === "function" ? (value as (c: number) => V)(count) : value;
    }

    /**
     * A relation aggregate (`withSum("posts", "votes")` …) only when it was loaded; an aggregate that is null (the
     * largest of no rows) gives null without the value function being called. Otherwise left out, or `otherwise`
     * (called when it is a function).
     */
    protected whenAggregated<V = unknown, D = MissingValue>(
        relation: string,
        column: string,
        fn: string,
        value?: V | ((aggregate: unknown) => V),
        otherwise?: D | (() => D)
    ): V | null | NoInfer<D> {
        const aggregate = this.whenHas(`${relation}_${fn}_${column}`);

        if (MissingValue.is(aggregate)) {
            return fallbackTo(otherwise);
        }

        if (value === undefined) return aggregate as V;

        if (aggregate === null) {
            return null;
        }

        return typeof value === "function" ? (value as (a: unknown) => V)(aggregate) : value;
    }

    /**
     * A value from the pivot only when the model was loaded through that pivot table: the value function is handed the
     * pivot. Otherwise left out, or `otherwise` (called when it is a function).
     */
    protected whenPivotLoaded<V, D = MissingValue>(table: string, value: V | ((pivot: never) => V), otherwise?: D | (() => D)): V | NoInfer<D> {
        return this.whenPivotLoadedAs("pivot", table, value, otherwise);
    }

    /**
     * whenPivotLoaded() for a pivot under another name, as a relation's `as("membership")` gives it.
     */
    protected whenPivotLoadedAs<V, D = MissingValue>(
        accessor: string,
        table: string,
        value: V | ((pivot: never) => V),
        otherwise?: D | (() => D)
    ): V | NoInfer<D> {
        const resource = this.resource as ModelLike;
        const pivot = resource?.relationLoaded?.(accessor) ? (resource.getRelation!(accessor) as { getTable?(): string } | null) : null;

        if (!pivot || pivot.getTable?.() !== table) {
            return fallbackTo(otherwise);
        }

        return typeof value === "function" ? (value as (p: unknown) => V)(pivot) : value;
    }

    /**
     * Several values only when the condition holds; spread it into toArray(): `...this.mergeWhen(isAdmin, { secret })`.
     */
    protected mergeWhen<O extends Record<string, unknown>>(condition: unknown, values: O | (() => O)): { [K in keyof O]: O[K] | MissingValue } {
        if (!condition) {
            const keys = typeof values === "function" ? Object.keys(values()) : Object.keys(values);
            return Object.fromEntries(keys.map((k) => [k, missing])) as never;
        }
        return (typeof values === "function" ? values() : values) as never;
    }

    /**
     * Several values, always; spread it into toArray().
     */
    protected merge<O extends Record<string, unknown>>(values: O | (() => O)): O {
        return typeof values === "function" ? values() : values;
    }
}

export class ResourceCollection<T> extends JsonResource<unknown, Record<string, unknown> | unknown[]> {
    readonly collection: T[];
    readonly paginator: AbstractPaginator<unknown> | null;
    readonly collects: new (resource: never) => T;

    /**
     * A collection of resources of one class over models, a collection, or a page.
     */
    constructor(collects: new (resource: never) => T, resources: Iterable<unknown> | AbstractPaginator<unknown> | MissingValue) {
        const items = MissingValue.is(resources) ? [] : resources instanceof AbstractPaginator ? resources.items() : [...resources];
        super(resources);
        this.collects = collects;
        this.paginator = resources instanceof AbstractPaginator ? resources : null;
        this.collection = items.map((item) => new collects(item as never));
        void JsonResource;
    }

    /**
     * Every item's output.
     */
    override resolve(): ResolvedOf<this> {
        if (MissingValue.is(this.resource)) return missing as never;
        return this.collection.map((resource) => (resource as JsonResource).resolve()) as never;
    }

    /**
     * The response body: the items wrapped in the collected resource's key, with a page's links and meta, with() and
     * additional(). With wrapping off, the items themselves, unless there is top-level data to put beside them (a
     * page's links and meta, with(), additional()): then they are wrapped in `data`.
     */
    override toJSON(): Record<string, unknown> | unknown[] {
        const wrapper = (this.collects as unknown as typeof JsonResource).wrap;
        const items = this.resolve();
        const top = { ...this.#pageInformation(), ...this.with(), ...this.extra };

        if (!wrapper && !Object.keys(top).length) {
            return items as unknown[];
        }

        return { [wrapper ?? "data"]: items, ...top };
    }

    /**
     * A page's links and meta (nothing for a collection that isn't a page).
     */
    #pageInformation(): Record<string, unknown> {
        const body: Record<string, unknown> = {};
        const page = this.paginator;
        if (page instanceof LengthAwarePaginator) {
            const json = page.toJSON();
            body.links = { first: json.first_page_url, last: json.last_page_url, prev: json.prev_page_url, next: json.next_page_url };
            body.meta = {
                current_page: json.current_page,
                from: json.from,
                last_page: json.last_page,
                links: json.links,
                path: json.path,
                per_page: json.per_page,
                to: json.to,
                total: json.total
            };
        } else if (page instanceof Paginator) {
            const json = page.toJSON();
            body.links = { first: json.first_page_url, last: null, prev: json.prev_page_url, next: json.next_page_url };
            body.meta = { current_page: json.current_page, from: json.from, path: json.path, per_page: json.per_page, to: json.to };
        } else if (page instanceof CursorPaginator) {
            const json = page.toJSON();
            body.links = { first: null, last: null, prev: json.prev_page_url, next: json.next_page_url };
            body.meta = { path: json.path, per_page: json.per_page, next_cursor: json.next_cursor, prev_cursor: json.prev_cursor };
        }
        return body;
    }
}

/**
 * What a conditional value gives when its condition fails: left out when nothing was given, otherwise the value given,
 * called first when it is a function. A null given stays null.
 */
function fallbackTo<D>(otherwise: D | (() => D) | undefined): D {
    if (otherwise === undefined) {
        return missing as D;
    }

    return typeof otherwise === "function" ? (otherwise as () => D)() : otherwise;
}

/**
 * A toArray() value with missing values dropped and resources, models and dates resolved.
 */
function resolveValue(value: unknown): unknown {
    if (MissingValue.is(value)) return value;
    if (value instanceof JsonResource) return value.resolve();
    if (value instanceof Date) return value.toISOString();
    if (Array.isArray(value)) return value.filter((v) => !MissingValue.is(v)).map(resolveValue);
    if (value && typeof value === "object") {
        const toJSON = (value as ModelLike).toJSON;
        if (typeof toJSON === "function" && Object.getPrototypeOf(value) !== Object.prototype) return toJSON.call(value);
        const out: Record<string, unknown> = {};
        for (const [key, v] of Object.entries(value)) {
            if (MissingValue.is(v)) continue;
            const resolved = resolveValue(v);
            if (!MissingValue.is(resolved)) out[key] = resolved;
        }
        return out;
    }
    return value;
}

/**
 * Wrap a response body: in the wrapper key unless the data already has it; in `data` when there's extra top-level
 * data, even with wrapping off.
 */
function wrap(data: unknown, wrapper: string | null, extra: Record<string, unknown>): Record<string, unknown> {
    const hasExtra = Object.keys(extra).length > 0;
    const isObject = data !== null && typeof data === "object" && !Array.isArray(data);
    if (wrapper && !(isObject && wrapper in (data as object))) return { [wrapper]: data, ...extra };
    if (!wrapper && hasExtra) return { data, ...extra };
    return isObject ? { ...(data as Record<string, unknown>), ...extra } : ({ data, ...extra } as Record<string, unknown>);
}
