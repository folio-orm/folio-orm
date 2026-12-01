import { beforeAll, describe, it } from "vitest";
import { db, sql, type DialectName } from "folio-orm";
import { dialect } from "#tests/support/db";
import { Random, useApplicationData } from "#tests/application/support/data";
import { instant, lastPage, near, pageOf } from "#tests/application/support/oracle";
import type { AnyQuery } from "#tests/application/support/queries";
import {
    aggregateAlias,
    aggregateFor,
    aggregateKind,
    applyRelated,
    columnDef,
    finalTree,
    generateCase,
    loadedFor,
    oracleFor,
    refusedLoadMissing,
    relatedItems,
    relationDef,
    rootItems,
    rootQuery,
    runLoad,
    runRead,
    runRelatedRead,
    sortItems,
    TABLE_DEFS,
    totalOrder,
    writtenCase,
    type AggregateNode,
    type Item,
    type LoadNode,
    type Oracle,
    type OrderSpec,
    type PivotColumn,
    type RelationCase,
    type TableName,
    type ValueKind
} from "#tests/application/support/relations";

/*
 * Generated relation loads over the application data set. Each case makes a random tree of relations from its own seed
 * (with() paths and closures, the aggregates at every level, the existence filters, load and the load* methods,
 * related() queries and plain() reads), runs it, and holds every model of every loaded tree up against the oracle's:
 * which related models each parent has and in what order, their attributes, their pivot values, their counts and
 * sums, and that nothing else is loaded.
 *
 * FOLIO_FUZZ_SEED picks the seed (1 by default) and FOLIO_FUZZ_CASES the number of cases (150 by default). A failing
 * case prints its seed and number, the folio code it ran, the root query's SQL, its tree and what differed;
 * `-t "case 17$"` runs that case alone. The default run leaves out the shapes below that are known to fail;
 * FOLIO_FUZZ_ALL=1 runs them too. A shape the database itself gets wrong, on the versions that do, is left out of
 * every run.
 */

const data = useApplicationData();

/** The seed the cases are made from. */
const SEED = Number(process.env.FOLIO_FUZZ_SEED ?? 1);

/** The number of cases. */
const CASES = Number(process.env.FOLIO_FUZZ_CASES ?? 150);

/**
 * The shapes the default run leaves out on every database, and why: folio's known bugs, each until it's fixed.
 */
const LEFT_OUT: Record<string, string> = {};

/** The shapes the default run leaves out on one database only, and why. */
const LEFT_OUT_ON: Partial<Record<DialectName, Record<string, string>>> = {};

/**
 * The shapes every run leaves out, FOLIO_FUZZ_ALL's included, where the database itself gives the wrong rows: found
 * before the first case, from the database's version.
 */
const DATABASE_BUGS: Record<string, string> = {};

/**
 * Whether a SQLite version gives the wrong rows for a top-level EXISTS with LIMIT and OFFSET: 3.51.0 brought an EXISTS
 * optimisation that later releases fix, and 3.51.2, the SQLite Node 24.14.1 bundles, is the one checked.
 */
function existsOffsetBroken(version: string): boolean {
    const [major, minor, patch] = version.split(".").map(Number);

    return major === 3 && minor === 51 && (patch ?? 0) <= 2;
}

/** The shapes this run leaves out, filled in before the first case. */
const FEATURES = new Set<string>();

beforeAll(async () => {
    if (dialect === "sqlite") {
        const { rows } = await sql<{ version: string }>`select sqlite_version() as version`.execute(db());
        const version = rows[0]!.version;

        if (existsOffsetBroken(version)) {
            DATABASE_BUGS["exists-with-offset"] = `SQLite ${version} applies the wrong offset to a query with a top-level EXISTS (a database bug)`;
        }
    }

    const known = process.env.FOLIO_FUZZ_ALL ? [] : [...Object.keys(LEFT_OUT), ...Object.keys(LEFT_OUT_ON[dialect] ?? {})];

    for (const name of [...known, ...Object.keys(DATABASE_BUGS)]) {
        FEATURES.add(name);
    }
});

/** The most differences one case reports. */
const MOST_DIFFERENCES = 12;

/** The most models one case checks in full, so a case over many rows stays quick. */
const MOST_CHECKED = 4000;

/**
 * The seed of one case: the run's seed and the case number, mixed.
 */
function caseSeed(seed: number, n: number): number {
    return (Math.imul(seed, 0x9e3779b1) ^ Math.imul(n, 0x85ebca6b)) >>> 0;
}

