import { sql, type Expression, type ExpressionBuilder, type SqlBool } from "kysely";
import { transaction } from "#src/database/connection";
import type { Grammar } from "#src/database/grammar";
import { hasListeners } from "#src/orm/concerns/events";
import { compileJoinable, isUniqueViolation, rowsPerInsert, type AnyBuilder } from "#src/orm/builder";
import { Collection } from "#src/orm/collection";
import { copyValues } from "#src/orm/copy";
import type { Pivot } from "#src/orm/relations/pivot";
import { morphAliasFor } from "#src/orm/relations/morph";
import { joiningTable, plural, snakeCase } from "#src/orm/relations/naming";
import {
    attachMethods,
    attributeOf,
    dictionary,
    isIntegerKey,
    isModel,
    keyBatches,
    keysOf,
    requireRead,
    putRelation,
    Relation,
    whereKeysIn,
    type AnyModel,
    type Constraint,
    type ModelStatic
} from "#src/orm/relations/relation";
import type { AnyModelClass } from "#src/orm/relations/types";

/*
 * belongsToMany and its polymorphic forms: rows linked through a pivot table,
 * `user.roles` through `role_user (user_id, role_id)`. Each loaded model carries its pivot row as `pivot` (or the name
 * given to as()), a Pivot model.
 */

/** The Pivot classes (registered by pivot.ts, which extends Model and so loads after it). */
export const pivotRuntime: { Pivot?: ModelStatic; MorphPivot?: ModelStatic } = {};

type Record_ = Record<string, unknown>;

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a condition on any pivot table
type PivotEb = ExpressionBuilder<any, any>;

/**
 * One wherePivot condition, on the pivot table under the name given, its values prepared by the grammar of the query
 * it goes into: the relation's reads and its pivot writes share it.
 */
type PivotWhere = (eb: PivotEb, pivot: string, grammar: Grammar) => Expression<SqlBool>;

/** A wherePivot condition a relation query adds, with the boolean that joins it to the ones before it. */
type PivotTerm = { boolean: "and" | "or"; where: PivotWhere };

type SyncResult = { attached: (string | number)[]; detached: (string | number)[]; updated: (string | number)[] };

export class BelongsToMany<R extends AnyModelClass = AnyModelClass> extends Relation<R> {
    readonly type: "belongsToMany" | "morphToMany" | "morphedByMany" = "belongsToMany";
    readonly #table: string | null;
    readonly #foreignPivotKey: string | null;
    readonly #relatedPivotKey: string | null;
    readonly #parentKey: string | null;
    readonly #relatedKey: string | null;
    #pivotColumns: string[] = [];
    #as = "pivot";
    #timestamps: { created: string | null; updated: string | null } | null = null;
    #using: ModelStatic | null = null;
    #pivotWheres: PivotWhere[] = [];
    #pivotValues: Record_ = {};
    /** For morphToMany / morphedByMany: the pivot's type column and the alias it must hold. */
    protected morphPivot: { type: string; value: () => string } | null = null;

    /**
     * Linked through `table`: `table.foreignPivotKey` → `parent.parentKey`, `table.relatedPivotKey` → `related.relatedKey`.
     */
    constructor(
        parent: ModelStatic,
        related: () => R,
        table: string | null,
        foreignPivotKey: string | null,
        relatedPivotKey: string | null,
        parentKey: string | null,
        relatedKey: string | null
    ) {
        super(parent, related);
        this.#table = table;
        this.#foreignPivotKey = foreignPivotKey;
        this.#relatedPivotKey = relatedPivotKey;
        this.#parentKey = parentKey;
        this.#relatedKey = relatedKey;
    }

    /**
     * The pivot table (default: both models' snake names in alphabetical order, `role_user`).
     */
    get table(): string {
        return this.#table ?? joiningTable(this.parent.name, this.relatedClass().name);
    }

    /**
     * The pivot column pointing at this model (default `<parent>_id`).
     */
    get foreignPivotKey(): string {
        return this.#foreignPivotKey ?? `${snakeCase(this.parent.name)}_${this.parent.primaryKey}`;
    }

    /**
     * The pivot column pointing at the related model (default `<related>_id`).
     */
    get relatedPivotKey(): string {
        const Related = this.relatedClass();
        return this.#relatedPivotKey ?? `${snakeCase(Related.name)}_${Related.primaryKey}`;
    }

    /**
     * This model's column the pivot points at.
     */
    get parentKey(): string {
        return this.#parentKey ?? this.parent.primaryKey;
    }

    /**
     * The related model's column the pivot points at.
     */
    get relatedKey(): string {
        return this.#relatedKey ?? this.relatedClass().primaryKey;
    }

    /**
     * The name loaded models carry their pivot under.
     */
    get accessorName(): string {
        return this.#as;
    }

    /**
     * The class each link's pivot is made from: the using() class, or the plain pivot (a morph pivot for a
     * polymorphic link).
     */
    get pivotClass(): ModelStatic {
        const Base = this.#using ?? (this.morphPivot ? pivotRuntime.MorphPivot : pivotRuntime.Pivot);

        if (!Base) {
            throw new Error("Pivot models aren't loaded: import from the package's entry point.");
        }

        return Base;
    }

