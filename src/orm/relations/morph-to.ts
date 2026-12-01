import type { AnyBuilder } from "#src/orm/builder";
import { getMorphedModel, morphAliasFor, morphAliases } from "#src/orm/relations/morph";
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
import type { AnyModelClass, RelationClosure } from "#src/orm/relations/types";

/*
 * morphTo: the inverse of morphOne / morphMany — a child's `<name>_type` and `<name>_id` point at a
 * model of one of several classes: `comment.commentable` is a Post or a Video. The class comes from the morph map.
 */

/** What a morphTo eager-load closure gets: per target type, relations to load and constraints. */
export class MorphToConstraint {
    readonly with: Record<string, string[]> = {};
    readonly counts: Record<string, string[]> = {};
    readonly constraints: Record<string, (query: AnyBuilder) => unknown> = {};

    /**
     * Relations to load on each target type: `morphWith({ post: ["author"], video: ["channel"] })` (by morph alias or
     * class name).
     */
    morphWith(map: Record<string, string[]>): this {
        Object.assign(this.with, map);
        return this;
    }

    /**
     * Relations to count on each target type (by morph alias or class name).
     */
    morphWithCount(map: Record<string, string[]>): this {
        Object.assign(this.counts, map);
        return this;
    }

    /**
     * A constraint per target type, by morph alias or class name: `constrain({ post: (q) => q.whereNull("hidden_at") })`.
     */
    constrain(map: Record<string, RelationClosure>): this {
        Object.assign(this.constraints, map);
        return this;
    }
}

export class MorphTo<Ts extends AnyModelClass = AnyModelClass> extends Relation<Ts> {
    readonly type = "morphTo" as const;
    readonly #name: string | null;
    readonly #type: string | null;
    readonly #id: string | null;
    readonly #ownerKey: string | null;

    /**
     * `<name>_type` / `<name>_id` (or the columns given) point at the target's owner key (its primary key unless given).
     */
    constructor(parent: ModelStatic, name: string | null, type: string | null, id: string | null, ownerKey: string | null) {
        super(parent, (() => {
            throw new Error("A morphTo relation has no single related class.");
        }) as never);
        this.#name = name;
        this.#type = type;
        this.#id = id;
        this.#ownerKey = ownerKey;
    }

    /**
     * The morph name (default: the relation's name).
     */
    get morphName(): string {
        return this.#name ?? this.name;
    }

    /**
     * The column holding the target's morph alias.
     */
    get morphType(): string {
        return this.#type ?? `${this.morphName}_type`;
    }

    /**
     * The column holding the target's key.
     */
    get foreignKey(): string {
        return this.#id ?? `${this.morphName}_id`;
    }

    /**
     * The owner key a target is matched on (null: each target's primary key).
     */
    get ownerKey(): string | null {
        return this.#ownerKey;
    }

    /**
     * Give a new model instead of null when nothing is related: of the class the child's type names, or, for a child
     * with no type, of the child's own class. It has these attributes, or is as a callback leaves it (the model the
     * callback returns, when it returns one).
     */
    withDefault(value: Record<string, unknown> | ((related: AnyModel, parent: AnyModel) => unknown) = {}): this {
        this.defaultValue = typeof value === "function" ? value : Object.keys(value).length ? value : true;
        return this as never;
    }

    /**
     * The alias stored for a target (a class, a model, or an alias / class name already).
     */
    morphAliasOf(target: unknown): string {
        if (typeof target === "string") return target;
        if (isModel(target)) return (target as AnyModel).getMorphClass();
        return morphAliasFor(target as ModelStatic);
    }

    /**
     * The class an alias stands for, or a loud error asking for a morph map entry.
     */
    morphClassFor(alias: string): ModelStatic {
        const Target = getMorphedModel(alias);
        if (!Target)
            throw new Error(
                `Class [${alias}] not found for morphTo [${this.name}] of [${this.parent.name}]: add it to Relation.morphMap({ ${alias}: Model }).`
            );
        Target.bootIfNotBooted();
        return Target;
    }

    /**
     * The aliases whereHasMorph("*") looks at: the morph map's.
     */
    knownTypes(): string[] {
        return morphAliases();
    }

