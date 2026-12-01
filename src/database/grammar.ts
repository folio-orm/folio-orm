import {
    MssqlAdapter,
    MysqlAdapter,
    PostgresAdapter,
    sql,
    SqliteAdapter,
    type DialectAdapter,
    type Expression,
    type RawBuilder,
    type SqlBool
} from "kysely";
import { sqliteDateTime } from "#src/database/node-sqlite";

/**
 * Everything the package writes differently per database, in one place. Kysely compiles the rest.
 */

export type DialectName = "postgres" | "mysql" | "sqlite" | "mssql";

/** A column, or any SQL expression standing for one. */
type Operand = Expression<unknown>;

export class Grammar {
    /**
     * The grammar of the database behind this Kysely adapter: one of Kysely's own adapters, or one whose class name
     * says its database (PGliteAdapter, PlanetScaleMysqlAdapter). Any other adapter is refused, naming it: folio
     * writes SQL for Postgres, MySQL, SQL Server and SQLite only, and another database's SQL would differ.
     */
    static for(adapter: DialectAdapter): Grammar {
        if (adapter instanceof PostgresAdapter) return new Grammar("postgres", adapter);
        if (adapter instanceof MysqlAdapter) return new Grammar("mysql", adapter);
        if (adapter instanceof SqliteAdapter) return new Grammar("sqlite", adapter);
        if (adapter instanceof MssqlAdapter) return new Grammar("mssql", adapter);
        const name = adapter.constructor.name.toLowerCase();
        if (name.includes("postgres") || name.includes("pglite")) return new Grammar("postgres", adapter);
        if (name.includes("mysql")) return new Grammar("mysql", adapter);
        if (name.includes("mssql")) return new Grammar("mssql", adapter);
        if (name.includes("sqlite")) return new Grammar("sqlite", adapter);

        throw new Error(
            `folio doesn't know the database of the Kysely adapter [${adapter.constructor.name}]. It supports Postgres, MySQL, SQL Server ` +
                "and SQLite: Kysely's PostgresAdapter, MysqlAdapter, MssqlAdapter and SqliteAdapter, or an adapter whose class name holds " +
                "postgres, pglite, mysql, mssql or sqlite."
        );
    }

    /**
     * A grammar for a dialect and its adapter.
     */
    constructor(dialect: DialectName, adapter: DialectAdapter) {
        this.dialect = dialect;
        this.adapter = adapter;
    }

    readonly dialect: DialectName;
    readonly adapter: DialectAdapter;

    /**
     * Whether inserts, updates and deletes can return the rows they wrote.
     */
    get supportsReturning(): boolean {
        return Boolean(this.adapter.supportsReturning);
    }

    /**
     * Whether inserts can return the rows they wrote through `output inserted.*` (SQL Server).
     */
    get supportsOutput(): boolean {
        return Boolean(this.adapter.supportsOutput);
    }

    /**
     * Whether `select … for update` / `for share` mean anything (SQLite locks the whole database instead).
     */
    get supportsLocks(): boolean {
        return this.dialect !== "sqlite";
    }

    /**
     * A value as this database's driver takes it: SQLite drivers bind neither booleans nor dates.
     */
    prepareValue(value: unknown): unknown {
        // a driver would write an invalid Date as NULL (MySQL) or fail on it later: it's refused here
        if (value instanceof Date && Number.isNaN(value.getTime())) {
            throw new Error("An invalid Date can't be written or compared: check the value the Date was made from.");
        }

        if (this.dialect !== "sqlite") {
            return value;
        }

        if (typeof value === "boolean") {
            return value ? 1 : 0;
        }

        if (value instanceof Date) {
            return sqliteDateTime(value);
        }

        return value;
    }

    /**
     * One part of a date or time column, for whereDate / whereDay / whereMonth / whereYear / whereTime: dates as
     * 'YYYY-MM-DD', times as 'HH:MM:SS', the others as numbers.
     */
    datePart(part: "date" | "day" | "month" | "year" | "time", column: Operand): RawBuilder<unknown> {
        switch (this.dialect) {
            case "postgres":
                if (part === "date") return sql`${column}::date`;
                if (part === "time") return sql`${column}::time`;
                return sql`extract(${sql.raw(part)} from ${column})`;
            case "mysql":
                return sql`${sql.raw(part)}(${column})`;
            case "sqlite": {
                const format = { date: "%Y-%m-%d", day: "%d", month: "%m", year: "%Y", time: "%H:%M:%S" }[part];
                const expr = sql`strftime(${sql.lit(format)}, ${column})`;
                return part === "date" || part === "time" ? expr : sql`cast(${expr} as integer)`;
            }
            case "mssql":
                if (part === "date") return sql`cast(${column} as date)`;
                if (part === "time") return sql`cast(${column} as time)`;
                return sql`${sql.raw(part)}(${column})`;
        }
    }

