import { sql, type SqlBool } from "kysely";
import type { Builder, Operator, AnyBuilder } from "#src/orm/builder";
import { Collection } from "#src/orm/collection";
import { copyValues } from "#src/orm/copy";
import type { Model } from "#src/orm/model";
import { enforceMorphMap, getMorphedModel, mappedAlias, morphMap, ownMorphName, rememberModel, requireMorphMap } from "#src/orm/relations/morph";
import type { AnyModelClass, QueryOf } from "#src/orm/relations/types";

/*
 * The base of every relation definition. A definition is made once per model class, in its
 * relations(); it knows the classes and keys, and makes the queries: one parent's relation query, the eager load for
 * many parents, and the correlated subquery whereHas / withCount use.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- model classes and instances at run time
export type ModelStatic = any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- see above
export type AnyModel = any;
export type Constraint = ((query: never) => unknown) | null;

let aliasCounter = 0;

export abstract class Relation<R extends AnyModelClass = AnyModelClass> {
    abstract readonly type: string;
    /** The relation's name on its model (set when the class reads its relations()). */
    name = "";
    readonly parent: ModelStatic;
    readonly related: () => R;
    protected constraints: ((query: AnyBuilder) => unknown)[] = [];
    protected defaultValue: Record<string, unknown> | ((related: AnyModel, parent: AnyModel) => unknown) | true | null = null;
    protected inverseName: string | null | undefined = undefined;

    /**
     * A relation of `parent` (the class whose relations() declares it) to the class `related` returns.
     */
    constructor(parent: ModelStatic, related: () => R) {
        this.parent = parent;
        this.related = related;
    }

    /**
     * Add entries to the morph map: `Relation.morphMap({ post: Post, video: Video })`.
     */
    static morphMap(map?: Record<string, ModelStatic>, merge = true): Record<string, ModelStatic> {
        return morphMap(map, merge);
    }

    /**
     * Set the morph map and require it for every polymorphic relation.
     */
    static enforceMorphMap(map: Record<string, ModelStatic>, merge = true): void {
        enforceMorphMap(map, merge);
    }

    /**
     * Require a morph map entry for every model stored in a polymorphic relation (storing one without an entry throws
     * ClassMorphViolationException). Reads aren't checked: a type column holding a class name still loads.
     */
    static requireMorphMap(value = true): void {
        requireMorphMap(value);
    }

    /**
     * The class an alias stands for.
     */
    static getMorphedModel(alias: string): ModelStatic | null {
        return getMorphedModel(alias);
    }

    /**
     * The alias the morph map gives a class; for a class it doesn't list, its `morphClass` or its class name, whether
     * or not the map is required.
     */
    static getMorphAlias(model: ModelStatic): string {
        return mappedAlias(model) ?? ownMorphName(model);
    }

    /**
     * The related class, booted.
     */
    relatedClass(): ModelStatic {
        const Related = this.related() as ModelStatic;
        if (!Related)
            throw new Error(`Relation [${this.name}] of [${this.parent.name}] points at a class that isn't defined yet (check the import).`);
        Related.bootIfNotBooted();
        rememberModel(Related);
        return Related;
    }

    /**
     * The related class's query with the definition's own constraints (where / orderBy … on the relation), its
     * conditions kept in one group so an orWhere in the definition can't reach past the key added after it.
     */
    newRelatedQuery(): AnyBuilder {
        const query = this.relatedClass().query() as AnyBuilder;

        if (this.constraints.length) {
            query.groupConditions((q) => {
                for (const constrain of this.constraints) {
                    constrain(q);
                }
            });
        }

        return query;
    }

    /**
     * A parent's relation query: the related model's builder, constrained to the parent, with the write methods.
     */
    abstract query(parent: AnyModel): Builder;

    /**
     * Load the relation onto many parents (one query) and return every related model loaded, for nested loads. With
     * `plain`, the parents and the related rows are plain objects (a query's plain()).
     */
    abstract eagerLoad(parents: AnyModel[], constraint: Constraint, columns: string[] | null, plain?: boolean): Promise<AnyModel[]>;

    /**
     * The related query correlated with a parent query (whereHas, withCount): related rows of each parent row.
     */
    abstract existenceQuery(parentQuery: AnyBuilder): Builder;

    /**
     * Move the related rows' updated_at on when the parent saves or deletes (`touches`): one update through the
     * parent's relation query, so its own conditions hold (a hasMany's key, a definition's wheres), with the related
     * class's global scopes left out, so a soft-deleted row moves on too. Nothing is sent when the related class keeps
     * no updated_at or is inside withoutTouching(). belongsTo, morphTo and belongsToMany write their own.
     */
    async touch(parent: AnyModel): Promise<void> {
        const Related = this.relatedClass();

        if (!Related.usesTimestamps() || !Related.UPDATED_AT || Related.isIgnoringTouch()) {
            return;
        }

        await (this.query(parent) as AnyBuilder).withoutGlobalScopes().update({ [Related.UPDATED_AT]: Related.freshTimestamp() } as never);
    }

    /**
     * A table alias for a subquery on the same table as its parent query (self relations): the relation's name, as you
     * would write it (`from "employees" as "manager"`), with a number added if the parent query already uses that name.
     */
    protected aliasFor(parentQuery: AnyBuilder, table: string): string | null {
        if (parentQuery.tableName() !== table) {
            return null;
        }

        const name = this.name || "related";

        return parentQuery.tableName() === name ? `${name}_${++aliasCounter}` : name;
    }

    /**
     * Apply an eager-load constraint and a column list to a related query. With a partition column (the one that names
     * each row's parent), a limit or offset the query has applies to each parent's rows, not to all of them.
     */
    protected constrain(query: AnyBuilder, constraint: Constraint, columns: string[] | null, partition: string | null = null): void {
        if (columns?.length) {
            query.select(...(columns.map((c) => query.qualifyColumn(c)) as never[]));
        }

        if (constraint) {
            query.groupConditions(constraint as (q: AnyBuilder) => unknown);
        }

        if (partition) {
            query.limitPerGroup(partition);
        }
    }

    /**
     * Set the inverse relation (chaperone) on loaded children: each child's parent relation points back.
     */
    protected setInverse(children: AnyModel[], parent: AnyModel): void {
        if (this.inverseName === undefined) return;
        const name = this.inverseName ?? guessInverse(this.parent.name);
        for (const child of children) child.setRelation(name, parent);
    }

    /**
     * A related query for an eager load: plain() too when the parents are plain rows (hidden columns kept until the
     * outermost query is done, since they may be keys).
     */
    protected eagerQuery(query: AnyBuilder, plain: boolean): AnyBuilder {
        return plain ? (query.plain({ hidden: true }) as AnyBuilder) : query;
    }

    /**
     * A to-many relation's loaded value: a Collection of models, or an array of plain rows.
     */
    protected listOf(items: AnyModel[], plain: boolean): AnyModel[] {
        return plain ? items : Collection.make(items);
    }

    /**
     * withDefault()'s value for a parent, as a plain object for a plain row.
     */
    protected defaultForRow(parent: AnyModel, plain: boolean): AnyModel | null {
        const model = this.defaultFor(parent);
        return plain && model ? { ...model.getAttributes() } : model;
    }

    /**
     * The model a to-one relation gives when nothing is related and it has withDefault(): a new related model, with
     * the attributes given, or as a callback leaves it (the model the callback returns, when it returns one).
     */
    protected defaultFor(parent: AnyModel): AnyModel | null {
        if (this.defaultValue === null) {
            return null;
        }

        const model = this.newRelatedInstanceFor(parent);

        if (typeof this.defaultValue === "function") {
            const result = this.defaultValue(model, parent);

            return isModel(result) ? result : model;
        }

        if (this.defaultValue !== true) {
            model.forceFill(copyValues(this.defaultValue));
        }

        return model;
    }

    /**
     * The new model a default starts from: a related model with nothing set (a hasOne sets the parent's key on it).
     */
    protected newRelatedInstanceFor(_parent: AnyModel): AnyModel {
        const Related = this.relatedClass();

        return new Related();
    }

    // ---------------------------------------------------------------- definition-level constraints

    /**
     * Constrain every load of the relation: `this.hasMany(() => Post, "user_id").where("published", true)`.
     */
    where(column: string, value: unknown): this;
    where(column: string, operator: Operator, value: unknown): this;
    where(...args: unknown[]): this {
        this.constraints.push((q) => (q.where as (...a: unknown[]) => unknown)(...args));
        return this;
    }

    /**
     * Or-constrain every load of the relation.
     */
    orWhere(column: string, operator: unknown, value?: unknown): this {
        this.constraints.push((q) =>
            value === undefined ? q.orWhere(column as never, operator as never) : q.orWhere(column as never, operator as never, value as never)
        );
        return this;
    }

    /**
     * Only related rows where a column is null.
     */
    whereNull(column: string): this {
        this.constraints.push((q) => q.whereNull(column as never));
        return this;
    }

    /**
     * Only related rows where a column is not null.
     */
    whereNotNull(column: string): this {
        this.constraints.push((q) => q.whereNotNull(column as never));
        return this;
    }

    /**
     * Only related rows where a column is one of the values.
     */
    whereIn(column: string, values: readonly unknown[]): this {
        this.constraints.push((q) => q.whereIn(column as never, values as never));
        return this;
    }

    /**
     * Order every load of the relation.
     */
    orderBy(column: string, direction: "asc" | "desc" = "asc"): this {
        this.constraints.push((q) => q.orderBy(column as never, direction));
        return this;
    }

    /**
     * Order every load newest first.
     */
    latest(column?: string): this {
        this.constraints.push((q) => q.latest(column as never));
        return this;
    }

    /**
     * Order every load oldest first.
     */
    oldest(column?: string): this {
        this.constraints.push((q) => q.oldest(column as never));
        return this;
    }

    /**
     * Include soft-deleted related rows in every load.
     */
    withTrashed(): this {
        this.constraints.push((q) => q.withoutGlobalScope("SoftDeletingScope"));
        return this;
    }

    /**
     * Leave out a global scope of the related model in every load.
     */
    withoutGlobalScope(scope: string): this {
        this.constraints.push((q) => q.withoutGlobalScope(scope));
        return this;
    }

    /**
     * Any constraint on the related model's own builder (its scopes included): `.tap((q) => q.published())`.
     */
    tap(fn: (query: QueryOf<R>) => unknown): this {
        this.constraints.push(fn as (q: AnyBuilder) => unknown);
        return this;
    }

    /**
     * The constraints the definition adds to every load.
     */
    getConstraints(): ((query: AnyBuilder) => unknown)[] {
        return [...this.constraints];
    }
}

