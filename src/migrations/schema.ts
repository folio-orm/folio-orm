import { createHash } from "node:crypto";
import { sql, type Kysely, type RawBuilder } from "kysely";
import type { DialectName } from "#src/database/grammar";
import { plural } from "#src/orm/relations/naming";

/*
 * Migrations' schema builder: `schema.create("accounts", (table) => { table.string("number", 10).unique(); })`. Columns
 * are NOT NULL unless `.nullable()`, and each column type becomes the right type on Postgres, MySQL and SQLite. The SQL
 * is Kysely's schema builder underneath; `schema.kysely` and `schema.raw()` are there for anything else.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a migration describes the schema of its own moment, untyped
type AnyKysely = Kysely<any>;

/** What a foreign key does when the row it points at is deleted or its key changes. */
export type ForeignAction = "cascade" | "set null" | "restrict" | "no action" | "set default";

/** A column type, per database. */
type TypeName =
    | "increments"
    | "bigIncrements"
    | "integer"
    | "bigInteger"
    | "smallInteger"
    | "float"
    | "double"
    | "decimal"
    | "string"
    | "char"
    | "text"
    | "boolean"
    | "date"
    | "time"
    | "timestamp"
    | "json"
    | "uuid"
    | "ulid"
    | "binary"
    | "enum";

/**
 * The SQL type of a column on one database.
 */
function sqlType(dialect: DialectName, column: TableColumn): string {
    if (dialect === "mssql") return sqlServerType(column);
    const { type, length, precision, scale, values } = column.settings;
    const pg = dialect === "postgres";
    const mysql = dialect === "mysql";
    const sqlite = dialect === "sqlite";
    switch (type) {
        case "increments":
            return pg ? "serial" : "integer";
        case "bigIncrements":
            return pg ? "bigserial" : sqlite ? "integer" : "bigint";
        case "integer":
            return "integer";
        case "bigInteger":
            return sqlite ? "integer" : "bigint";
        case "smallInteger":
            return sqlite ? "integer" : "smallint";
        case "float":
            return mysql ? "float" : "real";
        case "double":
            return pg ? "double precision" : mysql ? "double" : "real";
        case "decimal":
            return sqlite ? "numeric" : `decimal(${precision}, ${scale})`;
        case "string":
            return `varchar(${length ?? 255})`;
        case "char":
            return `char(${length ?? 255})`;
        case "text":
            return "text";
        case "boolean":
            return sqlite ? "integer" : "boolean";
        case "date":
            return sqlite ? "text" : "date";
        case "time":
            return sqlite ? "text" : "time";
        case "timestamp":
            if (sqlite) return "text";
            if (pg) return precision === undefined ? "timestamptz" : `timestamptz(${precision})`;
            return precision === undefined ? "datetime" : `datetime(${precision})`;
        case "json":
            return pg ? "jsonb" : mysql ? "json" : "text";
        case "uuid":
            return pg ? "uuid" : "char(36)";
        case "ulid":
            return "char(26)";
        case "binary":
            return pg ? "bytea" : "blob";
        case "enum":
            return mysql ? `enum(${(values ?? []).map(quote).join(", ")})` : `varchar(${length ?? 255})`;
    }
}

/**
 * The SQL type of a column on SQL Server. A uuid is char(36), kept as the text the model writes (uniqueidentifier reads
 * back in capitals).
 */
function sqlServerType(column: TableColumn): string {
    const { type, length, precision, scale } = column.settings;
    switch (type) {
        case "increments":
        case "integer":
            return "int";
        case "bigIncrements":
        case "bigInteger":
            return "bigint";
        case "smallInteger":
            return "smallint";
        case "float":
            return "real";
        case "double":
            return "float";
        case "decimal":
            return `decimal(${precision}, ${scale})`;
        case "string":
        case "enum":
            return `nvarchar(${length ?? 255})`;
        case "char":
            return `nchar(${length ?? 255})`;
        case "text":
        case "json":
            return "nvarchar(max)";
        case "boolean":
            return "bit";
        case "date":
            return "date";
        case "time":
            return "time";
        case "timestamp":
            return precision === undefined ? "datetimeoffset" : `datetimeoffset(${precision})`;
        case "uuid":
            return "char(36)";
        case "ulid":
            return "char(26)";
        case "binary":
            return "varbinary(max)";
    }
}

/**
 * Whether a default is a raw SQL expression (`sql\`…\``).
 */
function isRaw(value: unknown): value is RawBuilder<unknown> {
    return typeof value === "object" && value !== null && typeof (value as { toOperationNode?: unknown }).toOperationNode === "function";
}

/**
 * A string as a SQL literal.
 */
function quote(value: string | number): string {
    return typeof value === "number" ? String(value) : `'${value.replace(/'/g, "''")}'`;
}

/**
 * The current time as a column's default, for its type and database. MySQL takes CURRENT_TIMESTAMP on a datetime with
 * fractional seconds only at the same precision, and a date's or a time's only as an expression; SQL Server's
 * CURRENT_TIMESTAMP is the server's local time, so the UTC time stands in for it.
 */
function currentDefault(dialect: DialectName, column: TableColumn): RawBuilder<unknown> {
    const { type, precision } = column.settings;

    if (type === "date") {
        return dialect === "mssql" ? sql`cast(sysutcdatetime() as date)` : dialect === "mysql" ? sql`(CURRENT_DATE)` : sql`CURRENT_DATE`;
    }

    if (type === "time") {
        return dialect === "mssql" ? sql`cast(sysutcdatetime() as time)` : dialect === "mysql" ? sql`(CURRENT_TIME)` : sql`CURRENT_TIME`;
    }

    if (dialect === "mssql") {
        return sql`sysutcdatetime()`;
    }

    if (dialect === "mysql" && precision) {
        return sql.raw(`CURRENT_TIMESTAMP(${precision})`);
    }

    // SQLite's CURRENT_TIMESTAMP keeps seconds: a column with fractions takes the time with milliseconds
    if (dialect === "sqlite" && precision) {
        return sql`(strftime('%Y-%m-%d %H:%M:%f', 'now'))`;
    }

    return sql`CURRENT_TIMESTAMP`;
}