    /**
     * The value a date-part comparison is compared with, in the form datePart() produces.
     */
    datePartValue(part: "date" | "day" | "month" | "year" | "time", value: unknown): unknown {
        // folio stores times in UTC, so a Date's day and time are its UTC ones
        if (value instanceof Date) {
            const pad = (n: number) => String(n).padStart(2, "0");

            if (part === "date") {
                return `${value.getUTCFullYear()}-${pad(value.getUTCMonth() + 1)}-${pad(value.getUTCDate())}`;
            }

            if (part === "time") {
                return `${pad(value.getUTCHours())}:${pad(value.getUTCMinutes())}:${pad(value.getUTCSeconds())}`;
            }

            if (part === "day") {
                return value.getUTCDate();
            }

            if (part === "month") {
                return value.getUTCMonth() + 1;
            }

            return value.getUTCFullYear();
        }

        if (part === "day" || part === "month" || part === "year") {
            return Number(value);
        }

        return value;
    }

    /**
     * The value at a JSON path as text: `options->language`, `options->address->city`, `options->languages[1]`. The
     * path has at least one key: folio calls it only for a column written with `->`.
     */
    jsonValue(column: Operand, path: string[]): RawBuilder<unknown> {
        switch (this.dialect) {
            case "postgres":
                return this.pgArrows(column, path, true);
            case "mysql":
                return sql`json_unquote(json_extract(${column}, ${this.pathLiteral(path)}))`;
            case "sqlite":
                return sql`json_extract(${column}, ${this.pathLiteral(path)})`;
            case "mssql":
                return sql`json_value(${column}, ${this.pathLiteral(path)})`;
        }
    }

    /**
     * A JSON value compared with a number or a boolean, as the left side and the value to bind: the value at the path
     * by its type, not as text (Postgres compares jsonb, so 10 > 9; MySQL matches a JSON true; SQLite reads a value that
     * isn't a number as 0, as MySQL does; SQL Server compares numbers as floats, and a value that isn't one as NULL).
     */
    jsonTyped(column: Operand, path: string[], value: number | boolean): [RawBuilder<unknown>, unknown] {
        switch (this.dialect) {
            case "postgres":
                return [sql`(${this.pgArrows(column, path, false)})::jsonb`, sql`${JSON.stringify(value)}::jsonb`];
            case "mysql":
                return typeof value === "boolean"
                    ? [sql`json_extract(${column}, ${this.pathLiteral(path)})`, sql`cast(${String(value)} as json)`]
                    : [this.jsonValue(column, path), value];
            case "mssql":
                return typeof value === "boolean"
                    ? [this.jsonValue(column, path), String(value)]
                    : [sql`try_convert(float, ${this.jsonValue(column, path)})`, value];
            case "sqlite":
                return typeof value === "boolean"
                    ? [this.jsonValue(column, path), value]
                    : [sql`cast(${this.jsonValue(column, path)} as real)`, value];
        }
    }

    /**
     * Whether the value at a JSON path is null, or with `not` isn't: a JSON null, a missing key and a NULL document are
     * all null. MySQL's json_unquote reads a JSON null as the text 'null', so MySQL asks for its JSON type instead.
     */
    jsonNull(column: Operand, path: string[], not: boolean): RawBuilder<SqlBool> {
        if (this.dialect === "mysql") {
            return sql<SqlBool>`coalesce(json_type(json_extract(${column}, ${this.pathLiteral(path)})), 'NULL') ${sql.raw(not ? "<>" : "=")} 'NULL'`;
        }

        return sql<SqlBool>`${this.jsonValue(column, path)} ${sql.raw(not ? "is not null" : "is null")}`;
    }

    /**
     * The value at a JSON path to order by: by its type where the database can (jsonb on Postgres, json_extract on MySQL
     * and SQLite), so numbers sort as numbers; SQL Server's json_value is text.
     */
    jsonOrder(column: Operand, path: string[]): RawBuilder<unknown> {
        switch (this.dialect) {
            case "postgres":
                return sql`(${this.pgArrows(column, path, false)})::jsonb`;
            case "mysql":
                return sql`json_extract(${column}, ${this.pathLiteral(path)})`;
            default:
                return this.jsonValue(column, path);
        }
    }

