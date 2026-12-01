import type { Builder } from "#src/orm/builder";
import type { Collection } from "#src/orm/collection";

/*
 * The few types that follow models and relations: a model class and its instances, a model's query (its builder with
 * its scopes), and the methods a relation's query offers. They say what a call gives back; they don't check column or
 * relation names, which the database and the package check when the query runs. Nothing here exists at run time.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- any constructor
export type AnyModelClass = abstract new (...args: any) => object;

/** A model class: a constructor with its table. */
export type ModelClass = { readonly table: string } & AnyModelClass;

/** The instances a model class makes. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- any constructor
export type InstanceOf<C> = C extends abstract new (...args: any) => infer I ? I : never;

/** The key of the type-only marker on a query in plain mode (never set at run time). */
export const PLAIN: unique symbol = Symbol("orm.plain");

/** A type-only marker on a query: it returns plain objects of type R (plain()). */
export type PlainMode<R = PlainRow> = { readonly [PLAIN]: R };

/** A row in plain mode, unless `plain<Row>()` names its type: a plain object whose values the caller knows. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- trusted: the caller knows what it selected
export type PlainRow = Record<string, any>;

/** One result of a query: a model, or a plain object in plain mode. */
export type ResultOf<Q> = Q extends PlainMode<infer R> ? R : Q extends { readonly model: infer C } ? InstanceOf<C> : never;

/** A query's list of results: a Collection of models, or an array of plain objects in plain mode. */
export type ListOf<Q> = Q extends PlainMode<infer R> ? R[] : Collection<ResultOf<Q>>;

/**
 * A closure that narrows a relation's query (with(), whereHas(), withCount() …). Its query is a builder; to call the
 * related model's scopes on it, name its type: `(q: QueryOf<typeof Post>) => q.published()`. (Written as a method, so
 * a closure that names a narrower query type is accepted.)
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the related model's builder, of any model
export type RelationClosure = { narrow(query: Builder<any>): unknown }["narrow"];

/** A belongsToMany relation's query in a closure, with its pivot filters: `(q: PivotQuery) => q.wherePivot("active", true)`. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the related model's builder, of any model
export type PivotQuery = Builder<any> & PivotFilters<PivotQuery>;

/**
 * with()'s map form: per path, a closure or `true`; per relation name, a list of the related model's paths. (A morphTo's
 * constraint takes the two-argument form, `with("commentable", (morph: MorphToConstraint) => …)`.)
 */
export type WithMap = { [path: string]: RelationClosure | true | readonly (string | WithMap)[] };

/** The aggregate functions withCount(), withSum() … and loadCount(), loadSum() … run. */
export type AggregateFn = "count" | "sum" | "avg" | "min" | "max" | "exists";

/** `loadMorph("commentable", { post: ["author"], video: ["channel"] })`: relations per morph alias. */
export type MorphLoadMap = Record<string, string[]>;

/** A model class's query: its builder, with the scopes the class's scopes() returns as methods. */
export type QueryOf<C> = BaseQueryOf<C> & ScopesOf<C>;

/**
 * A model class's builder: its own (`static builder = PostQuery`), or the default Builder. A subclass that inherits its
 * parent's builder still gets its own instances back (`model` names the class the query is of).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- any constructor
export type BaseQueryOf<C> = C extends { readonly builder: abstract new (...args: any) => infer B }
    ? B & { readonly model: C }
    : Builder<C & ModelClass>;

/** A class's scopes() as query methods: each takes the scope's arguments after the query and returns the query. */
type ScopesOf<C> = C extends { scopes(): infer S }
    ? [keyof S] extends [never]
        ? unknown
        : { [K in keyof S]: S[K] extends (query: never, ...args: infer A) => unknown ? <Q>(this: Q, ...args: A) => Q : never }
    : unknown;

/** A model instance's relations: what its relations() returns. */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- a model without relations has none
export type RelationsOf<I> = I extends { relations(): infer R } ? R : {};

/** The class a relation points at. */
export type TargetClass<R> = R extends { readonly related: () => infer C } ? C : never;