    // ---------------------------------------------------------------- definition options

    /**
     * Select more pivot columns onto each model's pivot.
     */
    withPivot(...columns: (string | readonly string[])[]): this {
        this.#pivotColumns.push(...columns.flat());
        return this;
    }

    /**
     * Maintain the pivot's created_at / updated_at (or other columns).
     */
    withTimestamps(createdAt = "created_at", updatedAt = "updated_at"): this {
        this.#timestamps = { created: createdAt, updated: updatedAt };
        return this;
    }

    /**
     * Name the pivot (`as("subscription")` → `podcast.subscription`).
     */
    as(accessor: string): this {
        this.#as = accessor;
        return this;
    }

    /**
     * Use a custom pivot model (`class RoleUser extends Pivot.table("role_user")`): attach and updateExistingPivot then
     * save through it, so its events fire, and so does detach when the model listens for its deletes or touches its
     * owners.
     */
    using(pivot: ModelStatic): this {
        this.#using = pivot;
        return this;
    }

    /**
     * Only links whose pivot column compares to a value (applies to loads and to the pivot writes).
     */
    wherePivot(column: string, operator: unknown, value?: unknown): this {
        this.#pivotWheres.push(pivotComparison(column, operator, value));

        return this;
    }

    /**
     * Only links whose pivot column is one of the values.
     */
    wherePivotIn(column: string, values: readonly unknown[]): this {
        this.#pivotWheres.push(pivotIn(column, values, false));

        return this;
    }

    /**
     * Only links whose pivot column is none of the values.
     */
    wherePivotNotIn(column: string, values: readonly unknown[]): this {
        this.#pivotWheres.push(pivotIn(column, values, true));

        return this;
    }

    /**
     * Only links whose pivot column is null.
     */
    wherePivotNull(column: string): this {
        this.#pivotWheres.push(pivotNull(column, false));

        return this;
    }

    /**
     * Only links whose pivot column is not null.
     */
    wherePivotNotNull(column: string): this {
        this.#pivotWheres.push(pivotNull(column, true));

        return this;
    }

    /**
     * Only links whose pivot column lies between two values.
     */
    wherePivotBetween(column: string, range: readonly [unknown, unknown]): this {
        this.#pivotWheres.push(pivotBetween(column, range));

        return this;
    }

    /**
     * Only links with this pivot value: attach() writes it, and every pivot model the relation makes carries it.
     */
    withPivotValue(column: string, value: unknown): this {
        this.#pivotValues[column] = value;
        return this.wherePivot(column, "=", value);
    }

    /**
     * Order every load by a pivot column.
     */
    orderByPivot(column: string, direction: "asc" | "desc" = "asc"): this {
        this.constraints.push((q) => q.orderBy(`${this.table}.${column}` as never, direction));
        return this;
    }

    // ---------------------------------------------------------------- reading

