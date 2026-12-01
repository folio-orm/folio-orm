import { sql } from "kysely";
import { dialect } from "#tests/support/db";
import { kysely } from "#tests/migrations/helpers";

/*
 * What the database itself says about a table the schema builder made: its columns' types, its indexes and its primary
 * key, read from each database's own catalog (pg_attribute, information_schema, sys.columns, pragma_table_info).
 */

/** One column as SQL Server's catalog lists it. */
type SqlServerColumn = { name: string; type: string; length: number };

/**
 * The type of each column of a table, in lower case, as the database reports it: `character(4)` on Postgres, `char(4)`
 * on MySQL and SQLite, `nchar(4)` on SQL Server.
 */
export async function columnTypes(table: string): Promise<Record<string, string>> {
    if (dialect === "mssql") {
        const { rows } = await sql<SqlServerColumn>`
            select c.name as name, t.name as type, c.max_length as length from sys.columns c
            join sys.types t on t.user_type_id = c.user_type_id
            where c.object_id = object_id(${table})`.execute(kysely());

        return Object.fromEntries(rows.map((row) => [row.name, sqlServerType(row)]));
    }

    const query =
        dialect === "postgres"
            ? sql<{ name: string; type: string }>`
                select a.attname as name, format_type(a.atttypid, a.atttypmod) as type from pg_attribute a
                where a.attrelid = cast(${table} as regclass) and a.attnum > 0 and not a.attisdropped`
            : dialect === "mysql"
              ? sql<{ name: string; type: string }>`
                select column_name as name, column_type as type from information_schema.columns
                where table_schema = database() and table_name = ${table}`
              : sql<{ name: string; type: string }>`select name, type from pragma_table_info(${table})`;

    const { rows } = await query.execute(kysely());

    return Object.fromEntries(rows.map((row) => [row.name, row.type.toLowerCase()]));
}

/**
 * A SQL Server column's type with its length: nchar's in characters (two bytes each), `max` for -1.
 */
function sqlServerType(column: SqlServerColumn): string {
    if (["char", "varchar", "binary", "varbinary"].includes(column.type)) {
        return `${column.type}(${column.length === -1 ? "max" : column.length})`;
    }

    if (["nchar", "nvarchar"].includes(column.type)) {
        return `${column.type}(${column.length === -1 ? "max" : column.length / 2})`;
    }

    return column.type;
}

/**
 * The names of a table's indexes, sorted (the primary key's included where the database lists it as an index).
 */
export async function indexNames(table: string): Promise<string[]> {
    const query =
        dialect === "postgres"
            ? sql<{ name: string }>`select indexname as name from pg_indexes where schemaname = current_schema() and tablename = ${table}`
            : dialect === "mysql"
              ? sql<{ name: string }>`
                select distinct index_name as name from information_schema.statistics
                where table_schema = database() and table_name = ${table}`
              : dialect === "mssql"
                ? sql<{ name: string }>`select name from sys.indexes where object_id = object_id(${table}) and name is not null`
                : sql<{ name: string }>`select name from pragma_index_list(${table})`;

    const { rows } = await query.execute(kysely());

    return rows.map((row) => row.name).sort();
}

/**
 * The columns of a table's primary key, sorted.
 */
export async function primaryKeyColumns(table: string): Promise<string[]> {
    const query =
        dialect === "postgres"
            ? sql<{ name: string }>`
                select a.attname as name from pg_index i
                join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
                where i.indrelid = cast(${table} as regclass) and i.indisprimary`
            : dialect === "mysql"
              ? sql<{ name: string }>`
                select column_name as name from information_schema.key_column_usage
                where table_schema = database() and table_name = ${table} and constraint_name = 'PRIMARY'`
              : dialect === "mssql"
                ? sql<{ name: string }>`
                    select c.name as name from sys.indexes i
                    join sys.index_columns ic on ic.object_id = i.object_id and ic.index_id = i.index_id
                    join sys.columns c on c.object_id = ic.object_id and c.column_id = ic.column_id
                    where i.object_id = object_id(${table}) and i.is_primary_key = 1`
                : sql<{ name: string }>`select name from pragma_table_info(${table}) where pk > 0`;

    const { rows } = await query.execute(kysely());

    return rows.map((row) => row.name).sort();
}

/**
 * Insert a row whose every column takes its default (the id included): MySQL takes `values ()`, the others `default
 * values`.
 */
export async function insertDefaults(table: string): Promise<void> {
    if (dialect === "mysql") {
        await kysely().insertInto(table).values({}).execute();

        return;
    }

    await kysely().insertInto(table).defaultValues().execute();
}

/**
 * The names of the database's views (on Postgres its materialized views too), sorted.
 */
export async function viewNames(): Promise<string[]> {
    const query =
        dialect === "postgres"
            ? sql<{ name: string }>`
                select table_name as name from information_schema.views where table_schema = current_schema()
                union all
                select matviewname from pg_matviews where schemaname = current_schema()`
            : dialect === "mysql"
              ? sql<{ name: string }>`select table_name as name from information_schema.views where table_schema = database()`
              : dialect === "mssql"
                ? sql<{ name: string }>`select name from sys.views where schema_id = schema_id()`
                : sql<{ name: string }>`select name from sqlite_master where type = 'view'`;

    const { rows } = await query.execute(kysely());

    return rows.map((row) => row.name).sort();
}

/**
 * The names of the database's tables, sorted (SQLite's own sqlite_ tables left out).
 */
export async function tableNames(): Promise<string[]> {
    const query =
        dialect === "postgres"
            ? sql<{ name: string }>`
                select table_name as name from information_schema.tables where table_schema = current_schema() and table_type = 'BASE TABLE'`
            : dialect === "mysql"
              ? sql<{ name: string }>`
                select table_name as name from information_schema.tables where table_schema = database() and table_type = 'BASE TABLE'`
              : dialect === "mssql"
                ? sql<{ name: string }>`select name from sys.tables where schema_id = schema_id()`
                : sql<{ name: string }>`select name from sqlite_master where type = 'table' and name not like 'sqlite_%'`;

    const { rows } = await query.execute(kysely());

    return rows.map((row) => row.name).sort();
}
