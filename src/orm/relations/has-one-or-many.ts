import { sql } from "kysely";
import type { AnyBuilder } from "#src/orm/builder";
import { Collection } from "#src/orm/collection";
import { morphAliasFor } from "#src/orm/relations/morph";
import { snakeCase } from "#src/orm/relations/naming";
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
 * hasOne / hasMany and their polymorphic forms: the related table's
 * foreign key points at this model's local key (its primary key unless given): `user.posts` through
 * `posts.user_id → users.id`; morph relations also store this model's morph alias in `<name>_type`.
 */

/** An of-many pick: the columns and their aggregates, the aggregate the key breaks ties with, and the constraint. */
type OfMany = { columns: [string, "max" | "min"][]; keyAggregate: "max" | "min"; constraint: ((query: AnyBuilder) => unknown) | null };

abstract class HasOneOrMany<R extends AnyModelClass> extends Relation<R> {
    readonly #foreignKey: string | null;
    readonly #localKey: string | null;
    /** For morphOne / morphMany: the type and id columns, and the alias this model is stored under. */
    protected readonly morph: { type: string; id: string } | null;

    /**
     * `related.foreignKey` → `parent.localKey`; morph relations name the type and id columns instead.
     */
    constructor(
        parent: ModelStatic,
        related: () => R,
        foreignKey: string | null,
        localKey: string | null,
        morph: { type: string; id: string } | null = null
    ) {
        super(parent, related);
        this.#foreignKey = morph ? morph.id : foreignKey;
        this.#localKey = localKey;
        this.morph = morph;
    }

    /**
     * The related table's column pointing at this model (default: `<snake parent class>_<key>`).
     */
    get foreignKey(): string {
        return this.#foreignKey ?? `${snakeCase(this.parent.name)}_${this.parent.primaryKey}`;
    }

    /**
     * This model's column the foreign key points at.
     */
    get localKey(): string {
        return this.#localKey ?? this.parent.primaryKey;
    }

    /**
     * The morph type column (morph relations).
     */
    get morphType(): string | null {
        return this.morph?.type ?? null;
    }

    /**
     * The value stored in the morph type column for a parent class.
     */
    protected morphValue(): string {
        return morphAliasFor(this.parent);
    }

    /**
     * Set the inverse relation on loaded children: `post.author` without another query.
     */
    chaperone(inverse?: string): this {
        this.inverseName = inverse ?? null;
        return this;
    }

    /**
     * The same as chaperone().
     */
    inverse(inverse?: string): this {
        return this.chaperone(inverse);
    }

    /**
     * Give another relation on the same keys this one's definition: its constraints and its chaperone.
     */
    protected withDefinitionOf<T extends HasOneOrMany<R>>(other: T): T {
        other.constraints.push(...this.constraints);
        other.inverseName = this.inverseName;

        return other;
    }

    /**
     * Add the relation's constraints for one parent: `fk = parent.local_key` (and the morph type).
     */
    protected constrainTo(query: AnyBuilder, parent: AnyModel): void {
        const value = parent.getAttribute(this.localKey);
        query.whereExpression(
            (eb) =>
                (value === null || value === undefined ? sql`0 = 1` : eb(eb.ref(query.qualifyColumn(this.foreignKey)), "=", value as never)) as never
        );
        query.whereNotNull(query.qualifyColumn(this.foreignKey) as never);
        const attributes: Record<string, unknown> = { [this.foreignKey]: value };
        if (this.morph) {
            const type = this.morphValue();
            query.where(query.qualifyColumn(this.morph.type) as never, type as never);
            attributes[this.morph.type] = type;
        }
        // the key is in the query's conditions already: the attributes only fill the models it creates
        query.withAttributes(attributes as never, false);
    }