/**
 * A column's default as it goes into its definition: SQL Server's bit default as 1 or 0, and on MySQL a JSON, text or
 * binary column's default as an expression (`('{}')`), the only default MySQL takes on them.
 */
function defaultOf(dialect: DialectName, column: TableColumn): unknown {
    const s = column.settings;

    if (s.current) {
        return currentDefault(dialect, column);
    }

    if (dialect === "mssql" && typeof s.defaultValue === "boolean") {
        return Number(s.defaultValue);
    }

    if (dialect === "mysql" && ["json", "text", "binary"].includes(s.type) && s.defaultValue !== null && !isRaw(s.defaultValue)) {
        return sql`(${sql.lit(s.defaultValue)})`;
    }

    return s.defaultValue;
}

/** The longest name an index or constraint folio names gets: Postgres's limit, one under MySQL's. */
const NAME_LIMIT = 63;

/**
 * The name of an index or constraint: `accounts_customer_id_status_index`, `accounts_number_unique`. A name past 63
 * characters keeps its start and its kind, with a hash of the whole name between them
 * (`slots_availability_identifier_of_the_location_3f9a1c2e_index`), so it fits every database and two long names
 * that start alike stay apart. The same columns always give the same name, so dropIndex(columns) finds it.
 */
export function indexName(table: string, columns: readonly string[], kind: "index" | "unique" | "foreign" | "primary"): string {
    const base = `${table}_${columns.join("_")}`.toLowerCase().replace(/[^a-z0-9_]/g, "_");
    const name = `${base}_${kind}`;

    if (name.length <= NAME_LIMIT) {
        return name;
    }

    const hash = createHash("sha1").update(name).digest("hex").slice(0, 8);
    const start = base.slice(0, NAME_LIMIT - kind.length - hash.length - 2).replace(/_+$/, "");

    return `${start}_${hash}_${kind}`;
}

/** One column's settings. */
type ColumnSettings = {
    name: string;
    type: TypeName;
    length?: number;
    precision?: number;
    scale?: number;
    values?: readonly (string | number)[];
    nullable: boolean;
    hasDefault: boolean;
    defaultValue?: unknown;
    /** useCurrent(): the default is the current time, written for the column's type and database. */
    current: boolean;
    primary: boolean;
    unique: boolean;
    /** unique(name): the name its unique index or constraint gets, in place of `table_column_unique`. */
    uniqueName?: string;
    index: boolean;
    unsigned: boolean;
    change: boolean;
};

/**
 * A column of a migration: `table.string("number", 10).unique()`. Each method returns the column, to chain.
 */
export class TableColumn {
    readonly settings: ColumnSettings;
    #table: Blueprint;

    /**
     * A column of `table` (the Blueprint's methods make them).
     */
    constructor(table: Blueprint, settings: Pick<ColumnSettings, "name" | "type"> & Partial<ColumnSettings>) {
        this.#table = table;
        this.settings = {
            nullable: false,
            hasDefault: false,
            current: false,
            primary: false,
            unique: false,
            index: false,
            unsigned: false,
            change: false,
            ...settings
        };
    }

    /**
     * The column can hold null (columns are NOT NULL otherwise).
     */
    nullable(nullable = true): this {
        this.settings.nullable = nullable;
        return this;
    }

    /**
     * The database fills the column with `value` when an insert leaves it out (a value, or `sql\`…\`` for an expression).
     */
    default(value: string | number | boolean | null | RawBuilder<unknown>): this {
        this.settings.hasDefault = true;
        this.settings.defaultValue = value;
        this.settings.current = false;
        return this;
    }

    /**
     * Defaults to the current time: CURRENT_TIMESTAMP, CURRENT_TIMESTAMP(3) for a timestamp with milliseconds on MySQL,
     * CURRENT_DATE for a date, and the UTC time on SQL Server (sysutcdatetime()).
     */
    useCurrent(): this {
        this.settings.hasDefault = true;
        this.settings.defaultValue = undefined;
        this.settings.current = true;
        return this;
    }

    /**
     * The table's primary key.
     */
    primary(): this {
        this.settings.primary = true;
        return this;
    }

    /**
     * No two rows may hold the same value: a unique constraint on Postgres and a unique index elsewhere, named
     * `table_column_unique` unless given a name.
     */
    unique(name?: string): this {
        this.settings.unique = true;
        this.settings.uniqueName = name;
        return this;
    }

    /**
     * An index on the column, named `table_column_index`.
     */
    index(): this {
        this.settings.index = true;
        return this;
    }

    /**
     * Unsigned (MySQL; other databases have no unsigned numbers and ignore it).
     */
    unsigned(): this {
        this.settings.unsigned = true;
        return this;
    }

    /**
     * A foreign key to `target`: `.references("customers.id")`.
     */
    references(target: string): ForeignKey {
        const [table, column] = target.includes(".") ? (target.split(".", 2) as [string, string]) : [target, "id"];
        return this.#table.foreign(this.settings.name).references(column).on(table);
    }

    /**
     * A foreign key to `table`'s `column`; without a table, the one the column's name points at (`customer_id` →
     * `customers`).
     */
    constrained(table?: string, column = "id"): ForeignKey {
        return this.references(`${table ?? plural(this.settings.name.replace(/_id$/, ""))}.${column}`);
    }

    /**
     * In `schema.table()`: change the existing column to this definition (type, nullability, default). Not on SQLite.
     */
    change(): this {
        this.settings.change = true;
        return this;
    }
}

/**
 * A foreign key: `table.foreign("customer_id").references("id").on("customers").onDelete("cascade")`.
 */
export class ForeignKey {
    readonly columns: readonly string[];
    targetTable = "";
    targetColumns: string[] = [];
    deleteAction?: ForeignAction;
    updateAction?: ForeignAction;
    name: string;

    /**
     * A foreign key of `table` on `columns`.
     */
    constructor(table: string, columns: readonly string[], name?: string) {
        this.columns = columns;
        this.name = name ?? indexName(table, columns, "foreign");
    }

    /**
     * The columns it points at: `references("id")` with on(), or `references("customers.id")` on its own.
     */
    references(columns: string | readonly string[]): this {
        if (typeof columns === "string" && columns.includes(".")) {
            const [table, column] = columns.split(".", 2) as [string, string];
            this.targetTable = table;
            this.targetColumns = [column];
        } else this.targetColumns = typeof columns === "string" ? [columns] : [...columns];
        return this;
    }