/**
 * The relation name pointing back at a parent class: `User` → `user`.
 */
export function guessInverse(className: string): string {
    return className.charAt(0).toLowerCase() + className.slice(1);
}

/** The most keys one eager query binds: under Postgres's 65,535 and SQLite's 32,766 bound parameters, with room left. */
export const MAX_BOUND_KEYS = 10_000;

/**
 * Whether a key of a class is its integer primary key: lists of it are written into the
 * SQL instead of bound.
 */
export function isIntegerKey(Class: ModelStatic, key: string): boolean {
    return Class.primaryKey === key.split(".").pop() && Boolean(Class.hasIntegerKey());
}

/**
 * The batches of keys an eager query runs in: integer keys all at once (they're written into the SQL), other keys
 * MAX_BOUND_KEYS at a time (binding them all in one query fails past the database's limit).
 */
export function keyBatches(keys: unknown[], integers: boolean): unknown[][] {
    if (!keys.length) return [];
    if (integers || keys.length <= MAX_BOUND_KEYS) return [keys];
    const batches: unknown[][] = [];
    for (let i = 0; i < keys.length; i += MAX_BOUND_KEYS) batches.push(keys.slice(i, i + MAX_BOUND_KEYS));
    return batches;
}

/**
 * Constrain a query to the keys: whereIntegerInRaw for integer keys, whereIn otherwise.
 */
