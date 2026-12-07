import { sql, type Expression } from "kysely";
import {
    countSubquery,
    parseWith,
    refuseJsonPath,
    relationHooks,
    type AggregateSelect,
    type AnyBuilder,
    type Builder,
    type EagerSpec
} from "#src/orm/builder";
import { Collection, eager as collectionHooks } from "#src/orm/collection";
import type { AggregateFn } from "#src/orm/relations/types";
import { keyBatches, keysOf, requireRead, type AnyModel, type ModelStatic, type Relation } from "#src/orm/relations/relation";

/*
 * Eager loading: a tree of relation paths loaded one relation per level, each with one
 * query for all the models at that level; and the subqueries behind whereHas / withCount.
 */

type Node = { constraint: EagerSpec["constraint"]; columns: string[] | null; children: EagerSpec[] };

/**
 * Specs as a tree by first segment: `posts:id,title`, `posts.author` → posts (columns, constraint) → [author].
 */
function tree(specs: EagerSpec[]): Map<string, Node> {
    const nodes = new Map<string, Node>();
    for (const spec of specs) {
        const [path, columns] = spec.path.split(":") as [string, string | undefined];
        const [head, ...rest] = path.split(".");
        let node = nodes.get(head!);
        if (!node) nodes.set(head!, (node = { constraint: null, columns: null, children: [] }));
        if (rest.length) node.children.push({ path: `${rest.join(".")}${columns ? `:${columns}` : ""}`, constraint: spec.constraint });
        else {
            if (spec.constraint) node.constraint = spec.constraint;
            if (columns) node.columns = columns.split(",").map((c) => c.trim());
        }
    }
    return nodes;
}

/**
 * Models grouped by class (a morphTo's targets are of several).
 */
function byClass(models: AnyModel[]): Map<ModelStatic, AnyModel[]> {
    const groups = new Map<ModelStatic, AnyModel[]>();
    for (const model of models) {
        const group = groups.get(model.constructor);
        if (group) group.push(model);
        else groups.set(model.constructor, [model]);
    }
    return groups;
}

/**
 * Load relation specs onto models: each relation once for all of them, then its nested relations onto what loaded.
 * With `missingOnly`, a relation already loaded on a model isn't loaded again (its nested ones still may be).
 */
export async function eagerLoadSpecs(models: AnyModel[], specs: EagerSpec[], missingOnly = false): Promise<void> {
    if (!models.length || !specs.length) return;
    for (const [Class, group] of byClass(models)) {
        for (const [name, node] of tree(specs)) {
            const relation = Class.relation(name) as Relation;
            const missing = missingOnly ? group.filter((m) => !m.relationLoaded(name)) : group;
            const loaded = missing.length ? await relation.eagerLoad(missing, node.constraint, node.columns) : [];
            if (!node.children.length) continue;
            const related = missingOnly ? group.flatMap((m) => related_(m.getRelation(name))) : loaded;
            await eagerLoadSpecs(dedupe(related), node.children, missingOnly);
        }
    }
}

/**
 * Load relation specs onto plain rows of one class (a query's plain()): each relation once for all of them, its
 * related rows plain too, then their nested relations.
 */
export async function eagerLoadPlain(Class: ModelStatic, rows: AnyModel[], specs: EagerSpec[]): Promise<void> {
    if (!rows.length || !specs.length) return;
    for (const [name, node] of tree(specs)) {
        const relation = Class.relation(name) as Relation;
        const loaded = await relation.eagerLoad(rows, node.constraint, node.columns, true);
        if (!node.children.length) continue;
        if (relation.type === "morphTo")
            throw new Error(`A plain query can't follow a path through the morphTo [${name}]: load its targets' relations with morphWith().`);
        await eagerLoadPlain(relation.relatedClass(), loaded, node.children);
    }
}

/**
 * Remove the hidden columns from plain rows and from every relation loaded on them, at every depth, once loading is
 * done (they may be keys the loading needed). It follows what was loaded rather than the paths with() was given, so
 * rows that a with() inside a closure or a morphWith() loaded lose theirs too: each related row its own class's hidden
 * columns, a morphTo's target its type's, and a pivot its pivot class's.
 */
export function stripHiddenPlain(Class: ModelStatic, rows: AnyModel[]): void {
    stripRows(Class, rows, new Set());
}

/**
 * Remove one class's hidden columns from its plain rows, after doing the same for every relation loaded on them.
 * `seen` holds the rows already done, so a row two parents share is done once.
 */