    /**
     * A parent's related query, with save / saveMany / createMany (create, make, firstOrCreate … come from the builder,
     * the foreign key set through its pending attributes).
     */
    query(parent: AnyModel): AnyBuilder {
        const query = this.newRelatedQuery();
        this.constrainTo(query, parent);
        this.applyOfManyTo(query);
        query.setRelationContext(this, parent);
        const setKeys = (model: AnyModel) => {
            model.setAttribute(this.foreignKey, parent.getAttribute(this.localKey));
            if (this.morph) model.setAttribute(this.morph.type, this.morphValue());
            return model;
        };
        return attachMethods(query, {
            save: async (model: AnyModel) => {
                setKeys(model);
                return (await model.save()) ? model : false;
            },
            saveQuietly: async (model: AnyModel) => {
                setKeys(model);
                return (await model.saveQuietly()) ? model : false;
            },
            saveMany: async (models: AnyModel[]) => {
                for (const model of models) await setKeys(model).save();
                return models;
            },
            saveManyQuietly: async (models: AnyModel[]) => {
                for (const model of models) await setKeys(model).saveQuietly();
                return models;
            },
            createMany: async (records: Record<string, unknown>[]) => {
                const created = new Collection<AnyModel>();
                for (const record of records) created.push(await query.clone().create(record as never));
                return created;
            },
            createManyQuietly: async (records: Record<string, unknown>[]) => {
                const created = new Collection<AnyModel>();
                for (const record of records) created.push(await query.clone().createQuietly(record as never));
                return created;
            },
            getResults: () =>
                this.type === "hasMany" || this.type === "morphMany" ? query.get() : query.first().then((found) => found ?? this.defaultFor(parent))
        });
    }

    /**
     * The related models of many parents: `fk in (parent keys)` (and the morph type), one query per batch of keys, each
     * with the constraint and its limit per parent.
     */
    protected async eagerModels(parents: AnyModel[], constraint: Constraint, columns: string[] | null, plain = false): Promise<AnyModel[]> {
        const integers = isIntegerKey(this.parent, this.localKey);
        const related: AnyModel[] = [];
        requireRead(parents, this.localKey, this.name);
        for (const keys of keyBatches(keysOf(parents, this.localKey), integers)) {
            const query = this.eagerQuery(this.newRelatedQuery(), plain);
            const foreignKey = query.qualifyColumn(this.foreignKey);
            whereKeysIn(query, foreignKey, keys, integers);
            if (this.morph) query.where(query.qualifyColumn(this.morph.type) as never, this.morphValue() as never);
            this.applyOfManyTo(query);
            this.constrain(query, constraint, columns, foreignKey);
            related.push(...(await query.get()));
        }
        return related;
    }

    /**
     * The related table correlated with the parent query: `related.fk = parent.local_key` (and the morph type).
     */
    existenceQuery(parentQuery: AnyBuilder): AnyBuilder {
        const query = this.newRelatedQuery();
        const alias = this.aliasFor(parentQuery, query.tableName());
        if (alias) query.as(alias);
        query.whereColumn(query.qualifyColumn(this.foreignKey) as never, "=", parentQuery.qualifyColumn(this.localKey) as never);
        if (this.morph) query.where(query.qualifyColumn(this.morph.type) as never, this.morphValue() as never);
        this.applyOfManyTo(query);
        return query;
    }

    /**
     * Has-one-of-many: join the row each parent's aggregate picks (the hasOne kinds set it).
     */
    protected applyOfManyTo(_query: AnyBuilder): void {}
}

export class HasMany<R extends AnyModelClass = AnyModelClass> extends HasOneOrMany<R> {
    readonly type = "hasMany" as const;

    /**
     * The same relation as a hasOne, to pick one row with latestOfMany() / ofMany(): the same keys, constraints and
     * chaperone.
     */
    one(): HasOne<R> {
        return this.withDefinitionOf(new HasOne(this.parent, this.related, this.foreignKey, this.localKey, this.morph));
    }

    /**
     * Load every parent's related models in one query.
     */
    async eagerLoad(parents: AnyModel[], constraint: Constraint, columns: string[] | null, plain = false): Promise<AnyModel[]> {
        const related = await this.eagerModels(parents, constraint, columns, plain);
        requireRead(related, this.foreignKey, this.name);
        const groups = dictionary(related, this.foreignKey);
        for (const parent of parents) {
            const children = this.listOf(groups.get(String(attributeOf(parent, this.localKey))) ?? [], plain);
            // plain rows don't point back at their parent: a cycle can't be turned into JSON
            if (!plain) this.setInverse(children, parent);
            putRelation(parent, this.name, children);
        }
        return related;
    }
}