/** An instance of the model a relation points at. */
export type TargetOf<R> = InstanceOf<TargetClass<R>>;

type PivotKind = "belongsToMany" | "morphToMany" | "morphedByMany";

/** The relation-write methods each kind of relation adds to its query. */
type HasOneOrManyMethods<R> = {
    /** Create a related model with the foreign key set, and save it. */
    create(attributes?: Record<string, unknown>): Promise<TargetOf<R>>;
    /** Create a related model without firing events. */
    createQuietly(attributes?: Record<string, unknown>): Promise<TargetOf<R>>;
    /** Create several related models. */
    createMany(records: Record<string, unknown>[]): Promise<Collection<TargetOf<R>>>;
    /** A new related model with the foreign key set, not saved. */
    make(attributes?: Record<string, unknown>): TargetOf<R>;
    /** Set the foreign key on a model and save it. */
    save<M extends TargetOf<R>>(model: M): Promise<M>;
    /** Save several models with the foreign key set. */
    saveMany<M extends TargetOf<R>>(models: M[]): Promise<M[]>;
    /** Save without firing events. */
    saveQuietly<M extends TargetOf<R>>(model: M): Promise<M>;
    /** The first related model matching `attributes`, or a new one created with `values` too. */
    firstOrCreate(attributes?: Record<string, unknown>, values?: Record<string, unknown>): Promise<TargetOf<R>>;
    /** The first related model matching `attributes`, or a new unsaved one. */
    firstOrNew(attributes?: Record<string, unknown>, values?: Record<string, unknown>): Promise<TargetOf<R>>;
    /** Update the first related model matching `attributes`, or create it. */
    updateOrCreate(attributes: Record<string, unknown>, values?: Record<string, unknown>): Promise<TargetOf<R>>;
    /** Create a related model; when a unique constraint says it exists, return that one. */
    createOrFirst(attributes: Record<string, unknown>, values?: Record<string, unknown>): Promise<TargetOf<R>>;
};

type BelongsToMethods<R> = {
    /** Point the child at this model (sets the foreign key and the loaded relation; save the child to keep it). */
    associate(model: TargetOf<R> | string | number | null): unknown;
    /** Clear the foreign key and the loaded relation. */
    dissociate(): unknown;
};

/** Ids to attach: one, several, models, or `{ id: pivotAttributes }`. */
export type AttachIds = string | number | object | readonly (string | number | object)[] | Record<string | number, Record<string, unknown>>;

/** What sync() and its variants report. */
type SyncResult = { attached: (string | number)[]; detached: (string | number)[]; updated: (string | number)[] };