/** What a model should look like: its table, columns, aggregates, loaded relations and pivot. */
interface Shape {
    table: TableName;
    select: string[] | null;
    aggregates: AggregateNode[];
    nodes: LoadNode[];
    pivot: { accessor: string; columns: PivotColumn[] } | null;
}

/** How the checks read results: models or plain rows, hidden columns kept or not. */
interface Reading {
    oracle: Oracle;
    plain: boolean;
    hidden: boolean;
    checked: number;
}

/**
 * A value as a difference prints it.
 */
function shown(value: unknown): string {
    if (value instanceof Date) {
        return `Date(${value.toISOString()})`;
    }

    return value === undefined ? "undefined" : JSON.stringify(value);
}

/**
 * Two documents compared key by key.
 */
function sameDocument(actual: unknown, expected: unknown): boolean {
    if (Array.isArray(expected)) {
        return Array.isArray(actual) && actual.length === expected.length && expected.every((item, i) => sameDocument(actual[i], item));
    }

    if (expected !== null && typeof expected === "object") {
        if (actual === null || typeof actual !== "object" || Array.isArray(actual)) {
            return false;
        }

        const keys = Object.keys(expected);

        return (
            keys.length === Object.keys(actual).length &&
            keys.every((key) => sameDocument((actual as Record<string, unknown>)[key], (expected as Record<string, unknown>)[key]))
        );
    }

    return actual === expected;
}

/**
 * Whether a value is the one expected for its kind: numbers, text and booleans exactly, decimals as exact text, a
 * document key by key, a cast time or date as a Date at the same instant, an uncast time as the same instant in
 * whatever form, an average within a rounding error.
 */
function sameValue(kind: ValueKind | "avg", actual: unknown, expected: unknown): boolean {
    if (expected === null || expected === undefined) {
        return actual === null;
    }

    switch (kind) {
        case "json":
            return sameDocument(actual, expected);
        case "date":
        case "datetime":
            return actual instanceof Date && expected instanceof Date && actual.getTime() === expected.getTime();
        case "uncast":
            return instant(actual) === instant(expected);
        case "avg":
            return typeof actual === "number" && near(actual, expected as number);
        default:
            return actual === expected;
    }
}

/**
 * Note a difference between a value and the one expected.
 */
function compareValue(out: string[], what: string, kind: ValueKind | "avg", actual: unknown, expected: unknown): void {
    if (!sameValue(kind, actual, expected)) {
        out.push(`${what}: expected ${shown(expected)}, got ${shown(actual)}`);
    }
}

/**
 * Note how two sets of names differ.
 */
function compareNames(out: string[], what: string, actual: readonly string[], expected: readonly string[]): void {
    const missing = expected.filter((name) => !actual.includes(name));
    const extra = actual.filter((name) => !expected.includes(name));

    if (missing.length || extra.length) {
        out.push(`${what}: missing [${missing.join(", ")}], extra [${extra.join(", ")}]`);
    }
}

/**
 * Note how two lists of ids differ: their sizes, the ids missing, extra and repeated, and the first place their order
 * parts.
 */
function compareIds(out: string[], what: string, actual: readonly number[], expected: readonly number[]): void {
    if (actual.length === expected.length && actual.every((id, i) => id === expected[i])) {
        return;
    }

    const got = new Set(actual);
    const want = new Set(expected);
    const missing = expected.filter((id) => !got.has(id));
    const extra = actual.filter((id) => !want.has(id));
    const repeated = actual.filter((id, i) => actual.indexOf(id) !== i);
    const at = actual.findIndex((id, i) => id !== expected[i]);
    const parts = [`${what}: expected ${expected.length} ids, got ${actual.length}`];

    if (missing.length) {
        parts.push(`missing [${missing.slice(0, 15).join(", ")}${missing.length > 15 ? ", …" : ""}]`);
    }

    if (extra.length) {
        parts.push(`extra [${extra.slice(0, 15).join(", ")}${extra.length > 15 ? ", …" : ""}]`);
    }

    if (repeated.length) {
        parts.push(`repeated [${repeated.slice(0, 15).join(", ")}]`);
    }

    if (!missing.length && !extra.length && at >= 0) {
        parts.push(
            `order differs from position ${at}: expected ${expected.slice(at, at + 5).join(", ")}, got ${actual.slice(at, at + 5).join(", ")}`
        );
    }

    out.push(parts.join("; "));
}