function stripRows(Class: ModelStatic, rows: AnyModel[], seen: Set<object>): void {
    const fresh = rows.filter((row) => row !== null && typeof row === "object" && !seen.has(row));

    if (!fresh.length) {
        return;
    }

    for (const row of fresh) {
        seen.add(row);
    }

    for (const [name, relation] of Object.entries(Class.relationsOf() as Record<string, LoadedRelation>)) {
        const holding = fresh.filter((row) => Object.hasOwn(row, name));

        if (!holding.length) {
            continue;
        }

        if (relation.type === "morphTo") {
            stripMorphTargets(relation, name, holding, seen);

            continue;
        }

        const related = holding.flatMap((row) => related_(row[name]));

        if (relation.pivotClass && relation.accessorName) {
            const pivots = related.map((row) => row[relation.accessorName!]).filter((pivot) => pivot !== null && typeof pivot === "object");

            removeKeys(pivots, relation.pivotClass.hidden);
        }

        stripRows(relation.relatedClass(), related, seen);
    }

    removeKeys(fresh, Class.hidden);
}

/**
 * Remove the hidden columns from a morphTo's loaded targets, each by the class its type names.
 */
function stripMorphTargets(relation: LoadedRelation, name: string, rows: AnyModel[], seen: Set<object>): void {
    const byTarget = new Map<ModelStatic, AnyModel[]>();

    for (const row of rows) {
        const alias = row[relation.morphType!];
        const targets = related_(row[name]);

        if (alias === null || alias === undefined || !targets.length) {
            continue;
        }

        const Target = relation.morphClassFor!(String(alias));
        const list = byTarget.get(Target);

        if (list) {
            list.push(...targets);
        } else {
            byTarget.set(Target, targets);
        }
    }

    for (const [Target, targets] of byTarget) {
        stripRows(Target, targets, seen);
    }
}

/** What stripping the hidden columns reads of a relation: its kind, and a morphTo's type or a pivot's class. */
type LoadedRelation = Relation & {
    morphType?: string;
    morphClassFor?(alias: string): ModelStatic;
    accessorName?: string;
    pivotClass?: ModelStatic;
};

/**
 * Delete these keys from plain rows.
 */
function removeKeys(rows: AnyModel[], keys: readonly string[]): void {
    if (keys.length) for (const row of rows) for (const key of keys) delete row[key];
}

/**
 * A loaded relation's models as a list.
 */
function related_(value: unknown): AnyModel[] {
    if (!value) return [];
    return Array.isArray(value) ? [...value] : [value];
}

/**
 * The same model objects once each.
 */
function dedupe(models: AnyModel[]): AnyModel[] {
    return [...new Set(models)];
}

/**
 * Specs from load() / with() arguments (see parseWith), with every parent of a nested path added.
 */
export function parseSpecs(paths: unknown[]): EagerSpec[] {
    const specs = parseWith(paths);
    const withParents: EagerSpec[] = [];
    for (const spec of specs) {
        const segments = spec.path.split(":")[0]!.split(".");
        for (let i = 1; i < segments.length; i++) {
            const parent = segments.slice(0, i).join(".");
            if (!specs.some((s) => s.path.split(":")[0] === parent) && !withParents.some((s) => s.path === parent))
                withParents.push({ path: parent, constraint: null });
        }
    }
    return [...withParents, ...specs];
}

/**
 * Load relations onto models (load() / loadMissing() on a model or a collection).
 */
export async function eagerLoad(models: AnyModel[], paths: unknown[], missingOnly: boolean): Promise<void> {
    await eagerLoadSpecs(models, parseSpecs(paths), missingOnly);
}

/**
 * Aggregate relations onto models (loadCount / loadSum …): one query of the models' keys with the aggregate
 * subqueries, the results set as attributes.
 */
export async function loadAggregate(models: AnyModel[], relations: unknown[], column: string | null, fn: AggregateFn): Promise<void> {
    refuseJsonPath(`load${fn[0]!.toUpperCase()}${fn.slice(1)}`, column, true);

    for (const [Class, group] of byClass(models)) {
        const keyName = Class.primaryKey as string;
        const results = new Map<string, AnyModel>();
        requireRead(group, keyName, relations.map(String).join(", "));

        for (const keys of keyBatches(keysOf(group, keyName), Class.hasIntegerKey())) {
            const query = (group[0].newModelQuery() as AnyBuilder).whereKey(keys).select(group[0].qualifyColumn(keyName) as never);
            if (fn === "count") query.withCount(...(relations as never[]));
            else if (fn === "exists") query.withExists(...(relations as never[]));
            else for (const relation of relations) query.withAggregate(relation as never, column!, fn);
            for (const model of await query.get()) results.set(String((model as AnyModel).getKey()), model as AnyModel);
        }

        for (const model of group) {
            const result = results.get(String(model.getKey()));
            if (!result) continue;
            const attributes = Object.fromEntries(
                Object.entries(result.getAttributes() as Record<string, unknown>).filter(([key]) => key !== keyName)
            );
            model.mergeRawAttributes(attributes);
            model.syncOriginalAttributes(Object.keys(attributes));
            // counted, not read from the table: a copy leaves them out
            model.markComputed?.(Object.keys(attributes));
        }
    }
}