    /**
     * The table it points at.
     */
    on(table: string): this {
        this.targetTable = table;
        return this;
    }

    /**
     * What happens to these rows when the row they point at is deleted. SQL Server has no "restrict": there it is
     * written "no action", which refuses the delete at once all the same.
     */
    onDelete(action: ForeignAction): this {
        this.deleteAction = action;
        return this;
    }

    /**
     * What happens to these rows when the key they point at changes. SQL Server has no "restrict": there it is written
     * "no action", which refuses the change at once all the same.
     */
    onUpdate(action: ForeignAction): this {
        this.updateAction = action;
        return this;
    }

    /**
     * Deleting the row they point at deletes these rows too.
     */
    cascadeOnDelete(): this {
        return this.onDelete("cascade");
    }

    /**
     * Deleting the row they point at sets these columns to null.
     */
    nullOnDelete(): this {
        return this.onDelete("set null");
    }

    /**
     * The row they point at can't be deleted while these rows point at it (SQL Server's "no action", which has no
     * "restrict").
     */
    restrictOnDelete(): this {
        return this.onDelete("restrict");
    }
}

/** A SQL Server index on a column, as #indexesOn reads it to make it again. */
type SqlServerIndex = {
    name: string;
    unique: boolean;
    /** A unique constraint (dropped and added with alter table), not an index. */
    constraint: boolean;
    clustered: boolean;
    filter: string | null;
    keys: { name: string; descending: boolean }[];
    includes: string[];
};

/** A change to a table, in the order the migration wrote it. */
type Command =
    | { kind: "column"; column: TableColumn }
    | { kind: "dropColumn"; names: string[] }
    | { kind: "renameColumn"; from: string; to: string }
    | { kind: "index" | "unique"; columns: string[]; name: string; nullable?: boolean }
    | { kind: "primary"; columns: string[]; name: string }
    | { kind: "foreign"; key: ForeignKey }
    | { kind: "dropIndex" | "dropUnique" | "dropForeign"; name: string }
    | { kind: "dropPrimary"; name: string | null };

/**
 * The table a migration's closure describes: its columns, indexes and foreign keys, or (in `schema.table()`) the
 * changes to make to it.
 */
export class Blueprint {
    readonly name: string;
    readonly commands: Command[] = [];

    /**
     * The blueprint of `table`.
     */
    constructor(table: string) {
        this.name = table;
    }