/**
 * An attribute of a model or a property of a plain row.
 */
function read(model: AnyQuery, key: string, plain: boolean): unknown {
    return plain ? model[key] : model.getAttribute(key);
}

/**
 * The id of a model or a plain row.
 */
function idOf(model: AnyQuery): number {
    return model?.id as number;
}

/**
 * The ids of a list of items.
 */
function itemIds(list: readonly Item[]): number[] {
    return list.map((item) => (item.row as { id: number }).id);
}

/**
 * Check a list of related models against the items expected, in an order: exactly when the order tells every row
 * apart, otherwise the same ids, sorted the way the order's keys allow.
 */
function compareList(
    out: string[],
    what: string,
    reading: Reading,
    table: TableName,
    actual: readonly AnyQuery[],
    expected: Item[],
    keys: readonly OrderSpec[]
): void {
    const ids = actual.map(idOf);

    if (totalOrder(keys)) {
        compareIds(out, what, ids, itemIds(expected));

        return;
    }

    const byId = (list: number[]) => [...list].sort((a, b) => a - b);

    compareIds(out, `${what} (as a set)`, byId(ids), byId(itemIds(expected)));

    // the order's keys still sort what came back
    if (keys.length) {
        const items = new Map(expected.map((item) => [(item.row as { id: number }).id, item]));
        const found = ids.map((id) => items.get(id)).filter((item): item is Item => item !== undefined);
        const sorted = sortItems(reading.oracle, table, found, keys);
        const sameKeys = sorted.every((item, i) => keys.every((key) => sortKeyOf(table, key, item) === sortKeyOf(table, key, found[i]!)));

        if (!sameKeys) {
            out.push(`${what}: not in the order of ${keys.map((key) => `${key.pivot ? "pivot." : ""}${key.column} ${key.direction}`).join(", ")}`);
        }
    }
}

/**
 * An item's value for one order key, as text so two can be compared.
 */
function sortKeyOf(table: TableName, key: OrderSpec, item: Item): string {
    if (key.pivot) {
        return String(instant(item.link?.[key.column] ?? null));
    }

    return String(columnDef(table, key.column).sort!(item.row));
}

/**
 * The shape of the models a node loads under a parent of a table.
 */
function childShape(parentTable: TableName, node: LoadNode, target: Item | null): Shape {
    const rel = relationDef(parentTable, node.relation);
    const table = rel.target ?? target?.table ?? "posts";
    const type = table === "posts" ? "post" : "video";
    const morphNodes = rel.kind === "morphTo" ? (node.morph?.with[type] ?? []) : [];
    const morphCounts: AggregateNode[] =
        rel.kind === "morphTo"
            ? (node.morph?.counts[type] ?? []).map((name) => ({
                  fn: "count",
                  relation: name,
                  column: null,
                  alias: null,
                  filters: null,
                  generic: false
              }))
            : [];

    return {
        table,
        select: node.select,
        aggregates: [...node.aggregates, ...morphCounts],
        nodes: [...node.children, ...morphNodes],
        pivot: rel.pivot
    };
}

/**
 * The attribute names a model of a shape should have: its columns (the select's, or all of them, a plain row's hidden
 * ones left out) and its aggregates.
 */
function attributeNames(shape: Shape, reading: Reading): string[] {
    const table = TABLE_DEFS[shape.table];
    let columns = shape.select ?? table.columns.map((c) => c.name);

    if (reading.plain && !reading.hidden) {
        columns = columns.filter((c) => !table.hidden.includes(c));
    }

    return [...columns, ...shape.aggregates.map(aggregateAlias)];
}

/**
 * Check one model (or plain row) against its item: its attributes, aggregates and pivot, which relations are loaded,
 * and each loaded relation's models in turn.
 */
