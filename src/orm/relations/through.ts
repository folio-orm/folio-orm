import { knownColumns, type AnyBuilder } from "#src/orm/builder";
import { snakeCase } from "#src/orm/relations/naming";
import {
    attributeOf,
    dictionary,
    isIntegerKey,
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
 * hasOneThrough / hasManyThrough: rows reached through an intermediate
 * table: `project.deployments` through environments — `environments.project_id → projects.id`, then
 * `deployments.environment_id → environments.id`.
 */

abstract class HasOneOrManyThrough<R extends AnyModelClass, Th extends AnyModelClass> extends Relation<R> {
    readonly through: () => Th;
    readonly #firstKey: string | null;
    readonly #secondKey: string | null;
    readonly #localKey: string | null;
    readonly #secondLocalKey: string | null;

    /**
     * `through.firstKey` → `parent.localKey`; `related.secondKey` → `through.secondLocalKey`.
     */
    constructor(
        parent: ModelStatic,
        related: () => R,
        through: () => Th,
        firstKey: string | null,
        secondKey: string | null,
        localKey: string | null,
        secondLocalKey: string | null
    ) {
        super(parent, related);
        this.through = through;
        this.#firstKey = firstKey;
        this.#secondKey = secondKey;
        this.#localKey = localKey;
        this.#secondLocalKey = secondLocalKey;
    }

    /**
     * The intermediate class, booted.
     */
    throughClass(): ModelStatic {
        const Through = this.through() as ModelStatic;
        Through.bootIfNotBooted();
        return Through;
    }

    /**
     * The intermediate table's column pointing at the parent (default `<parent>_id`).
     */
    get firstKey(): string {
        return this.#firstKey ?? `${snakeCase(this.parent.name)}_${this.parent.primaryKey}`;
    }

    /**
     * The related table's column pointing at the intermediate table (default `<through>_id`).
     */
    get secondKey(): string {
        const Through = this.throughClass();
        return this.#secondKey ?? `${snakeCase(Through.name)}_${Through.primaryKey}`;
    }

    /**
     * The parent's column the intermediate table points at.
     */
    get localKey(): string {
        return this.#localKey ?? this.parent.primaryKey;
    }

    /**
     * The intermediate table's column the related table points at.
     */
    get secondLocalKey(): string {
        return this.#secondLocalKey ?? this.throughClass().primaryKey;
    }

    /**
     * The related query joined to the intermediate table.
     */
    protected joined(query: AnyBuilder): AnyBuilder {
        const table = this.throughClass().table as string;
        query.join(table as never, `${table}.${this.secondLocalKey}`, "=", query.qualifyColumn(this.secondKey));
        query.qualifyBareColumns([...knownColumns(this.throughClass()), this.firstKey, this.secondLocalKey]);

        return query;
    }

    /**
     * Leave out the intermediate table's soft-deleted rows. This comes after the parent's key, as a scope does.
     */
    protected withoutTrashedThrough(query: AnyBuilder): AnyBuilder {
        const Through = this.throughClass();

        if (Through.softDeletes) {
            query.whereNull(`${Through.table as string}.${Through.DELETED_AT}` as never);
        }

        return query;
    }

    /**
     * The alias of the intermediate key each related row carries in an eager load, to find its parent:
     * `through_country_id`.
     */
    protected get throughKey(): string {
        return `through_${this.firstKey}`;
    }

    /**
     * One parent's related models.
     */
    query(parent: AnyModel): AnyBuilder {
        const query = this.joined(this.newRelatedQuery());
        query.where(`${this.throughClass().table}.${this.firstKey}` as never, parent.getAttribute(this.localKey) as never);
        this.withoutTrashedThrough(query);
        query.setRelationContext(this, parent);

        return query;
    }

    /**
     * The related models of many parents, each tagged with its parent's key, grouped by it.
     */
    protected async load(
        parents: AnyModel[],
        constraint: Constraint,
        columns: string[] | null,
        plain = false
    ): Promise<[AnyModel[], Map<string, AnyModel[]>]> {
        const table = this.throughClass().table as string;
        const firstKey = `${table}.${this.firstKey}`;
        const integers = isIntegerKey(this.parent, this.localKey);
        const related: AnyModel[] = [];
        const throughKey = this.throughKey;

        requireRead(parents, this.localKey, this.name);

        for (const keys of keyBatches(keysOf(parents, this.localKey), integers)) {
            const query = this.eagerQuery(this.joined(this.newRelatedQuery()), plain);
            whereKeysIn(query, firstKey, keys, integers);
            this.withoutTrashedThrough(query);
            this.constrain(query, constraint, columns, firstKey);

            query.beforeQuery((q: AnyBuilder) => {
                if (!q.hasSelects()) {
                    q.select(`${q.tableName()}.*` as never);
                }

                q.selectExpression(() => `${firstKey} as ${throughKey}`);
            });

            related.push(...(await query.get()));
        }

        const groups = dictionary(related, throughKey);

        for (const model of related) {
            if (plain) {
                delete (model as Record<string, unknown>)[throughKey];
            } else {
                model.discardAttributes([throughKey]);
            }
        }

        return [related, groups];
    }

    /**
     * The related table joined to the intermediate one, correlated with the parent query.
     */
    existenceQuery(parentQuery: AnyBuilder): AnyBuilder {
        const query = this.newRelatedQuery();
        const alias = this.aliasFor(parentQuery, query.tableName());

        if (alias) {
            query.as(alias);
        }

        this.joined(query);
        query.whereColumn(`${this.throughClass().table}.${this.firstKey}` as never, "=", parentQuery.qualifyColumn(this.localKey) as never);
        this.withoutTrashedThrough(query);

        return query;
    }
}

export class HasManyThrough<R extends AnyModelClass = AnyModelClass, Th extends AnyModelClass = AnyModelClass> extends HasOneOrManyThrough<R, Th> {
    readonly type = "hasManyThrough" as const;

    /**
     * Load every parent's related models in one query.
     */
    async eagerLoad(parents: AnyModel[], constraint: Constraint, columns: string[] | null, plain = false): Promise<AnyModel[]> {
        const [related, groups] = await this.load(parents, constraint, columns, plain);
        for (const parent of parents)
            putRelation(parent, this.name, this.listOf(groups.get(String(attributeOf(parent, this.localKey))) ?? [], plain));
        return related;
    }
}

export class HasOneThrough<R extends AnyModelClass = AnyModelClass, Th extends AnyModelClass = AnyModelClass> extends HasOneOrManyThrough<R, Th> {
    readonly type = "hasOneThrough" as const;

    /**
     * Give a new related model instead of null when nothing is related.
     */
    withDefault(value: Record<string, unknown> | ((related: AnyModel, parent: AnyModel) => unknown) = {}): this {
        this.defaultValue = typeof value === "function" ? value : Object.keys(value).length ? value : true;
        return this as never;
    }

    /**
     * Load every parent's related model in one query.
     */
    async eagerLoad(parents: AnyModel[], constraint: Constraint, columns: string[] | null, plain = false): Promise<AnyModel[]> {
        const [related, groups] = await this.load(parents, constraint, columns, plain);
        for (const parent of parents)
            putRelation(parent, this.name, groups.get(String(attributeOf(parent, this.localKey)))?.[0] ?? this.defaultForRow(parent, plain));
        return related;
    }
}
