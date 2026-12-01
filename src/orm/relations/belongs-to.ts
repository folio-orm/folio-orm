import type { AnyBuilder } from "#src/orm/builder";
import { snakeCase } from "#src/orm/relations/naming";
import {
    attachMethods,
    attributeOf,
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
 * belongsTo: this model's foreign key points at the related model's owner key (its primary key
 * unless given): `post.author` through `posts.user_id → users.id`.
 */

export class BelongsTo<R extends AnyModelClass = AnyModelClass> extends Relation<R> {
    readonly type = "belongsTo" as const;
    readonly #foreignKey: string | null;
    readonly #ownerKey: string | null;

    /**
     * `parent.foreignKey` → `related.ownerKey`. Without a foreign key it is the relation's name + `_` + the owner key.
     */
    constructor(parent: ModelStatic, related: () => R, foreignKey: string | null, ownerKey: string | null) {
        super(parent, related);
        this.#foreignKey = foreignKey;
        this.#ownerKey = ownerKey;
    }

    /**
     * The foreign key on this model's table.
     */
    get foreignKey(): string {
        return this.#foreignKey ?? `${snakeCase(this.name)}_${this.ownerKey}`;
    }

    /**
     * The related model's column the foreign key points at.
     */
    get ownerKey(): string {
        return this.#ownerKey ?? this.relatedClass().primaryKey;
    }

    /**
     * Give a new related model (with these attributes) instead of null when nothing is related.
     */
    withDefault(value: Record<string, unknown> | ((related: AnyModel, parent: AnyModel) => unknown) = {}): this {
        this.defaultValue = typeof value === "function" ? value : Object.keys(value).length ? value : true;
        return this as never;
    }

    /**
     * The related model of one child: `where owner_key = child.foreign_key`, with associate() / dissociate().
     */
    query(child: AnyModel): AnyBuilder {
        const query = this.newRelatedQuery();
        const value = child.getAttribute(this.foreignKey);
        query.whereExpression((eb) =>
            value === null || value === undefined
                ? eb(eb.ref(query.qualifyColumn(this.ownerKey)), "is", null)
                : eb(eb.ref(query.qualifyColumn(this.ownerKey)), "=", value as never)
        );
        query.setRelationContext(this, child);
        return attachMethods(query, {
            associate: (model: unknown) => this.associate(child, model),
            dissociate: () => this.dissociate(child),
            disassociate: () => this.dissociate(child),
            getResults: () => query.first().then((found) => found ?? this.defaultFor(child))
        });
    }

    /**
     * Point a child at a model (or key): sets the foreign key and the loaded relation; save the child to keep it.
     */
    associate(child: AnyModel, model: unknown): AnyModel {
        const key = isModel(model) ? (model as AnyModel).getAttribute(this.ownerKey) : model;
        child.setAttribute(this.foreignKey, key ?? null);
        if (isModel(model)) child.setRelation(this.name, model);
        else child.unsetRelation(this.name);
        return child;
    }

    /**
     * Clear a child's foreign key and loaded relation.
     */
    dissociate(child: AnyModel): AnyModel {
        child.setAttribute(this.foreignKey, null);
        child.setRelation(this.name, null);
        return child;
    }

    /**
     * Load the related model of every child in one query.
     */
    async eagerLoad(children: AnyModel[], constraint: Constraint, columns: string[] | null, plain = false): Promise<AnyModel[]> {
        const integers = isIntegerKey(this.relatedClass(), this.ownerKey);
        const related: AnyModel[] = [];
        requireRead(children, this.foreignKey, this.name);
        for (const keys of keyBatches(keysOf(children, this.foreignKey), integers)) {
            const query = this.eagerQuery(this.newRelatedQuery(), plain);
            whereKeysIn(query, query.qualifyColumn(this.ownerKey), keys, integers);
            this.constrain(query, constraint, columns);
            related.push(...(await query.get()));
        }
        requireRead(related, this.ownerKey, this.name);
        const found = new Map<string, AnyModel>(related.map((model) => [String(attributeOf(model, this.ownerKey)), model]));
        for (const child of children) {
            const key = attributeOf(child, this.foreignKey);
            putRelation(
                child,
                this.name,
                key === null || key === undefined ? this.defaultForRow(child, plain) : (found.get(String(key)) ?? this.defaultForRow(child, plain))
            );
        }
        return related;
    }

    /**
     * The related table correlated with the child query: `owner.key = child.foreign_key`.
     */
    existenceQuery(parentQuery: AnyBuilder): AnyBuilder {
        const query = this.newRelatedQuery();
        const alias = this.aliasFor(parentQuery, query.tableName());
        if (alias) query.as(alias);
        query.whereColumn(query.qualifyColumn(this.ownerKey) as never, "=", parentQuery.qualifyColumn(this.foreignKey) as never);
        return query;
    }

    /**
     * Move the related model's updated_at on (when it uses timestamps), a soft-deleted one too: the related class's
     * global scopes are left out of a touch. A child that points at nothing touches nothing.
     */
    override async touch(child: AnyModel): Promise<void> {
        const Related = this.relatedClass();
        if (!Related.usesTimestamps() || !Related.UPDATED_AT || Related.isIgnoringTouch()) return;
        const key = child.getAttribute(this.foreignKey);
        if (key === null || key === undefined) return;
        const query = (Related.query() as AnyBuilder).withoutGlobalScopes();
        await query
            .where(query.qualifyColumn(this.ownerKey) as never, key as never)
            .update({ [Related.UPDATED_AT]: Related.freshTimestamp() } as never);
        const loaded = child.getRelation(this.name);
        if (isModel(loaded)) (loaded as AnyModel).syncOriginalAttribute?.(Related.UPDATED_AT);
    }
}