export class HasOne<R extends AnyModelClass = AnyModelClass> extends HasOneOrMany<R> {
    readonly type: "hasOne" | "morphOne" = "hasOne";
    #ofMany: OfMany | null = null;

    /**
     * Give a new related model instead of null when nothing is related: it carries the parent's key (and a morphOne's
     * morph type), with these attributes, or as a callback leaves it (the model the callback returns, when it returns
     * one).
     */
    withDefault(value: Record<string, unknown> | ((related: AnyModel, parent: AnyModel) => unknown) = {}): this {
        this.defaultValue = typeof value === "function" ? value : Object.keys(value).length ? value : true;
        return this as never;
    }

    /**
     * The related row with the largest key (or column, ties going to the largest key):
     * `this.hasOne(() => Order, "user_id").latestOfMany()`.
     */
    latestOfMany(column?: string): this {
        return this.ofMany({ [column ?? this.relatedClass().primaryKey]: "max" });
    }

    /**
     * The related row with the smallest key (or column, ties going to the largest key).
     */
    oldestOfMany(column?: string): this {
        return this.ofMany({ [column ?? this.relatedClass().primaryKey]: "min" });
    }

    /**
     * The related row an aggregate picks: `ofMany("price", "max")`, several columns `ofMany({ published_at: "max", id:
     * "max" }, (q) => q.where(...))`, the row matching every aggregate. One column named with its aggregate breaks ties
     * with the same aggregate of the key (`ofMany("price", "min")`: the smallest key); columns given as an object break
     * them with the largest key.
     */
    ofMany(
        column: string | Record<string, "max" | "min">,
        aggregate: "max" | "min" | ((query: AnyBuilder) => unknown) = "max",
        constraint?: (query: AnyBuilder) => unknown
    ): this {
        const named = typeof column === "string" && typeof aggregate === "string";
        const columns: [string, "max" | "min"][] =
            typeof column === "string" ? [[column, typeof aggregate === "string" ? aggregate : "max"]] : Object.entries(column);

        this.#ofMany = {
            columns,
            keyAggregate: named ? aggregate : "max",
            constraint: typeof aggregate === "function" ? aggregate : (constraint ?? null)
        };