export function whereKeysIn(query: AnyBuilder, column: string, keys: unknown[], integers: boolean): AnyBuilder {
    if (integers) return query.whereIntegerInRaw(column as never, keys);
    // SQL Server takes at most 2,100 parameters: the keys go in as one JSON array
    if (keys.length > 1000 && query.getConnection().grammar.dialect === "mssql") {
        return query.whereExpression((eb) => sql<SqlBool>`${eb.ref(column)} in (select [value] from openjson(${JSON.stringify(keys)}))`);
    }
    return query.whereIn(column as never, keys as never);
}

/**
 * One attribute of a model, or one property of a plain row.
 */
export function attributeOf(row: AnyModel, key: string): unknown {
    return typeof row.getAttribute === "function" ? row.getAttribute(key) : row[key];
}

/**
 * Put a loaded relation on a model, or as a property of a plain row.
 */
export function putRelation(row: AnyModel, name: string, value: unknown): void {
    if (typeof row.setRelation === "function") row.setRelation(name, value);
    else row[name] = value;
}

/**
 * Refuse rows read without an attribute a relation matches them by: a select of other columns leaves it out
 * (`select("name").with("posts")` reads no users.id, `with("posts:id,title")` no posts.user_id), and the relation would
 * come out empty though the database holds its rows. A null value was read, and matches nothing as it should.
 */