type BelongsToManyMethods<R> = {
    /** Insert pivot rows linking these ids (with pivot attributes). */
    attach(ids: AttachIds, attributes?: Record<string, unknown>, touch?: boolean): Promise<void>;
    /** Delete pivot rows for these ids, or for every linked row, of the links the pivot conditions keep; returns how many went. */
    detach(ids?: AttachIds, touch?: boolean): Promise<number>;
    /** Make the links the pivot conditions keep exactly these ids: attach the missing, detach the rest, update pivot attributes given. */
    sync(ids: AttachIds, detaching?: boolean): Promise<SyncResult>;
    /** sync() without detaching. */
    syncWithoutDetaching(ids: AttachIds): Promise<SyncResult>;
    /** sync() with the same pivot attributes for every id. */
    syncWithPivotValues(ids: AttachIds, values: Record<string, unknown>, detaching?: boolean): Promise<SyncResult>;
    /** Attach the ids not linked and detach those that are (of the links the pivot conditions keep). */
    toggle(ids: AttachIds, touch?: boolean): Promise<{ attached: (string | number)[]; detached: (string | number)[] }>;
    /** Update the pivot attributes of one linked id, if the pivot conditions keep its link; returns how many rows changed. */
    updateExistingPivot(id: string | number | object, attributes: Record<string, unknown>, touch?: boolean): Promise<number>;
    /** attach() in a transaction: every pivot row is written, or none. */
    attachOrFail(ids: AttachIds, attributes?: Record<string, unknown>, touch?: boolean): Promise<void>;
    /** detach() in a transaction. */
    detachOrFail(ids?: AttachIds, touch?: boolean): Promise<number>;
    /** sync() in a transaction: the detaches, attaches and updates all happen, or none does. */
    syncOrFail(ids: AttachIds, detaching?: boolean): Promise<SyncResult>;
    /** syncWithoutDetaching() in a transaction. */
    syncWithoutDetachingOrFail(ids: AttachIds): Promise<SyncResult>;
    /** syncWithPivotValues() in a transaction. */
    syncWithPivotValuesOrFail(ids: AttachIds, values: Record<string, unknown>, detaching?: boolean): Promise<SyncResult>;
    /** toggle() in a transaction. */
    toggleOrFail(ids: AttachIds, touch?: boolean): Promise<{ attached: (string | number)[]; detached: (string | number)[] }>;
    /** updateExistingPivot() in a transaction. */
    updateExistingPivotOrFail(id: string | number | object, attributes: Record<string, unknown>, touch?: boolean): Promise<number>;
    /** Create a related model and attach it. */
    create(attributes?: Record<string, unknown>, pivot?: Record<string, unknown>): Promise<TargetOf<R>>;
    /** Create several related models and attach them. */
    createMany(records: Record<string, unknown>[], pivots?: Record<string, unknown>[]): Promise<Collection<TargetOf<R>>>;
    /** Save a model and attach it. */
    save<M extends TargetOf<R>>(model: M, pivot?: Record<string, unknown>): Promise<M>;
    /** Save several models and attach them. */
    saveMany<M extends TargetOf<R>>(models: M[], pivots?: Record<string, unknown>[]): Promise<M[]>;
    /** The first linked model matching `attributes`, or a new one created and attached. */
    firstOrCreate(attributes?: Record<string, unknown>, values?: Record<string, unknown>, pivot?: Record<string, unknown>): Promise<TargetOf<R>>;
    /** Update the first linked model matching `attributes`, or create and attach it. */
    updateOrCreate(attributes: Record<string, unknown>, values?: Record<string, unknown>, pivot?: Record<string, unknown>): Promise<TargetOf<R>>;
    /** The ids linked to the parent (the related keys in the pivot table), of the links the pivot conditions keep. */
    allRelatedIds(): Promise<(string | number)[]>;
} & PivotFilters<RelatedQuery<R>>;

/**
 * The pivot filters of a query joined to the pivot table, returning `Q`, the query they're called on. On a parent's
 * relation query they hold for its pivot writes too.
 */
interface PivotFilters<Q> {
    /** Filter on a pivot column. */
    wherePivot(column: string, operator: unknown, value?: unknown): Q;
    /** Or-filter on a pivot column, inside the parent's links. */
    orWherePivot(column: string, operator: unknown, value?: unknown): Q;
    /** A pivot column is one of the values. */
    wherePivotIn(column: string, values: unknown[]): Q;
    /** A pivot column is none of the values. */
    wherePivotNotIn(column: string, values: unknown[]): Q;
    /** A pivot column is null. */
    wherePivotNull(column: string): Q;
    /** A pivot column is not null. */
    wherePivotNotNull(column: string): Q;
    /** A pivot column lies between two values. */
    wherePivotBetween(column: string, range: [unknown, unknown]): Q;
    /** Order by a pivot column. */
    orderByPivot(column: string, direction?: "asc" | "desc"): Q;
}

type MethodsOf<R> = R extends { readonly type: "hasMany" | "hasOne" | "morphMany" | "morphOne" }
    ? HasOneOrManyMethods<R>
    : R extends { readonly type: "belongsTo" | "morphTo" }
      ? BelongsToMethods<R>
      : R extends { readonly type: PivotKind }
        ? BelongsToManyMethods<R>
        : unknown;

/**
 * A relation's query for one parent (`user.related("posts")`): the related model's own builder (its scopes included),
 * constrained to the parent, with the relation's write methods.
 */
export type RelatedQuery<R> = R extends { readonly type: "morphTo" }
    ? BelongsToMethods<R> & Builder<ModelClass>
    : MethodsOf<R> & QueryOf<TargetClass<R>>;