    /**
     * The value a cursor holds for an order by a JSON path, from the row's document: the value at the path as
     * jsonOrder() gives it here, so the next page compares like with like. Postgres and MySQL order the JSON itself, so
     * the cursor holds its JSON text (`"dark"`, `10`, `null`); SQLite's json_extract gives text, a number, 1 or 0 for a
     * boolean and an object's JSON text; SQL Server's json_value gives text, and NULL for an object or a list. A path
     * that holds nothing is null everywhere. MySQL doesn't sort an object or a list, so a cursor at one is refused.
     */
    jsonCursorValue(document: unknown, path: string[]): unknown {
        let value: unknown = document;

        for (const part of pathParts(path)) {
            const list = Array.isArray(value);

            // a key names an object's member and an index a list's element, as the databases read a path
            if (value === null || typeof value !== "object" || list !== (typeof part === "number") || !(part in value)) {
                return null;
            }

            value = (value as Record<string | number, unknown>)[part];
        }

        if (value === undefined) {
            return null;
        }

        const nested = value !== null && typeof value === "object";

        switch (this.dialect) {
            case "postgres":
                return JSON.stringify(value);
            case "mysql":
                if (nested) {
                    throw new Error(
                        `cursorPaginate() can't page by the JSON path [${path.join("->")}] here: a row holds ${Array.isArray(value) ? "a list" : "an object"} there, which MySQL doesn't sort. Order by a path that holds a single value.`
                    );
                }

                return JSON.stringify(value);
            case "sqlite":
                if (typeof value === "boolean") {
                    return value ? 1 : 0;
                }

                return nested ? JSON.stringify(value) : value;
            case "mssql":
                if (nested || value === null) {
                    return null;
                }

                return typeof value === "string" ? value : JSON.stringify(value);
        }
    }

    /**
     * A JSON path's cursor value (jsonCursorValue), bound to compare with jsonOrder(): as jsonb on Postgres
     * (`?::jsonb`), as JSON on MySQL (`cast(? as json)`), as it is elsewhere.
     */
    jsonCursorBinding(value: unknown): unknown {
        switch (this.dialect) {
            case "postgres":
                return sql`${value}::jsonb`;
            case "mysql":
                return sql`cast(${value} as json)`;
            default:
                return value;
        }
    }

    /**
     * Whether the JSON at `column->path` contains `value`, in each database's own form: Postgres's `@>`, MySQL's
     * json_contains, and on SQLite and SQL Server the rows json_each and openjson read at the path (an array's
     * elements, an object's values, or the single value there), one of which must be each value looked for. A value,
     * or a list of values, in an array of values matches alike on every database; the docs list where they differ.
     * SQLite and SQL Server have no containment of one document in another, so an object or a nested list is refused
     * there, and so is an empty list. With `not`, the JSON must be there and not contain it: a missing document or
     * path matches neither form.
     */
    jsonContains(column: Operand, path: string[], value: unknown, not = false): RawBuilder<SqlBool> {
        const json = JSON.stringify(value);

        if (json === undefined) {
            throw new Error(`whereJsonContains() got ${String(value)} to look for: give a value JSON can hold.`);
        }

        switch (this.dialect) {
            case "postgres": {
                const target = path.length ? sql`(${this.pgArrows(column, path, false)})::jsonb` : sql`${column}::jsonb`;
                const contains = sql<SqlBool>`${target} @> ${json}::jsonb`;

                return not ? sql<SqlBool>`not ${contains}` : contains;
            }
            case "mysql": {
                const contains = path.length
                    ? sql<SqlBool>`json_contains(${column}, ${json}, ${this.pathLiteral(path)})`
                    : sql<SqlBool>`json_contains(${column}, ${json})`;

                return not ? sql<SqlBool>`not ${contains}` : contains;
            }
            case "sqlite": {
                const each = this.sqliteEach(column, path);
                const values = this.containedValues(value);
                const checks = values.map((v) => sql`exists (select 1 from ${each} where ${this.sqliteElement(v)})`);
                const contains = sql.join(checks, sql` and `);

                if (!not) {
                    return sql<SqlBool>`${contains}`;
                }

                const negated = checks.length > 1 ? sql`not (${contains})` : sql`not ${contains}`;

                return sql<SqlBool>`${this.sqliteType(column, path)} is not null and ${negated}`;
            }
            case "mssql": {
                const values = this.containedValues(value);
                const checks = values.map((v) => this.mssqlHolds(column, path, (row) => this.mssqlElement(v, row)));
                const contains = sql.join(checks, sql` and `);

                if (!not) {
                    return sql<SqlBool>`${contains}`;
                }

                // one check with a path is bracketed already (its two exists are joined by or)
                const negated = checks.length > 1 ? sql`not (${contains})` : sql`not ${contains}`;

                return sql<SqlBool>`${this.mssqlPresent(column, path)} and ${negated}`;
            }
        }
    }