    /**
     * A new column, recorded in order.
     */
    #column(name: string, type: TypeName, settings: Partial<ColumnSettings> = {}): TableColumn {
        const column = new TableColumn(this, { name, type, ...settings });
        this.commands.push({ kind: "column", column });
        return column;
    }

    /**
     * An auto-increment integer primary key (`id` unless named).
     */
    id(name = "id"): TableColumn {
        return this.#column(name, "increments", { primary: true });
    }

    /**
     * An auto-increment integer primary key.
     */
    increments(name: string): TableColumn {
        return this.#column(name, "increments", { primary: true });
    }

    /**
     * An auto-increment bigint primary key (Postgres returns bigint as text).
     */
    bigIncrements(name: string): TableColumn {
        return this.#column(name, "bigIncrements", { primary: true });
    }

    /**
     * An integer.
     */
    integer(name: string): TableColumn {
        return this.#column(name, "integer");
    }

    /**
     * A bigint (Postgres returns it as text).
     */
    bigInteger(name: string): TableColumn {
        return this.#column(name, "bigInteger");
    }

    /**
     * A smallint.
     */
    smallInteger(name: string): TableColumn {
        return this.#column(name, "smallInteger");
    }

    /**
     * A single-precision float (SQLite's real is double precision). MySQL sends one back with six significant digits:
     * 1234.567 reads back as 1234.57 there.
     */
    float(name: string): TableColumn {
        return this.#column(name, "float");
    }

    /**
     * A double-precision float.
     */
    double(name: string): TableColumn {
        return this.#column(name, "double");
    }

    /**
     * An exact decimal with `precision` digits, `scale` of them after the point: `decimal("balance", 20, 2)`.
     */
    decimal(name: string, precision = 8, scale = 2): TableColumn {
        return this.#column(name, "decimal", { precision, scale });
    }

    /**
     * Text up to `length` characters (varchar, 255 by default). SQLite doesn't enforce the length: it keeps longer
     * text as written.
     */
    string(name: string, length = 255): TableColumn {
        return this.#column(name, "string", { length });
    }

    /**
     * Text of `length` characters, padded with spaces to it on Postgres and SQL Server. SQLite doesn't enforce the
     * length: it keeps longer text as written, where the others refuse it.
     */
    char(name: string, length: number): TableColumn {
        return this.#column(name, "char", { length });
    }

    /**
     * Text of any length.
     */
    text(name: string): TableColumn {
        return this.#column(name, "text");
    }

    /**
     * true or false (an integer on SQLite).
     */
    boolean(name: string): TableColumn {
        return this.#column(name, "boolean");
    }

    /**
     * A calendar date.
     */
    date(name: string): TableColumn {
        return this.#column(name, "date");
    }

    /**
     * A time of day, read back as `HH:MM:SS` text with its fraction of a second when it has one. MySQL's time keeps
     * whole seconds: the fraction of a time written to it is cut.
     */
    time(name: string): TableColumn {
        return this.#column(name, "time");
    }

    /**
     * A date and time: timestamptz on Postgres, datetime on MySQL (`precision` digits of a second), text on SQLite.
     */
    timestamp(name: string, precision?: number): TableColumn {
        return this.#column(name, "timestamp", { precision });
    }

    /**
     * A date and time (the same as timestamp()).
     */
    dateTime(name: string, precision?: number): TableColumn {
        return this.timestamp(name, precision);
    }

    /**
     * A JSON document: jsonb on Postgres, json on MySQL, text on SQLite.
     */
    json(name: string): TableColumn {
        return this.#column(name, "json");
    }

    /**
     * A UUID: uuid on Postgres, char(36) elsewhere.
     */
    uuid(name: string): TableColumn {
        return this.#column(name, "uuid");
    }

    /**
     * A ULID, char(26). SQLite doesn't enforce the length: it keeps longer text as written.
     */
    ulid(name: string): TableColumn {
        return this.#column(name, "ulid");
    }

    /**
     * Bytes: bytea on Postgres, varbinary(max) on SQL Server, blob elsewhere, read back as a Buffer.
     */
    binary(name: string): TableColumn {
        return this.#column(name, "binary");
    }

    /**
     * One of `values`: an enum on MySQL, varchar with a check on the values elsewhere.
     */
    enum(name: string, values: readonly (string | number)[]): TableColumn {
        return this.#column(name, "enum", { values });
    }

    /**
     * An integer that points at another table's `id` (chain constrained() or references() for the foreign key).
     */
    foreignId(name: string): TableColumn {
        return this.#column(name, "integer");
    }

    /**
     * A UUID that points at another table's key (chain constrained() or references() for the foreign key).
     */
    foreignUuid(name: string): TableColumn {
        return this.#column(name, "uuid");
    }

    /**
     * created_at and updated_at (NOT NULL; `{ nullable: true }` when adding them to a table that has rows).
     */
    timestamps(options: { nullable?: boolean; precision?: number } = {}): void {
        this.timestamp("created_at", options.precision).nullable(options.nullable ?? false);
        this.timestamp("updated_at", options.precision).nullable(options.nullable ?? false);
    }

    /**
     * deleted_at, nullable, for soft deletes.
     */
    softDeletes(name = "deleted_at", precision?: number): TableColumn {
        return this.timestamp(name, precision).nullable();
    }

    /**
     * `${name}_type` and `${name}_id` (an integer), indexed together, for a polymorphic relation.
     */
    morphs(name: string, options: { nullable?: boolean; uuid?: boolean } = {}): void {
        this.string(`${name}_type`).nullable(options.nullable ?? false);
        (options.uuid ? this.uuid(`${name}_id`) : this.integer(`${name}_id`)).nullable(options.nullable ?? false);
        this.index([`${name}_type`, `${name}_id`]);
    }

    /**
     * A primary key over several columns.
     */
    primary(columns: string | readonly string[], name?: string): void {
        const list = typeof columns === "string" ? [columns] : [...columns];
        this.commands.push({ kind: "primary", columns: list, name: name ?? indexName(this.name, list, "primary") });
    }

    /**
     * No two rows may hold the same values in these columns: a unique constraint on Postgres and a unique index elsewhere,
     * named `table_columns_unique` unless given a name.
     */
    unique(columns: string | readonly string[], name?: string): void {
        const list = typeof columns === "string" ? [columns] : [...columns];
        this.commands.push({ kind: "unique", columns: list, name: name ?? indexName(this.name, list, "unique") });
    }

    /**
     * An index (`table_columns_index` unless named).
     */
    index(columns: string | readonly string[], name?: string): void {
        const list = typeof columns === "string" ? [columns] : [...columns];
        this.commands.push({ kind: "index", columns: list, name: name ?? indexName(this.name, list, "index") });
    }

    /**
     * A foreign key: `table.foreign("customer_id").references("customers.id").cascadeOnDelete()`.
     */
    foreign(columns: string | readonly string[], name?: string): ForeignKey {
        const key = new ForeignKey(this.name, typeof columns === "string" ? [columns] : [...columns], name);
        this.commands.push({ kind: "foreign", key });
        return key;
    }

    /**
     * Drop columns.
     */
    dropColumn(...names: (string | readonly string[])[]): void {
        this.commands.push({ kind: "dropColumn", names: names.flat() });
    }

    /**
     * Rename a column.
     */
    renameColumn(from: string, to: string): void {
        this.commands.push({ kind: "renameColumn", from, to });
    }

    /**
     * Drop an index, by its name or by its columns.
     */
    dropIndex(nameOrColumns: string | readonly string[]): void {
        this.commands.push({ kind: "dropIndex", name: this.#nameOf(nameOrColumns, "index") });
    }

    /**
     * Drop a unique index, by its name or by its columns.
     */
    dropUnique(nameOrColumns: string | readonly string[]): void {
        this.commands.push({ kind: "dropUnique", name: this.#nameOf(nameOrColumns, "unique") });
    }

    /**
     * Drop a foreign key, by its name or by its columns (not on SQLite).
     */
    dropForeign(nameOrColumns: string | readonly string[]): void {
        this.commands.push({ kind: "dropForeign", name: this.#nameOf(nameOrColumns, "foreign") });
    }

    /**
     * Drop the primary key: by its name, by its columns (the name primary() gives them), or with neither, the table's
     * primary key whatever its name (not on SQLite).
     */
    dropPrimary(nameOrColumns?: string | readonly string[]): void {
        this.commands.push({ kind: "dropPrimary", name: nameOrColumns === undefined ? null : this.#nameOf(nameOrColumns, "primary") });
    }

    /**
     * Drop created_at and updated_at.
     */
    dropTimestamps(): void {
        this.dropColumn("created_at", "updated_at");
    }

    /**
     * Drop deleted_at.
     */
    dropSoftDeletes(name = "deleted_at"): void {
        this.dropColumn(name);
    }

    /**
     * Drop a polymorphic relation's two columns and their index.
     */
    dropMorphs(name: string): void {
        this.dropIndex([`${name}_type`, `${name}_id`]);
        this.dropColumn(`${name}_type`, `${name}_id`);
    }

    /**
     * An index's name from its columns, or the name as given.
     */
    #nameOf(nameOrColumns: string | readonly string[], kind: "index" | "unique" | "foreign" | "primary"): string {
        return typeof nameOrColumns === "string" ? nameOrColumns : indexName(this.name, nameOrColumns, kind);
    }
}

/**
 * What a migration's up() and down() get: the schema builder, on the migration's transaction.
 */
export class Schema {
    readonly kysely: AnyKysely;
    readonly dialect: DialectName;

    /**
     * The schema builder of a connection (the Migrator makes one per migration, on its transaction).
     */
    constructor(kysely: AnyKysely, dialect: DialectName) {
        this.kysely = kysely;
        this.dialect = dialect;
    }

    /**
     * The migration's Kysely, as a migration written for Kysely directly reads it (`up({ context: db })`).
     */
    get context(): AnyKysely {
        return this.kysely;
    }

    /**
     * Create a table.
     */
    async create(table: string, build: (table: Blueprint) => void): Promise<void> {
        const blueprint = new Blueprint(table);
        build(blueprint);
        let query = this.kysely.schema.createTable(table);
        const after: Command[] = [];
        for (const command of blueprint.commands) {
            if (command.kind === "column") {
                const column = command.column;
                query = query.addColumn(column.settings.name, sql.raw(sqlType(this.dialect, column)), (c) => this.#define(c, column, "created"));
                after.push(...this.#columnIndexes(table, column));
            } else if (command.kind === "primary") query = query.addPrimaryKeyConstraint(command.name, command.columns as never);
            else if (command.kind === "foreign") {
                const key = command.key;
                query = query.addForeignKeyConstraint(key.name, key.columns as never, key.targetTable, key.targetColumns, (fk) =>
                    this.#withActions(fk, key)
                );
            } else after.push(command);
        }
        await query.execute();
        for (const command of after) await this.#run(table, command);
    }

    /**
     * Change a table: add, change, rename and drop columns, indexes and foreign keys, in the order written.
     */
    async table(table: string, build: (table: Blueprint) => void): Promise<void> {
        const blueprint = new Blueprint(table);
        build(blueprint);

        // SQLite can't add a column that is a primary key: refused before anything changes, not added without its key
        if (this.dialect === "sqlite") {
            const keyed = blueprint.commands.find((c) => c.kind === "column" && c.column.settings.primary && !c.column.settings.change);
            if (keyed?.kind === "column") {
                throw new Error(
                    `SQLite can't add a primary key to an existing table; create the table with it (the column [${keyed.column.settings.name}]).`
                );
            }
        }

        const deferred: Command[] = [];
        const inline = new Set<ForeignKey>();
        for (const command of blueprint.commands) {
            if (command.kind === "foreign" && inline.has(command.key)) continue;
            if (command.kind === "column" && this.dialect === "sqlite" && !command.column.settings.change) {
                // SQLite can't add a foreign key to a table, but takes one written into a new column
                const key = blueprint.commands.find(
                    (c): c is Extract<Command, { kind: "foreign" }> =>
                        c.kind === "foreign" && c.key.columns.length === 1 && c.key.columns[0] === command.column.settings.name
                )?.key;
                if (key) inline.add(key);
                await this.#addColumn(table, command.column, key);
            } else await this.#run(table, command);
            if (command.kind === "column") deferred.push(...this.#columnIndexes(table, command.column));
        }
        for (const command of deferred) await this.#run(table, command);
    }

    /**
     * Drop a table.
     */
    async drop(table: string): Promise<void> {
        await this.kysely.schema.dropTable(table).execute();
    }

    /**
     * Drop a table if it exists.
     */
    async dropIfExists(table: string): Promise<void> {
        await this.kysely.schema.dropTable(table).ifExists().execute();
    }

    /**
     * Rename a table.
     */
    async rename(from: string, to: string): Promise<void> {
        if (this.dialect === "mssql") await sql`exec sp_rename ${from}, ${to}`.execute(this.kysely);
        else await this.kysely.schema.alterTable(from).renameTo(to).execute();
    }

    /**
     * Whether a table exists.
     */
    async hasTable(table: string): Promise<boolean> {
        const query =
            this.dialect === "sqlite"
                ? sql`select 1 from sqlite_master where type = 'table' and name = ${table}`
                : this.dialect === "mysql"
                  ? sql`select 1 from information_schema.tables where table_schema = database() and table_name = ${table}`
                  : this.dialect === "mssql"
                    ? sql`select 1 from information_schema.tables where table_schema = schema_name() and table_name = ${table}`
                    : sql`select 1 from information_schema.tables where table_schema = current_schema() and table_name = ${table}`;
        return (await query.execute(this.kysely)).rows.length > 0;
    }

    /**
     * Whether a table has a column.
     */
    async hasColumn(table: string, column: string): Promise<boolean> {
        const query =
            this.dialect === "sqlite"
                ? sql`select 1 from pragma_table_info(${table}) where name = ${column}`
                : this.dialect === "mysql"
                  ? sql`select 1 from information_schema.columns where table_schema = database() and table_name = ${table} and column_name = ${column}`
                  : this.dialect === "mssql"
                    ? sql`select 1 from information_schema.columns where table_schema = schema_name() and table_name = ${table} and column_name = ${column}`
                    : sql`select 1 from information_schema.columns where table_schema = current_schema() and table_name = ${table} and column_name = ${column}`;
        return (await query.execute(this.kysely)).rows.length > 0;
    }

    /**
     * Run SQL as it is.
     */
    async raw(query: string | RawBuilder<unknown>): Promise<void> {
        await (typeof query === "string" ? sql.raw(query) : query).execute(this.kysely);
    }

    /**
     * Drop every table and view of the database, and on Postgres its types (enums, domains, ranges, composites) too
     * (migrate:fresh). A type an extension made stays, with its extension.
     */
    async dropAllTables(): Promise<void> {
        if (this.dialect === "postgres") {
            const views = await sql<{ name: string; materialized: boolean }>`
                select table_name as name, false as materialized from information_schema.views where table_schema = current_schema()
                union all
                select matviewname, true from pg_matviews where schemaname = current_schema()`.execute(this.kysely);

            for (const view of views.rows) {
                await sql`drop ${sql.raw(view.materialized ? "materialized view" : "view")} if exists ${sql.id(view.name)} cascade`.execute(
                    this.kysely
                );
            }

            const { rows } = await sql<{ name: string }>`
                select table_name as name from information_schema.tables
                where table_schema = current_schema() and table_type = 'BASE TABLE'`.execute(this.kysely);

            if (rows.length) {
                await sql`drop table if exists ${sql.join(rows.map((r) => sql.id(r.name)))} cascade`.execute(this.kysely);
            }

            const types = await sql<{ name: string; domain: boolean }>`
                select t.typname as name, t.typtype = 'd' as domain from pg_type t
                join pg_namespace n on n.oid = t.typnamespace
                left join pg_class c on c.oid = t.typrelid
                where n.nspname = current_schema()
                    and (t.typtype in ('e', 'd', 'r') or (t.typtype = 'c' and c.relkind = 'c'))
                    and not exists (select 1 from pg_depend d where d.objid = t.oid and d.deptype = 'e')`.execute(this.kysely);

            for (const type of types.rows) {
                await sql`drop ${sql.raw(type.domain ? "domain" : "type")} if exists ${sql.id(type.name)} cascade`.execute(this.kysely);
            }

            return;
        }

        if (this.dialect === "mysql") {
            // foreign_key_checks is per connection: every statement on one connection
            await this.kysely.connection().execute(async (db) => {
                const { rows } = await sql<{ name: string; is_view: number }>`
                    select table_name as name, table_type = 'VIEW' as is_view from information_schema.tables
                    where table_schema = database() and table_type in ('BASE TABLE', 'VIEW')`.execute(db);

                for (const row of rows.filter((r) => Number(r.is_view))) {
                    await sql`drop view if exists ${sql.id(row.name)}`.execute(db);
                }

                await sql`set foreign_key_checks = 0`.execute(db);

                try {
                    for (const row of rows.filter((r) => !Number(r.is_view))) {
                        await sql`drop table if exists ${sql.id(row.name)}`.execute(db);
                    }
                } finally {
                    await sql`set foreign_key_checks = 1`.execute(db);
                }
            });

            return;
        }

        if (this.dialect === "mssql") {
            // views first (a schema-bound one holds its tables), then foreign keys, so the tables can go in any order
            const views = await sql<{ name: string }>`select name from sys.views where schema_id = schema_id()`.execute(this.kysely);

            for (const view of views.rows) {
                await sql`drop view ${sql.table(view.name)}`.execute(this.kysely);
            }

            const keys = await sql<{ name: string; tbl: string }>`
                select f.name as name, t.name as tbl from sys.foreign_keys f join sys.tables t on f.parent_object_id = t.object_id
                where t.schema_id = schema_id()`.execute(this.kysely);

            for (const key of keys.rows) {
                await sql`alter table ${sql.table(key.tbl)} drop constraint ${sql.id(key.name)}`.execute(this.kysely);
            }

            const tables = await sql<{ name: string }>`select name from sys.tables where schema_id = schema_id()`.execute(this.kysely);

            for (const row of tables.rows) {
                await sql`drop table ${sql.table(row.name)}`.execute(this.kysely);
            }

            return;
        }

        const views = await sql<{ name: string }>`select name from sqlite_master where type = 'view'`.execute(this.kysely);

        for (const view of views.rows) {
            await sql`drop view if exists ${sql.id(view.name)}`.execute(this.kysely);
        }

        const { rows } = await sql<{ name: string }>`
            select name from sqlite_master where type = 'table' and name not like 'sqlite_%'`.execute(this.kysely);
        await sql`pragma foreign_keys = off`.execute(this.kysely);

        try {
            for (const row of rows) {
                await sql`drop table if exists ${sql.id(row.name)}`.execute(this.kysely);
            }
        } finally {
            await sql`pragma foreign_keys = on`.execute(this.kysely);
        }
    }

    /**
     * A column's definition: NOT NULL unless nullable, its default, its primary key, an enum's check. A column made in
     * create() or added in table() is a primary key when it says so; a changed one keeps the key it has.
     */
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Kysely's column builder
    #define(c: any, column: TableColumn, made: "created" | "added" | "changed"): any {
        const s = column.settings;
        let built = c;
        if (s.primary && made !== "changed") {
            built = built.primaryKey();
            if (s.type === "increments" || s.type === "bigIncrements") {
                if (this.dialect === "mssql") built = built.identity();
                else if (this.dialect !== "postgres") built = built.autoIncrement();
            }
        }
        if (!s.nullable) built = built.notNull();
        if (s.hasDefault) {
            built = built.defaultTo(defaultOf(this.dialect, column));
        }

        if (s.unsigned && this.dialect === "mysql") built = built.unsigned();
        if (s.type === "enum" && this.dialect !== "mysql") {
            built = built.check(sql`${sql.ref(s.name)} in (${sql.join((s.values ?? []).map((v) => sql.lit(v)))})`);
        }
        return built;
    }

    /**
     * The indexes a column asks for (`.unique()`, `.index()`), run after the column exists.
     */
    #columnIndexes(table: string, column: TableColumn): Command[] {
        const s = column.settings;
        const out: Command[] = [];
        if (s.unique) {
            out.push({ kind: "unique", columns: [s.name], name: s.uniqueName ?? indexName(table, [s.name], "unique"), nullable: s.nullable });
        }
        if (s.index) out.push({ kind: "index", columns: [s.name], name: indexName(table, [s.name], "index") });
        return out;
    }

    /**
     * Run one change to an existing table.
     */
    async #run(table: string, command: Command): Promise<void> {
        const schema = this.kysely.schema;
        switch (command.kind) {
            case "column":
                if (command.column.settings.change) return this.#change(table, command.column);
                return this.#addColumn(table, command.column);
            case "dropColumn":
                // the column's indexes go with it, as Postgres and MySQL drop them; SQL Server and SQLite refuse instead
                for (const name of command.names) {
                    if (this.dialect === "mssql") {
                        await this.#dropColumnConstraints(table, name);
                        await this.#dropIndexes(table, await this.#indexesOn(table, name));
                    }

                    if (this.dialect === "sqlite") {
                        await this.#dropSqliteIndexes(table, name);
                    }

                    await schema.alterTable(table).dropColumn(name).execute();
                }
                return;
            case "renameColumn":
                if (this.dialect === "mssql") await sql`exec sp_rename ${`${table}.${command.from}`}, ${command.to}, 'COLUMN'`.execute(this.kysely);
                else await schema.alterTable(table).renameColumn(command.from, command.to).execute();
                return;
            case "unique":
                // Postgres: a constraint, as a hand-written migration makes it there, so dropUnique() drops a constraint
                if (this.dialect === "postgres") {
                    await schema.alterTable(table).addUniqueConstraint(command.name, command.columns).execute();
                    return;
                }
            // falls through: elsewhere a unique index
            case "index": {
                let query = schema.createIndex(command.name).on(table).columns(command.columns);
                if (command.kind === "unique") query = query.unique();
                // a SQL Server unique index allows one null: a nullable unique column leaves its nulls out
                if (command.kind === "unique" && command.nullable && this.dialect === "mssql") {
                    for (const column of command.columns) query = query.where(sql.ref(column), "is not", null);
                }
                await query.execute();
                return;
            }
            case "primary":
                if (this.dialect === "sqlite") throw new Error("SQLite can't add a primary key to an existing table; create the table with it.");
                await schema.alterTable(table).addPrimaryKeyConstraint(command.name, command.columns).execute();
                return;
            case "foreign": {
                const key = command.key;
                if (this.dialect === "sqlite") {
                    throw new Error(
                        `SQLite can't add a foreign key to an existing table; create the table with it (foreign key on [${key.columns.join(", ")}]).`
                    );
                }
                await schema
                    .alterTable(table)
                    .addForeignKeyConstraint(key.name, [...key.columns], key.targetTable, key.targetColumns, (fk) => this.#withActions(fk, key))
                    .execute();
                return;
            }
            case "dropUnique":
                if (this.dialect === "postgres") {
                    await schema.alterTable(table).dropConstraint(command.name).execute();
                    return;
                }
            // falls through: elsewhere a unique index
            case "dropIndex": {
                let query = schema.dropIndex(command.name);
                if (this.dialect === "mysql" || this.dialect === "mssql") query = query.on(table);
                await query.execute();
                return;
            }
            case "dropForeign":
                if (this.dialect === "sqlite") throw new Error("SQLite can't drop a foreign key from an existing table.");
                if (this.dialect === "mysql")
                    await sql`alter table ${sql.table(table)} drop foreign key ${sql.id(command.name)}`.execute(this.kysely);
                else await schema.alterTable(table).dropConstraint(command.name).execute();
                return;
            case "dropPrimary":
                if (this.dialect === "sqlite") {
                    throw new Error("SQLite can't drop a primary key from an existing table; create the table without it.");
                }

                // MySQL's primary key has no name of its own
                if (this.dialect === "mysql") {
                    await sql`alter table ${sql.table(table)} drop primary key`.execute(this.kysely);
                    return;
                }

                await schema
                    .alterTable(table)
                    .dropConstraint(command.name ?? (await this.#primaryKeyName(table)))
                    .execute();
                return;
        }
    }

    /**
     * Postgres and SQL Server: the name of a table's primary key, which the database chose when the key came with its
     * column (`accounts_pkey`, `PK__accounts__...`). A table without one is refused.
     */
    async #primaryKeyName(table: string): Promise<string> {
        const query =
            this.dialect === "mssql"
                ? sql<{ name: string }>`select name from sys.key_constraints where parent_object_id = object_id(${table}) and type = 'PK'`
                : sql<{ name: string }>`select conname as name from pg_constraint where conrelid = cast(${table} as regclass) and contype = 'p'`;

        const { rows } = await query.execute(this.kysely);

        if (!rows[0]) {
            throw new Error(`The table [${table}] has no primary key to drop.`);
        }

        return rows[0].name;
    }

    /**
     * SQL Server: drop the default and check constraints that hang on a column, which stop it being dropped or changed.
     */
    async #dropColumnConstraints(table: string, column: string): Promise<void> {
        const { rows } = await sql<{ name: string }>`
            select d.name as name from sys.default_constraints d
            join sys.columns c on d.parent_object_id = c.object_id and d.parent_column_id = c.column_id
            where d.parent_object_id = object_id(${table}) and c.name = ${column}
            union all
            select k.name from sys.check_constraints k
            join sys.columns c on k.parent_object_id = c.object_id and k.parent_column_id = c.column_id
            where k.parent_object_id = object_id(${table}) and c.name = ${column}`.execute(this.kysely);
        for (const row of rows) await sql`alter table ${sql.table(table)} drop constraint ${sql.id(row.name)}`.execute(this.kysely);
    }

    /**
     * Add a column to an existing table, with a foreign key written into it (SQLite's only way to add one).
     */
    async #addColumn(table: string, column: TableColumn, key?: ForeignKey): Promise<void> {
        await this.kysely.schema
            .alterTable(table)
            .addColumn(column.settings.name, sql.raw(sqlType(this.dialect, column)), (c) => {
                let built = this.#define(c, column, "added");

                if (key) {
                    built = this.#withActions(built.references(`${key.targetTable}.${key.targetColumns[0]}`), key);
                }

                return built;
            })
            .execute();
    }

    /**
     * A foreign key's delete and update actions on its definition. SQL Server has no restrict: there it is no action,
     * which refuses the delete or the change at once all the same.
     */
    #withActions<B extends { onDelete(action: ForeignAction): B; onUpdate(action: ForeignAction): B }>(built: B, key: ForeignKey): B {
        const action = (value: ForeignAction): ForeignAction => (this.dialect === "mssql" && value === "restrict" ? "no action" : value);
        let out = built;

        if (key.deleteAction) {
            out = out.onDelete(action(key.deleteAction));
        }

        if (key.updateAction) {
            out = out.onUpdate(action(key.updateAction));
        }

        return out;
    }

    /**
     * SQL Server: the indexes (and unique constraints) that hold a column, with what it takes to make them again. The
     * primary key isn't among them: a column in it can't change.
     */
    async #indexesOn(table: string, column: string): Promise<SqlServerIndex[]> {
        const { rows } = await sql<{
            index_name: string;
            is_unique: boolean;
            is_unique_constraint: boolean;
            type_desc: string;
            filter_definition: string | null;
            column_name: string;
            is_descending_key: boolean;
            is_included_column: boolean;
        }>`
            select i.name as index_name, i.is_unique, i.is_unique_constraint, i.type_desc, i.filter_definition,
                c.name as column_name, ic.is_descending_key, ic.is_included_column
            from sys.indexes i
            join sys.index_columns ic on ic.object_id = i.object_id and ic.index_id = i.index_id
            join sys.columns c on c.object_id = ic.object_id and c.column_id = ic.column_id
            where i.object_id = object_id(${table}) and i.is_primary_key = 0 and i.type_desc in ('CLUSTERED', 'NONCLUSTERED')
                and exists (
                    select 1 from sys.index_columns x join sys.columns y on y.object_id = x.object_id and y.column_id = x.column_id
                    where x.object_id = i.object_id and x.index_id = i.index_id and y.name = ${column}
                )
            order by i.name, ic.is_included_column, ic.key_ordinal, ic.index_column_id`.execute(this.kysely);

        const indexes = new Map<string, SqlServerIndex>();

        for (const row of rows) {
            let index = indexes.get(row.index_name);

            if (!index) {
                index = {
                    name: row.index_name,
                    unique: Boolean(row.is_unique),
                    constraint: Boolean(row.is_unique_constraint),
                    clustered: row.type_desc === "CLUSTERED",
                    filter: row.filter_definition,
                    keys: [],
                    includes: []
                };
                indexes.set(row.index_name, index);
            }

            if (row.is_included_column) {
                index.includes.push(row.column_name);
            } else {
                index.keys.push({ name: row.column_name, descending: Boolean(row.is_descending_key) });
            }
        }

        return [...indexes.values()];
    }

    /**
     * SQL Server: drop indexes #indexesOn found.
     */
    async #dropIndexes(table: string, indexes: readonly SqlServerIndex[]): Promise<void> {
        for (const index of indexes) {
            if (index.constraint) {
                await sql`alter table ${sql.table(table)} drop constraint ${sql.id(index.name)}`.execute(this.kysely);
            } else {
                await sql`drop index ${sql.id(index.name)} on ${sql.table(table)}`.execute(this.kysely);
            }
        }
    }

    /**
     * SQL Server: make indexes #indexesOn found again, as they were.
     */
    async #createIndexes(table: string, indexes: readonly SqlServerIndex[]): Promise<void> {
        for (const index of indexes) {
            const kind = sql.raw(index.clustered ? "clustered" : "nonclustered");
            const keys = sql.join(index.keys.map((key) => (key.descending ? sql`${sql.id(key.name)} desc` : sql.id(key.name))));

            if (index.constraint) {
                await sql`alter table ${sql.table(table)} add constraint ${sql.id(index.name)} unique ${kind} (${keys})`.execute(this.kysely);
                continue;
            }

            const unique = sql.raw(index.unique ? "unique " : "");
            const includes = index.includes.length ? sql` include (${sql.join(index.includes.map((name) => sql.id(name)))})` : sql``;
            const filter = index.filter ? sql` where ${sql.raw(index.filter)}` : sql``;

            await sql`create ${unique}${kind} index ${sql.id(index.name)} on ${sql.table(table)} (${keys})${includes}${filter}`.execute(this.kysely);
        }
    }

    /**
     * SQLite: drop the indexes made with create index that hold a column, which stop it being dropped.
     */
    async #dropSqliteIndexes(table: string, column: string): Promise<void> {
        const { rows } = await sql<{ name: string }>`
            select il.name as name from pragma_index_list(${table}) il
            where il.origin = 'c' and exists (select 1 from pragma_index_info(il.name) ii where ii.name = ${column})`.execute(this.kysely);

        for (const row of rows) {
            await sql`drop index ${sql.id(row.name)}`.execute(this.kysely);
        }
    }

    /**
     * Change an existing column to a column's definition: its type, nullability, default and (for an enum) check.
     */
    async #change(table: string, column: TableColumn): Promise<void> {
        const s = column.settings;
        const type = sql.raw(sqlType(this.dialect, column));
        const enumCheck = () => sql`${sql.ref(s.name)} in (${sql.join((s.values ?? []).map((v) => sql.lit(v)))})`;

        if (this.dialect === "sqlite") throw new Error(`SQLite can't change a column ([${s.name}]); create a new table and copy the rows.`);

        if (this.dialect === "mssql") {
            // the column's default, checks and indexes go first, then the new type and nullability, then the new
            // default and check, then the indexes as they were
            const indexes = await this.#indexesOn(table, s.name);

            await this.#dropColumnConstraints(table, s.name);
            await this.#dropIndexes(table, indexes);
            await sql`alter table ${sql.table(table)} alter column ${sql.id(s.name)} ${type} ${sql.raw(s.nullable ? "null" : "not null")}`.execute(
                this.kysely
            );

            if (s.hasDefault) {
                const value = defaultOf(this.dialect, column);
                const literal = isRaw(value) ? value : sql.lit(value as string | number | null);
                await sql`alter table ${sql.table(table)} add default ${literal} for ${sql.id(s.name)}`.execute(this.kysely);
            }

            if (s.type === "enum") {
                await sql`alter table ${sql.table(table)} add check (${enumCheck()})`.execute(this.kysely);
            }

            await this.#createIndexes(table, indexes);
            return;
        }

        if (this.dialect === "mysql") {
            await this.kysely.schema
                .alterTable(table)
                .modifyColumn(s.name, type, (c) => this.#define(c, column, "changed"))
                .execute();
            return;
        }

        // Postgres: the old default may not convert to the new type, and the column's checks (an enum's names its old
        // values) belong to its old definition, so both go first; USING converts the rows' values
        const alter = (change: RawBuilder<unknown>) => sql`alter table ${sql.table(table)} ${change}`.execute(this.kysely);
        const ref = sql.ref(s.name);
        const relation = table
            .split(".")
            .map((part) => `"${part.replace(/"/g, '""')}"`)
            .join(".");
        const checks = await sql<{ name: string }>`
            select k.conname as name from pg_constraint k
            join pg_attribute a on a.attrelid = k.conrelid and a.attnum = k.conkey[1]
            where k.conrelid = cast(${relation} as regclass) and k.contype = 'c' and array_length(k.conkey, 1) = 1 and a.attname = ${s.name}`.execute(
            this.kysely
        );

        await alter(sql`alter column ${ref} drop default`);

        for (const check of checks.rows) {
            await alter(sql`drop constraint ${sql.id(check.name)}`);
        }

        await alter(sql`alter column ${ref} type ${type} using ${ref}::${type}`);
        await alter(sql`alter column ${ref} ${sql.raw(s.nullable ? "drop not null" : "set not null")}`);

        if (s.hasDefault) {
            await this.kysely.schema
                .alterTable(table)
                .alterColumn(s.name, (c) => c.setDefault(defaultOf(this.dialect, column) as never))
                .execute();
        }

        if (s.type === "enum") {
            await alter(sql`add check (${enumCheck()})`);
        }
    }
}