function checkModel(out: string[], where: string, reading: Reading, model: AnyQuery, item: Item, shape: Shape): void {
    if (out.length > MOST_DIFFERENCES * 4 || reading.checked++ > MOST_CHECKED) {
        return;
    }

    const table = TABLE_DEFS[shape.table];
    const attributes = attributeNames(shape, reading);
    const relations = [...shape.nodes.map((node) => node.relation), ...(shape.pivot ? [shape.pivot.accessor] : [])];

    // the model is the kind of row the item is (a morphTo's target is a post or a video)
    if (!reading.plain && model.getTable() !== shape.table) {
        out.push(`${where}: expected a ${shape.table} model, got ${model.getTable()}`);

        return;
    }

    if (reading.plain) {
        compareNames(out, `${where} keys`, Object.keys(model), [...attributes, ...relations]);
    } else {
        compareNames(out, `${where} attributes`, Object.keys(model.getAttributes()), attributes);
        compareNames(out, `${where} relations`, Object.keys(model.getRelations()), relations);
    }

    for (const name of shape.select ?? table.columns.map((c) => c.name)) {
        if (reading.plain && !reading.hidden && table.hidden.includes(name)) {
            continue;
        }

        const col = columnDef(shape.table, name);

        compareValue(out, `${where}.${name}`, col.kind, read(model, name, reading.plain), col.value(item.row));
    }

    for (const node of shape.aggregates) {
        const alias = aggregateAlias(node);

        compareValue(
            out,
            `${where}.${alias}`,
            aggregateKind(shape.table, node),
            read(model, alias, reading.plain),
            aggregateFor(reading.oracle, item, node)
        );
    }

    if (shape.pivot) {
        checkPivot(
            out,
            `${where}.${shape.pivot.accessor}`,
            reading,
            reading.plain ? model[shape.pivot.accessor] : model.getRelation(shape.pivot.accessor),
            item,
            shape.pivot.columns
        );
    }

    for (const node of shape.nodes) {
        const value = reading.plain ? model[node.relation] : model.getRelation(node.relation);

        checkLoaded(out, `${where}.${node.relation}`, reading, value, item, shape.table, node);
    }
}

/**
 * Check a model's pivot against the link it was reached through.
 */
function checkPivot(out: string[], where: string, reading: Reading, pivot: AnyQuery, item: Item, columns: readonly PivotColumn[]): void {
    if (!pivot || typeof pivot !== "object") {
        out.push(`${where}: expected a pivot, got ${shown(pivot)}`);

        return;
    }

    const attributes = reading.plain ? pivot : pivot.getAttributes();

    compareNames(
        out,
        `${where} columns`,
        Object.keys(attributes),
        columns.map((c) => c.name)
    );

    for (const col of columns) {
        compareValue(out, `${where}.${col.name}`, col.kind, attributes[col.name], item.link?.[col.name] ?? null);
    }
}

/**
 * Check what a node loaded onto one parent: the related models, in order, each checked in turn.
 */
function checkLoaded(out: string[], where: string, reading: Reading, value: AnyQuery, parent: Item, parentTable: TableName, node: LoadNode): void {
    const loaded = loadedFor(reading.oracle, parent, node);

    if (!loaded.many) {
        if (loaded.item === null || value === null || value === undefined) {
            if ((loaded.item === null) !== (value === null)) {
                out.push(
                    `${where}: expected ${loaded.item ? `${loaded.item.table} ${(loaded.item.row as { id: number }).id}` : "null"}, got ${shown(value === null || value === undefined ? value : idOf(value))}`
                );
            }

            return;
        }

        if (idOf(value) !== (loaded.item.row as { id: number }).id) {
            out.push(`${where}: expected id ${(loaded.item.row as { id: number }).id}, got ${idOf(value)}`);

            return;
        }

        checkModel(out, where, reading, value, loaded.item, childShape(parentTable, node, loaded.item));

        return;
    }

    if (!Array.isArray(value)) {
        out.push(`${where}: expected a list, got ${shown(value)}`);

        return;
    }

    const rel = relationDef(parentTable, node.relation);

    compareList(out, where, reading, rel.target!, value, loaded.items, loaded.keys);

    const items = new Map(loaded.items.map((item) => [(item.row as { id: number }).id, item]));
    const shape = childShape(parentTable, node, null);

    for (const model of value) {
        const item = items.get(idOf(model));

        if (item) {
            checkModel(out, `${where}[${idOf(model)}]`, reading, model, item, shape);
        }
    }
}

/**
 * The shape of the root models.
 */
function rootShape(c: RelationCase): Shape {
    return {
        table: c.root,
        select: c.select,
        aggregates: c.mode === "load" ? (c.load?.aggregates ?? []) : c.aggregates,
        nodes: finalTree(c),
        pivot: null
    };
}

/**
 * Check a list of root models against the items expected: in the case's order, or as a set without one.
 */