    /**
     * Whether the JSON at `column` has the key or array index at `path` (even with a null value there), or with `not`,
     * hasn't.
     */
    jsonContainsKey(column: Operand, path: string[], not = false): RawBuilder<SqlBool> {
        switch (this.dialect) {
            case "postgres":
                return sql<SqlBool>`${this.pgArrows(column, path, false)} ${sql.raw(not ? "is null" : "is not null")}`;
            case "mysql": {
                const has = sql<SqlBool>`ifnull(json_contains_path(${column}, 'one', ${this.pathLiteral(path)}), 0)`;

                return not ? sql<SqlBool>`not ${has}` : has;
            }
            case "sqlite":
                return sql<SqlBool>`${this.sqliteType(column, path)} ${sql.raw(not ? "is null" : "is not null")}`;
            case "mssql": {
                const has = this.mssqlPresent(column, path);

                return not ? sql<SqlBool>`not ${has}` : has;
            }
        }
    }

    /**
     * Whether the JSON array at `column->path` shares at least one value with `values` (a single value there counts as
     * a list of one), as MySQL's json_overlaps decides. With `not`, the JSON must be there and share none.
     */
    jsonOverlaps(column: Operand, path: string[], values: readonly unknown[], not = false): RawBuilder<SqlBool> {
        const json = JSON.stringify(values);

        switch (this.dialect) {
            case "postgres": {
                // a jsonpath's [*] reads a single value as a list of one
                const elements = sql`jsonb_array_elements(jsonb_path_query_array(${column}::jsonb, ${sql.lit(`${this.jsonPath(path)}[*]`)}))`;
                const overlaps = sql<SqlBool>`exists (select 1 from ${elements} as ${sql.id("e")} where ${sql.id("e")} in (select jsonb_array_elements(${json}::jsonb)))`;

                if (!not) {
                    return overlaps;
                }

                const present = path.length ? this.pgArrows(column, path, false) : sql`${column}`;

                return sql<SqlBool>`${present} is not null and not ${overlaps}`;
            }
            case "mysql": {
                const at = path.length ? sql`json_extract(${column}, ${this.pathLiteral(path)})` : sql`${column}`;
                const overlaps = sql<SqlBool>`json_overlaps(${at}, cast(${json} as json))`;

                return not ? sql<SqlBool>`not ${overlaps}` : overlaps;
            }
            case "sqlite": {
                const a = sql.id("a");
                const b = sql.id("b");
                const overlaps = sql<SqlBool>`exists (select 1 from ${this.sqliteEach(column, path)} as ${a}, json_each(${json}) as ${b} where ${a}.${sql.id("value")} = ${b}.${sql.id("value")} and ${a}.${sql.id("type")} = ${b}.${sql.id("type")})`;

                return not ? sql<SqlBool>`${this.sqliteType(column, path)} is not null and not ${overlaps}` : overlaps;
            }
            case "mssql": {
                const given = sql`openjson(${json})`;
                const overlaps = this.mssqlHolds(
                    column,
                    path,
                    (row) =>
                        sql`exists (select 1 from ${given} as ${sql.id("b")} where ${sql.id("b")}.[value] = ${row}.[value] and ${sql.id("b")}.[type] = ${row}.[type])`
                );

                return not ? sql<SqlBool>`${this.mssqlPresent(column, path)} and not ${overlaps}` : overlaps;
            }
        }
    }