    /**
     * Every pivot column the relation selects.
     */
    #pivotSelection(): string[] {
        const columns = [this.foreignPivotKey, this.relatedPivotKey, ...this.#pivotColumns];
        if (this.#timestamps?.created) columns.push(this.#timestamps.created);
        if (this.#timestamps?.updated) columns.push(this.#timestamps.updated);
        if (this.morphPivot) columns.push(this.morphPivot.type);
        return [...new Set(columns)];
    }

    /**
     * The related query joined to the pivot table, with the pivot conditions, and the pivot filters (wherePivot and the
     * others) to add more: every query that joins the pivot has them, so the closures of with(), whereHas, has,
     * withCount and the other aggregates may filter on the pivot's columns.
     */
    #joined(query: AnyBuilder): AnyBuilder {
        const pivot = this.table;
        query.join(pivot as never, `${pivot}.${this.relatedPivotKey}`, "=", query.qualifyColumn(this.relatedKey));
        query.qualifyBareColumns(this.#pivotSelection());

        for (const where of this.#pivotWheres) {
            query.whereExpression((eb) => where(eb as PivotEb, pivot, query.getConnection().grammar) as never);
        }

        if (this.morphPivot) {
            query.where(`${pivot}.${this.morphPivot.type}` as never, this.morphPivot.value() as never);
        }

        return attachMethods(query, this.#pivotFilters(null, null));
    }

    /**
     * The pivot filters of a query joined to the pivot table. Each adds its condition to the query it's called on, a
     * where group's builder included, as the same condition on `pivot.column` written in full would. On one parent's
     * relation query (`owner`), the filters it gets itself also go to `terms`, so its pivot writes change only the links
     * its reads keep.
     */
    #pivotFilters(owner: AnyBuilder | null, terms: PivotTerm[] | null): Record<string, (...args: never[]) => unknown> {
        const table = this.table;

        /**
         * Add one pivot condition to the query it's called on.
         */
        function filter(this: AnyBuilder, where: PivotWhere, boolean: "and" | "or" = "and"): AnyBuilder {
            if (terms && this === owner) {
                terms.push({ boolean, where });
            }

            return this.whereExpression((eb) => where(eb as PivotEb, table, this.getConnection().grammar) as never, boolean);
        }

        return {
            wherePivot(this: AnyBuilder, column: string, operator: unknown, value?: unknown) {
                return filter.call(this, pivotComparison(column, operator, value));
            },
            orWherePivot(this: AnyBuilder, column: string, operator: unknown, value?: unknown) {
                return filter.call(this, pivotComparison(column, operator, value), "or");
            },
            wherePivotIn(this: AnyBuilder, column: string, values: unknown[]) {
                return filter.call(this, pivotIn(column, values, false));
            },
            wherePivotNotIn(this: AnyBuilder, column: string, values: unknown[]) {
                return filter.call(this, pivotIn(column, values, true));
            },
            wherePivotNull(this: AnyBuilder, column: string) {
                return filter.call(this, pivotNull(column, false));
            },
            wherePivotNotNull(this: AnyBuilder, column: string) {
                return filter.call(this, pivotNull(column, true));
            },
            wherePivotBetween(this: AnyBuilder, column: string, range: [unknown, unknown]) {
                return filter.call(this, pivotBetween(column, range));
            },
            orderByPivot(this: AnyBuilder, column: string, direction: "asc" | "desc" = "asc") {
                return this.orderBy(`${table}.${column}` as never, direction);
            }
        };
    }

    /**
     * Select the related columns (unless the query chose its own) and the pivot columns as `pivot_<column>` when the
     * query runs, and turn them into each model's Pivot once the rows are read.
     */
    #withPivotColumns(query: AnyBuilder, parent: AnyModel | null, parents: AnyModel[] | null): AnyBuilder {
        const pivot = this.table;
        query.beforeQuery((q: AnyBuilder) => {
            if (!q.hasSelects()) q.select(`${q.tableName()}.*` as never);
            q.selectExpression(...this.#pivotSelection().map((column) => () => `${pivot}.${column} as pivot_${column}`));
        });
        const byKey = parents ? new Map(parents.map((p) => [String(attributeOf(p, this.parentKey)), p])) : null;
        query.afterQuery((models: AnyModel[]) => {
            const plainRows: Record_[] = [];
            const plainPivots: Record_[] = [];

            for (const model of models) {
                if (!isModel(model)) {
                    // a plain row: its pivot columns become a plain object under the pivot's name
                    const attributes: Record_ = {};
                    for (const key of Object.keys(model as Record_)) {
                        if (!key.startsWith("pivot_")) continue;
                        attributes[key.slice(6)] = (model as Record_)[key];
                        delete (model as Record_)[key];
                    }
                    plainRows.push(model as Record_);
                    plainPivots.push(attributes);
                    continue;
                }
                const attributes: Record_ = {};
                for (const [key, value] of Object.entries(model.getAttributes() as Record_))
                    if (key.startsWith("pivot_")) attributes[key.slice(6)] = value;
                model.discardAttributes(Object.keys(attributes).map((k) => `pivot_${k}`));
                const owner = parent ?? byKey?.get(String(attributes[this.foreignPivotKey])) ?? null;
                model.setRelation(this.#as, this.newPivot(owner, attributes, true));
            }

            // the plain pivots are cast as the pivot models are, all at once
            if (plainRows.length) {
                const cast = (this.pivotClass as typeof Pivot).plainPivots(plainPivots, this.table, this.#timestamps);

                plainRows.forEach((row, i) => {
                    row[this.#as] = cast[i];
                });
            }
        });
        return query;
    }

    /**
     * A pivot model for a link, with the withPivotValue() values the link holds (an attribute given wins).
     */
    newPivot(parent: AnyModel | null, attributes: Record_, exists = false): AnyModel {
        return this.pivotClass.fromRawAttributes(parent, { ...copyValues(this.#pivotValues), ...attributes }, this.table, exists, {
            foreignKey: this.foreignPivotKey,
            relatedKey: this.relatedPivotKey,
            timestamps: this.#timestamps,
            morphType: this.morphPivot?.type ?? null,
            morphClass: this.morphPivot ? this.morphPivot.value() : null
        });
    }

    /**
     * One parent's related models through the pivot, with the pivot-write methods.
     */
    query(parent: AnyModel): AnyBuilder {
        const query = this.#joined(this.newRelatedQuery());
        const value = parent.getAttribute(this.parentKey);
        query.whereExpression(
            (eb) =>
                (value === null || value === undefined
                    ? sql`0 = 1`
                    : eb(eb.ref(`${this.table}.${this.foreignPivotKey}`), "=", value as never)) as never
        );
        query.setRelationContext(this, parent);
        this.#withPivotColumns(query, parent, null);

        // the pivot conditions this query adds: its reads get them, and so do its pivot writes, which change only the
        // links the query reads
        const terms: PivotTerm[] = [];

        // the …OrFail forms: the same write in a transaction on the parent's connection, so it happens whole or not at all
        const whole = <T>(fn: () => Promise<T>) => transaction(fn, { connection: parent.getConnectionName() ?? undefined });
        return attachMethods(query, {
            attach: (ids: unknown, attributes: Record_ = {}, touch = true) => this.attach(parent, ids, attributes, touch),
            attachOrFail: (ids: unknown, attributes: Record_ = {}, touch = true) => whole(() => this.attach(parent, ids, attributes, touch)),
            detach: (ids?: unknown, touch = true) => this.detach(parent, ids, touch, terms),
            detachOrFail: (ids?: unknown, touch = true) => whole(() => this.detach(parent, ids, touch, terms)),
            sync: (ids: unknown, detaching = true) => this.sync(parent, ids, detaching, terms),
            syncOrFail: (ids: unknown, detaching = true) => whole(() => this.sync(parent, ids, detaching, terms)),
            syncWithoutDetaching: (ids: unknown) => this.sync(parent, ids, false, terms),
            syncWithoutDetachingOrFail: (ids: unknown) => whole(() => this.sync(parent, ids, false, terms)),
            syncWithPivotValues: (ids: unknown, values: Record_, detaching = true) =>
                this.sync(parent, this.#withValues(ids, values), detaching, terms),
            syncWithPivotValuesOrFail: (ids: unknown, values: Record_, detaching = true) =>
                whole(() => this.sync(parent, this.#withValues(ids, values), detaching, terms)),
            toggle: (ids: unknown, touch = true) => this.toggle(parent, ids, touch, terms),
            toggleOrFail: (ids: unknown, touch = true) => whole(() => this.toggle(parent, ids, touch, terms)),
            updateExistingPivot: (id: unknown, attributes: Record_, touch = true) => this.updateExistingPivot(parent, id, attributes, touch, terms),
            updateExistingPivotOrFail: (id: unknown, attributes: Record_, touch = true) =>
                whole(() => this.updateExistingPivot(parent, id, attributes, touch, terms)),
            allRelatedIds: () => this.allRelatedIds(parent, terms),
            create: (attributes: Record_ = {}, pivot: Record_ = {}) => this.create(parent, attributes, pivot),
            createMany: (records: Record_[], pivots: Record_[] = []) => this.createMany(parent, records, pivots),
            save: (model: AnyModel, pivot: Record_ = {}) => this.save(parent, model, pivot),
            saveMany: async (models: AnyModel[], pivots: Record_[] = []) => {
                for (const [i, model] of models.entries()) await this.save(parent, model, pivots[i] ?? {});
                return models;
            },
            firstOrCreate: (attributes: Record_ = {}, values: Record_ = {}, pivot: Record_ = {}) =>
                this.firstOrCreate(parent, query, attributes, values, pivot),
            updateOrCreate: async (attributes: Record_, values: Record_ = {}, pivot: Record_ = {}) => {
                const found = await this.firstOrCreate(parent, query, attributes, values, pivot);
                if (!found.wasRecentlyCreated) {
                    found.fill(values);
                    await found.save({ touch: false });
                }
                return found;
            },
            ...this.#pivotFilters(query, terms),
            getResults: () => query.get()
        });
    }

    /**
     * Load every parent's linked models in one query (joined to the pivot).
     */
    async eagerLoad(parents: AnyModel[], constraint: Constraint, columns: string[] | null, plain = false): Promise<AnyModel[]> {
        const integers = isIntegerKey(this.parent, this.parentKey);
        const related: AnyModel[] = [];
        const foreignPivotKey = `${this.table}.${this.foreignPivotKey}`;
        requireRead(parents, this.parentKey, this.name);
        for (const keys of keyBatches(keysOf(parents, this.parentKey), integers)) {
            const query = this.eagerQuery(this.#joined(this.newRelatedQuery()), plain);
            whereKeysIn(query, foreignPivotKey, keys, integers);
            this.constrain(query, constraint, columns, foreignPivotKey);
            this.#withPivotColumns(query, null, parents);
            related.push(...(await query.get()));
        }
        const groups = new Map<string, AnyModel[]>();
        for (const model of related) {
            const pivot = plain ? (model as Record_)[this.#as] : model.getRelation(this.#as);
            const key = String(attributeOf(pivot, this.foreignPivotKey));
            const group = groups.get(key);
            if (group) group.push(model);
            else groups.set(key, [model]);
        }
        for (const parent of parents)
            putRelation(parent, this.name, this.listOf(groups.get(String(attributeOf(parent, this.parentKey))) ?? [], plain));
        return related;
    }

    /**
     * The related table joined to the pivot, correlated with the parent query: `pivot.fk = parent.key`.
     */
    existenceQuery(parentQuery: AnyBuilder): AnyBuilder {
        const query = this.newRelatedQuery();
        const alias = this.aliasFor(parentQuery, query.tableName());
        if (alias) query.as(alias);
        this.#joined(query);
        query.whereColumn(`${this.table}.${this.foreignPivotKey}` as never, "=", parentQuery.qualifyColumn(this.parentKey) as never);
        return query;
    }

    /**
     * Move every linked model's updated_at on, a soft-deleted one too: the related class's global scopes are left out
     * of a touch, as for every other relation.
     */
    override async touch(parent: AnyModel): Promise<void> {
        const Related = this.relatedClass();
        if (!Related.usesTimestamps() || !Related.UPDATED_AT || Related.isIgnoringTouch()) return;
        const ids = await this.allRelatedIds(parent);
        if (!ids.length) return;
        const query = (Related.query() as AnyBuilder).withoutGlobalScopes();
        await query
            .whereIn(query.qualifyColumn(this.relatedKey) as never, ids as never)
            .update({ [Related.UPDATED_AT]: Related.freshTimestamp() } as never);
    }

    // ---------------------------------------------------------------- writing

    /**
     * The related keys linked to a parent: those of the links the relation's pivot conditions keep, and the pivot
     * conditions of the relation query it's called on.
     */
    async allRelatedIds(parent: AnyModel, terms: readonly PivotTerm[] = []): Promise<(string | number)[]> {
        const rows = (await this.#pivotQuery(parent, terms).select(this.relatedPivotKey).execute()) as Record_[];
        return rows.map((row) => row[this.relatedPivotKey] as string | number);
    }

    /**
     * A Kysely query of a parent's pivot rows (with the pivot conditions).
     */
    #pivotQuery(parent: AnyModel, terms: readonly PivotTerm[]) {
        const kysely = this.#kysely();
        let query = kysely.selectFrom(this.table).where(this.foreignPivotKey, "=", parent.getAttribute(this.parentKey));
        query = this.#pivotConditions(query, terms);
        return query;
    }

    /**
     * The pivot conditions on a pivot-table query: the morph type, the relation's wherePivot filters, and those of the
     * relation query a write is called on, so a sync, detach, toggle or pivot update changes only the links the relation
     * and the query read. The query's own come as one group, so an orWherePivot among them stays inside the parent's
     * links, as it does when the query reads.
     */
    #pivotConditions<Q extends { where(column: string, op: "=", value: unknown): Q; where(fn: (eb: PivotEb) => Expression<SqlBool>): Q }>(
        query: Q,
        terms: readonly PivotTerm[]
    ): Q {
        const grammar = this.#grammar();
        let q = query;

        if (this.morphPivot) {
            q = q.where(this.morphPivot.type, "=", this.morphPivot.value());
        }

        // withPivotValue() is a wherePivot() too, so its condition comes with the filters
        for (const where of this.#pivotWheres) {
            q = q.where((eb) => where(eb, this.table, grammar));
        }

        if (terms.length) {
            q = q.where((eb) =>
                compileJoinable(
                    eb,
                    terms.map((term) => ({ boolean: term.boolean, build: (inner) => term.where(inner, this.table, grammar) }))
                )
            );
        }

        return q;
    }

    /**
     * The Kysely of the parent's connection (its current transaction).
     */
    #kysely() {
        return (this.parent.query() as AnyBuilder).getConnection().current();
    }

    /**
     * The grammar of the parent's connection, which the pivot writes run on.
     */
    #grammar(): Grammar {
        return (this.parent.query() as AnyBuilder).getConnection().grammar;
    }

    /**
     * Whether detach() deletes through the pivot class one link at a time: a using() class that listens for its
     * deletes, or touches its owners, gets each link it loses as a model.
     */
    #deletesEachPivot(): boolean {
        const Using = this.#using;

        if (!Using) {
            return false;
        }

        // the class registers its listeners when it boots
        Using.bootIfNotBooted();

        return hasListeners(Using, "deleting") || hasListeners(Using, "deleted") || (Using.touches as readonly string[]).length > 0;
    }

    /**
     * A parent's links as pivot models, read through the pivot conditions (the relation's and the query's), with every
     * column of their rows: all of them, or those of the related keys given.
     */
    async #linkedPivots(parent: AnyModel, terms: readonly PivotTerm[], ids: readonly unknown[] | null): Promise<AnyModel[]> {
        let query = this.#pivotQuery(parent, terms).selectAll();

        if (ids) {
            query = query.where((eb) => this.#keysCondition(eb, ids));
        }

        const rows = (await query.execute()) as Record_[];

        return rows.map((row) => this.newPivot(parent, row, true));
    }

    /**
     * The condition picking the links of some related keys: `= ?` for one key, a list for more.
     */
    #keysCondition(eb: PivotEb, keys: readonly unknown[]): Expression<SqlBool> {
        const column = eb.ref(this.relatedPivotKey);

        return keys.length === 1 ? eb(column, "=", keys[0] as never) : this.#grammar().inList(column, keys, false);
    }

    /**
     * The pivot row for one link, its withTimestamps() columns at `now` (one time for every link one write makes).
     */
    #pivotRow(parent: AnyModel, id: unknown, attributes: Record_, now: Date | null): Record_ {
        const row: Record_ = { [this.foreignPivotKey]: parent.getAttribute(this.parentKey), [this.relatedPivotKey]: id, ...this.#pivotValues };
        if (this.morphPivot) row[this.morphPivot.type] = this.morphPivot.value();
        if (this.#timestamps && now) {
            if (this.#timestamps.created && !(this.#timestamps.created in attributes)) row[this.#timestamps.created] = now;
            if (this.#timestamps.updated && !(this.#timestamps.updated in attributes)) row[this.#timestamps.updated] = now;
        }

        // copies, so the links share no value with each other, the relation or the caller
        return copyValues({ ...row, ...attributes });
    }

    /**
     * The time a write stamps its links with, read from the clock once: null when the relation keeps no timestamps.
     */
    #stamp(): Date | null {
        return this.#timestamps ? (this.parent.freshTimestamp() as Date) : null;
    }

    /**
     * Link ids to a parent: one id, several, models, or `{ id: { pivot attributes } }`.
     */
    async attach(parent: AnyModel, ids: unknown, attributes: Record_ = {}, touch = true): Promise<void> {
        await this.#attachAt(parent, ids, attributes, touch, this.#stamp());
    }

    /**
     * attach(), every link stamped with `now`.
     */
    async #attachAt(parent: AnyModel, ids: unknown, attributes: Record_, touch: boolean, now: Date | null): Promise<void> {
        const records = this.#parseIds(ids);
        if (!records.length) return;
        if (this.#using) {
            for (const { id, attributes: own } of records)
                await this.newPivot(parent, this.#pivotRow(parent, id, { ...attributes, ...own }, now), false).save();
        } else {
            const grammar = (this.parent.query() as AnyBuilder).getConnection().grammar;
            const rows = records.map(({ id, attributes: own }) =>
                Object.fromEntries(
                    Object.entries(this.#pivotRow(parent, id, { ...attributes, ...own }, now)).map(([k, v]) => [k, grammar.prepareValue(v)])
                )
            );
            // in batches under the database's limit of bound values, all in one transaction
            const perInsert = rowsPerInsert(grammar.dialect, Object.keys(rows[0] ?? {}).length);
            const insert = async () => {
                for (let i = 0; i < rows.length; i += perInsert) {
                    await this.#kysely()
                        .insertInto(this.table)
                        .values(rows.slice(i, i + perInsert))
                        .execute();
                }
            };

            await (rows.length > perInsert ? transaction(insert, { connection: parent.getConnectionName() ?? undefined }) : insert());
        }
        if (touch) await this.#touchIfTouching(parent);
    }

    /**
     * Unlink ids from a parent (or every linked id): how many links went. Only the links the pivot conditions keep go,
     * the relation's and those of the relation query it's called on. A pivot class listening for its deletes (or
     * touching its owners) gets each of them as a model: they're read first, with every column, and deleted one at a
     * time; otherwise it's one delete.
     */
    async detach(parent: AnyModel, ids?: unknown, touch = true, terms: readonly PivotTerm[] = []): Promise<number> {
        const records = ids === undefined ? null : this.#parseIds(ids);

        if (records && !records.length) {
            return 0;
        }

        const keys = records ? records.map((r) => r.id) : null;
        let count = 0;

        if (this.#deletesEachPivot()) {
            for (const pivot of await this.#linkedPivots(parent, terms, keys)) {
                if (await pivot.delete()) {
                    count++;
                }
            }
        } else {
            let query = this.#kysely().deleteFrom(this.table).where(this.foreignPivotKey, "=", parent.getAttribute(this.parentKey));
            query = this.#pivotConditions(query, terms);

            if (keys) {
                query = query.where((eb) => this.#keysCondition(eb, keys));
            }

            const result = await query.executeTakeFirst();
            count = Number(result.numDeletedRows ?? 0);
        }

        if (touch) {
            await this.#touchIfTouching(parent);
        }

        return count;
    }

    /**
     * Make the parent's links exactly these ids: attach the missing, detach the others (unless `detaching` is false),
     * update the pivot attributes given for those already linked. The links it sees are those the pivot conditions
     * keep, the relation's and those of the relation query it's called on.
     */
    async sync(parent: AnyModel, ids: unknown, detaching = true, terms: readonly PivotTerm[] = []): Promise<SyncResult> {
        const result: SyncResult = { attached: [], detached: [], updated: [] };
        const records = this.#parseIds(ids);
        const current = await this.allRelatedIds(parent, terms);
        const wanted = new Map(records.map((r) => [String(r.id), r]));
        if (detaching) {
            const detach = current.filter((id) => !wanted.has(String(id)));
            if (detach.length) {
                await this.detach(parent, detach, false, terms);
                result.detached.push(...detach);
            }
        }
        const have = new Set(current.map(String));
        for (const record of records) {
            if (!have.has(String(record.id))) {
                await this.attach(parent, new PivotLink(record.id, record.attributes), {}, false);
                result.attached.push(record.id as string | number);
            } else if (
                Object.keys(record.attributes).length &&
                (await this.updateExistingPivot(parent, record.id, record.attributes, false, terms))
            ) {
                result.updated.push(record.id as string | number);
            }
        }
        if (result.attached.length || result.detached.length || result.updated.length) await this.#touchIfTouching(parent);
        return result;
    }

    /**
     * Attach the ids not linked and detach those that are, as far as the pivot conditions see (the relation's and those
     * of the relation query it's called on).
     */
    async toggle(
        parent: AnyModel,
        ids: unknown,
        touch = true,
        terms: readonly PivotTerm[] = []
    ): Promise<{ attached: (string | number)[]; detached: (string | number)[] }> {
        const records = this.#parseIds(ids);
        const current = new Set((await this.allRelatedIds(parent, terms)).map(String));
        const detach = records.filter((r) => current.has(String(r.id)));
        const attach = records.filter((r) => !current.has(String(r.id)));
        if (detach.length)
            await this.detach(
                parent,
                detach.map((r) => r.id),
                false,
                terms
            );
        for (const record of attach) await this.attach(parent, new PivotLink(record.id, record.attributes), {}, false);
        if (touch && (detach.length || attach.length)) await this.#touchIfTouching(parent);
        return { attached: attach.map((r) => r.id as string | number), detached: detach.map((r) => r.id as string | number) };
    }

    /**
     * Update one link's pivot attributes (updated_at too, with timestamps): how many rows changed. Only a link the pivot
     * conditions keep changes, the relation's and those of the relation query it's called on. With a using() class the
     * link is read and saved as that model, so its events fire, and a change of nothing saves nothing.
     */
    async updateExistingPivot(parent: AnyModel, id: unknown, attributes: Record_, touch = true, terms: readonly PivotTerm[] = []): Promise<number> {
        const key = isModel(id) ? (id as AnyModel).getAttribute(this.relatedKey) : id;
        const updated = this.#timestamps?.updated ?? null;
        let count: number;

        if (this.#using) {
            const [pivot] = await this.#linkedPivots(parent, terms, [key]);
            count = 0;

            if (pivot) {
                pivot.fill(copyValues(attributes));

                if (pivot.isDirty()) {
                    if (updated && !(updated in attributes)) {
                        pivot.setAttribute(updated, this.parent.freshTimestamp());
                    }

                    count = (await pivot.save()) ? 1 : 0;
                }
            }
        } else {
            const values: Record_ = { ...attributes };

            if (updated && !(updated in values)) {
                values[updated] = this.parent.freshTimestamp();
            }

            const grammar = this.#grammar();
            let query = this.#kysely()
                .updateTable(this.table)
                .set(Object.fromEntries(Object.entries(values).map(([k, v]) => [k, grammar.prepareValue(v)])))
                .where(this.foreignPivotKey, "=", parent.getAttribute(this.parentKey))
                .where(this.relatedPivotKey, "=", key as never);
            query = this.#pivotConditions(query, terms);
            const result = await query.executeTakeFirst();
            count = Number(result.numUpdatedRows ?? 0);
        }

        if (count && touch) {
            await this.#touchIfTouching(parent);
        }

        return count;
    }

    /**
     * Create a related model and link it.
     */
    async create(parent: AnyModel, attributes: Record_ = {}, pivot: Record_ = {}, touch = true): Promise<AnyModel> {
        const Related = this.relatedClass();
        const model = new Related(attributes);
        const now = this.#stamp();
        await model.save({ touch: false });
        await this.#attachAt(parent, model, pivot, touch, now);
        // the model's pivot holds what the link was written with
        model.setRelation(this.#as, this.newPivot(parent, this.#pivotRow(parent, model.getAttribute(this.relatedKey), pivot, now), true));
        return model;
    }

    /**
     * Create and link several models, one at a time in the order given (each one's pivot values from `pivots` at its
     * place), so their keys follow that order; the parent's touches once, after the last.
     */
    async createMany(parent: AnyModel, records: Record_[], pivots: Record_[]): Promise<Collection<AnyModel>> {
        const created: AnyModel[] = [];

        for (const [i, record] of records.entries()) {
            created.push(await this.create(parent, record, pivots[i] ?? {}, false));
        }

        await this.#touchIfTouching(parent);

        return Collection.make(created);
    }

    /**
     * Save a model and link it.
     */
    async save(parent: AnyModel, model: AnyModel, pivot: Record_ = {}): Promise<AnyModel> {
        await model.save({ touch: false });
        await this.attach(parent, model, pivot);
        return model;
    }

    /**
     * The first linked model matching `attributes`; else the first unlinked one, linked now; else a new one created
     * and linked.
     */
    async firstOrCreate(parent: AnyModel, query: AnyBuilder, attributes: Record_, values: Record_, pivot: Record_): Promise<AnyModel> {
        const linked = await query
            .clone()
            .where(attributes as never)
            .first();
        if (linked) return linked;
        const Related = this.relatedClass();
        const existing = await (Related.query() as AnyBuilder).where(attributes as never).first();
        if (existing) {
            try {
                await transaction(() => this.attach(parent, existing, pivot), {
                    connection: (this.parent.query() as AnyBuilder).getConnection().name
                });
            } catch (err) {
                if (!isUniqueViolation(err)) throw err;
            }
            return existing;
        }
        return this.create(parent, { ...attributes, ...values }, pivot);
    }

    /**
     * Touch the related models when the parent class lists this relation in `touches`.
     */
    async #touchIfTouching(parent: AnyModel): Promise<void> {
        if ((this.parent.touches as readonly string[]).includes(this.name)) await this.touch(parent);
    }

    /**
     * Ids in every form attach() / sync() take, as `{ id, attributes }`.
     */
    #parseIds(ids: unknown): { id: unknown; attributes: Record_ }[] {
        if (ids === null || ids === undefined) return [];
        if (isModel(ids)) return [{ id: (ids as AnyModel).getAttribute(this.relatedKey), attributes: {} }];

        // a link folio made itself keeps its id as it is (an object's keys would turn it into text)
        if (ids instanceof PivotLink) {
            return [{ id: ids.id, attributes: ids.attributes }];
        }

        // the same id twice is one link: the last one given, at its place, with its attributes
        if (Array.isArray(ids)) {
            const byId = new Map<string, { id: unknown; attributes: Record_ }>();

            for (const record of ids.flatMap((id) => this.#parseIds(id))) {
                byId.delete(String(record.id));
                byId.set(String(record.id), record);
            }

            return [...byId.values()];
        }

        // an object's keys are text, and JavaScript lists the ones that look like whole numbers first, in their order
        if (typeof ids === "object") {
            return Object.entries(ids as Record_).map(([id, attributes]) => ({
                id: /^\d+$/.test(id) && Number.isSafeInteger(Number(id)) ? Number(id) : id,
                attributes: (attributes as Record_) ?? {}
            }));
        }
        return [{ id: ids, attributes: {} }];
    }

    /**
     * Each id with the same pivot values, for syncWithPivotValues(): a list of links in the order the ids were given (a
     * model by its related key, as attach() reads it).
     */
    #withValues(ids: unknown, values: Record_): PivotLink[] {
        return this.#parseIds(ids).map((record) => new PivotLink(record.id, { ...record.attributes, ...values }));
    }
}

export class MorphToMany<R extends AnyModelClass = AnyModelClass> extends BelongsToMany<R> {
    /**
     * Linked through a polymorphic pivot: `morphToMany(() => Tag, "taggable")` on Post uses `taggables (taggable_id,
     * taggable_type, tag_id)`; `inverse` (morphedByMany) points the other way.
     */
    constructor(
        parent: ModelStatic,
        related: () => R,
        name: string,
        table: string | null,
        foreignPivotKey: string | null,
        relatedPivotKey: string | null,
        parentKey: string | null,
        relatedKey: string | null,
        inverse: boolean
    ) {
        const pivotTable = table ?? plural(name);
        super(
            parent,
            related,
            pivotTable,
            foreignPivotKey ?? (inverse ? `${snakeCase(parent.name)}_${parent.primaryKey}` : `${name}_id`),
            relatedPivotKey ?? (inverse ? `${name}_id` : null),
            parentKey,
            relatedKey
        );
        (this as { type: string }).type = inverse ? "morphedByMany" : "morphToMany";
        this.morphPivot = { type: `${name}_type`, value: () => morphAliasFor(inverse ? this.relatedClass() : this.parent) };
    }
}

/**
 * `ids` with the same pivot values for each (syncWithPivotValues).
 */
/**
 * One link to write: a related id and its pivot attributes, as folio passes them from one pivot write to another, so
 * the id keeps its type and the links their order.
 */
class PivotLink {
    readonly id: unknown;
    readonly attributes: Record_;

    /**
     * A link of `id` with these pivot attributes.
     */
    constructor(id: unknown, attributes: Record_) {
        this.id = id;
        this.attributes = attributes;
    }
}

/**
 * A pivot condition comparing a column to a value: `wherePivot("position", "keeper")`, `wherePivot("shirt", ">", 1)`.
 * A null value is `is null`, or `is not null` with any operator other than "=".
 */
function pivotComparison(column: string, operator: unknown, value?: unknown): PivotWhere {
    const [op, v] = value === undefined ? ["=", operator] : [operator as string, value];

    return (eb, pivot, grammar) =>
        v === null
            ? eb(eb.ref(`${pivot}.${column}`), op === "=" ? "is" : "is not", null)
            : eb(eb.ref(`${pivot}.${column}`), op as "=", grammar.prepareValue(v) as never);
}

/**
 * A pivot condition: the column is one of the values (none of them with `not`). An empty list matches no link, or
 * every link with `not`.
 */
function pivotIn(column: string, values: readonly unknown[], not: boolean): PivotWhere {
    return (eb, pivot, grammar) => {
        if (!values.length) {
            return not ? sql<SqlBool>`1 = 1` : sql<SqlBool>`0 = 1`;
        }

        return grammar.inList(
            eb.ref(`${pivot}.${column}`),
            values.map((value) => grammar.prepareValue(value)),
            not
        );
    };
}

/**
 * A pivot condition: the column is null (not null with `not`).
 */
function pivotNull(column: string, not: boolean): PivotWhere {
    return (eb, pivot) => eb(eb.ref(`${pivot}.${column}`), not ? "is not" : "is", null);
}

/**
 * A pivot condition: the column lies between two values.
 */
function pivotBetween(column: string, range: readonly [unknown, unknown]): PivotWhere {
    return (eb, pivot, grammar) =>
        eb.between(eb.ref(`${pivot}.${column}`), grammar.prepareValue(range[0]) as never, grammar.prepareValue(range[1]) as never);
}

void dictionary;