/**
 * Load relations of a morphTo relation's targets, per target type (loadMorph / loadMorphCount).
 */
export async function loadMorph(models: AnyModel[], relation: string, map: Record<string, unknown>, counts: boolean): Promise<void> {
    const targets = models.flatMap((m) => related_(m.getRelation(relation)));
    for (const [alias, paths] of Object.entries(map)) {
        const group = targets.filter((t) => t.getMorphClass() === alias || t.constructor.name === alias);
        if (!group.length) continue;
        if (counts) await loadAggregate(group, paths as unknown[], null, "count");
        else await eagerLoad(group, paths as unknown[], false);
    }
}

/**
 * The models read again, in their order (gone ones dropped), with relations loaded.
 */
export async function fresh(models: AnyModel[], paths: unknown[]): Promise<AnyModel[]> {
    if (!models.length) return [];
    const first = models[0];
    const byKey = new Map<string, AnyModel>();
    for (const keys of keyBatches(keysOf(models, first.getKeyName()), first.constructor.hasIntegerKey())) {
        const found = await (first.newQueryWithoutScopes() as AnyBuilder)
            .with(...(paths as never[]))
            .whereKey(keys)
            .get();
        for (const model of found) byKey.set(String((model as AnyModel).getKey()), model);
    }
    return models.map((m) => byKey.get(String(m.getKey()))).filter(Boolean);
}

/**
 * The relation-existence condition of whereHas / has / doesntHave: a correlated EXISTS (or a count compared), nested
 * paths one subquery inside another. On a nested path the operator and count apply to the last relation, and the ones
 * before it only need a row; `< 1` is the one exception, read as doesntHave: no row along the path.
 */
function existence(
    builder: AnyBuilder,
    path: string,
    operator: string,
    count: number,
    boolean: "and" | "or",
    not: boolean,
    constraint: ((q: never) => unknown) | null
): void {
    // on a nested path `< 1` means no such row at all, as doesntHave() reads it: `has("posts.comments", "<", 1)` keeps
    // the users with no post that has a comment, not those with a post that has none
    if (path.includes(".") && operator === "<" && count === 1) {
        return existence(builder, path, ">=", 1, boolean, !not, constraint);
    }

    const [head, ...rest] = path.split(".");
    const relation = (builder.model as ModelStatic).relation(head) as Relation;
    const sub = relation.existenceQuery(builder);

    if (rest.length) {
        existence(sub, rest.join("."), operator, count, "and", false, constraint);
    } else if (constraint) {
        sub.groupConditions(constraint as (q: AnyBuilder) => unknown);
    }

    const op = rest.length ? ">=" : operator;
    const n = rest.length ? 1 : count;

    builder.whereExpression((eb) => {
        const atLeastOne = (op === ">=" && n === 1) || (op === ">" && n === 0);
        const none = (op === "<" && n === 1) || ((op === "=" || op === "<=") && n === 0);

        let condition;
        if (atLeastOne) {
            condition = eb.exists(sub.toSubquery(eb, "exists"));
        } else if (none) {
            condition = eb.not(eb.exists(sub.toSubquery(eb, "exists")));
        } else {
            condition = eb(countSubquery(eb, sub), op as "=", n);
        }

        return not ? eb.not(condition) : condition;
    }, boolean);
}

/** The expression builder an aggregate's subquery is built on. */
type AggregateEb = Parameters<Parameters<Builder["whereExpression"]>[0]>[0];

/**
 * The select of one relation aggregate (withCount / withSum …): a correlated subquery under its alias, and the value
 * conditions and orders on the alias compare when the select reads it as text (SQL Server's exact decimal sums).
 */