    /**
     * A JSON column with keys set inside it, for `update({ "settings->theme": "dark" })`: every other key is kept, and
     * a column with no document starts from `{}`. Each value is written as JSON, so strings, numbers, booleans, null,
     * arrays and objects keep their type. The parent of each key must already be there (all four databases only
     * create the last key of a path).
     */
    jsonSet(column: Operand, entries: readonly { path: string[]; value: unknown }[]): RawBuilder<unknown> {
        const encode = (value: unknown) => JSON.stringify(value === undefined ? null : value);
        // a Date goes into the document as its ISO text, as JSON.stringify writes it
        entries = entries.map(({ path, value }) => ({ path, value: value instanceof Date ? value.toISOString() : value }));

        switch (this.dialect) {
            case "postgres": {
                let doc = sql`coalesce(${column}::jsonb, '{}')`;

                for (const { path, value } of entries) {
                    doc = sql`jsonb_set(${doc}, ${sql.lit(this.pgPath(path))}, ${encode(value)}::jsonb)`;
                }

                return doc;
            }
            case "mysql": {
                const pairs = entries.map(({ path, value }) => sql`${this.pathLiteral(path)}, cast(${encode(value)} as json)`);

                return sql`json_set(coalesce(${column}, json_object()), ${sql.join(pairs)})`;
            }
            case "sqlite": {
                const pairs = entries.map(({ path, value }) => sql`${this.pathLiteral(path)}, json(${encode(value)})`);

                return sql`json_set(coalesce(${column}, '{}'), ${sql.join(pairs)})`;
            }
            case "mssql": {
                let doc = sql`coalesce(${column}, '{}')`;

                for (const { path, value } of entries) {
                    const at = this.jsonPath(path);

                    if (value === null || value === undefined) {
                        // json_modify deletes a key set to null: set the key first, then write null into it in strict mode
                        doc = sql`json_modify(json_modify(${doc}, ${sql.lit(at)}, ''), ${sql.lit(`strict ${at}`)}, null)`;
                        continue;
                    }

                    const written =
                        typeof value === "object"
                            ? sql`json_query(${encode(value)})`
                            : typeof value === "boolean"
                              ? sql`cast(${value ? 1 : 0} as bit)`
                              : sql`${value}`;

                    doc = sql`json_modify(${doc}, ${sql.lit(at)}, ${written})`;
                }

                return doc;
            }
        }
    }

    /**
     * The number of values at `column->path`, as MySQL's json_length counts them: an array's elements, an object's
     * keys, 1 for a single value; NULL when there's no document or path.
     */
    jsonLength(column: Operand, path: string[]): RawBuilder<number> {
        switch (this.dialect) {
            case "postgres":
                // a jsonpath's size() is 1 for a single value, and nothing for a missing path
                return sql<number>`jsonb_path_query_first(${column}::jsonb, ${sql.lit(`${this.jsonPath(path)}.size()`)})::int`;
            case "mysql":
                return path.length ? sql<number>`json_length(${column}, ${this.pathLiteral(path)})` : sql<number>`json_length(${column})`;
            case "sqlite":
                return sql<number>`case when ${this.sqliteType(column, path)} is not null then (select count(*) from ${this.sqliteEach(column, path)}) end`;
            case "mssql": {
                if (!path.length) {
                    return sql<number>`(select count(*) from openjson(${column}))`;
                }

                // the row of the value in its parent: an array or object counts its values, a single value is one
                const [parent, key] = this.mssqlParent(column, path);

                return sql<number>`(select case when [type] in (4, 5) then (select count(*) from openjson(${column}, ${this.pathLiteral(path)})) else 1 end from ${parent} where [key] = ${sql.lit(key)})`;
            }
        }
    }

    /**
     * `column in (?, ?, …)`, or `not in`. A list too long for one statement's bound values goes in as one value instead:
     * an array on Postgres (`= any(?)`), a JSON array on SQL Server (`openjson`) and SQLite (`json_each`). MySQL's
     * driver writes the values into the SQL text, so its list has no such limit.
     */
    inList(column: Operand, values: readonly unknown[], not: boolean): RawBuilder<SqlBool> {
        const long = values.length > (LONG_LIST[this.dialect] ?? Infinity);

        if (long && this.dialect === "postgres") {
            return not ? sql<SqlBool>`${column} <> all(${[...values]})` : sql<SqlBool>`${column} = any(${[...values]})`;
        }

        const op = sql.raw(not ? "not in" : "in");

        if (long && this.dialect === "mssql") {
            return sql<SqlBool>`${column} ${op} (select [value] from openjson(${JSON.stringify(values)}))`;
        }

        if (long && this.dialect === "sqlite") {
            return sql<SqlBool>`${column} ${op} (select ${sql.id("value")} from json_each(${JSON.stringify(values)}))`;
        }

        return sql<SqlBool>`${column} ${op} (${sql.join(values.map((value) => sql`${value}`))})`;
    }