    /**
     * The target query of one child, with associate() / dissociate().
     */
    query(child: AnyModel): AnyBuilder {
        const alias = child.getAttribute(this.morphType) as string | null;
        const id = child.getAttribute(this.foreignKey);
        let query: AnyBuilder;
        if (!alias) {
            query = (this.parent.query() as AnyBuilder).whereRaw("0 = 1");
        } else {
            const Target = this.morphClassFor(alias);
            query = Target.query() as AnyBuilder;
            query.where(query.qualifyColumn(this.#ownerKey ?? Target.primaryKey) as never, id as never);
        }
        query.setRelationContext(this, child);
        return attachMethods(query, {
            associate: (model: unknown) => this.associate(child, model),
            dissociate: () => this.dissociate(child),
            getResults: () => (alias ? query.first() : Promise.resolve(null)).then((found) => found ?? this.defaultFor(child))
        });
    }

    /**
     * Point a child at a model: its morph alias and key; the loaded relation too.
     */
    associate(child: AnyModel, model: unknown): AnyModel {
        if (!isModel(model)) return this.dissociate(child);
        const target = model as AnyModel;
        child.setAttribute(this.morphType, target.getMorphClass());
        child.setAttribute(this.foreignKey, target.getAttribute(this.#ownerKey ?? target.getKeyName()));
        child.setRelation(this.name, target);
        return child;
    }

    /**
     * Clear a child's morph columns and loaded relation.
     */
    dissociate(child: AnyModel): AnyModel {
        child.setAttribute(this.morphType, null);
        child.setAttribute(this.foreignKey, null);
        child.setRelation(this.name, null);
        return child;
    }

    /**
     * Load every child's target: one query per target type.
     */
    async eagerLoad(children: AnyModel[], constraint: Constraint, columns: string[] | null, plain = false): Promise<AnyModel[]> {
        const options = new MorphToConstraint();

        if (constraint) {
            (constraint as (c: MorphToConstraint) => unknown)(options);
        }

        requireRead(children, this.morphType, this.name);
        requireRead(children, this.foreignKey, this.name);

        const byType = dictionary(
            children.filter((c) => attributeOf(c, this.morphType)),
            this.morphType
        );
        const loaded: AnyModel[] = [];
        const found = new Map<string, Map<string, AnyModel>>();

        for (const [alias, group] of byType) {
            const Target = this.morphClassFor(alias);
            const ownerKey = this.#ownerKey ?? Target.primaryKey;
            const integers = isIntegerKey(Target, ownerKey);
            const models: AnyModel[] = [];

            for (const ids of keyBatches(keysOf(group, this.foreignKey), integers)) {
                const query = this.eagerQuery(Target.query() as AnyBuilder, plain);
                whereKeysIn(query, query.qualifyColumn(ownerKey), ids, integers);

                if (columns?.length) {
                    query.select(...(columns.map((c) => query.qualifyColumn(c)) as never[]));
                }

                const typeConstraint = options.constraints[alias] ?? options.constraints[Target.name];
                if (typeConstraint) {
                    query.groupConditions(typeConstraint);
                }

                const nested = options.with[alias] ?? options.with[Target.name];
                if (nested?.length) {
                    query.with(...(nested as never[]));
                }

                const counts = options.counts[alias] ?? options.counts[Target.name];
                if (counts?.length) {
                    query.withCount(...(counts as never[]));
                }

                models.push(...(await query.get()));
            }

            if (!models.length) {
                continue;
            }

            loaded.push(...models);
            found.set(alias, new Map(models.map((m) => [String(attributeOf(m, ownerKey)), m])));
        }

        for (const child of children) {
            const alias = attributeOf(child, this.morphType) as string | null;
            const id = attributeOf(child, this.foreignKey);
            const fallback = this.defaultForRow(child, plain);

            putRelation(child, this.name, alias ? (found.get(alias)?.get(String(id)) ?? fallback) : fallback);
        }

        return loaded;
    }

    /**
     * whereHas on a morphTo needs its target types: whereHasMorph().
     */
    existenceQuery(): AnyBuilder {
        throw new Error(
            `whereHas() / withCount() can't query the morphTo relation [${this.name}] of [${this.parent.name}] (its target isn't one table): use whereHasMorph("${this.name}", [Post, Video], …).`
        );
    }

    /**
     * The new model a default starts from: of the class the child's type names, or, for a child with no type, which
     * names no class, of the child's own class.
     */
    protected override newRelatedInstanceFor(child: AnyModel): AnyModel {
        const alias = attributeOf(child, this.morphType) as string | null;
        const Target = alias ? this.morphClassFor(alias) : this.parent;

        return new Target();
    }

    /**
     * Move the target's updated_at on, a soft-deleted one too: the target class's global scopes are left out of a
     * touch.
     */
    override async touch(child: AnyModel): Promise<void> {
        const alias = child.getAttribute(this.morphType) as string | null;
        if (!alias) return;
        const Target = this.morphClassFor(alias);
        if (!Target.usesTimestamps() || !Target.UPDATED_AT || Target.isIgnoringTouch()) return;
        const query = (Target.query() as AnyBuilder).withoutGlobalScopes();
        await query
            .where(query.qualifyColumn(this.#ownerKey ?? Target.primaryKey) as never, child.getAttribute(this.foreignKey) as never)
            .update({ [Target.UPDATED_AT]: Target.freshTimestamp() } as never);
    }
}