function aggregate(
    builder: AnyBuilder,
    spec: { relation: string; alias: string; column: string | null; fn: AggregateFn; constraint: ((q: never) => unknown) | null }
) {
    const relation = (builder.model as ModelStatic).relation(spec.relation) as Relation;
    const sub = relation.existenceQuery(builder);

    if (spec.constraint) {
        sub.groupConditions(spec.constraint as (q: AnyBuilder) => unknown);
    }

    if (spec.fn === "exists") {
        builder.withCasts({ [spec.alias]: "boolean" });
    }

    if (spec.fn === "count") {
        builder.withCasts({ [spec.alias]: "integer" });
    }

    const column = spec.column && !spec.column.includes(".") ? sub.qualifyColumn(spec.column) : spec.column;
    const Related = relation.relatedClass() as ModelStatic & {
        castsAsDecimal?: (column: string) => boolean;
        builtinCastDefinition?: (column: string) => string | null;
    };
    const name = String(spec.column).split(".").pop()!;
    const decimal = Related.castsAsDecimal?.(name) === true;

    // a sum, min or max reads as the column does: a decimal's at its scale, a time's as a Date
    if (spec.fn === "sum" || spec.fn === "min" || spec.fn === "max") {
        const cast = Related.builtinCastDefinition?.(name) ?? null;

        if (cast && (spec.fn !== "sum" || decimal)) {
            builder.withCasts({ [spec.alias]: cast });
        }
    }

    // SQL Server's driver reads a decimal as a float: a decimal column's sum, min and max come back as exact text, and
    // compare and order by the number itself
    const exactText = (spec.fn === "sum" || spec.fn === "min" || spec.fn === "max") && decimal && builder.getConnection().grammar.dialect === "mssql";

    /**
     * The aggregate's subquery, its value as exact text or as the number the database computes.
     */
    const subquery = (eb: AggregateEb, asText: boolean): ReturnType<AnyBuilder["aggregateSubquery"]> => {
        // an average is a full double on every database, as avg() is: SQL Server averages integers as an integer (2 and 3
        // give 2) and a decimal to six places, MySQL integers and decimals to four more places than the column has
        const double = { mssql: "float", mysql: "double" }[builder.getConnection().grammar.dialect as string];
        const averageAsDouble = spec.fn === "avg" && double !== undefined;

        const value = (ref: (column: string) => Expression<unknown>) => {
            // a count of a column counts its values that aren't null; a count of the relation counts its rows
            if (spec.fn === "count") {
                return column ? eb.fn.count(ref(column)) : eb.fn.countAll();
            }

            if (asText) {
                return sql`convert(nvarchar(100), ${sql.raw(spec.fn)}(${ref(column!)}), 3)`;
            }

            if (averageAsDouble) {
                return sql`avg(cast(${ref(column!)} as ${sql.raw(double!)}))`;
            }

            return (eb.fn as unknown as Record<string, (ref: unknown) => ReturnType<typeof eb.fn.sum>>)[spec.fn]!(ref(column!));
        };

        return sub.aggregateSubquery(eb, value);
    };

    /**
     * The select under the alias.
     */
    const select = (eb: AggregateEb) => {
        if (spec.fn === "exists") {
            const query = sub.toSubquery(eb, "exists");

            // SQL Server can't select a condition: it selects 1 or 0 for it
            if (builder.getConnection().grammar.dialect === "mssql") {
                return sql`case when exists ${query} then 1 else 0 end`.as(spec.alias);
            }

            return eb.exists(query).as(spec.alias);
        }

        // the subquery's value needs no alias of its own: `(select count(*) from …) as "posts_count"`
        return subquery(eb, exactText).as(spec.alias);
    };

    const aggregated: AggregateSelect = {
        select: select as AggregateSelect["select"],
        value: exactText ? (eb) => subquery(eb as AggregateEb, false) : null
    };

    return aggregated;
}

relationHooks.eagerLoad = (models, specs) => eagerLoadSpecs(models, specs);
relationHooks.eagerLoadPlain = eagerLoadPlain;
relationHooks.stripHiddenPlain = stripHiddenPlain;
relationHooks.existence = existence as typeof relationHooks.existence;
relationHooks.aggregate = aggregate as typeof relationHooks.aggregate;
relationHooks.relation = (model, name) => (model as ModelStatic).relation(name);

collectionHooks.load = eagerLoad;
collectionHooks.loadAggregate = (models, relations, column, fn) => loadAggregate(models, relations, column, fn);
collectionHooks.loadMorph = loadMorph;
collectionHooks.fresh = fresh;
collectionHooks.toQuery = (models) => {
    if (!models.length) throw new Error("toQuery() needs at least one model.");
    const first = models[0] as AnyModel;
    return (first.newModelQuery() as AnyBuilder).whereKey(models.map((m) => (m as AnyModel).getKey()));
};

void sql;
void Collection;