    /**
     * A moment bound for a comparison with a column (wherePast, whereFuture). Postgres types a bare parameter as the
     * column it meets, so a date column would cut the moment to its day: there it is typed as `timestamptz`, and a date
     * is compared with the moment itself, as the other databases compare it.
     */
    instant(value: unknown): unknown {
        return this.dialect === "postgres" ? sql`${value}::timestamptz` : value;
    }

    /**
     * `column = value` where a NULL equals a NULL and differs from any value, so the comparison is true or false and
     * never unknown: Postgres `is not distinct from`, MySQL `<=>`, SQLite `is`, and SQL Server `exists (select column
     * intersect select ?)`, which reads the same on every version.
     */
    nullSafeEquals(column: Operand, value: unknown): RawBuilder<SqlBool> {
        switch (this.dialect) {
            case "postgres":
                return sql<SqlBool>`${column} is not distinct from ${value}`;
            case "mysql":
                return sql<SqlBool>`${column} <=> ${value}`;
            case "sqlite":
                return sql<SqlBool>`${column} is ${value}`;
            case "mssql":
                return sql<SqlBool>`exists (select ${column} intersect select ${value})`;
        }
    }

    /**
     * Random order (`inRandomOrder`), optionally seeded where the database allows it.
     */
    random(seed?: number | string): RawBuilder<unknown> {
        if (this.dialect === "mysql") return seed === undefined ? sql`rand()` : sql`rand(${seed})`;
        if (this.dialect === "mssql") return sql`newid()`;
        return sql`random()`;
    }

    /**
     * A LIKE match, the same on every database. In the pattern `%` and `_` are the wildcards, a backslash before `%`,
     * `_` or another backslash makes it literal, and every other character matches itself: `[`, `*`, `?` and a lone
     * backslash included. Without caseSensitive it ignores case the way the database folds it (Postgres ILIKE, MySQL's
     * collation, SQL Server's default collation; SQLite through lower(), which folio's SQLite connection makes
     * Unicode-aware). A JSON path on MySQL compares as binary text, so it goes through lower() there too.
     */
    like(column: Operand, value: string, caseSensitive: boolean, not: boolean, jsonPath = false): RawBuilder<SqlBool> {
        const tokens = likeTokens(value);
        const like = sql.raw(not ? "not like" : "like");

        switch (this.dialect) {
            case "postgres": {
                const pattern = likePattern(tokens, false);

                return caseSensitive
                    ? sql<SqlBool>`${column}::text ${like} ${pattern}`
                    : sql<SqlBool>`${column}::text ${sql.raw(not ? "not ilike" : "ilike")} ${pattern}`;
            }
            case "mysql": {
                const pattern = likePattern(tokens, false);

                if (caseSensitive) {
                    return sql<SqlBool>`${column} ${like} binary ${pattern}`;
                }

                return jsonPath ? sql<SqlBool>`lower(${column}) ${like} lower(${pattern})` : sql<SqlBool>`${column} ${like} ${pattern}`;
            }
            case "mssql": {
                // SQL Server has no escape of its own, and reads [ … ] as a class of characters
                const pattern = likePattern(tokens, true);
                const target = caseSensitive ? sql`${column} collate Latin1_General_CS_AS` : sql`${column}`;

                return sql<SqlBool>`${target} ${like} ${pattern} escape '\\'`;
            }
            case "sqlite": {
                if (caseSensitive) {
                    // GLOB matches case; its own wildcards in the text go in brackets, where they match themselves
                    return sql<SqlBool>`${column} ${sql.raw(not ? "not glob" : "glob")} ${globPattern(tokens)}`;
                }

                return sql<SqlBool>`lower(${column}) ${like} lower(${likePattern(tokens, false)}) escape '\\'`;
            }
        }
    }

    /**
     * Postgres arrows down a path: `"settings"->'outer'->>'a.b'`, an index as a number (`->1`). Each key is a quoted
     * literal, so commas, braces, dots and quotes in a key are just text. The last arrow is `->>` for the text.
     */
    private pgArrows(column: Operand, path: string[], text: boolean): RawBuilder<unknown> {
        const parts = pathParts(path);
        let expression = sql`${column}`;

        parts.forEach((part, index) => {
            const arrow = text && index === parts.length - 1 ? "->>" : "->";

            expression = sql`${expression}${sql.raw(arrow)}${sql.lit(part)}`;
        });

        return expression;
    }

