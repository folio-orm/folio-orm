import { CompiledQuery, sql, type Expression, type SqlBool } from "kysely";
import { connection as getConnection } from "#src/database/connection";
import { databaseText, finerThanMilliseconds, PreciseDate } from "#src/database/precise-date";
import {
    Builder,
    insertReadingBack,
    type InSource,
    type Key,
    type Operator,
    type PageInput,
    type PageOptions,
    type Selection,
    type AnyBuilder
} from "#src/orm/builder";
import { Collection } from "#src/orm/collection";
import {
    castFromDatabase,
    castToDatabase,
    checkSqliteDecimal,
    isZeroDate,
    toInteger,
    checkEnum,
    equivalent,
    formatDate,
    isDateCast,
    resolveCast,
    toBoolean,
    toDate,
    toDecimal,
    type Cast,
    type CastDefinition,
    type CastsAttributes
} from "#src/orm/casts/casts";
import { definedSettings, type ColumnMap, type RowOf } from "#src/orm/columns";
import { covers, flags, strictness, withFlags } from "#src/orm/concerns/context";
import {
    fire,
    fireSynchronously,
    flushListeners,
    forgetBootListeners,
    hasListeners,
    listen,
    MODEL_EVENTS,
    observe,
    whileBooting,
    type Listener,
    type ModelEvent,
    type Observer
} from "#src/orm/concerns/events";
import { addGlobalScope, clearGlobalScopes, globalScopesOf, hasGlobalScope, type Scope, type ScopeClosure } from "#src/orm/concerns/scopes";
import { uuidv7 } from "#src/orm/concerns/unique-ids";
import type { Many } from "#src/orm/factories/factory";
import { BelongsTo } from "#src/orm/relations/belongs-to";
import { BelongsToMany, MorphToMany } from "#src/orm/relations/belongs-to-many";
import { relationDefinitions, type RelationDefinitions } from "#src/orm/relations/definitions";
import { HasMany, HasOne, MorphMany, MorphOne } from "#src/orm/relations/has-one-or-many";
import { MorphTo } from "#src/orm/relations/morph-to";
import { HasManyThrough, HasOneThrough } from "#src/orm/relations/through";
import { eagerLoad, loadAggregate, loadMorph } from "#src/orm/relations/eager";
import { morphAliasFor } from "#src/orm/relations/morph";
import type {
    AnyModelClass,
    BaseQueryOf,
    InstanceOf,
    ModelClass,
    MorphLoadMap,
    QueryOf,
    RelatedQuery,
    RelationClosure,
    RelationsOf,
    WithMap
} from "#src/orm/relations/types";
import {
    ColumnCollisionException,
    MassAssignmentException,
    MissingAttributeException,
    RelationNotFoundException,
    RelationNotLoadedException
} from "#src/errors";
import type { Cursor, CursorPaginator, LengthAwarePaginator, Paginator } from "#src/pagination/paginator";
import type { Attributes, TableName } from "#src/types";

/*
 * The model: one table's rows as objects with behaviour. Settings are static; attributes are
 * the instance's own properties holding their cast values; relations are read through accessors the class defines when
 * it boots, so an unloaded relation is a loud error, never a silent query.
 */

type Row = Record<string, unknown>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the model class at run time
type AnyClass = any;

/** Set while a row is hydrated, so the constructor skips defaults and fill(). */
let hydrating = false;
/** Model classes that have booted (held, so clearBootedModels() can undo each boot). */
const booted = new Set<object>();
/** The classes booting right now. */
const booting = new Set<object>();
/** The column names each class has checked against its methods. */
const checkedColumns = new WeakMap<object, Set<string>>();
/** Each class's resolved casts. */
const castsOf = new WeakMap<object, Map<string, Cast>>();

/** The models being serialised (toArray) and pushed right now, so a relation back to one of them stops there. */
const serialising = new WeakSet<object>();
const pushing = new WeakSet<object>();
/** Marks the accessors a class defines for its relations. */
const RELATION_ACCESSOR = Symbol("orm.relationAccessor");
/** Marks a raw original that moved on since the row was read: its database form is worked out when asked. */
const STALE = Symbol("orm.staleRawOriginal");
/** Global switch: every model unguarded (Model.unguard()). */
let unguardedEverywhere = false;

/** A model class made by Model.table(): its instances have the table's columns as attributes. */
export type TableBase<T extends TableName> = Omit<typeof Model, "prototype" | "table"> & {
    readonly table: T;
    new (attributes?: Row): Model & Attributes<T>;
};

/** A model class made by Model.define(): its instances have the columns it describes as attributes. */
export type DefinedBase<D extends ColumnMap> = Omit<typeof Model, "prototype" | "table" | "columns"> & {
    readonly table: string;
    readonly columns: D;
    new (attributes?: Row): Model & RowOf<D>;
};

/** Each class's query builder with its scopes() as methods, made once per class (null: the class has none). */
const scopedBuilders = new WeakMap<object, (new (model: unknown) => AnyBuilder) | null>();

/** A listener for one model event of one class. */
type EventRegistrar<C> = (listener: Listener<InstanceOf<C>>, options?: { afterCommit?: boolean }) => void;