function checkRoots(out: string[], what: string, reading: Reading, c: RelationCase, models: readonly AnyQuery[], expected: Item[]): void {
    const ids = models.map(idOf);

    if (c.orders.length) {
        compareIds(out, what, ids, itemIds(expected));
    } else {
        compareIds(
            out,
            what,
            [...ids].sort((a, b) => a - b),
            itemIds(expected)
        );
    }

    const items = new Map(expected.map((item) => [(item.row as { id: number }).id, item]));
    const shape = rootShape(c);

    for (const model of models) {
        const item = items.get(idOf(model));

        if (item) {
            checkModel(out, `${c.root} ${idOf(model)}`, reading, model, item, shape);
        }
    }
}

/**
 * Check one root model (or none) against the item expected.
 */
function checkOne(out: string[], what: string, reading: Reading, c: RelationCase, model: AnyQuery, expected: Item | null): void {
    if (!expected || !model) {
        if (Boolean(expected) !== Boolean(model)) {
            out.push(
                `${what}: expected ${expected ? `id ${(expected.row as { id: number }).id}` : "nothing"}, got ${model ? `id ${idOf(model)}` : shown(model)}`
            );
        }

        return;
    }

    compareIds(out, what, [idOf(model)], [(expected.row as { id: number }).id]);
    checkModel(out, `${c.root} ${idOf(model)}`, reading, model, expected, rootShape(c));
}

/**
 * The SQL a case's root query (or related() query) sends, for the report.
 */
const sqlOf = new Map<RelationCase, string>();

/**
 * Run a case's root read, the load step and the checks.
 */
async function checkRoot(out: string[], c: RelationCase, reading: Reading): Promise<void> {
    const expected = rootItems(reading.oracle, c);
    const query = rootQuery(c);

    sqlOf.set(c, query.toSql());

    const result: AnyQuery = await runRead(query, c.read);

    if (c.load && result) {
        const target = c.read.type === "paginate" ? result.items() : result;
        const models: AnyQuery[] = typeof target.getKey === "function" ? [target] : [...target];
        const ids = new Set(models.map(idOf));

        // loadMissing() under a relation loaded already whose select left out the key a relation asked for under it
        // reads: folio refuses the load (the models were read without the key) rather than load nothing. That's the
        // right answer, so the case expects the refusal, and there's nothing loaded to check after it.
        if (
            refusedLoadMissing(
                reading.oracle,
                c,
                expected.filter((item) => ids.has((item.row as { id: number }).id))
            )
        ) {
            const refusal = await runLoad(target, c).then(
                () => null,
                (error: Error) => error.message
            );

            if (!refusal || !/which the select left out/.test(refusal)) {
                out.push(
                    `loadMissing() should refuse a load onto models read without its key, and ${refusal ? `threw: ${refusal}` : "didn't throw"}`
                );
            }

            return;
        }

        await runLoad(target, c);
    }

    switch (c.read.type) {
        case "get":
            checkRoots(out, "get()", reading, c, [...result], expected);
            break;
        case "first":
            checkOne(out, "first()", reading, c, result, expected[0] ?? null);
            break;
        case "find": {
            const id = c.read.id;

            checkOne(out, `find(${id})`, reading, c, result, expected.find((item) => (item.row as { id: number }).id === id) ?? null);
            break;
        }
        case "paginate": {
            const { perPage, page } = c.read;

            compareValue(out, "paginate() total", "int", result.total, expected.length);
            compareValue(out, "paginate() lastPage", "int", result.lastPage, lastPage(expected.length, perPage));
            checkRoots(
                out,
                "paginate() items",
                reading,
                { ...c, orders: c.orders.length ? c.orders : [{ column: "id", direction: "asc", pivot: false, form: "orderBy", table: null }] },
                [...result.items()],
                pageOf(expected, page, perPage)
            );
            break;
        }
        case "limit": {
            const start = c.read.offset ?? 0;

            checkRoots(out, "limit()", reading, c, [...result], expected.slice(start, start + c.read.limit));
            break;
        }
    }
}

/**
 * Run a case's related() query and check what it read.
 */