    /**
     * SQLite's rows of the JSON at a path: `json_each("settings", '$."languages"')` (a single value is one row).
     */
    private sqliteEach(column: Operand, path: string[]): RawBuilder<unknown> {
        return path.length ? sql`json_each(${column}, ${this.pathLiteral(path)})` : sql`json_each(${column})`;
    }

    /**
     * SQLite's type of the JSON at a path, NULL when there's no document or path.
     */
    private sqliteType(column: Operand, path: string[]): RawBuilder<unknown> {
        return path.length ? sql`json_type(${column}, ${this.pathLiteral(path)})` : sql`json_type(${column})`;
    }

    /**
     * The values whereJsonContains() looks for on SQLite and SQL Server, which have no containment of one document in
     * another: one value, or each of a list. An object or a list inside the list is refused, and so is an empty list,
     * which no row of json_each or openjson can stand for.
     */
    private containedValues(value: unknown): unknown[] {
        const name = this.dialect === "mssql" ? "SQL Server" : "SQLite";
        const values = Array.isArray(value) ? value : [value];

        if (values.some((v) => v !== null && typeof v === "object")) {
            throw new Error(
                `whereJsonContains() with an object or a nested list needs JSON containment, which ${name} has no operator for. ` +
                    'Compare the keys instead: where("settings->theme", "dark").'
            );
        }

        if (!values.length) {
            throw new Error(
                `whereJsonContains() got an empty list, which ${name} can't look for: give at least one value, or check the ` +
                    "length with whereJsonLength()."
            );
        }

        return values;
    }

    /**
     * A json_each row's condition for one value: text and numbers by value (they stay apart), booleans and null by
     * type.
     */
    private sqliteElement(value: unknown): RawBuilder<unknown> {
        if (value === null) {
            return sql`${sql.id("type")} = 'null'`;
        }

        if (typeof value === "boolean") {
            return sql`${sql.id("type")} = ${sql.lit(value ? "true" : "false")}`;
        }

        return sql`${sql.id("value")} is ${value as string | number}`;
    }

    /**
     * An openjson row's condition for one value: its type (1 string, 2 number, 3 boolean, 0 null) and its text as
     * openjson gives it, compared by the column's collation.
     */
    private mssqlElement(value: unknown, row: RawBuilder<unknown>): RawBuilder<unknown> {
        if (value === null) {
            return sql`${row}.[type] = 0`;
        }

        if (typeof value === "boolean") {
            return sql`${row}.[type] = 3 and ${row}.[value] = ${value ? "true" : "false"}`;
        }

        if (typeof value === "number") {
            return sql`${row}.[type] = 2 and try_convert(float, ${row}.[value]) = ${value}`;
        }

        return sql`${row}.[type] = 1 and ${row}.[value] = ${String(value)}`;
    }

    /**
     * SQL Server's openjson rows of the parent of a path's last key, and that key: `openjson("settings")` and
     * `languages` for `settings->languages`.
     */
    private mssqlParent(column: Operand, path: string[]): [RawBuilder<unknown>, string] {
        const parts = pathParts(path);
        const parent = parts.slice(0, -1);
        const rows = parent.length ? sql`openjson(${column}, ${sql.lit(jsonPathOf(parent))})` : sql`openjson(${column})`;

        return [rows, String(parts[parts.length - 1])];
    }

    /**
     * Whether the value at a path is there (even as JSON null): its key in the parent's openjson rows.
     */
    private mssqlPresent(column: Operand, path: string[]): RawBuilder<SqlBool> {
        if (!path.length) {
            return sql<SqlBool>`${column} is not null`;
        }

        const [parent, key] = this.mssqlParent(column, path);

        return sql<SqlBool>`exists (select 1 from ${parent} where [key] = ${sql.lit(key)})`;
    }