export function requireRead(rows: readonly AnyModel[], attribute: string, relation: string): void {
    // an attribute that was read is the row's own property, on a model as on a plain row; asking a model whether it has
    // the attribute isn't enough, since a cast column counts as one even when the select left it out
    const missing = rows.find((row) => !Object.prototype.hasOwnProperty.call(row, attribute));

    if (!missing) {
        return;
    }

    const table = typeof missing.getTable === "function" ? `${missing.getTable()}.` : "";

    throw new Error(`Loading [${relation}] matches the rows by ${table}${attribute}, which the select left out: add ${attribute} to it.`);
}

/**
 * The distinct, non-null values of one attribute of the models (or plain rows).
 */
export function keysOf(models: AnyModel[], attribute: string): unknown[] {
    const seen = new Map<string, unknown>();
    for (const model of models) {
        const value = attributeOf(model, attribute);
        if (value !== null && value !== undefined && !seen.has(String(value))) seen.set(String(value), value);
    }
    return [...seen.values()];
}

/**
 * Models (or plain rows) grouped by one attribute's value (as text, so 1 and "1" meet).
 */
export function dictionary(models: AnyModel[], attribute: string): Map<string, AnyModel[]> {
    const groups = new Map<string, AnyModel[]>();
    for (const model of models) {
        const key = String(attributeOf(model, attribute));
        const group = groups.get(key);
        if (group) group.push(model);
        else groups.set(key, [model]);
    }
    return groups;
}

/**
 * Add methods to one builder instance (a relation query's write methods), hidden from enumeration.
 */
export function attachMethods(builder: AnyBuilder, methods: Record<string, (...args: never[]) => unknown>): AnyBuilder {
    for (const [name, fn] of Object.entries(methods))
        Object.defineProperty(builder, name, { value: fn, configurable: true, writable: true, enumerable: false });
    return builder;
}

/**
 * Whether a value is a model instance.
 */
export function isModel(value: unknown): value is Model {
    return Boolean(
        value && typeof value === "object" && typeof (value as AnyModel).getKey === "function" && typeof (value as AnyModel).getTable === "function"
    );
}