/** A when() / unless() callback: the query, and the condition's value (trusted: the caller knows what it passed). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- trusted on purpose
type WhenCallback<Q> = (query: Q, value: any) => unknown;

export class Model {
    // ------------------------------------------------------------ settings

    /**
     * The base class for one table's model: `class User extends Model.table("users") {}`.
     */
    static table: <T extends TableName>(table: T) => TableBase<T> = function (this: AnyClass, table: string) {
        const Base = class extends this {};
        Object.defineProperty(Base, "table", { value: table, writable: true, configurable: true, enumerable: true });
        Object.defineProperty(Base, "name", { value: `Model(${table})` });
        return Base;
    } as never;

    /**
     * The base class for a model that describes its own columns, with no schema interface:
     *
     * ```ts
     * class Account extends Model.define("accounts", {
     *     id: column.uuid(),
     *     type: column.enum(["savings", "current"]).fillable(),
     *     balance: column.decimal(2).default("0.00"),
     *     ...column.timestamps()
     * }) {}
     * ```
     *
     * The columns give the model its attribute types and its casts, fillable and hidden columns, defaults, mutators,
     * primary key, timestamps and soft deletes.
     */
    static define: <D extends ColumnMap>(table: string, columns: D) => DefinedBase<D> = function (this: AnyClass, table: string, columns: ColumnMap) {
        const Base = this.table(table);
        for (const [key, value] of Object.entries({ ...definedSettings(table, columns), columns })) {
            Object.defineProperty(Base, key, { value, writable: true, configurable: true, enumerable: true });
        }
        return Base;
    } as never;

    /** The primary key column. */
    static primaryKey = "id";
    /** The primary key's type: "int" for numbers, "string" for uuids and the like. */
    static keyType: "int" | "string" = "int";
    /** Whether the database generates the key (an auto-increment / identity column). */
    static incrementing = true;
    /** The connection the model's queries run on (null: the default). */
    static connection: string | null = null;
    /** Whether created_at / updated_at are maintained. */
    static timestamps = true;
    /** The created-at column (null: none). */
    static CREATED_AT: string | null = "created_at";
    /** The updated-at column (null: none). */
    static UPDATED_AT: string | null = "updated_at";
    /** The soft-delete column. */
    static DELETED_AT = "deleted_at";
    /** The columns fill() / create() / update() may set. */
    static fillable: readonly string[] = [];
    /** The columns they may not set; `["*"]` (the default) guards every column until fillable says otherwise. */
    static guarded: readonly string[] = ["*"];
    /** Attributes left out of toJSON(). */
    static hidden: readonly string[] = [];
    /** When set, the only attributes toJSON() includes. */
    static visible: readonly string[] = [];
    /** Accessors (getters) toJSON() adds. */
    static appends: readonly string[] = [];
    /** How columns are cast (see the casts module). */
    static casts: Readonly<Record<string, CastDefinition>> = {};
    /** Values normalised on the way in: `{ email: (v: string) => v.trim().toLowerCase() }`. */
    static mutators: Readonly<Record<string, (value: never, model: never) => unknown>> = {};
    /** Default attribute values of new models. */
    static attributes: Readonly<Record<string, unknown>> = {};
    /** Relations every query loads. */
    static alwaysWith: readonly string[] = [];
    /** Relations every query counts. */
    static alwaysWithCount: readonly string[] = [];
    /** Page size of paginate() without one. */
    static perPage = 15;
    /** belongsTo / belongsToMany relations whose updated_at moves on when this model is saved. */
    static touches: readonly string[] = [];
    /** Soft deletes: `static override readonly softDeletes = true` (delete() sets deleted_at). */
    static softDeletes?: true;
    /** Columns filled with a new unique id on insert (UUIDv7 unless newUniqueId() says otherwise). */
    static uniqueIds: readonly string[] = [];
    /** The model's own builder (scopes): `static override builder = PostQuery`. */
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- any model's builder
    static builder?: abstract new (model: any) => object;
    /**
     * Query methods written in the model, `Account.query().active()`, on relation queries and in whereHas() too:
     *
     * ```ts
     * static override scopes() {
     *     return this.scope({ active: (q) => q.where("status", "active") });
     * }
     * ```
     *
     * A method rather than a property: TypeScript types a method's result only when it's needed, so a scope may use
     * relations that lead back to its own model.
     */
    static scopes(): Readonly<Record<never, never>> {
        return {};
    }
    /** The columns of a model made by Model.define(). */
    static columns?: Readonly<ColumnMap>;
    /** The name stored in polymorphic `_type` columns (default: the morph map's alias, or the class name). */
    static morphClass?: string;
    /** Event listeners by event. */
    static dispatchesEvents?: Partial<Record<ModelEvent, Listener>>;
    /** The model's factory class: `User.factory()` makes one. */
    static useFactory?: new () => object;
    /** Prunable models: delete in bulk without events. */
    static massPrunable = false;
    /** The format toJSON() writes dates in (PHP date() letters); ISO 8601 when unset. */
    static dateFormat?: string;

    // ------------------------------------------------------------ instance state

    #exists = false;
    #wasRecentlyCreated = false;
    /** Attributes a query computed for this model (counts, raw selects), which are no column of its table. */
    #computed: Set<string> | null = null;
    #original: Row = {};
    // created when first needed: most models a query returns are only read
    #changes: Row | null = null;
    #previous: Row | null = null;
    /** The row the model was read with, as the driver gave it; never changed (#raw holds the originals that moved on). */
    #row: Row | null = null;
    /** Originals in the database's form the row doesn't give: what a write sent, or STALE (worked out when asked). */
    #raw: Map<string, unknown> | null = null;
    /** What the save under way wrote, in the database's form, kept as the raw originals once the save is done. */
    #written: Row | null = null;
    #relations: Map<string, unknown> | null = null;
    #hidden: string[] | null = null;
    #visible: string[] | null = null;
    #appends: string[] | null = null;
    #mutated: Map<string, unknown> | null = null;
    #casts: Map<string, Cast> | null = null;
    #connection: string | null = null;
    #forceDeleting = false;

    /**
     * A new model: the class's default attributes, then `attributes` through fill() (fillable only).
     */
    constructor(attributes?: Row) {
        const Class = this.constructor as AnyClass;
        Class.bootIfNotBooted();
        if (hydrating) return;
        const defaults = Class.attributes as Row;
        if (defaults && Object.keys(defaults).length) {
            this.#assignRaw(defaults);
            this.#mutated ??= new Map();
            for (const key of Object.keys(defaults)) this.#mutated.set(key, (this as Row)[key]);
        }
        this.syncOriginal();
        if (attributes) this.fill(attributes);
    }

    // ------------------------------------------------------------ booting

    /**
     * Boot the class once, before its first use: booting(), then soft deletes, relation accessors, casts and
     * `dispatchesEvents`, then booted(). clearBootedModels() undoes it, so the next use boots the class again. The
     * class counts as booted only once all of it has run: a boot that throws takes back the listeners it registered
     * and leaves the class unbooted, so every later use boots it again and meets the same error. A use of the class
     * while it boots (a query in booted(), say) doesn't boot it a second time.
     */
    static bootIfNotBooted(): void {
        if (booted.has(this) || booting.has(this) || this === Model) {
            return;
        }

        booting.add(this);

        try {
            // the listeners the boot registers are noted, so clearBootedModels() can take them away again
            whileBooting(this, () => {
                this.booting();

                if (this.softDeletes) {
                    const scope = ((q: AnyBuilder) => q.whereNull(q.qualifyColumn(this.DELETED_AT) as never)) as ScopeClosure;

                    addGlobalScope(this, "SoftDeletingScope", scope);
                }

                defineRelationAccessors(this);
                checkTouches(this);
                resolveCasts(this);
                defineCastAccessors(this);

                for (const [event, handler] of Object.entries(this.dispatchesEvents ?? {})) {
                    if (handler) {
                        listen(this, event as ModelEvent, handler);
                    }
                }

                this.booted();
            });

            booted.add(this);
        } catch (error) {
            forgetBootListeners(this);

            throw error;
        } finally {
            booting.delete(this);
        }
    }

    /**
     * Runs before the class boots.
     */
    static booting(): void {}

    /**
     * Runs once the class has booted: the place to add global scopes and event listeners.
     */
    static booted(): void {}

    /**
     * Forget that classes booted, and what their boots set up: each booted class's global scopes (the soft-delete
     * scope, and any other, wherever it was added) and the listeners its boot registered (its dispatchesEvents, and
     * what booting() and booted() added). A class boots again on its next use, so booted() runs again and sets
     * everything up once. Listeners registered outside a boot stay. For tests that redefine scopes or listeners.
     */
    static clearBootedModels(): void {
        for (const Class of booted) {
            clearGlobalScopes(Class);
            forgetBootListeners(Class);
        }

        booted.clear();
    }

    /**
     * The class's relation definitions (its relations(), evaluated once).
     */
    static relationsOf(): RelationDefinitions {
        return relationDefinitions(this);
    }

    /**
     * One relation definition by name, or RelationNotFoundException.
     */
    static relation(name: string): unknown {
        const relation = this.relationsOf()[name];
        if (!relation) throw new RelationNotFoundException(this.name, name);
        return relation;
    }

    /**
     * Whether the primary key is an integer: `keyType` isn't "string", and it isn't a UUID or
     * ULID key.
     */
    static hasIntegerKey(): boolean {
        return this.keyType === "int" && !this.uniqueIds.includes(this.primaryKey);
    }

    /**
     * The scopes scopes() returns, typed: each one gets the model's query (columns and relations known) and returns it,
     * or nothing. TypeScript types the scopes only through this call.
     */
    static scope<C extends ModelClass, A extends Record<string, unknown[]>>(
        this: C,
        scopes: { [K in keyof A]: (query: BaseQueryOf<C>, ...args: A[K]) => unknown }
    ): { readonly [K in keyof A]: (query: never, ...args: A[K]) => unknown } {
        return scopes as never;
    }

    // ------------------------------------------------------------ static queries

    /**
     * A query of the model: its own builder, with its always-loaded relations.
     */
    static query<C extends ModelClass>(this: C): QueryOf<C> {
        const Class = this as AnyClass;
        Class.bootIfNotBooted();
        const BuilderClass = builderClassOf(Class);
        const query = new BuilderClass(this);
        if (Class.alwaysWith?.length) query.with(...(Class.alwaysWith as never[]));
        if (Class.alwaysWithCount?.length) query.withCount(...(Class.alwaysWithCount as never[]));
        return query as QueryOf<C>;
    }

    /**
     * A query on another connection.
     */
    static on<C extends ModelClass>(this: C, connection: string): QueryOf<C> {
        return ((this as AnyClass).query() as AnyBuilder).on(connection) as QueryOf<C>;
    }

    /**
     * A query without the global scopes.
     */
    static withoutGlobalScopes<C extends ModelClass>(this: C, scopes?: readonly (string | Scope | (new () => Scope))[]): QueryOf<C> {
        return ((this as AnyClass).query() as AnyBuilder).withoutGlobalScopes(scopes) as QueryOf<C>;
    }

    /**
     * A query without one global scope.
     */
    static withoutGlobalScope<C extends ModelClass>(this: C, scope: string | Scope | (new () => Scope)): QueryOf<C> {
        return ((this as AnyClass).query() as AnyBuilder).withoutGlobalScope(scope) as QueryOf<C>;
    }

    /**
     * A query including soft-deleted rows.
     */
    static withTrashed<C extends ModelClass>(this: C, withTrashed = true): QueryOf<C> {
        return ((this as AnyClass).query() as AnyBuilder).withTrashed(withTrashed) as QueryOf<C>;
    }

    /**
     * A query of only soft-deleted rows.
     */
    static onlyTrashed<C extends ModelClass>(this: C): QueryOf<C> {
        return ((this as AnyClass).query() as AnyBuilder).onlyTrashed() as QueryOf<C>;
    }

    /**
     * A query eager-loading relations: `User.with("posts.author")`, `User.with({ posts: (q) => q.published() })`.
     */
    static with<C extends ModelClass>(this: C, ...paths: string[]): QueryOf<C>;
    static with<C extends ModelClass, Q = AnyBuilder>(this: C, path: string, constraint: (query: Q) => unknown): QueryOf<C>;
    static with<C extends ModelClass>(this: C, paths: WithMap): QueryOf<C>;
    static with(this: AnyClass, ...args: unknown[]): unknown {
        return (this.query() as AnyBuilder).with(...(args as never[]));
    }

    /**
     * A query counting to-many relations: `User.withCount("posts")` → `posts_count`.
     */
    static withCount<C extends ModelClass>(this: C, ...relations: string[]): QueryOf<C>;
    static withCount<C extends ModelClass>(this: C, relations: Record<string, RelationClosure>): QueryOf<C>;
    static withCount(this: AnyClass, ...relations: unknown[]): unknown {
        return (this.query() as AnyBuilder).withCount(...(relations as never[]));
    }

    /**
     * A query summing a relation's column: `withSum("posts", "votes")` → `posts_sum_votes`.
     */
    static withSum<C extends ModelClass>(this: C, relation: string | Record<string, RelationClosure>, column: string): QueryOf<C> {
        return ((this as AnyClass).query() as AnyBuilder).withSum(relation as never, column) as never;
    }

    /**
     * A query filtered by a condition (all of Builder.where's forms).
     */
    static where<C extends ModelClass>(this: C, column: string, value: unknown): QueryOf<C>;
    static where<C extends ModelClass>(this: C, column: string, operator: Operator, value: unknown): QueryOf<C>;
    static where<C extends ModelClass>(this: C, conditions: Record<string, unknown>): QueryOf<C>;
    static where<C extends ModelClass>(this: C, nested: (query: QueryOf<C>) => unknown): QueryOf<C>;
    static where<C extends ModelClass>(this: C, expression: Expression<SqlBool>): QueryOf<C>;
    static where(this: AnyClass, ...args: unknown[]): unknown {
        return (this.query() as AnyBuilder).where(...(args as [never, never]));
    }

    /**
     * A query where the column is one of the values.
     */
    static whereIn<C extends ModelClass>(this: C, column: string, values: InSource<unknown>): QueryOf<C> {
        return ((this as AnyClass).query() as AnyBuilder).whereIn(column as never, values as never) as QueryOf<C>;
    }

    /**
     * A query where the column is none of the values.
     */
    static whereNotIn<C extends ModelClass>(this: C, column: string, values: InSource<unknown>): QueryOf<C> {
        return ((this as AnyClass).query() as AnyBuilder).whereNotIn(column as never, values as never) as QueryOf<C>;
    }

    /**
     * A query where the column is null.
     */
    static whereNull<C extends ModelClass>(this: C, column: string | readonly string[]): QueryOf<C> {
        return ((this as AnyClass).query() as AnyBuilder).whereNull(column as never) as QueryOf<C>;
    }

    /**
     * A query where the column is not null.
     */
    static whereNotNull<C extends ModelClass>(this: C, column: string | readonly string[]): QueryOf<C> {
        return ((this as AnyClass).query() as AnyBuilder).whereNotNull(column as never) as QueryOf<C>;
    }

    /**
     * A query where the column lies between two values.
     */
    static whereBetween<C extends ModelClass>(this: C, column: string, range: readonly [unknown, unknown]): QueryOf<C> {
        return ((this as AnyClass).query() as AnyBuilder).whereBetween(column as never, range as never) as QueryOf<C>;
    }

    /**
     * A query of the model with this key (or one of these keys).
     */
    static whereKey<C extends ModelClass>(this: C, id: unknown): QueryOf<C> {
        return ((this as AnyClass).query() as AnyBuilder).whereKey(id) as QueryOf<C>;
    }

    /**
     * A query of models with related rows matching the closure.
     */
    static whereHas<C extends ModelClass>(this: C, relation: string, constraint?: RelationClosure, operator?: Operator, count?: number): QueryOf<C> {
        return ((this as AnyClass).query() as AnyBuilder).whereHas(relation as never, constraint as never, operator, count) as QueryOf<C>;
    }

    /**
     * A query of models without related rows matching the closure.
     */
    static whereDoesntHave<C extends ModelClass>(this: C, relation: string, constraint?: RelationClosure): QueryOf<C> {
        return ((this as AnyClass).query() as AnyBuilder).whereDoesntHave(relation as never, constraint as never) as QueryOf<C>;
    }

    /**
     * A query of models with related rows (at least `count`).
     */
    static has<C extends ModelClass>(this: C, relation: string, operator?: Operator, count?: number, constraint?: RelationClosure): QueryOf<C> {
        return ((this as AnyClass).query() as AnyBuilder).has(relation as never, operator, count, constraint as never) as QueryOf<C>;
    }

    /**
     * A query of models without related rows.
     */
    static doesntHave<C extends ModelClass>(this: C, relation: string, constraint?: RelationClosure): QueryOf<C> {
        return ((this as AnyClass).query() as AnyBuilder).doesntHave(relation as never, constraint as never) as QueryOf<C>;
    }

    /**
     * A query of models with a related row whose column compares to a value.
     */
    static whereRelation<C extends ModelClass>(this: C, relation: string, column: string, operator: unknown, value?: unknown): QueryOf<C> {
        return ((this as AnyClass).query() as AnyBuilder).whereRelation(relation as never, column, operator, value) as QueryOf<C>;
    }

    /**
     * A query of models that belong to a model through a belongsTo.
     */
    static whereBelongsTo<C extends ModelClass>(
        this: C,
        related: Model | readonly Model[] | Collection<Model>,
        relation?: string,
        boolean: "and" | "or" = "and"
    ): QueryOf<C> {
        return ((this as AnyClass).query() as AnyBuilder).whereBelongsTo(related as never, relation as never, boolean) as QueryOf<C>;
    }

    /**
     * A query ordered by a column.
     */
    static orderBy<C extends ModelClass>(
        this: C,
        column: string | Expression<unknown>,
        direction: "asc" | "desc" | "ASC" | "DESC" = "asc"
    ): QueryOf<C> {
        return ((this as AnyClass).query() as AnyBuilder).orderBy(column as never, direction) as QueryOf<C>;
    }

    /**
     * A query ordered by a column, descending.
     */
    static orderByDesc<C extends ModelClass>(this: C, column: string | Expression<unknown>): QueryOf<C> {
        return ((this as AnyClass).query() as AnyBuilder).orderByDesc(column as never) as QueryOf<C>;
    }

    /**
     * A query newest first (by created_at or a column).
     */
    static latest<C extends ModelClass>(this: C, column?: string | Expression<unknown>): QueryOf<C> {
        return ((this as AnyClass).query() as AnyBuilder).latest(column as never) as QueryOf<C>;
    }

    /**
     * A query oldest first.
     */
    static oldest<C extends ModelClass>(this: C, column?: string | Expression<unknown>): QueryOf<C> {
        return ((this as AnyClass).query() as AnyBuilder).oldest(column as never) as QueryOf<C>;
    }

    /**
     * A query selecting these columns.
     */
    static select<C extends ModelClass>(this: C, ...columns: (Selection | readonly Selection[])[]): QueryOf<C> {
        return ((this as AnyClass).query() as AnyBuilder).select(...(columns as never[])) as QueryOf<C>;
    }

    /**
     * A query of at most this many rows.
     */
    static limit<C extends ModelClass>(this: C, count: number): QueryOf<C> {
        return ((this as AnyClass).query() as AnyBuilder).limit(count) as QueryOf<C>;
    }

    /**
     * A query of at most this many rows.
     */
    static take<C extends ModelClass>(this: C, count: number): QueryOf<C> {
        return ((this as AnyClass).query() as AnyBuilder).take(count) as QueryOf<C>;
    }

    /**
     * A query with a step applied when the value is truthy (otherwise `otherwise`, if given), as the query's when().
     */
    static when<C extends ModelClass>(this: C, condition: unknown, fn: WhenCallback<QueryOf<C>>, otherwise?: WhenCallback<QueryOf<C>>): QueryOf<C> {
        return ((this as AnyClass).query() as AnyBuilder).when(condition, fn as never, otherwise as never) as QueryOf<C>;
    }

    /**
     * A query with a step applied unless the value is truthy (then `otherwise`, if given), as the query's unless().
     */
    static unless<C extends ModelClass>(this: C, condition: unknown, fn: WhenCallback<QueryOf<C>>, otherwise?: WhenCallback<QueryOf<C>>): QueryOf<C> {
        return ((this as AnyClass).query() as AnyBuilder).unless(condition, fn as never, otherwise as never) as QueryOf<C>;
    }

    /**
     * A query casting attributes of its models.
     */
    static withCasts<C extends ModelClass>(this: C, casts: Record<string, CastDefinition>): QueryOf<C> {
        return ((this as AnyClass).query() as AnyBuilder).withCasts(casts) as QueryOf<C>;
    }

    /**
     * Every model (scopes applied).
     */
    static async all<C extends ModelClass>(this: C): Promise<Collection<InstanceOf<C>>> {
        return ((this as AnyClass).query() as AnyBuilder).get() as never;
    }

    /**
     * The model with this key, or null; several keys: those found.
     */
    static find<C extends ModelClass>(this: C, id: Key): Promise<InstanceOf<C> | null>;
    static find<C extends ModelClass>(this: C, ids: readonly Key[]): Promise<Collection<InstanceOf<C>>>;
    static find(this: AnyClass, id: unknown): Promise<unknown> {
        return (this.query() as AnyBuilder).find(id as never);
    }

    /**
     * The model with this key, or ModelNotFoundException; several keys: all of them or the exception.
     */
    static findOrFail<C extends ModelClass>(this: C, id: Key): Promise<InstanceOf<C>>;
    static findOrFail<C extends ModelClass>(this: C, ids: readonly Key[]): Promise<Collection<InstanceOf<C>>>;
    static findOrFail(this: AnyClass, id: unknown): Promise<unknown> {
        return (this.query() as AnyBuilder).findOrFail(id as never);
    }

    /**
     * The models with these keys.
     */
    static findMany<C extends ModelClass>(this: C, ids: readonly Key[]): Promise<Collection<InstanceOf<C>>> {
        return ((this as AnyClass).query() as AnyBuilder).findMany(ids as never) as never;
    }

    /**
     * The model with this key, or what fn returns.
     */
    static findOr<C extends ModelClass, R>(this: C, id: Key, fn: () => R | Promise<R>): Promise<InstanceOf<C> | R> {
        return ((this as AnyClass).query() as AnyBuilder).findOr(id as never, fn) as never;
    }

    /**
     * The model with this key, or a new unsaved one.
     */
    static findOrNew<C extends ModelClass>(this: C, id: Key): Promise<InstanceOf<C>> {
        return ((this as AnyClass).query() as AnyBuilder).findOrNew(id as never) as never;
    }

    /**
     * The first model, or null.
     */
    static first<C extends ModelClass>(this: C): Promise<InstanceOf<C> | null> {
        return ((this as AnyClass).query() as AnyBuilder).first() as never;
    }

    /**
     * The first model, or ModelNotFoundException.
     */
    static firstOrFail<C extends ModelClass>(this: C): Promise<InstanceOf<C>> {
        return ((this as AnyClass).query() as AnyBuilder).firstOrFail() as never;
    }

    /**
     * The first model matching a condition, or null.
     */
    static firstWhere<C extends ModelClass>(this: C, column: string, operator: Operator | unknown, value?: unknown): Promise<InstanceOf<C> | null> {
        return ((this as AnyClass).query() as AnyBuilder).firstWhere(column as never, operator as never, value as never) as never;
    }

    /**
     * The only model, or ModelNotFoundException / MultipleRecordsFoundException.
     */
    static sole<C extends ModelClass>(this: C): Promise<InstanceOf<C>> {
        return ((this as AnyClass).query() as AnyBuilder).sole() as never;
    }

    /**
     * The first model matching `attributes`, or a new unsaved one with `values` too.
     */
    static firstOrNew<C extends ModelClass>(this: C, attributes: Row = {}, values: Row = {}): Promise<InstanceOf<C>> {
        return ((this as AnyClass).query() as AnyBuilder).firstOrNew(attributes as never, values as never) as never;
    }

    /**
     * The first model matching `attributes`, or a new one created with `values` too.
     */
    static firstOrCreate<C extends ModelClass>(this: C, attributes: Row = {}, values: Row = {}): Promise<InstanceOf<C>> {
        return ((this as AnyClass).query() as AnyBuilder).firstOrCreate(attributes as never, values as never) as never;
    }

    /**
     * Create a model, or return the existing one a unique constraint points at.
     */
    static createOrFirst<C extends ModelClass>(this: C, attributes: Row = {}, values: Row = {}): Promise<InstanceOf<C>> {
        return ((this as AnyClass).query() as AnyBuilder).createOrFirst(attributes as never, values as never) as never;
    }

    /**
     * The first model matching `attributes`, trashed or not, restored; or a new one created with `values` too.
     */
    static restoreOrCreate<C extends ModelClass>(this: C, attributes: Row = {}, values: Row = {}): Promise<InstanceOf<C>> {
        return ((this as AnyClass).query() as AnyBuilder).restoreOrCreate(attributes as never, values as never) as never;
    }

    /**
     * Create a model; when a unique constraint says it already exists (trashed or not), restore that one.
     */
    static createOrRestore<C extends ModelClass>(this: C, attributes: Row = {}, values: Row = {}): Promise<InstanceOf<C>> {
        return ((this as AnyClass).query() as AnyBuilder).createOrRestore(attributes as never, values as never) as never;
    }

    /**
     * Update the first model matching `attributes`, or create it.
     */
    static updateOrCreate<C extends ModelClass>(this: C, attributes: Row, values: Row = {}): Promise<InstanceOf<C>> {
        return ((this as AnyClass).query() as AnyBuilder).updateOrCreate(attributes as never, values as never) as never;
    }

    /**
     * Add to a column of the first model matching `attributes`, or create it.
     */
    static incrementOrCreate<C extends ModelClass>(
        this: C,
        attributes: Row,
        column?: string,
        defaultValue = 1,
        step = 1,
        extra: Row = {}
    ): Promise<InstanceOf<C>> {
        return ((this as AnyClass).query() as AnyBuilder).incrementOrCreate(attributes as never, column as never, defaultValue, step, extra) as never;
    }

    /**
     * A new model, saved: fillable attributes only.
     */
    static create<C extends ModelClass>(this: C, attributes: Row = {}): Promise<InstanceOf<C>> {
        return ((this as AnyClass).query() as AnyBuilder).create(attributes as never) as never;
    }

    /**
     * create() without model events.
     */
    static createQuietly<C extends ModelClass>(this: C, attributes: Row = {}): Promise<InstanceOf<C>> {
        return ((this as AnyClass).query() as AnyBuilder).createQuietly(attributes as never) as never;
    }

    /**
     * A new model saved with every attribute given, guarded or not.
     */
    static forceCreate<C extends ModelClass>(this: C, attributes: Row): Promise<InstanceOf<C>> {
        return ((this as AnyClass).query() as AnyBuilder).forceCreate(attributes as never) as never;
    }

    /**
     * forceCreate() without model events.
     */
    static forceCreateQuietly<C extends ModelClass>(this: C, attributes: Row): Promise<InstanceOf<C>> {
        return ((this as AnyClass).query() as AnyBuilder).forceCreateQuietly(attributes as never) as never;
    }

    /**
     * A new unsaved model.
     */
    static make<C extends ModelClass>(this: C, attributes: Row = {}): InstanceOf<C> {
        return ((this as AnyClass).query() as AnyBuilder).make(attributes as never) as never;
    }

    /**
     * Insert rows as they are (no models, casts, events or timestamps).
     */
    static insert<C extends ModelClass>(this: C, rows: Row | readonly Row[]): Promise<boolean> {
        return ((this as AnyClass).query() as AnyBuilder).insert(rows as never);
    }

    /**
     * Insert rows or update those that exist by `uniqueBy`.
     */
    static upsert<C extends ModelClass>(
        this: C,
        rows: Row | readonly Row[],
        uniqueBy: string | readonly string[],
        update?: readonly string[]
    ): Promise<number> {
        return ((this as AnyClass).query() as AnyBuilder).upsert(rows as never, uniqueBy as never, update as never);
    }

    /**
     * Delete the models with these keys, one by one so their events fire: how many were deleted.
     */
    static async destroy<C extends ModelClass>(this: C, ...ids: (Key | readonly Key[])[]): Promise<number> {
        const keys = ids.flat() as unknown[];
        if (!keys.length) return 0;
        const models = await ((this as AnyClass).query() as AnyBuilder).whereKey(keys).get();
        let count = 0;
        for (const model of models) if (await (model as unknown as Model).delete()) count++;
        return count;
    }

    /**
     * How many rows (scopes applied).
     */
    static count<C extends ModelClass>(this: C, column: string = "*"): Promise<number> {
        return ((this as AnyClass).query() as AnyBuilder).count(column as never);
    }

    /**
     * Whether any row exists.
     */
    static exists<C extends ModelClass>(this: C): Promise<boolean> {
        return ((this as AnyClass).query() as AnyBuilder).exists();
    }

    /**
     * The sum of a column.
     */
    static sum<C extends ModelClass>(this: C, column: string): Promise<number | string> {
        return ((this as AnyClass).query() as AnyBuilder).sum(column as never) as never;
    }

    /**
     * The largest value of a column.
     */
    static max<V = unknown>(this: AnyClass, column: string): Promise<V | null> {
        return ((this as AnyClass).query() as AnyBuilder).max(column as never) as never;
    }

    /**
     * The smallest value of a column.
     */
    static min<V = unknown>(this: AnyClass, column: string): Promise<V | null> {
        return ((this as AnyClass).query() as AnyBuilder).min(column as never) as never;
    }

    /**
     * The average of a column.
     */
    static avg<C extends ModelClass>(this: C, column: string): Promise<number | null> {
        return ((this as AnyClass).query() as AnyBuilder).avg(column as never);
    }

    /**
     * One column of every row.
     */
    static pluck<V = unknown>(column: string): Promise<Collection<V>>;
    static pluck<V = unknown>(column: string, key: string): Promise<Record<string, V>>;
    static pluck(this: AnyClass, column: string, key?: string): Promise<unknown> {
        return key ? (this.query() as AnyBuilder).pluck(column as never, key as never) : (this.query() as AnyBuilder).pluck(column as never);
    }

    /**
     * One column of the first row.
     */
    static value<V = unknown>(this: AnyClass, column: string): Promise<V | null> {
        return ((this as AnyClass).query() as AnyBuilder).value(column as never) as never;
    }

    /**
     * One page and the total.
     */
    static paginate<C extends ModelClass>(
        this: C,
        perPage?: PageInput,
        page?: number,
        options: PageOptions = {}
    ): Promise<LengthAwarePaginator<InstanceOf<C>>> {
        return ((this as AnyClass).query() as AnyBuilder).paginate(perPage, page, options) as never;
    }

    /**
     * One page without a total.
     */
    static simplePaginate<C extends ModelClass>(
        this: C,
        perPage?: PageInput,
        page?: number,
        options: PageOptions = {}
    ): Promise<Paginator<InstanceOf<C>>> {
        return ((this as AnyClass).query() as AnyBuilder).simplePaginate(perPage, page, options) as never;
    }

    /**
     * One page after a cursor.
     */
    static cursorPaginate<C extends ModelClass>(
        this: C,
        perPage?: number,
        cursor?: Cursor | string | null,
        options: PageOptions & { cursorName?: string } = {}
    ): Promise<CursorPaginator<InstanceOf<C>>> {
        return ((this as AnyClass).query() as AnyBuilder).cursorPaginate(perPage, cursor, options) as never;
    }

    /**
     * Run fn a page of models at a time.
     */
    static chunk<C extends ModelClass>(this: C, count: number, fn: (models: Collection<InstanceOf<C>>, page: number) => unknown): Promise<boolean> {
        return ((this as AnyClass).query() as AnyBuilder).chunk(count, fn as never);
    }

    /**
     * Run fn a page of models at a time, paging by the key.
     */
    static chunkById<C extends ModelClass>(
        this: C,
        count: number,
        fn: (models: Collection<InstanceOf<C>>, page: number) => unknown,
        column?: string,
        alias?: string,
        descending = false
    ): Promise<boolean> {
        return ((this as AnyClass).query() as AnyBuilder).chunkById(count, fn as never, column as never, alias, descending);
    }

    /**
     * Run fn for every model, a page at a time.
     */
    static each<C extends ModelClass>(this: C, fn: (model: InstanceOf<C>, index: number) => unknown, count = 1000): Promise<boolean> {
        return ((this as AnyClass).query() as AnyBuilder).each(fn as never, count);
    }

    /**
     * Every model, one at a time, loaded a page at a time.
     */
    static lazy<C extends ModelClass>(this: C, chunkSize = 1000): AsyncGenerator<InstanceOf<C>> {
        return ((this as AnyClass).query() as AnyBuilder).lazy(chunkSize) as never;
    }

    /**
     * Every model, paging by the key.
     */
    static lazyById<C extends ModelClass>(
        this: C,
        chunkSize = 1000,
        column?: string,
        alias?: string,
        descending = false
    ): AsyncGenerator<InstanceOf<C>> {
        return ((this as AnyClass).query() as AnyBuilder).lazyById(chunkSize, column as never, alias, descending) as never;
    }

    /**
     * Every model from one streamed query.
     */
    static cursor<C extends ModelClass>(this: C): AsyncGenerator<InstanceOf<C>> {
        return ((this as AnyClass).query() as AnyBuilder).cursor() as never;
    }

    /**
     * A new factory for the model (`static useFactory = UserFactory`), optionally for several models.
     */
    static factory<C extends ModelClass & { readonly useFactory: new () => object }>(this: C): FactoryOf<C>;
    static factory<C extends ModelClass & { readonly useFactory: new () => object }>(this: C, count: number): FactoryOf<C> & Many;
    static factory(this: AnyClass, count?: number): unknown {
        const FactoryClass = this.useFactory as AnyClass;
        if (!FactoryClass) throw new Error(`${this.name} has no factory: set static useFactory = ${this.name}Factory.`);
        const factory = typeof FactoryClass.new === "function" ? FactoryClass.new() : new FactoryClass();
        return count === undefined ? factory : factory.count(count);
    }

    /**
     * Models from plain rows, as if a query had returned them.
     */
    static hydrate<C extends ModelClass>(this: C, rows: readonly Row[]): Collection<InstanceOf<C>> {
        // rows from anywhere may differ in their columns: one hydration plan per run of rows with the same columns
        const models = new Collection<Model>();
        const shape = (row: Row) => Object.keys(row).join("\u0000");
        for (let start = 0; start < rows.length;) {
            const columns = shape(rows[start]!);
            let end = start + 1;
            while (end < rows.length && shape(rows[end]!) === columns) end++;
            for (const model of (this as AnyClass).hydrateRows(rows.slice(start, end))) models.push(model);
            start = end;
        }
        return models as never;
    }

    /**
     * Plain objects for the rows one query returned (a query's plain()): each column cast the way the model casts it,
     * the converters chosen once for all the rows. Nothing else a model does: no change tracking, events or accessors.
     */
    static plainRows(rows: readonly Row[], casts?: Record<string, CastDefinition>): Row[] {
        if (!rows.length) return [];
        const Class = this as AnyClass;
        Class.bootIfNotBooted();
        const { columns, converters } = hydrationPlan(Class, Object.keys(rows[0]!), casts, false);
        const plain: Row[] = new Array(rows.length);
        for (let r = 0; r < rows.length; r++) {
            const row = rows[r]!;
            const out: Row = {};
            for (let i = 0; i < columns.length; i++) {
                const key = columns[i]!;
                const convert = converters[i];
                out[key] = convert ? convert(row[key], out as never, key, row) : row[key];
            }
            plain[r] = out;
        }
        return plain;
    }

    /**
     * Models for the rows one query returned, which share their columns (hydrate() takes rows that may not): what to
     * do with each column — its cast, its check against the class's methods — is decided once, then each row is a
     * straight loop over the columns.
     */
    static hydrateRows(rows: readonly Row[], connection: string | null = null, casts?: Record<string, CastDefinition>): Model[] {
        if (!rows.length) return [];
        const Class = this as AnyClass;
        Class.bootIfNotBooted();
        const plan = hydrationPlan(Class, Object.keys(rows[0]!), casts);
        const { columns, converters, jsonText } = plan;
        const models: Model[] = new Array(rows.length);
        for (let r = 0; r < rows.length; r++) {
            const row = rows[r]!;
            let model: Model;
            hydrating = true;
            try {
                model = new Class();

                if (r === 0) {
                    checkShadowingFields(model);
                }
            } finally {
                hydrating = false;
            }
            if (plan.casts) model.#casts = plan.casts;
            model.#exists = true;
            model.#connection = connection;
            const original: Row = {};
            for (let i = 0; i < columns.length; i++) {
                const key = columns[i]!;
                const raw = row[key];
                const convert = converters[i];
                const value = convert ? convert(raw, model, key, row) : raw;
                (model as unknown as Row)[key] = value;
                // JSON text the driver returned is already a compact original
                original[key] = jsonText[i] && typeof raw === "string" ? new JsonOriginal(raw) : snapshot(value);
            }
            model.#original = original;
            // the row as read is what getRawOriginal() gives, kept as it is (no copy)
            model.#row = row;
            models[r] = model;
        }
        return models;
    }

    // ------------------------------------------------------------ static helpers the builder and relations use

    /**
     * A model for a row the database returned: attributes cast, marked as existing, original synced.
     */
    static newFromBuilder(row: Row, connection: string | null = null, casts?: Record<string, CastDefinition>): Model {
        hydrating = true;
        let model: Model;
        try {
            model = new this();
        } finally {
            hydrating = false;
        }
        if (casts) model.mergeCasts(casts);
        model.#exists = true;
        model.#connection = connection;
        model.setRawAttributes(row, true, true);
        return model;
    }

    /**
     * Whether the class has `retrieved` listeners (the builder skips firing otherwise).
     */
    static hasRetrievedListeners(): boolean {
        return hasListeners(this, "retrieved");
    }

    /**
     * The current time for timestamps (seconds only on MySQL, whose DATETIME drops milliseconds by default).
     */
    static freshTimestamp(): Date {
        const now = new Date();
        try {
            if (getConnection(this.connection).grammar.dialect === "mysql") now.setMilliseconds(0);
        } catch {
            /* no connection yet: keep the milliseconds */
        }
        return now;
    }

    /**
     * Whether the class maintains timestamps here (withoutTimestamps() can turn them off for a while).
     */
    static usesTimestamps(): boolean {
        return this.timestamps && !covers(flags().withoutTimestamps, this);
    }

    /**
     * The columns that get a unique id on insert: `uniqueIds`.
     */
    static uniqueIdColumns(): string[] {
        return [...this.uniqueIds];
    }

    /**
     * A new unique id for this class (the prototype's newUniqueId()).
     */
    static generateUniqueId(): string {
        return (this.prototype as Model).newUniqueId();
    }

    /**
     * A value cast the way the class casts one column (for aggregates and pluck).
     */
    static castAttributeValue(column: string, value: unknown): unknown {
        this.bootIfNotBooted();
        const cast = castsOf.get(this)?.get(column);
        return cast ? castFromDatabase(cast, value, {}, column, {}) : value;
    }

    /**
     * Values as a query write stores them: each cast column through its cast, the way save() stores it (passwords
     * hashed, values encrypted, JSON encoded, dates and decimals in their column's form). A custom cast gets a new model
     * of the class, since a query write has none; one marked `multiple` gives its columns. SQL expressions are left
     * as they are.
     */
    static valuesForDatabase(values: Row, dialect?: string): Row {
        this.bootIfNotBooted();

        const casts = castsOf.get(this);

        if (!casts?.size) {
            return values;
        }

        const out: Row = {};
        let blank: Model | null = null;

        for (const [key, value] of Object.entries(values)) {
            const cast = casts.get(key);
            const expression = typeof (value as { toOperationNode?: unknown } | null)?.toOperationNode === "function";

            if (!cast || expression) {
                out[key] = value;
                continue;
            }

            blank ??= new (this as unknown as new () => Model)();
            const stored = castToDatabase(cast, value, blank, key, values);

            if (dialect === "sqlite" && cast.kind === "builtin" && cast.type === "decimal") {
                checkSqliteDecimal(stored, Number(cast.arg), key);
            }

            if (cast.kind === "custom" && cast.cast.multiple && stored && typeof stored === "object") {
                Object.assign(out, stored);
            } else {
                out[key] = stored;
            }
        }

        return out;
    }

    /**
     * Whether the class casts a column as a decimal (its sum is read back as exact text).
     */
    static castsAsDecimal(column: string): boolean {
        return this.builtinCastOf(column) === "decimal";
    }

    /**
     * The definition of a column's built-in cast as casts names it (`decimal:2`, `datetime`), or null when it has none
     * or a custom one: what an aggregate of the column (withSum, withMax) reads its value as.
     */
    static builtinCastDefinition(column: string): string | null {
        this.bootIfNotBooted();

        const cast = castsOf.get(this)?.get(column);

        if (cast?.kind !== "builtin") {
            return null;
        }

        return cast.arg === undefined || cast.arg === null || cast.arg === "" ? cast.type : `${cast.type}:${cast.arg}`;
    }

    /**
     * The built-in cast of a column (`date`, `datetime`, `decimal` …), or null when it has none or a custom one.
     */
    static builtinCastOf(column: string): string | null {
        this.bootIfNotBooted();

        const cast = castsOf.get(this)?.get(column);

        return cast?.kind === "builtin" ? cast.type : null;
    }

    /**
     * Whether an attribute's cast stores its value in several columns of its own (a custom cast marked `multiple`),
     * so the attribute isn't a column.
     */
    static castsToSeveralColumns(attribute: string): boolean {
        this.bootIfNotBooted();

        const cast = castsOf.get(this)?.get(attribute);

        return cast?.kind === "custom" && Boolean(cast.cast.multiple);
    }

    /**
     * The table's name.
     */
    static getTableName(): string {
        return (this as AnyClass).table as string;
    }

    // ------------------------------------------------------------ global switches

    /**
     * Let every model take any attribute in fill() / create().
     */
    static unguard(state = true): void {
        unguardedEverywhere = state;
    }

    /**
     * Undo unguard().
     */
    static reguard(): void {
        unguardedEverywhere = false;
    }

    /**
     * Whether models are unguarded here.
     */
    static isUnguarded(): boolean {
        return unguardedEverywhere || flags().unguarded;
    }

    /**
     * Run fn with every model unguarded (only fn and what it awaits).
     */
    static unguarded<R>(fn: () => R): R {
        return withFlags({ unguarded: true }, fn);
    }

    /**
     * Throw MassAssignmentException for keys fill() would drop, instead of dropping them.
     */
    static preventSilentlyDiscardingAttributes(value = true): void {
        strictness.discardingAttributes = value;
    }

    /**
     * Throw MissingAttributeException when getAttribute() reads a column the query didn't select.
     */
    static preventAccessingMissingAttributes(value = true): void {
        strictness.missingAttributes = value;
    }

    /**
     * Lazy loading is always prevented (there is none: reading an unloaded relation throws); this exists so code that
     * calls it at boot keeps working.
     */
    static preventLazyLoading(value = true): void {
        strictness.lazyLoading = value || true;
    }

    /**
     * Every strictness switch at once.
     */
    static shouldBeStrict(value = true): void {
        this.preventSilentlyDiscardingAttributes(value);
        this.preventAccessingMissingAttributes(value);
    }

    /**
     * Run fn without any model events (only fn and what it awaits).
     */
    static withoutEvents<R>(fn: () => R): R {
        return withFlags({ withoutEvents: true }, fn);
    }

    /**
     * Run fn without maintaining this class's timestamps (Model itself: every class's).
     */
    static withoutTimestamps<R>(fn: () => R): R {
        const current = flags().withoutTimestamps;
        if (this === Model) return withFlags({ withoutTimestamps: "all" }, fn);
        const next = current === "all" ? "all" : new Set([...(current ?? []), this]);
        return withFlags({ withoutTimestamps: next }, fn);
    }

    /**
     * Run fn without touching models of these classes, or of any class: a child's
     * `touches` skips a parent whose class is listed.
     */
    static withoutTouchingOn<R>(models: readonly object[] | "all", fn: () => R): R {
        const current = flags().withoutTouching;
        const next = models === "all" || current === "all" ? "all" : new Set([...(current ?? []), ...models]);
        return withFlags({ withoutTouching: next }, fn);
    }

    /**
     * Run fn without touching models of this class (Model itself: of every class): `User.withoutTouching(() =>
     * post.save())` leaves the author's updated_at.
     */
    static withoutTouching<R>(fn: () => R): R {
        return this.withoutTouchingOn(this === Model ? "all" : [this], fn);
    }

    /**
     * Whether models of this class aren't touched here: always for a class without timestamps or without an
     * updated-at column, since a touch has nothing to move on, and inside withoutTouching() for the class.
     */
    static isIgnoringTouch(): boolean {
        if (!this.timestamps || !this.UPDATED_AT) {
            return true;
        }

        return covers(flags().withoutTouching, this);
    }

    // ------------------------------------------------------------ events

    /**
     * Listen for `retrieved` (a model was read).
     */
    static retrieved<C extends ModelClass>(this: C, ...[listener, options]: Parameters<EventRegistrar<C>>): void {
        listen(this, "retrieved", listener as Listener, options);
    }

    /**
     * Listen for `creating` (return false to cancel the insert).
     */
    static creating<C extends ModelClass>(this: C, ...[listener, options]: Parameters<EventRegistrar<C>>): void {
        listen(this, "creating", listener as Listener, options);
    }

    /**
     * Listen for `created`.
     */
    static created<C extends ModelClass>(this: C, ...[listener, options]: Parameters<EventRegistrar<C>>): void {
        listen(this, "created", listener as Listener, options);
    }

    /**
     * Listen for `updating` (return false to cancel the update).
     */
    static updating<C extends ModelClass>(this: C, ...[listener, options]: Parameters<EventRegistrar<C>>): void {
        listen(this, "updating", listener as Listener, options);
    }

    /**
     * Listen for `updated`.
     */
    static updated<C extends ModelClass>(this: C, ...[listener, options]: Parameters<EventRegistrar<C>>): void {
        listen(this, "updated", listener as Listener, options);
    }

    /**
     * Listen for `saving` (return false to cancel the save).
     */
    static saving<C extends ModelClass>(this: C, ...[listener, options]: Parameters<EventRegistrar<C>>): void {
        listen(this, "saving", listener as Listener, options);
    }

    /**
     * Listen for `saved`.
     */
    static saved<C extends ModelClass>(this: C, ...[listener, options]: Parameters<EventRegistrar<C>>): void {
        listen(this, "saved", listener as Listener, options);
    }

    /**
     * Listen for `deleting` (return false to cancel the delete).
     */
    static deleting<C extends ModelClass>(this: C, ...[listener, options]: Parameters<EventRegistrar<C>>): void {
        listen(this, "deleting", listener as Listener, options);
    }

    /**
     * Listen for `deleted`.
     */
    static deleted<C extends ModelClass>(this: C, ...[listener, options]: Parameters<EventRegistrar<C>>): void {
        listen(this, "deleted", listener as Listener, options);
    }

    /**
     * Listen for `trashed` (a soft delete).
     */
    static trashed<C extends ModelClass>(this: C, ...[listener, options]: Parameters<EventRegistrar<C>>): void {
        listen(this, "trashed", listener as Listener, options);
    }

    /**
     * Listen for `forceDeleting` (return false to cancel).
     */
    static forceDeleting<C extends ModelClass>(this: C, ...[listener, options]: Parameters<EventRegistrar<C>>): void {
        listen(this, "forceDeleting", listener as Listener, options);
    }

    /**
     * Listen for `forceDeleted`.
     */
    static forceDeleted<C extends ModelClass>(this: C, ...[listener, options]: Parameters<EventRegistrar<C>>): void {
        listen(this, "forceDeleted", listener as Listener, options);
    }

    /**
     * Listen for `restoring` (return false to cancel).
     */
    static restoring<C extends ModelClass>(this: C, ...[listener, options]: Parameters<EventRegistrar<C>>): void {
        listen(this, "restoring", listener as Listener, options);
    }

    /**
     * Listen for `restored`.
     */
    static restored<C extends ModelClass>(this: C, ...[listener, options]: Parameters<EventRegistrar<C>>): void {
        listen(this, "restored", listener as Listener, options);
    }

    /**
     * Listen for `replicating` (synchronous: replicate() doesn't wait).
     */
    static replicating<C extends ModelClass>(this: C, ...[listener, options]: Parameters<EventRegistrar<C>>): void {
        listen(this, "replicating", listener as Listener, options);
    }

    /**
     * Register an observer: a class or object with a method per event it handles.
     */
    static observe<C extends ModelClass>(this: C, ...observers: (Observer<InstanceOf<C>> | (new () => Observer<InstanceOf<C>>))[]): void {
        for (const observer of observers) observe(this, observer as Observer, (this as AnyClass).connection ?? null);
    }

    /**
     * Forget the class's event listeners.
     */
    static flushEventListeners(): void {
        flushListeners(this);
    }

    /**
     * The event names a model fires.
     */
    static getObservableEvents(): readonly ModelEvent[] {
        return MODEL_EVENTS;
    }

    // ------------------------------------------------------------ global scopes

    /**
     * Add a global scope: `addGlobalScope("active", (q) => q.where("active", true))`, or a Scope class / instance.
     */
    static addGlobalScope<C extends ModelClass>(
        this: C,
        scope: string | Scope | (new () => Scope),
        implementation?: ((query: QueryOf<C>) => unknown) | Scope
    ): void {
        addGlobalScope(this, scope, implementation as ScopeClosure | Scope | undefined);
    }

    /**
     * Whether the class has a global scope.
     */
    static hasGlobalScope(scope: string | Scope | (new () => Scope)): boolean {
        return hasGlobalScope(this, scope);
    }

    /**
     * The class's global scopes by name.
     */
    static getGlobalScopes(): ReadonlyMap<string, Scope | ScopeClosure> {
        return globalScopesOf(this);
    }

    // ------------------------------------------------------------ attributes

    /**
     * Assign attributes as they are, cast from their database form, checking new column names against the class.
     */
    #assignRaw(attributes: Row, fromDatabase = false): void {
        const Class = this.constructor as AnyClass;
        let checked = checkedColumns.get(Class);
        if (!checked) checkedColumns.set(Class, (checked = new Set()));
        for (const [key, value] of Object.entries(attributes)) {
            if (!checked.has(key)) {
                if (key in Class.prototype) throw new ColumnCollisionException(Class.name, key);
                checked.add(key);
            }
            const cast = this.#castFor(key);
            (this as Row)[key] = cast
                ? fromDatabase
                    ? castFromDatabase(cast, value, this, key, attributes)
                    : normalize(cast, value, this, key, attributes)
                : value;
        }
    }

    /**
     * Replace the attributes with `attributes` (from the database when `fromDatabase`: cast on the way in); with `sync`,
     * they become the original too.
     */
    setRawAttributes(attributes: Row, sync = false, fromDatabase = false): this {
        for (const key of Object.keys(this)) if (!(key in attributes)) delete (this as Row)[key];
        this.#assignRaw(attributes, fromDatabase);
        if (fromDatabase) {
            const mutators = (this.constructor as AnyClass).mutators as Row;
            for (const key of Object.keys(mutators)) if (key in attributes) (this.#mutated ??= new Map()).set(key, (this as Row)[key]);
        }
        if (sync) this.syncOriginal();

        // values from the database that became the original are the row getRawOriginal() gives
        if (sync && fromDatabase) {
            this.#row = { ...attributes };
            this.#raw = null;
        }

        return this;
    }

    /**
     * Set one attribute: its mutator runs, its value is normalised by its cast (strings to Dates, decimals to exact text,
     * passwords hashed).
     */
    setAttribute(key: string, value: unknown): this;
    setAttribute(key: string, value: unknown): this {
        const Class = this.constructor as AnyClass;
        if (key.includes("->")) return this.fillJsonAttribute(key, value);
        const cast = this.#castFor(key);
        if (cast?.kind === "custom" && cast.cast.multiple) return this.#setColumnsOf(cast.cast, key, value);
        if (!Object.prototype.hasOwnProperty.call(this, key)) {
            let checked = checkedColumns.get(Class);
            if (!checked) checkedColumns.set(Class, (checked = new Set()));
            if (!checked.has(key)) {
                if (key in Class.prototype) throw new ColumnCollisionException(Class.name, key);
                checked.add(key);
            }
        }
        const mutator = (Class.mutators as Record<string, (v: unknown, m: unknown) => unknown>)[key];
        let next = mutator ? mutator(value, this) : value;
        if (cast) next = normalize(cast, next, this, key, this.getAttributes());
        (this as Row)[key] = next;
        if (mutator) (this.#mutated ??= new Map()).set(key, next);
        return this;
    }

    /**
     * One attribute (or an accessor's value, or a loaded relation); null when it isn't there.
     */
    getAttribute<V = unknown>(key: string): V {
        return this.#attributeValue(key) as V;
    }

    /**
     * getAttribute()'s lookup: an own attribute, a loaded relation, an accessor's value, or null.
     */
    #attributeValue(key: string): unknown {
        if (Object.prototype.hasOwnProperty.call(this, key)) {
            return (this as Row)[key];
        }

        if (this.#relations?.has(key)) {
            return this.#relations.get(key);
        }

        const descriptor = findDescriptor(Object.getPrototypeOf(this), key);

        if (descriptor?.get && !(descriptor.get as { [RELATION_ACCESSOR]?: true })[RELATION_ACCESSOR]) {
            return descriptor.get.call(this);
        }

        if (strictness.missingAttributes && this.#exists) {
            throw new MissingAttributeException((this.constructor as AnyClass).name, key);
        }

        return null;
    }

    /**
     * The attributes as a plain object (cast values).
     */
    getAttributes(): Row {
        const out: Row = {};
        for (const key of Object.keys(this)) out[key] = (this as Row)[key];
        return out as Row;
    }

    /**
     * Add attributes as they are (already cast), keeping the others: aggregates loaded onto a model.
     */
    mergeRawAttributes(attributes: Row): this {
        for (const [key, value] of Object.entries(attributes)) {
            if (!Object.prototype.hasOwnProperty.call(this, key) && key in (this.constructor as AnyClass).prototype)
                throw new ColumnCollisionException((this.constructor as AnyClass).name, key);
            (this as Row)[key] = value;
        }
        return this;
    }

    /**
     * Remove attributes from the model and its original (a relation's helper columns, like `pivot_user_id`).
     */
    discardAttributes(keys: readonly string[]): this {
        for (const key of keys) {
            delete (this as Row)[key];
            delete this.#original[key];
        }
        return this;
    }

    /**
     * Whether the model has this attribute: one it holds, a column it casts (held or not, its timestamps included), or
     * an accessor (a getter of the class). A relation is no attribute.
     */
    hasAttribute(key: string): boolean {
        if (!key) {
            return false;
        }

        if (Object.prototype.hasOwnProperty.call(this, key) || this.#castFor(key)) {
            return true;
        }

        const getter = findDescriptor(Object.getPrototypeOf(this), key)?.get as { [RELATION_ACCESSOR]?: true } | undefined;

        return Boolean(getter && !getter[RELATION_ACCESSOR]);
    }

    /**
     * Only these attributes.
     */
    only(...keys: (string | readonly string[])[]): Row {
        const out: Row = {};
        for (const key of keys.flat() as string[]) out[key] = this.getAttribute(key);
        return out as never;
    }

    /**
     * Fill attributes, mass-assignment rules applied: guarded keys are dropped (or throw under
     * preventSilentlyDiscardingAttributes); a totally guarded model throws.
     */
    fill(attributes: Row): this {
        const Class = this.constructor as AnyClass;
        const totallyGuarded = this.totallyGuarded();
        // an undefined value is no value: the attribute stays as it is
        const entries = Object.entries(attributes as Row).filter(([, value]) => value !== undefined);

        for (const [key, value] of entries) {
            if (this.isFillable(key)) {
                this.setAttribute(key, value);
            } else if (totallyGuarded) {
                throw new MassAssignmentException(`Add [${key}] to fillable property to allow mass assignment on [${Class.name}].`);
            }
        }

        if (strictness.discardingAttributes && !totallyGuarded) {
            const dropped = entries.map(([key]) => key).filter((key) => !this.isFillable(key));
            if (dropped.length)
                throw new MassAssignmentException(`Add fillable property [${dropped.join(", ")}] to allow mass assignment on [${Class.name}].`);
        }
        return this;
    }

    /**
     * Fill attributes ignoring mass-assignment rules.
     */
    forceFill(attributes: Row): this {
        return Model.unguarded(() => {
            for (const [key, value] of Object.entries(attributes as Row)) {
                // an undefined value is no value: the attribute stays as it is
                if (value !== undefined) {
                    this.setAttribute(key, value);
                }
            }

            return this;
        });
    }

    /**
     * Set one key inside a JSON column: `fillJsonAttribute("settings->theme", "dark")` changes that key and keeps the
     * rest of the document; missing parents are created. fill(), update() and create() use it for `column->key` keys.
     * A column without a JSON cast keeps holding JSON text.
     */
    fillJsonAttribute(key: string, value: unknown): this {
        const [column, ...path] = key.split("->");
        const stored = this.getAttribute(column!);
        const asText = typeof stored === "string";
        const current = (asText ? JSON.parse(stored) : structuredClone(stored ?? {})) as Row;
        let target = current;
        for (const segment of path.slice(0, -1)) {
            if (!target[segment] || typeof target[segment] !== "object") target[segment] = {};
            target = target[segment] as Row;
        }
        target[path[path.length - 1]!] = value;
        return this.setAttribute(column!, asText ? JSON.stringify(current) : current);
    }

    /**
     * Whether fill() may set this attribute: every key while models are unguarded; a fillable column; and when the
     * model lists no fillable columns, any key it doesn't guard that has no dot and doesn't start with `_`. A key inside
     * a JSON column (`settings->theme`) may be set when the column itself may be and holds JSON, or when the key is
     * itself listed as fillable.
     */
    isFillable(key: string): boolean {
        const Class = this.constructor as AnyClass;
        if (Model.isUnguarded()) return true;
        const fillable = Class.fillable as readonly string[];
        if (fillable.includes(key)) return true;
        // a key inside a column needs a column that holds JSON (a JSON cast, or none: JSON text)
        if (key.includes("->")) {
            const column = key.split("->")[0]!;
            const cast = this.#castFor(column);
            const json = !cast || (cast.kind === "builtin" && ["json", "array", "object", "collection"].includes(cast.type));

            return json && this.isFillable(column);
        }

        if (this.isGuarded(key)) return false;
        return !fillable.length && !key.includes(".") && !key.startsWith("_");
    }

    /**
     * Whether fill() may not set this attribute: a key the guarded list names (or one inside a column it names), every
     * key under `["*"]`, and none while models are unguarded.
     */
    isGuarded(key: string): boolean {
        const guarded = this.getGuarded();
        if (!guarded.length) return false;
        return guarded.includes("*") || guarded.includes(key) || guarded.includes(key.split("->")[0]!);
    }

    /**
     * Whether every attribute is guarded (no fillable, guarded `["*"]`).
     */
    totallyGuarded(): boolean {
        const Class = this.constructor as AnyClass;
        return !Model.isUnguarded() && !(Class.fillable as readonly string[]).length && (Class.guarded as readonly string[]).includes("*");
    }

    /**
     * The fillable columns.
     */
    getFillable(): string[] {
        return [...((this.constructor as AnyClass).fillable as string[])];
    }

    /**
     * The guarded columns, as a copy: none while models are unguarded (Model.unguard(), Model.unguarded(fn)).
     */
    getGuarded(): string[] {
        if (Model.isUnguarded()) {
            return [];
        }

        return [...((this.constructor as AnyClass).guarded as string[])];
    }

    /**
     * Add casts for this model only (a query's withCasts()).
     */
    mergeCasts(casts: Record<string, CastDefinition>): this {
        const Class = this.constructor as AnyClass;
        // a copy, never the table itself: the models of one query share it
        this.#casts = new Map(this.#casts ?? castsOf.get(Class));
        for (const [column, definition] of Object.entries(casts)) this.#casts.set(column, resolveCast(definition, Class.name, column));
        return this;
    }

    /**
     * Whether an attribute is cast (to one of these kinds, when given).
     */
    hasCast(key: string, types?: string | string[]): boolean {
        const cast = this.#castFor(key);
        if (!cast) return false;
        if (!types) return true;
        return cast.kind === "builtin" && list(types).includes(cast.type);
    }

    /**
     * The cast of one attribute.
     */
    #castFor(key: string): Cast | undefined {
        return (this.#casts ?? castsOf.get(this.constructor))?.get(key);
    }

    /**
     * Set the columns a multi-column cast stores its value in (its set() names them).
     */
    #setColumnsOf(cast: CastsAttributes, key: string, value: unknown): this {
        const columns = cast.set(this, key, value as never, this.getAttributes());
        if (!columns || typeof columns !== "object")
            throw new Error(`The cast of [${key}] on [${this.constructor.name}] is marked multiple, so its set() must return an object of columns.`);
        for (const [column, v] of Object.entries(columns as Row)) this.setAttribute(column, v);
        return this;
    }

    // ------------------------------------------------------------ change tracking

    /**
     * Whether any attribute (or one of these) changed since the model was read or saved.
     */
    isDirty(...keys: (string | readonly string[])[]): boolean {
        const dirty = this.getDirty();
        const wanted = keys.flat() as string[];
        return wanted.length ? wanted.some((key) => key in dirty) : Object.keys(dirty).length > 0;
    }

    /**
     * Whether no attribute (or none of these) changed.
     */
    isClean(...keys: (string | readonly string[])[]): boolean {
        return !this.isDirty(...keys);
    }

    /**
     * Whether any attribute (or one of these) changed in the last save.
     */
    wasChanged(...keys: (string | readonly string[])[]): boolean {
        const wanted = keys.flat() as string[];
        const changes = this.#changes ?? {};
        return wanted.length ? wanted.some((key) => key in changes) : Object.keys(changes).length > 0;
    }

    /**
     * The attributes that changed since the model was read or saved, with their new values.
     */
    getDirty(): Row {
        const dirty: Row = {};
        for (const key of Object.keys(this)) {
            const value = (this as Row)[key];
            if (!(key in this.#original) || !sameAsOriginal(this.#castFor(key), value, this.#original[key])) dirty[key] = value;
        }
        return dirty as never;
    }

    /**
     * The attributes the last save changed.
     */
    getChanges(): Row {
        return { ...this.#changes } as never;
    }

    /**
     * The values the last save replaced.
     */
    getPrevious(): Row {
        return { ...this.#previous } as never;
    }

    /**
     * The original value of one attribute, or every original value.
     */
    getOriginal(key: string): unknown;
    getOriginal(): Row;
    getOriginal(key?: string): unknown {
        if (key === undefined) return Object.fromEntries(Object.entries(this.#original).map(([k, v]) => [k, restoreOriginal(v)]));
        return restoreOriginal(this.#original[key]) ?? null;
    }

    /**
     * The original value as the database holds it, not cast again: the value as the driver read it (an encrypted
     * column's stored text; a boolean as 0 or 1 on MySQL and SQLite, true or false on Postgres and SQL Server), and
     * after a save the value the save wrote. An original the database never gave, like a new model's, is put in the
     * database's form once and kept, so every call gives the same value. Null for a null value and for a name the
     * model doesn't have; every original by name without a key.
     */
    getRawOriginal(key?: string): unknown {
        if (key === undefined) {
            return Object.fromEntries(Object.keys(this.#original).map((k) => [k, this.#rawOriginalOf(k)]));
        }

        return key in this.#original ? this.#rawOriginalOf(key) : null;
    }

    /**
     * One original in the database's form: what a save wrote, else the row as read, else worked out once and kept.
     */
    #rawOriginalOf(key: string): unknown {
        if (this.#raw?.has(key)) {
            const known = this.#raw.get(key);

            if (known !== STALE) {
                return copyDate(known);
            }
        } else if (this.#row && key in this.#row) {
            const read = this.#row[key];

            // a Date the attribute still holds may have been changed in place since: the original kept then is the
            // value as read
            if (read instanceof Date) {
                return (this as Row)[key] === read ? restoreOriginal(this.#original[key]) : copyDate(read);
            }

            return read ?? null;
        }

        const cast = this.#castFor(key);

        if (!cast) {
            return restoreOriginal(this.#original[key]) ?? null;
        }

        const originals = this.getOriginal() as Row;
        const value = originals[key];
        const stored = value === null || value === undefined ? null : castToDatabase(cast, value, this, key, originals);

        (this.#raw ??= new Map()).set(key, stored);

        return copyDate(stored);
    }

    /**
     * Note that these originals moved on, so the row read no longer gives their database form: `written` gives it for
     * the keys a write sent, and the others are worked out when asked.
     */
    #moveRawOriginals(keys: Iterable<string>, written: Row | null = null): void {
        // nothing known yet: every form is worked out when asked
        if (!this.#row && !this.#raw && !written) {
            return;
        }

        const raw = (this.#raw ??= new Map());

        for (const key of keys) {
            raw.set(key, written && key in written ? written[key] : STALE);
        }
    }

    /**
     * Make the current attributes the original (nothing is dirty afterwards).
     */
    syncOriginal(): this {
        const before = this.#original;

        this.#original = {};
        for (const key of Object.keys(this)) this.#original[key] = snapshot((this as Row)[key]);

        // an original that moved on has another database form than the one kept
        if (this.#row || this.#raw) {
            const keys = new Set([...Object.keys(before), ...Object.keys(this.#original)]);
            const moved = [...keys].filter(
                (key) => !(key in before) || !(key in this.#original) || !sameAsOriginal(this.#castFor(key), (this as Row)[key], before[key])
            );

            this.#moveRawOriginals(moved);
        }

        return this;
    }

    /**
     * Make some current attributes the original.
     */
    syncOriginalAttributes(...keys: (string | readonly string[])[]): this {
        const moved: string[] = [];

        for (const key of keys.flat() as string[]) {
            const value = (this as Row)[key];

            if (!(key in this.#original) || !sameAsOriginal(this.#castFor(key), value, this.#original[key])) {
                moved.push(key);
            }

            this.#original[key] = snapshot(value);
        }

        this.#moveRawOriginals(moved);

        return this;
    }

    /**
     * Make one current attribute the original.
     */
    syncOriginalAttribute(key: string): this {
        return this.syncOriginalAttributes(key);
    }

    /**
     * Record the dirty attributes as the last save's changes.
     */
    syncChanges(): this {
        const dirty = this.getDirty();
        this.#changes = { ...dirty };
        this.#previous = Object.fromEntries(Object.keys(dirty).map((key) => [key, restoreOriginal(this.#original[key]) ?? null]));
        return this;
    }

    /**
     * Put the attributes back to their original values, and forget the last save's changes and the values it replaced
     * (getChanges() and getPrevious() are empty afterwards).
     */
    discardChanges(): this {
        for (const key of Object.keys(this)) if (!(key in this.#original)) delete (this as Row)[key];
        for (const [key, value] of Object.entries(this.#original)) (this as Row)[key] = restoreOriginal(value);
        this.#changes = null;
        this.#previous = null;
        return this;
    }

    // ------------------------------------------------------------ keys and names

    /**
     * The primary key's value.
     */
    getKey(): unknown {
        return this.getAttribute((this.constructor as AnyClass).primaryKey);
    }

    /**
     * The primary key column.
     */
    getKeyName(): string {
        return (this.constructor as AnyClass).primaryKey;
    }

    /**
     * The primary key column with the table: `users.id`.
     */
    getQualifiedKeyName(): string {
        return `${this.getTable()}.${this.getKeyName()}`;
    }

    /**
     * The primary key's type.
     */
    getKeyType(): "int" | "string" {
        return (this.constructor as AnyClass).hasIntegerKey() ? "int" : "string";
    }

    /**
     * Whether the database makes the key.
     */
    getIncrementing(): boolean {
        return !this.#usesUniqueKey() && (this.constructor as AnyClass).incrementing;
    }

    /**
     * The model's table.
     */
    getTable(): string {
        return (this.constructor as AnyClass).table;
    }

    /**
     * A column with the table: `name` → `users.name`.
     */
    qualifyColumn(column: string): string {
        return column.includes(".") ? column : `${this.getTable()}.${column}`;
    }

    /**
     * The default foreign key other tables use for this model: `user_id` (snake class name + `_` + key).
     */
    getForeignKey(): string {
        return `${snakeCase((this.constructor as AnyClass).name)}_${this.getKeyName()}`;
    }

    /**
     * The name stored in polymorphic `_type` columns for this model.
     */
    getMorphClass(): string {
        return morphAliasFor(this.constructor as AnyClass);
    }

    /**
     * The connection the model was read from or will save to.
     */
    getConnectionName(): string | null {
        return this.#connection ?? (this.constructor as AnyClass).connection ?? null;
    }

    /**
     * Use another connection for this model.
     */
    setConnection(name: string | null): this {
        this.#connection = name;
        return this;
    }

    /**
     * A new unique id for a `uniqueIds` column (UUIDv7; override for ULIDs or another scheme).
     */
    newUniqueId(): string {
        return uuidv7();
    }

    /**
     * Whether the primary key is one of the unique-id columns.
     */
    #usesUniqueKey(): boolean {
        const Class = this.constructor as AnyClass;
        return (Class.uniqueIds as readonly string[]).includes(Class.primaryKey);
    }

    /**
     * Whether the model is in the database (read from it, or saved).
     */
    get exists(): boolean {
        return this.#exists;
    }

    /**
     * Mark the model as being in the database (or not).
     */
    set exists(value: boolean) {
        this.#exists = value;
    }

    /**
     * Whether the model was inserted by this instance's last save.
     */
    get wasRecentlyCreated(): boolean {
        return this.#wasRecentlyCreated;
    }

    // ------------------------------------------------------------ queries of this model

    /**
     * A query of the model's class on its connection, scopes and always-loaded relations included.
     */
    newQuery<M extends object>(this: M): QueryOf<ClassOf<M>> {
        const self = this as unknown as Model;
        const query = (self.constructor as AnyClass).query() as AnyBuilder;
        const name = self.getConnectionName();
        return (name ? query.on(name) : query) as never;
    }

    /**
     * A query without global scopes or eager loads.
     */
    newModelQuery<M extends object>(this: M): QueryOf<ClassOf<M>> {
        const self = this as unknown as Model;
        const Class = self.constructor as AnyClass;
        const BuilderClass = builderClassOf(Class);
        const query = new BuilderClass(Class).withoutGlobalScopes();
        const name = self.getConnectionName();
        return (name ? query.on(name) : query) as never;
    }

    /**
     * A query without global scopes.
     */
    newQueryWithoutScopes<M extends object>(this: M): QueryOf<ClassOf<M>> {
        return ((this as unknown as Model).newQuery() as AnyBuilder).withoutGlobalScopes() as never;
    }

    /**
     * A query with the global scopes, without the relations every query loads (alwaysWith) or counts (alwaysWithCount).
     */
    newQueryWithoutRelationships<M extends object>(this: M): QueryOf<ClassOf<M>> {
        const self = this as unknown as Model;
        const Class = self.constructor as AnyClass;
        const BuilderClass = builderClassOf(Class);
        const query = new BuilderClass(Class);
        const name = self.getConnectionName();
        return (name ? query.on(name) : query) as never;
    }

    /**
     * A query of exactly this model.
     */
    #queryForSave(): AnyBuilder {
        // the model casts its own values (with itself, for a custom cast), so the query writes them as they are
        return this.setKeysForSaveQuery((this.newModelQuery() as AnyBuilder).withoutWriteCasts());
    }

    /**
     * Constrain a query to this model's row: by its original key, so a changed key still finds it (a pivot overrides
     * this with its two foreign keys).
     */
    protected setKeysForSaveQuery(query: AnyBuilder): AnyBuilder {
        const key = this.getKeyName();
        const value = key in this.#original ? restoreOriginal(this.#original[key]) : this.getKey();

        // a model read by a select that left its key out can't name its row: the write would match none
        if (value === null || value === undefined) {
            throw new Error(
                `This ${this.constructor.name} was read without its key [${key}], so it can't tell which row is its own: add ${key} to the select it was read with.`
            );
        }

        return query.where(this.qualifyColumn(key) as never, value as never);
    }

    // ------------------------------------------------------------ persistence

    /**
     * Save the model: insert it when new, update its dirty attributes otherwise. False when an event cancelled it.
     */
    async save(options: { touch?: boolean } = {}): Promise<boolean> {
        checkShadowingFields(this);
        this.#written = null;
        this.#applyPendingMutators();
        this.#normalizeDirtyCasts();
        if (!(await this.#fire("saving", true))) return false;
        const saved = this.#exists ? (this.isDirty() ? await this.#performUpdate() : true) : await this.#performInsert();
        if (saved) await this.#finishSave(options);
        return saved;
    }

    /**
     * Save without firing events.
     */
    async saveQuietly(options: { touch?: boolean } = {}): Promise<boolean> {
        return Model.withoutEvents(() => this.save(options));
    }

    /**
     * Save in a transaction, throwing when it doesn't save.
     */
    async saveOrFail(options: { touch?: boolean } = {}): Promise<true> {
        const { transaction } = await import("#src/database/connection");
        return transaction(
            async () => {
                if (!(await this.save(options))) throw new Error(`The ${(this.constructor as AnyClass).name} model wasn't saved.`);
                return true as const;
            },
            { connection: this.getConnectionName() ?? undefined }
        );
    }

    /**
     * Update attributes and save (fillable only). False for a model that isn't in the database.
     */
    async update(attributes: Row = {}, options: { touch?: boolean } = {}): Promise<boolean> {
        if (!this.#exists) return false;
        return this.fill(attributes).save(options);
    }

    /**
     * update() without firing events.
     */
    async updateQuietly(attributes: Row = {}, options: { touch?: boolean } = {}): Promise<boolean> {
        return Model.withoutEvents(() => this.update(attributes, options));
    }

    /**
     * Update attributes and save (fillable only) in a transaction, throwing when it doesn't save; takes update()'s
     * options. False for a model that isn't in the database, which sends nothing.
     */
    async updateOrFail(attributes: Row = {}, options: { touch?: boolean } = {}): Promise<boolean> {
        if (!this.#exists) {
            return false;
        }

        return this.fill(attributes).saveOrFail(options);
    }

    /**
     * Save the model and every loaded relation's models, recursively.
     */
    async push(): Promise<boolean> {
        // a relation back to a model this push is already saving (a chaperone, an inverse) is saved once
        if (pushing.has(this)) {
            return true;
        }

        pushing.add(this);

        try {
            if (!(await this.save())) {
                return false;
            }

            for (const value of this.#relations?.values() ?? []) {
                for (const model of Array.isArray(value) ? value : value ? [value] : []) {
                    if (model && typeof (model as Model).push === "function" && !(await (model as Model).push())) {
                        return false;
                    }
                }
            }

            return true;
        } finally {
            pushing.delete(this);
        }
    }

    /**
     * Whether an insert reads the new row back (`returning *`, `output inserted.*`), so the model gets its key and the
     * database's defaults. A pivot, with no key of its own, doesn't.
     */
    protected readsBackAfterInsert(): boolean {
        return true;
    }

    /**
     * Insert the model: creating (may cancel), unique ids, timestamps, the INSERT, then created.
     */
    async #performInsert(): Promise<boolean> {
        const Class = this.constructor as AnyClass;
        if (!(await this.#fire("creating", true))) return false;
        for (const column of Class.uniqueIdColumns() as string[]) {
            if ((this as Row)[column] === undefined || (this as Row)[column] === null) this.setAttribute(column, this.newUniqueId());
        }
        if (Class.usesTimestamps()) this.updateTimestamps();
        const attributes = this.#forDatabase(Object.keys(this));
        const conn = getConnection(this.getConnectionName());
        const kysely = conn.current();
        const grammar = conn.grammar;
        const table = this.getTable();
        const keyName = this.getKeyName();

        // a null auto-increment key is left out, so the database counts one up
        if (this.getIncrementing() && (attributes[keyName] === null || attributes[keyName] === undefined)) {
            delete attributes[keyName];
        }

        const explicitKey = this.getIncrementing() && attributes[keyName] !== undefined;
        // a row of defaults only: MySQL writes `() values ()`, the others `default values`
        const query = Object.keys(attributes).length
            ? kysely.insertInto(table).values(attributes)
            : grammar.dialect === "mysql"
              ? kysely.insertInto(table).values({})
              : kysely.insertInto(table).defaultValues();
        const readBack = this.readsBackAfterInsert();
        // the row in the database's form, for getRawOriginal(): what was written, and the row read back where it is
        let stored: Row = attributes;

        if (readBack && grammar.supportsReturning) {
            const row = (await query.returningAll().executeTakeFirst()) as Row | undefined;

            if (row) {
                this.#assignRaw(row, true);
                stored = { ...attributes, ...row };
            }
        } else if (readBack && grammar.supportsOutput && explicitKey) {
            // SQL Server takes a value for an identity column only with identity_insert on, in the same batch (a SET
            // inside the driver's sp_executesql ends with it, even when the insert fails)
            const compiled = query.outputAll("inserted").compile();
            const quoted = `[${table.replace(/]/g, "]]")}]`;
            const result = await kysely.executeQuery(
                CompiledQuery.raw(`set identity_insert ${quoted} on; ${compiled.sql}; set identity_insert ${quoted} off`, [...compiled.parameters])
            );
            const row = result.rows[0] as Row | undefined;

            if (row) {
                this.#assignRaw(row, true);
                stored = { ...attributes, ...row };
            }
        } else if (readBack && grammar.supportsOutput) {
            const key = this.getKeyName();
            const row = await insertReadingBack(kysely as never, query, `${conn.name}.${table}`, "*", key);

            if (row) {
                this.#assignRaw(row, true);
                stored = { ...attributes, ...row };
            }

            // a table with a trigger gave only the new key: the rest of the row (its defaults) is read by it
            if (row && Object.keys(row).length === 1) {
                const id = row[key] ?? (this as Row)[key];
                const full = (await kysely
                    .selectFrom(table)
                    .selectAll()
                    .where(key, "=", id as never)
                    .executeTakeFirst()) as Row | undefined;

                if (full) {
                    this.#assignRaw(full, true);
                    stored = { ...attributes, ...full };
                }
            }
        } else {
            const result = await query.executeTakeFirst();

            if (this.getIncrementing() && result?.insertId !== undefined && (this as Row)[this.getKeyName()] == null) {
                this.#assignRaw({ [this.getKeyName()]: Number(result.insertId) }, true);
                stored = { ...attributes, [this.getKeyName()]: Number(result.insertId) };
            }
        }
        // Postgres counts its key from a sequence, which a key given by hand doesn't move: it goes past the highest key,
        // so the next insert doesn't take one that's there
        if (explicitKey && grammar.dialect === "postgres") {
            await sql`select setval(pg_get_serial_sequence(${`"${table.replace(/"/g, '""')}"`}, ${keyName}), (select max(${sql.ref(keyName)}) from ${sql.table(table)}))`.execute(
                kysely
            );
        }

        this.#exists = true;
        this.#wasRecentlyCreated = true;
        this.#written = stored;
        await this.#fire("created", false);
        return true;
    }

    /**
     * Update the model's dirty attributes: updating (may cancel), timestamps, the UPDATE, then updated.
     */
    async #performUpdate(): Promise<boolean> {
        const Class = this.constructor as AnyClass;

        if (!(await this.#fire("updating", true))) {
            return false;
        }

        const timestamps = Class.usesTimestamps();

        if (timestamps) {
            this.updateTimestamps();
        }

        const dirty = Object.keys(this.getDirty());

        if (dirty.length) {
            // updated_at last, and always the model's own: when the clock hasn't moved since the row was written it
            // isn't dirty, and the query would read the clock again, so the row would hold another time than the model
            const stamps: string[] = timestamps && Class.UPDATED_AT ? [Class.UPDATED_AT] : [];
            const values = this.#forDatabase([...dirty.filter((key) => !stamps.includes(key)), ...stamps]);

            await this.#queryForSave().update(values as never);
            this.#written = values;
            this.syncChanges();
            await this.#fire("updated", false);
        }

        return true;
    }

    /**
     * After a save: saved, touch the parents when something changed, sync the original (and keep what the save wrote
     * as the originals' database form).
     */
    async #finishSave(options: { touch?: boolean }): Promise<void> {
        await this.#fire("saved", false);
        if (this.isDirty() && options.touch !== false) await this.touchOwners();

        const written = this.#written;

        this.#written = null;
        this.syncOriginal();

        if (written) {
            this.#moveRawOriginals(Object.keys(written), written);
        }
    }

    /**
     * Run the mutators of attributes assigned directly since they were last set (user.email = "A@B" → mutated on save).
     */
    #applyPendingMutators(): void {
        const mutators = (this.constructor as AnyClass).mutators as Record<string, (v: unknown, m: unknown) => unknown>;
        for (const [key, mutator] of Object.entries(mutators)) {
            if (!Object.prototype.hasOwnProperty.call(this, key)) continue;
            const value = (this as Row)[key];
            // unchanged since it was last mutated: since set, or (a value read from the database) since it was read
            const cast = this.#castFor(key);
            if (
                this.#mutated?.has(key) ? this.#mutated.get(key) === value : key in this.#original && sameAsOriginal(cast, value, this.#original[key])
            )
                continue;
            const next = mutator(value, this);
            (this as Row)[key] = cast ? normalize(cast, next, this, key, this.getAttributes()) : next;
            (this.#mutated ??= new Map()).set(key, (this as Row)[key]);
        }
    }

    /**
     * Normalise attributes assigned directly since the last save by their casts (`order.total = "2.675"` → "2.68",
     * `user.password = "x"` → its hash), so the model holds what the database will.
     */
    #normalizeDirtyCasts(): void {
        const attributes = this.getAttributes();
        for (const key of Object.keys(this.getDirty())) {
            const cast = this.#castFor(key);
            if (cast && cast.kind !== "custom") (this as Row)[key] = normalize(cast, (this as Row)[key], this, key, attributes);
        }
    }

    /**
     * Attributes in their database form (casts reversed, JSON stringified, values the driver can bind).
     */
    #forDatabase(keys: string[]): Row {
        const grammar = getConnection(this.getConnectionName()).grammar;
        const all = this.getAttributes();
        const out: Row = {};
        for (const key of keys) {
            const cast = this.#castFor(key);
            const value = (this as Row)[key];
            const stored = cast ? castToDatabase(cast, value, this, key, all) : value;

            if (grammar.dialect === "sqlite" && cast?.kind === "builtin" && cast.type === "decimal") {
                checkSqliteDecimal(stored, Number(cast.arg), key);
            }

            out[key] = grammar.prepareValue(stored);
        }
        return out;
    }

    /**
     * Set updated_at (and created_at on a new model) to now, unless they were set by hand.
     */
    updateTimestamps(): this {
        const Class = this.constructor as AnyClass;
        const now = Class.freshTimestamp() as Date;
        if (Class.UPDATED_AT && !this.isDirty(Class.UPDATED_AT)) this.setAttribute(Class.UPDATED_AT, now);
        if (!this.#exists && Class.CREATED_AT && !this.isDirty(Class.CREATED_AT)) this.setAttribute(Class.CREATED_AT, now);
        return this;
    }

    /**
     * Whether the model maintains timestamps here.
     */
    usesTimestamps(): boolean {
        return (this.constructor as AnyClass).usesTimestamps();
    }

    /**
     * Move updated_at on (or set another timestamp column to now) and save.
     */
    async touch(attribute?: string): Promise<boolean> {
        const Class = this.constructor as AnyClass;
        if (attribute) {
            // one read of the clock for the column and updated_at
            const now = Class.freshTimestamp() as Date;

            this.setAttribute(attribute, now);

            if (this.usesTimestamps() && Class.UPDATED_AT && !this.isDirty(Class.UPDATED_AT)) {
                this.setAttribute(Class.UPDATED_AT, now);
            }

            return this.save();
        }
        if (!this.usesTimestamps()) return false;
        this.updateTimestamps();
        return this.save();
    }

    /**
     * touch() without firing events.
     */
    async touchQuietly(attribute?: string): Promise<boolean> {
        return Model.withoutEvents(() => this.touch(attribute));
    }

    /**
     * Touch the parents named in `touches` (their updated_at moves on).
     */
    async touchOwners(): Promise<void> {
        const Class = this.constructor as AnyClass;
        for (const name of Class.touches as readonly string[]) {
            const relation = Class.relation(name) as { touch(parent: object): Promise<void> };
            await relation.touch(this);
        }
    }

    /**
     * Delete the model (a soft delete when the class soft deletes). Null for a model that isn't in the database, false
     * when an event cancelled it.
     */
    async delete(): Promise<boolean | null> {
        const Class = this.constructor as AnyClass;
        if (!Class.primaryKey) throw new Error("No primary key defined on model.");
        if (!this.#exists) return null;
        if (!(await this.#fire("deleting", true))) return false;
        await this.touchOwners();
        if (Class.softDeletes && !this.#forceDeleting) await this.#runSoftDelete();
        else {
            await this.#queryForSave().forceDelete();
            this.#exists = false;
        }
        await this.#fire("deleted", false);
        return true;
    }

    /**
     * delete() without firing events.
     */
    async deleteQuietly(): Promise<boolean | null> {
        return Model.withoutEvents(() => this.delete());
    }

    /**
     * Delete in a transaction (a soft delete when the class soft deletes), throwing when a listener cancels it. False
     * for a model that isn't in the database, which sends nothing.
     */
    async deleteOrFail(): Promise<boolean> {
        if (!this.#exists) return false;
        const { transaction } = await import("#src/database/connection");
        return transaction(
            async () => {
                if (!(await this.delete())) throw new Error(`The ${(this.constructor as AnyClass).name} model wasn't deleted.`);
                return true;
            },
            { connection: this.getConnectionName() ?? undefined }
        );
    }

    /**
     * Set deleted_at (and updated_at) to now and save them, with any change a deleting listener made, then fire
     * trashed: the listener sees them as changed (wasChanged("deleted_at")) and saved.
     */
    async #runSoftDelete(): Promise<void> {
        const Class = this.constructor as AnyClass;
        const now = Class.freshTimestamp() as Date;

        this.setAttribute(Class.DELETED_AT, now);

        if (this.usesTimestamps() && Class.UPDATED_AT) {
            this.setAttribute(Class.UPDATED_AT, now);
        }

        // a deleting listener's changes first, then deleted_at and updated_at, as an update writes updated_at last
        const stamps = [Class.DELETED_AT, ...(this.usesTimestamps() && Class.UPDATED_AT ? [Class.UPDATED_AT] : [])];
        const columns = [...Object.keys(this.getDirty()).filter((key) => !stamps.includes(key)), ...stamps];

        const values = this.#forDatabase(columns);

        await this.#queryForSave().update(values as never);
        this.syncChanges();
        this.syncOriginalAttributes(columns);
        this.#moveRawOriginals(columns, values);
        await this.#fire("trashed", false);
    }

    /**
     * Delete the model for good, soft deletes or not.
     */
    async forceDelete(): Promise<boolean | null> {
        const Class = this.constructor as AnyClass;
        if (!Class.softDeletes) return this.delete();
        if (!(await this.#fire("forceDeleting", true))) return false;
        this.#forceDeleting = true;
        try {
            const deleted = await this.delete();
            if (deleted) await this.#fire("forceDeleted", false);
            return deleted;
        } finally {
            this.#forceDeleting = false;
        }
    }

    /**
     * forceDelete() without firing events.
     */
    async forceDeleteQuietly(): Promise<boolean | null> {
        return Model.withoutEvents(() => this.forceDelete());
    }

    /**
     * Whether the model is being force-deleted right now.
     */
    isForceDeleting(): boolean {
        return this.#forceDeleting;
    }

    /**
     * Restore a soft-deleted model (clear deleted_at and save). False when an event cancelled it.
     */
    async restore(): Promise<boolean> {
        const Class = this.constructor as AnyClass;
        if (!(await this.#fire("restoring", true))) return false;
        this.setAttribute(Class.DELETED_AT, null);
        this.#exists = true;
        const result = await this.save();
        await this.#fire("restored", false);
        return result;
    }

    /**
     * restore() without firing events.
     */
    async restoreQuietly(): Promise<boolean> {
        return Model.withoutEvents(() => this.restore());
    }

    /**
     * Whether the model is soft-deleted.
     */
    trashed(): boolean {
        const Class = this.constructor as AnyClass;
        const value = (this as Row)[Class.DELETED_AT];
        return value !== null && value !== undefined;
    }

    /**
     * Add to a column of this model's row and to the model (updating / updated fire; updated_at moves on), setting
     * `extra` with it: the number of rows changed, or false when an updating listener cancelled. The amount is a finite
     * number or numeric text ("2.50"). A model that isn't in the database is refused: it has no row to add to, and
     * Model.query().increment() changes rows by a query.
     */
    async increment(column: string, amount: number | string = 1, extra: Row = {}): Promise<number | false> {
        return this.#step(column, amount, extra as Row, 1);
    }

    /**
     * Take from a column of this model's row and from the model, as increment() adds.
     */
    async decrement(column: string, amount: number | string = 1, extra: Row = {}): Promise<number | false> {
        return this.#step(column, amount, extra as Row, -1);
    }

    /**
     * increment() without firing events.
     */
    async incrementQuietly(column: string, amount: number | string = 1, extra: Row = {}): Promise<number | false> {
        return Model.withoutEvents(() => this.increment(column, amount, extra));
    }

    /**
     * decrement() without firing events.
     */
    async decrementQuietly(column: string, amount: number | string = 1, extra: Row = {}): Promise<number | false> {
        return Model.withoutEvents(() => this.decrement(column, amount, extra));
    }

    /**
     * increment / decrement: the database adds atomically; the model's value follows exactly (decimal text stays exact).
     */
    async #step(column: string, amount: number | string, extra: Row, sign: 1 | -1): Promise<number | false> {
        const Class = this.constructor as AnyClass;
        const method = sign > 0 ? "increment" : "decrement";

        // a model with no row would make this a write of every row of the table: refused before anything is sent
        if (!this.#exists) {
            throw new Error(
                `${method}() needs a ${Class.name} that is in the database, and this one isn't: save it first, or change rows with ${Class.name}.query().${method}().`
            );
        }

        const finite = typeof amount === "number" && Number.isFinite(amount);
        const numericText = typeof amount === "string" && /^-?\d+(\.\d+)?$/.test(amount);

        if (!finite && !numericText) {
            throw new Error(
                `${method}() takes a finite number or numeric text (5, "2.50") as the amount for [${column}], not ${typeof amount === "string" ? `"${amount}"` : String(amount)}.`
            );
        }

        const query = this.#queryForSave();
        const current = (this as Row)[column];

        (this as Row)[column] = addNumbers(current ?? 0, amount, sign);
        this.forceFill(extra);

        if (!(await this.#fire("updating", true))) {
            return false;
        }

        // updated_at is read from the clock once, for the row and the model alike
        const stamped = this.usesTimestamps() && Class.UPDATED_AT && !(Class.UPDATED_AT in extra) ? [Class.UPDATED_AT as string] : [];

        for (const stamp of stamped) {
            this.setAttribute(stamp, Class.freshTimestamp());
        }

        // a `column->key` value isn't an attribute: it goes to the query as given, which sets the key inside the column
        const paths = Object.keys(extra).filter((key) => key.includes("->"));
        const columns = Object.keys(extra).filter((key) => !key.includes("->"));
        const pathColumns = [...new Set(paths.map((key) => key.split("->")[0]!))];

        const values = { ...this.#forDatabase([...columns, ...stamped]), ...Object.fromEntries(paths.map((key) => [key, extra[key]])) };
        const changed =
            sign > 0
                ? await query.increment(column as never, amount, values as never)
                : await query.decrement(column as never, amount, values as never);

        this.syncChanges();
        await this.#fire("updated", false);
        this.syncOriginalAttributes([column, ...columns, ...pathColumns, ...(Class.UPDATED_AT ? [Class.UPDATED_AT] : [])]);
        this.#moveRawOriginals([...columns, ...stamped], values);

        // the database wrote the key inside the column, so the column's stored form is worked out when asked
        this.#moveRawOriginals(pathColumns);

        return changed;
    }

    /**
     * Read the model's attributes (and loaded relations) again from the database.
     */
    async refresh(): Promise<this> {
        return this.#refreshUsing(this.newQueryWithoutScopes() as AnyBuilder);
    }

    /**
     * refresh(), locking the row for update until the transaction ends: inside `transaction()`, read the current
     * balance and change it without another transaction changing it in between.
     */
    async refreshForUpdate(): Promise<this> {
        return this.#refreshUsing((this.newQueryWithoutScopes() as AnyBuilder).lockForUpdate());
    }

    /**
     * Read the attributes (and loaded relations) again through this query.
     */
    async #refreshUsing(query: AnyBuilder): Promise<this> {
        if (!this.#exists) return this;
        const fresh = (await query
            .setEagerLoads([])
            .where(this.qualifyColumn(this.getKeyName()) as never, this.getKey() as never)
            .firstOrFail()) as unknown as Model;
        this.setRawAttributes(fresh.getAttributes(), true);
        // the row just read is the database's form of the new originals
        this.#row = fresh.#row;
        this.#raw = fresh.#raw;
        const loaded = [...(this.#relations?.keys() ?? [])].filter((name) => (this.constructor as AnyClass).relationsOf()[name]);
        if (loaded.length) await this.load(...(loaded as never[]));
        return this;
    }

    /**
     * The model read again from the database, as a new instance (null when it's gone), with relations loaded.
     */
    async fresh(...paths: string[]): Promise<this | null> {
        if (!this.#exists) return null;
        return (this.newQueryWithoutScopes() as AnyBuilder)
            .with(...(paths as never[]))
            .where(this.qualifyColumn(this.getKeyName()) as never, this.getKey() as never)
            .first() as never;
    }

    /**
     * Note attributes a query computed for the model (withCount, selectRaw, selectSub): replicate() leaves them out.
     */
    markComputed(keys: readonly string[]): this {
        this.#computed ??= new Set();

        for (const key of keys) {
            this.#computed.add(key);
        }

        return this;
    }

    /**
     * A new unsaved copy without the key, timestamps, unique ids and computed values. `replicating` fires with the
     * copy, and every listener has run, in order, before replicate() returns; a listener can't cancel it, and one that
     * returns a promise is refused, since replicate() can't wait for it.
     */
    replicate(except: readonly string[] = []): this {
        const Class = this.constructor as AnyClass;
        // a copy is a row of the table: the key, the unique ids, the timestamps and the computed values stay behind,
        // and a model that names its columns copies only those
        const omit = new Set([this.getKeyName(), ...(Class.uniqueIdColumns() as string[]), ...except, ...(this.#computed ?? [])]);
        const columns = (Class as { columns?: Readonly<Record<string, unknown>> }).columns;
        if (Class.usesTimestamps()) {
            if (Class.CREATED_AT) omit.add(Class.CREATED_AT);
            if (Class.UPDATED_AT) omit.add(Class.UPDATED_AT);
        }
        const copy = new Class() as this;
        copy.setRawAttributes(
            Object.fromEntries(
                Object.entries(this.getAttributes())
                    .filter(([key]) => !omit.has(key) && (!columns || key in columns))
                    // a value of its own (a kept original's snapshot is no attribute value)
                    .map(([k, v]) => [k, copyValue(v)])
            )
        );
        for (const [name, value] of this.#relations ?? []) copy.setRelation(name, value);
        fireSynchronously(Class, "replicating", copy);
        return copy;
    }

    /**
     * replicate() without firing events.
     */
    replicateQuietly(except: readonly string[] = []): this {
        return Model.withoutEvents(() => this.replicate(except));
    }

    /**
     * Whether two models are the same row (same key, table and connection).
     */
    is(model: unknown): boolean {
        if (!model || typeof model !== "object" || typeof (model as Model).getKey !== "function") return false;
        const other = model as Model;
        return (
            this.getKey() !== null &&
            String(this.getKey()) === String(other.getKey()) &&
            this.getTable() === other.getTable() &&
            (this.getConnectionName() ?? null) === (other.getConnectionName() ?? null)
        );
    }

    /**
     * Whether two models are different rows.
     */
    isNot(model: unknown): boolean {
        return !this.is(model);
    }

    /**
     * Fire one event for this model.
     */
    async #fire(event: ModelEvent, halt: boolean): Promise<boolean> {
        return fire(this.constructor, event, this, halt);
    }

    /**
     * Fire `retrieved` (the builder calls this after reading).
     */
    async fireRetrieved(): Promise<void> {
        await this.#fire("retrieved", false);
    }

    // ------------------------------------------------------------ relations

    /**
     * A relation's query for this model, with the relation's write methods: `user.related("posts").create({...})`.
     */
    related<K extends keyof RelationsOf<this> & string>(name: K): RelatedQuery<RelationsOf<this>[K]> {
        const relation = (this.constructor as AnyClass).relation(name) as { query(parent: object): unknown };
        return relation.query(this) as never;
    }

    /**
     * The loaded relation (the accessor `user.posts` reads this): RelationNotLoadedException when it isn't loaded.
     */
    getRelationValue(name: string): unknown {
        if (this.#relations?.has(name)) return this.#relations.get(name);
        throw new RelationNotLoadedException((this.constructor as AnyClass).name, name);
    }

    /**
     * The loaded relation, or undefined.
     */
    getRelation(name: string): unknown {
        return this.#relations?.get(name);
    }

    /**
     * Whether a relation is loaded.
     */
    relationLoaded(name: string): boolean {
        if (!name.includes(".")) return this.#relations?.has(name) ?? false;
        const [head, ...rest] = name.split(".");
        if (!this.#relations?.has(head!)) return false;
        const value = this.#relations.get(head!);
        const models = Array.isArray(value) ? value : value ? [value] : [];
        return models.every((m) => (m as Model).relationLoaded(rest.join(".")));
    }

    /**
     * Set a loaded relation (a value that isn't a declared relation, like `pivot`, becomes a hidden own property).
     */
    setRelation(name: string, value: unknown): this {
        (this.#relations ??= new Map()).set(name, value);
        const Class = this.constructor as AnyClass;
        if (!findDescriptor(Class.prototype, name)) {
            Object.defineProperty(this, name, { configurable: true, enumerable: false, writable: true, value });
        }
        return this;
    }

    /**
     * Forget a loaded relation.
     */
    unsetRelation(name: string): this {
        this.#relations?.delete(name);
        if (Object.prototype.hasOwnProperty.call(this, name) && !Object.getOwnPropertyDescriptor(this, name)?.enumerable) delete (this as Row)[name];
        return this;
    }

    /**
     * Every loaded relation by name.
     */
    getRelations(): Record<string, unknown> {
        return Object.fromEntries(this.#relations ?? []);
    }

    /**
     * Replace every loaded relation with these: a relation loaded before that they don't name is forgotten, and
     * `setRelations({})` forgets them all.
     */
    setRelations(relations: Record<string, unknown>): this {
        this.unsetRelations();

        for (const [name, value] of Object.entries(relations)) {
            this.setRelation(name, value);
        }

        return this;
    }

    /**
     * Forget every loaded relation.
     */
    unsetRelations(): this {
        for (const name of [...(this.#relations?.keys() ?? [])]) this.unsetRelation(name);
        return this;
    }

    /**
     * A copy without its loaded relations: the same row with the same attributes, originals, changes and hidden,
     * visible and appended lists. It shares no Date or JSON value with the model, so changing one inside the copy
     * leaves the model as it was.
     */
    withoutRelations(): this {
        const Class = this.constructor as AnyClass;
        hydrating = true;
        let copy: this;
        try {
            copy = new Class() as this;
        } finally {
            hydrating = false;
        }
        copy.#exists = this.#exists;
        copy.#wasRecentlyCreated = this.#wasRecentlyCreated;
        copy.#connection = this.#connection;
        copy.#casts = this.#casts;
        for (const [key, value] of Object.entries(this.getAttributes())) (copy as Row)[key] = copyValue(value);
        // the originals are kept as snapshots nothing changes in place, so the copy may share them
        copy.#original = { ...this.#original };
        copy.#changes = this.#changes && { ...this.#changes };
        copy.#previous = this.#previous && { ...this.#previous };
        copy.#row = this.#row;
        copy.#raw = this.#raw && new Map(this.#raw);
        copy.#computed = this.#computed && new Set(this.#computed);
        copy.#hidden = this.#hidden && [...this.#hidden];
        copy.#visible = this.#visible && [...this.#visible];
        copy.#appends = this.#appends && [...this.#appends];

        // a mutated value the copy holds a copy of is still the mutated value
        if (this.#mutated) {
            copy.#mutated = new Map([...this.#mutated].map(([key, value]) => [key, value === (this as Row)[key] ? (copy as Row)[key] : value]));
        }

        return copy;
    }

    /**
     * Eager-load relations onto this model: `await user.load("posts.author")`.
     */
    async load(...paths: string[]): Promise<this>;
    async load(paths: WithMap): Promise<this>;
    async load(...paths: unknown[]): Promise<unknown> {
        await eagerLoad([this], paths, false);
        return this;
    }

    /**
     * Load the relations not loaded yet.
     */
    async loadMissing(...paths: string[]): Promise<this> {
        await eagerLoad([this], paths, true);
        return this as never;
    }

    /**
     * Count to-many relations onto this model: `posts_count`.
     */
    async loadCount(...relations: string[]): Promise<this> {
        await loadAggregate([this], relations, null, "count");
        return this as never;
    }

    /**
     * Sum a relation's column onto this model: `posts_sum_votes`.
     */
    async loadSum(relation: string, column: string): Promise<this> {
        await loadAggregate([this], [relation], column, "sum");
        return this as never;
    }

    /**
     * Average a relation's column onto this model.
     */
    async loadAvg(relation: string, column: string): Promise<this> {
        await loadAggregate([this], [relation], column, "avg");
        return this as never;
    }

    /**
     * The smallest value of a relation's column onto this model.
     */
    async loadMin(relation: string, column: string): Promise<this> {
        await loadAggregate([this], [relation], column, "min");
        return this as never;
    }

    /**
     * The largest value of a relation's column onto this model.
     */
    async loadMax(relation: string, column: string): Promise<this> {
        await loadAggregate([this], [relation], column, "max");
        return this as never;
    }

    /**
     * Whether this model has related rows: `posts_exists`.
     */
    async loadExists(...relations: string[]): Promise<this> {
        await loadAggregate([this], relations, null, "exists");
        return this as never;
    }

    /**
     * Load relations of a morphTo target, per target type (by its morph alias or class name). The morphTo relation is
     * loaded first when it isn't loaded yet.
     */
    async loadMorph(relation: string, map: MorphLoadMap): Promise<this> {
        await eagerLoad([this], [relation], true);
        await loadMorph([this], relation, map, false);
        return this;
    }

    /**
     * Count relations of a morphTo target, per target type. The morphTo relation is loaded first when it isn't loaded
     * yet.
     */
    async loadMorphCount(relation: string, map: MorphLoadMap): Promise<this> {
        await eagerLoad([this], [relation], true);
        await loadMorph([this], relation, map, true);
        return this;
    }

    // ------------------------------------------------------------ relation definitions (used in relations())

    /**
     * This model's foreign key points at another model: `this.belongsTo(() => Country,
     * "country_id")`. The loaded relation is null only when the foreign key can be null (or the target soft deletes).
     */
    protected belongsTo<R extends AnyModelClass>(related: () => R, foreignKey?: string, ownerKey?: string): BelongsTo<R> {
        return new BelongsTo(this.constructor, related, foreignKey ?? null, ownerKey ?? null);
    }

    /**
     * One row of another table points at this model: `this.hasOne(() => Profile, "user_id")`.
     */
    protected hasOne<R extends AnyModelClass>(related: () => R, foreignKey?: string, localKey?: string): HasOne<R> {
        return new HasOne(this.constructor, related, foreignKey ?? null, localKey ?? null);
    }

    /**
     * Rows of another table point at this model: `this.hasMany(() => Post, "user_id")`.
     */
    protected hasMany<R extends AnyModelClass>(related: () => R, foreignKey?: string, localKey?: string): HasMany<R> {
        return new HasMany(this.constructor, related, foreignKey ?? null, localKey ?? null);
    }

    /**
     * Rows of another table linked through a pivot table:
     * `this.belongsToMany(() => Role, "role_user", "user_id", "role_id")`.
     */
    protected belongsToMany<R extends AnyModelClass>(
        related: () => R,
        table?: string,
        foreignPivotKey?: string,
        relatedPivotKey?: string,
        parentKey?: string,
        relatedKey?: string
    ): BelongsToMany<R> {
        return new BelongsToMany(
            this.constructor,
            related,
            table ?? null,
            foreignPivotKey ?? null,
            relatedPivotKey ?? null,
            parentKey ?? null,
            relatedKey ?? null
        );
    }

    /**
     * One row reached through an intermediate table.
     */
    protected hasOneThrough<R extends AnyModelClass, Th extends AnyModelClass>(
        related: () => R,
        through: () => Th,
        firstKey?: string,
        secondKey?: string,
        localKey?: string,
        secondLocalKey?: string
    ): HasOneThrough<R, Th> {
        return new HasOneThrough(this.constructor, related, through, firstKey ?? null, secondKey ?? null, localKey ?? null, secondLocalKey ?? null);
    }

    /**
     * Rows reached through an intermediate table:
     * `this.hasManyThrough(() => Deployment, () => Environment, "project_id", "environment_id")`.
     */
    protected hasManyThrough<R extends AnyModelClass, Th extends AnyModelClass>(
        related: () => R,
        through: () => Th,
        firstKey?: string,
        secondKey?: string,
        localKey?: string,
        secondLocalKey?: string
    ): HasManyThrough<R, Th> {
        return new HasManyThrough(this.constructor, related, through, firstKey ?? null, secondKey ?? null, localKey ?? null, secondLocalKey ?? null);
    }

    /**
     * One polymorphic child: `this.morphOne(() => Image, "imageable")`.
     */
    protected morphOne<R extends AnyModelClass>(related: () => R, name: string, type?: string, id?: string, localKey?: string): MorphOne<R> {
        return new MorphOne(this.constructor, related, null, localKey ?? null, { type: type ?? `${name}_type`, id: id ?? `${name}_id` });
    }

    /**
     * Polymorphic children: `this.morphMany(() => Comment, "commentable")`.
     */
    protected morphMany<R extends AnyModelClass>(related: () => R, name: string, type?: string, id?: string, localKey?: string): MorphMany<R> {
        return new MorphMany(this.constructor, related, null, localKey ?? null, { type: type ?? `${name}_type`, id: id ?? `${name}_id` });
    }

    /**
     * The polymorphic parent: `<name>_type` / `<name>_id` point at a model of one of several
     * classes. Name the possible classes for the types: `this.morphTo<typeof Post | typeof Video>()`.
     */
    protected morphTo<Ts extends AnyModelClass = AnyModelClass>(name?: string, type?: string, id?: string, ownerKey?: string): MorphTo<Ts> {
        return new MorphTo(this.constructor, name ?? null, type ?? null, id ?? null, ownerKey ?? null);
    }

    /**
     * Rows linked through a polymorphic pivot: `this.morphToMany(() => Tag, "taggable")`.
     */
    protected morphToMany<R extends AnyModelClass>(
        related: () => R,
        name: string,
        table?: string,
        foreignPivotKey?: string,
        relatedPivotKey?: string,
        parentKey?: string,
        relatedKey?: string
    ): MorphToMany<R> {
        return new MorphToMany(
            this.constructor,
            related,
            name,
            table ?? null,
            foreignPivotKey ?? null,
            relatedPivotKey ?? null,
            parentKey ?? null,
            relatedKey ?? null,
            false
        ) as never;
    }

    /**
     * The inverse of morphToMany: on Tag, `this.morphedByMany(() => Post, "taggable")`.
     */
    protected morphedByMany<R extends AnyModelClass>(
        related: () => R,
        name: string,
        table?: string,
        foreignPivotKey?: string,
        relatedPivotKey?: string,
        parentKey?: string,
        relatedKey?: string
    ): MorphToMany<R> {
        return new MorphToMany(
            this.constructor,
            related,
            name,
            table ?? null,
            foreignPivotKey ?? null,
            relatedPivotKey ?? null,
            parentKey ?? null,
            relatedKey ?? null,
            true
        ) as never;
    }

    // ------------------------------------------------------------ serialisation

    /**
     * The model as plain data: attributes (hidden / visible applied, appends added, dates as text)
     * and every loaded relation the same way.
     */
    toArray(): Record<string, unknown> {
        // a model met again inside its own serialisation (a chaperone points back to its parent) gives its attributes
        // only, so JSON.stringify doesn't recurse for ever
        if (serialising.has(this)) {
            return this.attributesToArray();
        }

        serialising.add(this);

        try {
            return { ...this.attributesToArray(), ...this.relationsToArray() };
        } finally {
            serialising.delete(this);
        }
    }

    /**
     * What JSON.stringify(model) writes: toArray().
     */
    toJSON(): Record<string, unknown> {
        return this.toArray();
    }

    /**
     * The attributes as plain data.
     */
    attributesToArray(): Record<string, unknown> {
        const out: Record<string, unknown> = {};
        for (const key of Object.keys(this)) {
            if (!this.#serialisable(key)) continue;
            out[key] = this.#serializeValue(key, (this as Row)[key]);
        }
        for (const key of this.getAppends()) {
            if (!this.#serialisable(key, true)) continue;

            // a name that is neither would write undefined, which JSON leaves out without a word
            if (!this.#canAppend(key)) {
                throw new Error(
                    `toArray() of [${(this.constructor as AnyClass).name}]: [${key}] is appended, but the model has no accessor or attribute [${key}]. ` +
                        `Add a getter \`get ${key}()\` to the class, or take it out of its appends.`
                );
            }

            out[key] = this.#serializeValue(key, (this as Row)[key]);
        }
        return out;
    }

    /**
     * Whether an appended name has a value to give: an attribute the model holds, or a getter of the class.
     */
    #canAppend(key: string): boolean {
        return Object.prototype.hasOwnProperty.call(this, key) || Boolean(findDescriptor(Object.getPrototypeOf(this), key)?.get);
    }

    /**
     * The loaded relations as plain data.
     */
    relationsToArray(): Record<string, unknown> {
        const out: Record<string, unknown> = {};
        for (const [name, value] of this.#relations ?? []) {
            if (!this.#serialisable(name)) continue;
            if (value === null || value === undefined) out[name] = null;
            else if (Array.isArray(value))
                out[name] = value.map((item) => (item && typeof (item as Model).toJSON === "function" ? (item as Model).toJSON() : item));
            else out[name] = typeof (value as Model).toJSON === "function" ? (value as Model).toJSON() : value;
        }
        return out;
    }

    /**
     * Whether a key goes into toJSON() (visible / hidden).
     */
    #serialisable(key: string, appended = false): boolean {
        const visible = this.getVisible();
        if (visible.length && !visible.includes(key)) return false;
        if (this.getHidden().includes(key)) return false;
        return appended || true;
    }

    /**
     * One value as toJSON() writes it: dates as ISO 8601 (or the cast's / class's format), custom casts' serialize().
     */
    #serializeValue(key: string, value: unknown): unknown {
        const cast = this.#castFor(key);
        if (cast?.kind === "custom" && cast.cast.serialize) return cast.cast.serialize(this, key, value, this.getAttributes());
        if (value instanceof Date) {
            if (cast?.kind === "builtin" && cast.arg && isDateCast(cast)) return formatDate(value, cast.arg);
            if (cast?.kind === "builtin" && (cast.type === "date" || cast.type === "immutable_date")) return this.serializeDate(value);
            return this.serializeDate(value);
        }
        if (typeof value === "bigint") return value.toString();
        if (value && typeof value === "object" && typeof (value as { toJSON?: unknown }).toJSON === "function")
            return (value as { toJSON(): unknown }).toJSON();
        return value;
    }

    /**
     * How a date is written in toJSON(): ISO 8601, or the class's dateFormat. Override to change it.
     */
    serializeDate(date: Date): string {
        const format = (this.constructor as AnyClass).dateFormat as string | undefined;
        return format ? formatDate(date, format) : date.toISOString();
    }

    /**
     * The attributes left out of toJSON() for this model.
     */
    getHidden(): string[] {
        return this.#hidden ?? [...((this.constructor as AnyClass).hidden as string[])];
    }

    /**
     * Replace the hidden attributes for this model.
     */
    setHidden(keys: readonly string[]): this {
        this.#hidden = [...keys];
        return this;
    }

    /**
     * Hide more attributes on this model: the names are added to its hidden list, each once. The visible list stays as
     * it is, and a name on both is left out (makeVisible() shows it again).
     */
    makeHidden(...keys: (string | readonly string[])[]): this {
        const add = keys.flat() as string[];
        this.#hidden = [...new Set([...this.getHidden(), ...add])];
        return this;
    }

    /**
     * Hide attributes when the condition holds.
     */
    makeHiddenIf(condition: boolean | ((model: this) => boolean), ...keys: string[]): this {
        const holds = typeof condition === "function" ? condition(this) : condition;
        return holds ? this.makeHidden(...keys) : this;
    }

    /**
     * When non-empty, the only attributes toJSON() includes for this model.
     */
    getVisible(): string[] {
        return this.#visible ?? [...((this.constructor as AnyClass).visible as string[])];
    }

    /**
     * Replace the visible attributes for this model.
     */
    setVisible(keys: readonly string[]): this {
        this.#visible = [...keys];
        return this;
    }

    /**
     * Show hidden attributes on this model: the names are taken off its hidden list, and added to its visible list when
     * that list isn't empty.
     */
    makeVisible(...keys: (string | readonly string[])[]): this {
        const show = keys.flat() as string[];
        this.#hidden = this.getHidden().filter((k) => !show.includes(k));
        const visible = this.getVisible();
        if (visible.length) this.#visible = [...new Set([...visible, ...show])];
        return this;
    }

    /**
     * Show attributes when the condition holds.
     */
    makeVisibleIf(condition: boolean | ((model: this) => boolean), ...keys: string[]): this {
        const holds = typeof condition === "function" ? condition(this) : condition;
        return holds ? this.makeVisible(...keys) : this;
    }

    /**
     * The accessors toJSON() adds for this model.
     */
    getAppends(): string[] {
        return this.#appends ?? [...((this.constructor as AnyClass).appends as string[])];
    }

    /**
     * Add accessors to this model's toJSON(), each once. A name with no accessor and no attribute is refused: here on
     * a model that describes its columns, when the name is none of them either, and otherwise by toArray(), since an
     * attribute may still be set before then.
     */
    append(...keys: (string | readonly string[])[]): this {
        const names = keys.flat() as string[];
        const Class = this.constructor as AnyClass;
        const columns = Class.columns as Readonly<ColumnMap> | undefined;

        for (const key of names) {
            if (columns && !(key in columns) && !this.#canAppend(key)) {
                throw new Error(
                    `append() of [${Class.name}]: the model has no accessor, attribute or column [${key}]. Add a getter \`get ${key}()\` to the class, or leave the name out.`
                );
            }
        }

        this.#appends = [...new Set([...this.getAppends(), ...names])];
        return this;
    }

    /**
     * Replace this model's appended accessors.
     */
    setAppends(keys: readonly string[]): this {
        this.#appends = [...keys];
        return this;
    }

    /**
     * Whether an accessor is appended.
     */
    hasAppended(key: string): boolean {
        return this.getAppends().includes(key);
    }

    /**
     * The model as JSON text.
     */
    toString(): string {
        return JSON.stringify(this);
    }

    /**
     * What console.log / util.inspect show: the class, the attributes and the loaded relations.
     */
    [Symbol.for("nodejs.util.inspect.custom")](_depth: number, options: object, inspect: (value: unknown, options: object) => string): string {
        const relations = this.#relations?.size ? ` relations: ${inspect(Object.fromEntries(this.#relations), options)}` : "";
        return `${(this.constructor as AnyClass).name} ${inspect(this.getAttributes(), options)}${relations}`;
    }
}

/**
 * Define an accessor per relation on a class's prototype: it reads the loaded relation, or throws
 * RelationNotLoadedException.
 */
function defineRelationAccessors(Class: AnyClass): void {
    const definitions = Class.relationsOf();
    for (const name of Object.keys(definitions)) {
        const existing = findDescriptor(Class.prototype, name);
        if (existing) {
            if ((existing.get as { [RELATION_ACCESSOR]?: true } | undefined)?.[RELATION_ACCESSOR]) continue;
            throw new Error(`Relation [${name}] of model [${Class.name}] has the name of a method or accessor of the model; rename one of them.`);
        }
        const get = Object.assign(
            function (this: Model) {
                return this.getRelationValue(name);
            },
            { [RELATION_ACCESSOR]: true as const }
        );
        Object.defineProperty(Class.prototype, name, {
            configurable: true,
            enumerable: false,
            get,
            set(this: Model, value: unknown) {
                this.setRelation(name, value);
            }
        });
    }
}

/**
 * Resolve a class's casts once: its own, plus Date for the timestamp columns unless it casts them itself.
 */
function resolveCasts(Class: AnyClass): void {
    const casts = new Map<string, Cast>();
    const defaults: string[] = [];
    if (Class.timestamps) {
        if (Class.CREATED_AT) defaults.push(Class.CREATED_AT);
        if (Class.UPDATED_AT) defaults.push(Class.UPDATED_AT);
    }
    if (Class.softDeletes) defaults.push(Class.DELETED_AT);
    for (const column of defaults) casts.set(column, { kind: "builtin", type: "datetime", arg: undefined });
    for (const [column, definition] of Object.entries((Class.casts ?? {}) as Record<string, CastDefinition>))
        casts.set(column, resolveCast(definition, Class.name, column));
    castsOf.set(Class, casts);
}

/**
 * Refuse a name in `touches` that isn't one of the class's relations, when the class boots: found at the first save,
 * it would fail once the row was written.
 */
function checkTouches(Class: AnyClass): void {
    for (const name of Class.touches as readonly string[]) {
        Class.relation(name);
    }
}

/** The classes whose instances were checked for fields that hide folio's accessors. */
const fieldsChecked = new WeakSet<object>();

/**
 * Refuse a class field that hides one of folio's accessors (a relation, or a cast of several columns): a field written
 * without `declare` becomes an own property of every instance, so reading it gives undefined, and save() writes it.
 * Checked once per class.
 */
function checkShadowingFields(model: Model): void {
    const Class = model.constructor;

    if (fieldsChecked.has(Class)) {
        return;
    }

    for (const name of Object.getOwnPropertyNames(model)) {
        const descriptor = findDescriptor(Object.getPrototypeOf(model), name);
        const get = descriptor?.get as { [CAST_ACCESSOR]?: true; [RELATION_ACCESSOR]?: true } | undefined;

        if (get?.[CAST_ACCESSOR] || get?.[RELATION_ACCESSOR]) {
            throw new Error(
                `[${Class.name}] has a class field [${name}] that hides its ${get[CAST_ACCESSOR] ? "cast" : "relation"}: write it with declare, ` +
                    `\`declare ${name}: …\`, so it only names the type.`
            );
        }
    }

    fieldsChecked.add(Class);
}

/** Marks the accessors defineCastAccessors made, so a subclass's boot leaves them. */
const CAST_ACCESSOR = Symbol("castAccessor");

/**
 * A prototype accessor for each multi-column cast: reading it builds the value from its
 * columns, assigning it sets them. The value isn't an attribute itself; its columns are. Declare its type on the class
 * with `declare address: Address | null`.
 */
function defineCastAccessors(Class: AnyClass): void {
    for (const [key, cast] of castsOf.get(Class) ?? []) {
        if (cast.kind !== "custom" || !cast.cast.multiple) continue;
        const existing = findDescriptor(Class.prototype, key);
        if (existing?.get && (existing.get as { [CAST_ACCESSOR]?: true })[CAST_ACCESSOR]) continue;
        if (existing) throw new Error(`The cast [${key}] of model [${Class.name}] has the name of a method, accessor or relation of the model.`);
        const custom = cast.cast;
        Object.defineProperty(Class.prototype, key, {
            configurable: true,
            enumerable: false,
            get: Object.assign(
                function (this: Model) {
                    return custom.get(this, key, undefined, this.getAttributes());
                },
                { [CAST_ACCESSOR]: true as const }
            ),
            set(this: Model, value: unknown) {
                this.setAttribute(key, value);
            }
        });
    }
}

/**
 * The class of a model instance (its constructor), for types: its table is the instance's, so a query the instance
 * starts (newQuery) knows the table's columns. A builder of the class's own isn't known from an instance.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- any model class
export type ClassOf<I> = { readonly table: string } & (abstract new (...args: any) => I);

/** The factory class of a model class. */
type FactoryOf<C> = C extends { readonly useFactory: new () => infer F } ? F : never;

/**
 * The builder class of a model's queries: its own (`static builder`) or the default one, with the scopes its scopes()
 * returns added as methods. A scope that returns nothing returns the query.
 */
function builderClassOf(Class: AnyClass): new (model: unknown) => AnyBuilder {
    const Base = (Class.builder ?? Builder) as new (model: unknown) => AnyBuilder;
    let Scoped = scopedBuilders.get(Class);
    if (Scoped === undefined) {
        const scopes = Class.scopes() as Record<string, (query: AnyBuilder, ...args: unknown[]) => unknown>;
        Scoped = Object.keys(scopes).length ? withScopes(Base, scopes, Class.name) : null;
        scopedBuilders.set(Class, Scoped);
    }
    return Scoped ?? Base;
}

/**
 * A subclass of a builder with each scope as a method; a scope named like one of the builder's methods throws. Each
 * scope's conditions stay together (groupScope): an OR inside a scope can't reach into the conditions before it, and
 * a scope that starts with orWhere joins them with OR.
 */
function withScopes(
    Base: new (model: unknown) => AnyBuilder,
    scopes: Record<string, (query: AnyBuilder, ...args: unknown[]) => unknown>,
    model: string
): new (model: unknown) => AnyBuilder {
    const Scoped = class extends Base {};

    for (const [name, scope] of Object.entries(scopes)) {
        if (name in Base.prototype) {
            throw new Error(`The scope [${name}] of [${model}] has the name of a query method; rename it.`);
        }

        Object.defineProperty(Scoped.prototype, name, {
            value: function (this: AnyBuilder, ...args: unknown[]) {
                let result: unknown;

                this.groupScope((q) => {
                    result = scope(q, ...args);
                });

                return result === undefined ? this : result;
            },
            writable: true,
            configurable: true
        });
    }

    return Scoped;
}

/**
 * A value normalised by its cast as it's set (not read from the database): strings to Dates, decimals to exact text,
 * booleans, numbers, enum checks, passwords hashed.
 */
function normalize(cast: Cast, value: unknown, model: object, key: string, attributes: Row): unknown {
    if (value === null || value === undefined) return value ?? null;
    if (cast.kind === "custom") return value;
    if (cast.kind === "enum") return checkEnum(cast, value, key);
    if (cast.kind === "enumArray") return castFromDatabase(cast, JSON.stringify(value), model, key, attributes);
    switch (cast.type) {
        case "boolean":
        case "bool":
            return toBoolean(value);
        case "integer":
        case "int":
            return toInteger(value);
        case "float":
        case "double":
        case "real":
            return Number(value);
        case "string":
            return String(value);
        case "decimal":
            return toDecimal(value, Number(cast.arg));
        case "date":
        case "immutable_date":
            return toDate(value, true);
        case "datetime":
        case "immutable_datetime":
            return toDate(value, false);
        case "timestamp":
            return typeof value === "number" ? value : Math.floor(toDate(value, false).getTime() / 1000);
        case "hashed":
            return castToDatabase(cast, value, model, key, attributes);
        case "json":
        case "array":
        case "object":
        case "collection":
            return typeof value === "string" && cast.type !== "json" ? JSON.parse(value) : value;
    }
    return value;
}

// An object attribute's original value kept as its JSON text: much cheaper than a deep copy, compared with the current
// value as text, and rebuilt into an object only when someone reads it (getOriginal, discardChanges).
class JsonOriginal {
    readonly text: string;

    /**
     * The original of an object attribute, as JSON text.
     */
    constructor(text: string) {
        this.text = text;
    }

    /**
     * The original value, as a new object.
     */
    value(): unknown {
        return JSON.parse(this.text);
    }
}

/**
 * The original kept for a value, so changing an object attribute in place still reads as a change: primitives as they
 * are, a Date copied (with the database's text of a time finer than a millisecond), anything else as its JSON text (a
 * deep copy when it can't be JSON).
 */
function snapshot(value: unknown): unknown {
    if (value === null || typeof value !== "object") {
        return value;
    }

    if (value instanceof Date) {
        return copyDate(value);
    }

    try {
        return new JsonOriginal(JSON.stringify(value));
    } catch {
        return structuredClone(value);
    }
}

/**
 * A kept original as a real value again (a JsonOriginal rebuilt into a new object, a Date copied, its database text
 * kept).
 */
function restoreOriginal(original: unknown): unknown {
    if (original instanceof JsonOriginal) {
        return original.value();
    }

    if (original instanceof Date) {
        return copyDate(original);
    }

    return original;
}

/**
 * A Date as a new Date with the same time (the database's own text kept for one read finer than a millisecond, and
 * SQL Server's time past the millisecond, which its driver puts on the Date), so changing what's given back changes
 * nothing kept; any other value as it is.
 */
function copyDate(value: unknown): unknown {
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
 * A copy of an attribute's value that shares no object with it: a Date copied, a plain object or array (a JSON
 * attribute) copied deeply. Other objects, like a cast's value object, are given as they are.
 */
function copyValue(value: unknown): unknown {
    if (value instanceof Date) {
        return copyDate(value);
    }

    if (Array.isArray(value) || (value !== null && typeof value === "object" && [Object.prototype, null].includes(Object.getPrototypeOf(value)))) {
        return structuredClone(value);
    }

    return value;
}

/**
 * Whether a current value equals the kept original, the way its cast compares values.
 */
function sameAsOriginal(cast: Cast | undefined, current: unknown, original: unknown): boolean {
    if (!(original instanceof JsonOriginal)) return equivalent(cast, current, original);
    if (current !== null && typeof current === "object" && !(current instanceof Date)) {
        try {
            if (JSON.stringify(current) === original.text) return true;
        } catch {
            // not JSON: compared below
        }
    }
    return equivalent(cast, current, original.value());
}

/** How a column's database value becomes its value in the model (null for a column without a cast). */
type Converter = ((value: unknown, model: Model, key: string, row: Row) => unknown) | null;

/** What hydrating rows of one query does with each column, decided once for the query. */
type HydrationPlan = {
    columns: string[];
    converters: Converter[];
    /** Columns whose JSON text from the driver can serve as the original as it is. */
    jsonText: boolean[];
    /** The class's casts with the query's withCasts() merged in, when it has any. */
    casts: Map<string, Cast> | null;
};

/**
 * The plan for hydrating rows with these columns: each column checked once against the class's methods and accessors
 * (not for plain rows), its converter chosen once.
 */
function hydrationPlan(
    Class: AnyClass,
    columns: string[],
    extraCasts: Record<string, CastDefinition> | undefined,
    checkColumns = true
): HydrationPlan {
    let checked = checkedColumns.get(Class);
    if (!checked) checkedColumns.set(Class, (checked = new Set()));
    let casts: Map<string, Cast> | null = null;
    if (extraCasts && Object.keys(extraCasts).length) {
        casts = new Map(castsOf.get(Class));
        for (const [column, definition] of Object.entries(extraCasts)) casts.set(column, resolveCast(definition, Class.name, column));
    }
    const all = casts ?? castsOf.get(Class);
    const converters: Converter[] = [];
    const jsonText: boolean[] = [];
    for (const key of columns) {
        // a plain row has no methods for a column to clash with
        if (checkColumns && !checked.has(key)) {
            if (key in Class.prototype) throw new ColumnCollisionException(Class.name, key);
            checked.add(key);
        }
        const cast = all?.get(key);
        converters.push(converterFor(cast));
        jsonText.push(cast?.kind === "builtin" && JSON_CASTS.has(cast.type));
    }
    return { columns, converters, jsonText, casts };
}

/** Casts whose database value is JSON text (on drivers that don't parse it). */
const JSON_CASTS = new Set(["json", "array", "object", "collection"]);

/**
 * A column's converter: a quick one for the common casts, giving exactly what castFromDatabase gives, and
 * castFromDatabase itself for the rest.
 */
function converterFor(cast: Cast | undefined): Converter {
    if (!cast) return null;
    // an enum checked only when set or saved: its values are read as they are
    if (cast.kind === "enum" && cast.onRead === false) return null;
    if (cast.kind === "builtin") {
        switch (cast.type) {
            case "boolean":
            case "bool":
                return (value) => (value === null || value === undefined ? null : toBoolean(value));
            case "json":
            case "array":
            case "object":
            case "collection":
                return (value) => (value === null || value === undefined ? null : typeof value === "string" ? JSON.parse(value) : value);
            case "datetime":
            case "immutable_datetime":
                return dateTimeFromDatabase;
            case "decimal":
                return decimalFromDatabase(Number(cast.arg));
            case "hashed":
                return (value) => value ?? null;
        }
    }
    return (value, model, key, row) => castFromDatabase(cast, value, model, key, row);
}

/**
 * A datetime column's value: a driver's Date as it is, an ISO 8601 text with its zone read directly, anything else
 * through toDate.
 */
function dateTimeFromDatabase(value: unknown): unknown {
    if (value === null || value === undefined || isZeroDate(value)) {
        return null;
    }

    if (value instanceof Date && !Number.isNaN(value.getTime())) {
        return value;
    }

    // text finer than a millisecond (SQLite keeps what it's given) stays with its Date
    if (typeof value === "string" && finerThanMilliseconds(value)) {
        return new PreciseDate(toDate(value, false).getTime(), value);
    }

    if (typeof value === "string" && value.length >= 20 && value.charCodeAt(10) === 84 && value.endsWith("Z")) {
        const date = new Date(value);
        if (!Number.isNaN(date.getTime())) return date;
    }
    return toDate(value, false);
}

/**
 * A decimal column's converter: text that already has exactly `scale` decimals (no leading zeros, no negative zero) is
 * kept as it is, anything else goes through toDecimal.
 */
function decimalFromDatabase(scale: number): Converter {
    const exact = scale > 0 ? new RegExp(`^-?(?:0|[1-9]\\d*)\\.\\d{${scale}}$`) : /^-?(?:0|[1-9]\d*)$/;
    return (value) => {
        if (value === null || value === undefined) return null;
        if (typeof value === "string" && exact.test(value) && !/^-0(?:\.0*)?$/.test(value)) return value;
        return toDecimal(value, scale);
    };
}

/**
 * A property's descriptor anywhere on a prototype chain (not Object.prototype's own members).
 */
function findDescriptor(prototype: object | null, name: string): PropertyDescriptor | undefined {
    let current = prototype;
    while (current && current !== Object.prototype) {
        const descriptor = Object.getOwnPropertyDescriptor(current, name);
        if (descriptor) return descriptor;
        current = Object.getPrototypeOf(current);
    }
    return undefined;
}

/**
 * `a + b·sign`, exactly: numbers as numbers, decimal text as decimal text with the larger scale.
 */
function addNumbers(a: unknown, b: number | string, sign: 1 | -1): number | string {
    if (typeof a === "number" && typeof b === "number") return a + sign * b;
    const scale = Math.max(decimals(String(a)), decimals(String(b)));
    const toUnits = (v: string) => BigInt(toDecimal(v, scale).replace(".", ""));
    const total = toUnits(String(a)) + BigInt(sign) * toUnits(String(b));
    const negative = total < 0n;
    const digits = (negative ? -total : total).toString().padStart(scale + 1, "0");
    const result = scale ? `${digits.slice(0, -scale)}.${digits.slice(-scale)}` : digits;
    const text = `${negative ? "-" : ""}${result}`;

    // a whole number stays a number while a number holds it exactly
    if ((typeof a === "number" || (typeof a === "string" && !a.includes(".") && typeof b === "number")) && Number.isSafeInteger(Number(text))) {
        return Number(text);
    }

    return text;
}

/**
 * How many decimals a number's text has.
 */
function decimals(text: string): number {
    const at = text.indexOf(".");
    return at === -1 ? 0 : text.length - at - 1;
}

/**
 * `UserProfile` → `user_profile`.
 */
export function snakeCase(name: string): string {
    return name
        .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
        .replace(/([A-Z])([A-Z][a-z])/g, "$1_$2")
        .toLowerCase();
}

/**
 * One item or a list as a list.
 */
function list<T>(value: T | readonly T[]): T[] {
    return Array.isArray(value) ? [...value] : [value as T];
}

void sql;