        return this;
    }

    /**
     * Whether the relation picks one row of many.
     */
    isOneOfMany(): boolean {
        return this.#ofMany !== null;
    }

    /**
     * A default starts as the related model it would be if it were created through the relation: the parent's key
     * set (a morphOne's morph type too), and the chaperone pointing back at the parent.
     */
    protected override newRelatedInstanceFor(parent: AnyModel): AnyModel {
        const model = super.newRelatedInstanceFor(parent);

        model.setAttribute(this.foreignKey, attributeOf(parent, this.localKey) ?? null);

        if (this.morph) {
            model.setAttribute(this.morph.type, this.morphValue());
        }

        if (isModel(parent)) {
            this.setInverse([model], parent);
        }

        return model;
    }

    /**
     * Load every parent's related model in one query.
     */
    async eagerLoad(parents: AnyModel[], constraint: Constraint, columns: string[] | null, plain = false): Promise<AnyModel[]> {
        const related = await this.eagerModels(parents, constraint, columns, plain);
        requireRead(related, this.foreignKey, this.name);
        const groups = dictionary(related, this.foreignKey);
        for (const parent of parents) {
            const child = groups.get(String(attributeOf(parent, this.localKey)))?.[0] ?? null;
            if (child && !plain) this.setInverse([child], parent);
            putRelation(parent, this.name, child ?? this.defaultForRow(parent, plain));
        }
        return related;
    }

    /**
     * Join the row each parent's aggregate picks, under the relation's name. Aggregating the key alone (latestOfMany,
     * oldestOfMany), one subquery picks each parent's row by its key: `inner join (select max("posts"."id") as "id"
     * from "posts" group by "posts"."user_id") as "latestPost" on "latestPost"."id" = "posts"."id"`. Aggregating other
     * columns, one subquery per column, grouped by the foreign key: each keeps the rows that match every aggregate
     * before it, and the key, last, breaks ties.
     */
    protected override applyOfManyTo(query: AnyBuilder): void {
        if (!this.#ofMany) {
            return;
        }

        const fk = this.foreignKey;
        const key = this.relatedClass().primaryKey as string;
        const name = this.name || "of_many";
        const table = query.tableName();

        const columns = [...this.#ofMany.columns];
        if (columns[columns.length - 1]![0] !== key) {
            columns.push([key, this.#ofMany.keyAggregate]);
        }

        // the key alone: one subquery, joined on the key it picks
        if (columns.length === 1) {
            const [, aggregate] = columns[0]!;
            const sub = this.#ofManyQuery();
            const subTable = sub.tableName();

            sub.modify((qb) => qb.clearSelect().select((eb) => eb.fn[aggregate](eb.ref(`${subTable}.${key}`)).as(key) as never));
            sub.groupBy(`${subTable}.${fk}` as never);
            query.joinSub(sub, name, `${name}.${key}`, "=", `${table}.${key}`);
            // the joined row names the key too: a bare key in the query is the related model's own
            query.qualifyBareColumns([key]);

            return;
        }

        // the columns aggregated so far: each subquery but the last selects them all, so the next one keeps only the
        // rows that match every one of them
        const picked: { column: string; aggregate: "max" | "min"; value: string }[] = [];
        let previous: { query: AnyBuilder; alias: string } | null = null;

        for (const [i, [column, aggregate]] of columns.entries()) {
            const last = i === columns.length - 1;
            const sub = this.#ofManyQuery();
            const subTable = sub.tableName();
            const value = `${aggregate}_${column}`;

            // a column picked before has one value in each group of the rows kept, so its aggregate is that value (a
            // copy: the select is built when the query runs, after the later columns are picked)
            const carried = last ? [] : [...picked];

            sub.modify((qb) =>
                qb
                    .clearSelect()
                    .select(
                        (eb) =>
                            [
                                eb.fn[aggregate](eb.ref(`${subTable}.${column}`)).as(value),
                                ...carried.map((before) => eb.fn[before.aggregate](eb.ref(`${subTable}.${before.column}`)).as(before.value)),
                                eb.ref(`${subTable}.${fk}`).as(fk)
                            ] as never
                    )
            );
            sub.groupBy(`${subTable}.${fk}` as never);

            if (previous) {
                sub.joinSub(previous.query, previous.alias, `${previous.alias}.${fk}`, "=", `${subTable}.${fk}`);
                sub.qualifyBareColumns([fk, ...picked.map((before) => before.value)]);

                for (const before of picked) {
                    sub.whereColumn(`${previous.alias}.${before.value}` as never, "=", `${subTable}.${before.column}` as never);
                }
            }

            picked.push({ column, aggregate, value });
            previous = { query: sub, alias: last ? name : `${name}_${column}` };
        }

        // the key, picked last, names one row
        const pick = picked[picked.length - 1]!;

        query.joinSub(previous!.query, previous!.alias, `${previous!.alias}.${fk}`, "=", `${table}.${fk}`);
        query.whereColumn(`${previous!.alias}.${pick.value}` as never, "=", `${table}.${pick.column}` as never);
        // the joined rows name the foreign key and the picked values: bare, they're the related model's own
        query.qualifyBareColumns([fk, ...picked.map((before) => before.value)]);
    }

    /**
     * The related query one of-many subquery aggregates: the relation's definition, the ofMany constraint and the morph
     * type.
     */
    #ofManyQuery(): AnyBuilder {
        const sub = this.newRelatedQuery();

        if (this.#ofMany?.constraint) {
            this.#ofMany.constraint(sub);
        }

        if (this.morph) {
            sub.where(sub.qualifyColumn(this.morph.type) as never, this.morphValue() as never);
        }

        return sub;
    }
}

export class MorphMany<R extends AnyModelClass = AnyModelClass> extends HasMany<R> {
    override readonly type = "morphMany" as never as "hasMany";

    /**
     * The same relation as a morphOne, to pick one row with latestOfMany() / ofMany(): the same keys, morph type,
     * constraints and chaperone.
     */
    override one(): HasOne<R> {
        return this.withDefinitionOf(new MorphOne(this.parent, this.related, null, this.localKey, this.morph));
    }
}

export class MorphOne<R extends AnyModelClass = AnyModelClass> extends HasOne<R> {
    override readonly type = "morphOne" as const;
}