    /**
     * Whether a condition holds for one of the values at a path on SQL Server: an element of the array there, or the
     * single value there (openjson reads no rows from a single value, so its row in the parent is checked).
     */
    private mssqlHolds(column: Operand, path: string[], condition: (row: RawBuilder<unknown>) => RawBuilder<unknown>): RawBuilder<SqlBool> {
        const a = sql.id("a");

        if (!path.length) {
            return sql<SqlBool>`exists (select 1 from openjson(${column}) as ${a} where ${condition(a)})`;
        }

        const [parent, key] = this.mssqlParent(column, path);

        return sql<SqlBool>`(exists (select 1 from openjson(${column}, ${this.pathLiteral(path)}) as ${a} where ${condition(a)}) or exists (select 1 from ${parent} as ${a} where ${a}.[key] = ${sql.lit(key)} and ${condition(a)}))`;
    }

    /**
     * A JSON path as a literal: `'$."languages"'`.
     */
    private pathLiteral(path: string[]): RawBuilder<unknown> {
        return sql.lit(this.jsonPath(path));
    }

    /**
     * A JSON path in MySQL / SQLite form: `$."a"."b"`, `$."items"[0]`.
     */
    private jsonPath(path: string[]): string {
        return jsonPathOf(pathParts(path));
    }

    /**
     * A Postgres path (a text array): `["address", "lines[0]"]` → `{"address","lines","0"}`, each key quoted.
     */
    private pgPath(path: string[]): string {
        return `{${pathParts(path)
            .map((part) => `"${String(part).replace(/(["\\])/g, "\\$1")}"`)
            .join(",")}}`;
    }
}

/** One piece of a LIKE pattern: a wildcard, or a character that matches itself. */
type LikeToken = { wildcard: "%" | "_" } | { literal: string };

/**
 * A LIKE pattern as wildcards and literal characters: `%` and `_` are wildcards, `\%`, `\_` and `\\` their literal
 * characters, and anything else, a lone backslash too, itself.
 */
function likeTokens(pattern: string): LikeToken[] {
    const tokens: LikeToken[] = [];

    for (let i = 0; i < pattern.length; i++) {
        const char = pattern[i]!;
        const next = pattern[i + 1];

        if (char === "\\" && (next === "%" || next === "_" || next === "\\")) {
            tokens.push({ literal: next });
            i++;
        } else if (char === "%" || char === "_") {
            tokens.push({ wildcard: char });
        } else {
            tokens.push({ literal: char });
        }
    }

    return tokens;
}

/**
 * A pattern for LIKE with `\` as its escape (the default on Postgres and MySQL, `escape '\'` on SQL Server and SQLite);
 * on SQL Server `[` is escaped too.
 */
function likePattern(tokens: LikeToken[], brackets: boolean): string {
    return tokens
        .map((token) => {
            if ("wildcard" in token) {
                return token.wildcard;
            }

            const special = token.literal === "%" || token.literal === "_" || token.literal === "\\" || (brackets && token.literal === "[");

            return special ? `\\${token.literal}` : token.literal;
        })
        .join("");
}

/**
 * The same match as a SQLite GLOB pattern: `*` and `?` for the wildcards, and GLOB's own `*`, `?` and `[` in the
 * text in brackets.
 */
function globPattern(tokens: LikeToken[]): string {
    return tokens
        .map((token) => {
            if ("wildcard" in token) {
                return token.wildcard === "%" ? "*" : "?";
            }

            return token.literal === "*" || token.literal === "?" || token.literal === "[" ? `[${token.literal}]` : token.literal;
        })
        .join("");
}

/**
 * The longest list `inList` binds value by value: SQL Server takes 2,100 bound values in one statement, SQLite 32,766
 * and Postgres 65,535, and the rest of the statement needs some too.
 */
const LONG_LIST: Partial<Record<string, number>> = { mssql: 1000, sqlite: 10000, postgres: 10000 };

/**
 * A path's keys and array indexes: `["items[0]", "tags"]` → `["items", 0, "tags"]`.
 */
function pathParts(path: string[]): (string | number)[] {
    return path.flatMap((segment) => {
        const index = /^(.*)\[(\d+)\]$/.exec(segment);

        if (!index) {
            return [segment];
        }

        return index[1] ? [index[1], Number(index[2])] : [Number(index[2])];
    });
}

/**
 * Keys and indexes as a JSON path (MySQL, SQLite, SQL Server and Postgres jsonpath all read it): `$."items"[0]."tags"`.
 */
function jsonPathOf(parts: (string | number)[]): string {
    return "$" + parts.map((part) => (typeof part === "number" ? `[${part}]` : `."${part.replace(/(["\\])/g, "\\$1")}"`)).join("");
}