async function checkRelated(out: string[], c: RelationCase, reading: Reading): Promise<void> {
    const step = c.related!;
    const rel = relationDef(c.root, step.relation);
    const Root = TABLE_DEFS[c.root].model;
    const parent = await (step.withTrashed ? Root.query().withTrashed() : Root.query()).findOrFail(step.parentId);
    const query = applyRelated(parent.related(step.relation), c);

    sqlOf.set(c, query.toSql());

    const rows = TABLE_DEFS[c.root].rows(data);
    const parentItem: Item = { table: c.root, row: rows.find((row) => (row as { id: number }).id === step.parentId)!, link: null };
    const result: AnyQuery = await runRelatedRead(query, step.read);
    let expected: Item[];
    let keys: OrderSpec[] = [];

    if (rel.kind === "morphTo") {
        expected = rel.items(parentItem, data);
    } else {
        keys = [...rel.order, ...step.orders];
        expected = sortItems(reading.oracle, rel.target!, relatedItems(reading.oracle, parentItem, step.relation, step.filters), keys);
    }

    const table = rel.target ?? expected[0]?.table ?? "posts";
    const node: LoadNode = {
        relation: step.relation,
        filters: step.filters,
        orders: step.orders,
        limit: null,
        select: null,
        selectForm: "list",
        aggregates: step.aggregates,
        children: step.tree,
        childForm: "dotted",
        morph: null,
        byWithWhereHas: false
    };
    const shape = childShape(c.root, node, expected[0] ?? null);
    const checkAll = (what: string, models: readonly AnyQuery[], wanted: Item[]) => {
        compareList(out, what, reading, table, models, wanted, keys);

        const items = new Map(wanted.map((item) => [(item.row as { id: number }).id, item]));

        for (const model of models) {
            const item = items.get(idOf(model));

            if (item) {
                checkModel(out, `${step.relation}[${idOf(model)}]`, reading, model, item, shape);
            }
        }
    };

    switch (step.read.type) {
        case "get":
            checkAll("get()", [...result], expected);
            break;
        case "first": {
            const wanted = expected[0] ?? null;

            if (!wanted || !result) {
                if (Boolean(wanted) !== Boolean(result)) {
                    out.push(
                        `first(): expected ${wanted ? `id ${(wanted.row as { id: number }).id}` : "nothing"}, got ${result ? `id ${idOf(result)}` : shown(result)}`
                    );
                }
            } else {
                checkAll("first()", [result], [wanted]);
            }

            break;
        }
        case "count":
            compareValue(out, "count()", "int", result, expected.length);
            break;
        case "exists":
            compareValue(out, "exists()", "bool", result, expected.length > 0);
            break;
        case "paginate": {
            const { perPage, page } = step.read;

            compareValue(out, "paginate() total", "int", result.total, expected.length);
            compareValue(out, "paginate() lastPage", "int", result.lastPage, lastPage(expected.length, perPage));
            checkAll("paginate() items", [...result.items()], pageOf(expected, page, perPage));
            break;
        }
        case "limit": {
            const start = step.read.offset ?? 0;

            checkAll("limit()", [...result], expected.slice(start, start + step.read.limit));
            break;
        }
    }
}

/**
 * Run a case and list every difference.
 */
async function check(c: RelationCase): Promise<string[]> {
    const out: string[] = [];
    const reading: Reading = { oracle: oracleFor(data, dialect), plain: c.mode === "plain", hidden: c.hidden, checked: 0 };

    if (c.mode === "related") {
        await checkRelated(out, c, reading);
    } else {
        await checkRoot(out, c, reading);
    }

    return out;
}

/**
 * Everything needed to look into a failing case: where it came from, the code it ran, its SQL, its tree and the
 * differences.
 */
function report(n: number, c: RelationCase, differences: readonly string[]): string {
    const listed = differences.slice(0, MOST_DIFFERENCES).map((line) => `  - ${line}`);

    if (differences.length > MOST_DIFFERENCES) {
        listed.push(`  - … and ${differences.length - MOST_DIFFERENCES} more`);
    }

    return [
        `${dialect}, FOLIO_FUZZ_SEED=${SEED}, case ${n} (run it alone with -t "case ${n}$")`,
        `code:\n${writtenCase(c)}`,
        `sql: ${sqlOf.get(c) ?? "(not built)"}`,
        `tree: ${JSON.stringify(c)}`,
        "differences:",
        ...listed
    ].join("\n");
}

describe(`generated relation loads on ${dialect}, seed ${SEED}`, () => {
    for (let n = 1; n <= CASES; n++) {
        it(`case ${n}`, async () => {
            const c = generateCase(new Random(caseSeed(SEED, n)), data, FEATURES, dialect);
            let differences: string[];

            try {
                differences = await check(c);
            } catch (error) {
                differences = [`threw ${(error as Error).stack ?? String(error)}`];
            }

            if (differences.length) {
                throw new Error(report(n, c, differences));
            }
        });
    }
});
