import { sql, type ColumnType, type Generated, type Kysely } from "kysely";
import type { DialectName } from "folio-orm";

/*
 * The test schema as a Kysely schema interface, and the tables for each database.
 */

type Timestamp = ColumnType<Date, Date | string, Date | string>;
type JsonValue = Record<string, unknown> | unknown[];
type Json = ColumnType<JsonValue | null, JsonValue | null, JsonValue | null>;

export interface DB {
    countries: { id: Generated<number>; name: string; code: string };
    users: {
        id: Generated<number>;
        name: string;
        email: string;
        password: string | null;
        country_id: number | null;
        settings: Json;
        is_admin: Generated<boolean>;
        votes: Generated<number>;
        balance: Generated<string>;
        status: Generated<string>;
        born_on: ColumnType<Date | null, Date | string | null, Date | string | null>;
        deleted_at: ColumnType<Date | null, Date | string | null, Date | string | null>;
        created_at: Timestamp;
        updated_at: Timestamp;
    };
    profiles: { id: Generated<number>; user_id: number; bio: string | null };
    posts: {
        id: Generated<number>;
        user_id: number;
        title: string;
        body: string | null;
        published_at: ColumnType<Date | null, Date | string | null, Date | string | null>;
        votes: Generated<number>;
        created_at: Timestamp;
        updated_at: Timestamp;
    };
    comments: {
        id: Generated<number>;
        commentable_type: string | null;
        commentable_id: number | null;
        user_id: number | null;
        body: string;
        created_at: Timestamp;
        updated_at: Timestamp;
    };
    videos: { id: Generated<number>; title: string; created_at: Timestamp; updated_at: Timestamp };
    images: { id: Generated<number>; imageable_type: string; imageable_id: number; url: string };
    tags: { id: Generated<number>; name: string };
    taggables: { tag_id: number; taggable_type: string; taggable_id: number };
    roles: { id: Generated<number>; name: string; created_at: Timestamp | null; updated_at: Timestamp | null };
    role_user: {
        user_id: number;
        role_id: number;
        expires_at: ColumnType<Date | null, Date | string | null, Date | string | null>;
        created_at: Timestamp | null;
        updated_at: Timestamp | null;
    };
    projects: { id: Generated<number>; name: string };
    environments: { id: Generated<number>; project_id: number; name: string };
    deployments: { id: Generated<number>; environment_id: number; commit_hash: string };
    mechanics: { id: Generated<number>; name: string };
    cars: { id: Generated<number>; mechanic_id: number; model: string };
    owners: { id: Generated<number>; car_id: number; name: string };
    orders: { id: Generated<number>; user_id: number; total: string; created_at: Timestamp; updated_at: Timestamp };
    items: { id: string; name: string; created_at: Timestamp; updated_at: Timestamp };
    vaults: { id: Generated<number>; secret: string | null; payload: string | null; pin: string | null };
    logs: { id: Generated<number>; message: string; created_at: Timestamp };
    employees: { id: Generated<number>; name: string; manager_id: number | null };
    shipments: {
        id: string;
        item_id: string;
        address_line: string | null;
        address_city: string | null;
        created_at: Timestamp;
        updated_at: Timestamp;
    };
}

declare module "folio-orm" {
    interface Register {
        database: DB;
    }
}

export const TABLES = Object.keys({
    countries: 1,
    users: 1,
    profiles: 1,
    posts: 1,
    comments: 1,
    videos: 1,
    images: 1,
    tags: 1,
    taggables: 1,
    roles: 1,
    role_user: 1,
    projects: 1,
    environments: 1,
    deployments: 1,
    mechanics: 1,
    cars: 1,
    owners: 1,
    orders: 1,
    items: 1,
    vaults: 1,
    logs: 1,
    employees: 1,
    shipments: 1
} satisfies Record<keyof DB, 1>) as (keyof DB)[];

/** Tables of models made by Model.define(), which describe their own columns: deliberately not in DB. */
export const DEFINED_TABLES = ["bank_customers", "bank_accounts"];

/**
 * Drop and create every test table on this database.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- schema building is untyped
export async function createSchema(db: Kysely<any>, dialect: DialectName): Promise<void> {
    for (const table of [...TABLES, ...DEFINED_TABLES].reverse()) await db.schema.dropTable(table).ifExists().execute();
    const mssql = dialect === "mssql";
    const text = mssql ? "nvarchar(max)" : "text";
    const json = dialect === "postgres" ? "jsonb" : dialect === "mysql" ? "json" : text;
    const bool = dialect === "sqlite" ? "integer" : mssql ? "bit" : "boolean";
    const stamp = dialect === "postgres" ? "timestamptz" : dialect === "mysql" ? "datetime" : mssql ? "datetimeoffset" : "text";
    const date = dialect === "sqlite" ? "text" : "date";
    const money = dialect === "sqlite" ? "numeric" : "decimal(20, 2)";
    const no = dialect === "sqlite" || mssql ? 0 : false;
    const id = (builder: ReturnType<typeof db.schema.createTable>) =>
        dialect === "postgres"
            ? builder.addColumn("id", "serial", (c) => c.primaryKey())
            : mssql
              ? builder.addColumn("id", "integer", (c) => c.identity().primaryKey())
              : builder.addColumn("id", "integer", (c) => c.primaryKey().autoIncrement());
    const timestamps = (builder: ReturnType<typeof db.schema.createTable>, nullable = false) =>
        builder
            .addColumn("created_at", sql.raw(stamp), (c) => (nullable ? c : c.notNull()))
            .addColumn("updated_at", sql.raw(stamp), (c) => (nullable ? c : c.notNull()));

    await id(db.schema.createTable("countries"))
        .addColumn("name", "varchar(255)", (c) => c.notNull())
        .addColumn("code", "varchar(10)", (c) => c.notNull())
        .execute();
    await timestamps(
        id(db.schema.createTable("users"))
            .addColumn("name", "varchar(255)", (c) => c.notNull())
            .addColumn("email", "varchar(255)", (c) => c.notNull().unique())
            .addColumn("password", "varchar(255)")
            .addColumn("country_id", "integer")
            .addColumn("settings", sql.raw(json))
            .addColumn("is_admin", sql.raw(bool), (c) => c.notNull().defaultTo(no))
            .addColumn("votes", "integer", (c) => c.notNull().defaultTo(0))
            .addColumn("balance", sql.raw(money), (c) => c.notNull().defaultTo(0))
            .addColumn("status", "varchar(20)", (c) => c.notNull().defaultTo("active"))
            .addColumn("born_on", sql.raw(date))
            .addColumn("deleted_at", sql.raw(stamp))
    ).execute();
    await id(db.schema.createTable("profiles"))
        .addColumn("user_id", "integer", (c) => c.notNull())
        .addColumn("bio", "varchar(255)")
        .execute();
    await timestamps(
        id(db.schema.createTable("posts"))
            .addColumn("user_id", "integer", (c) => c.notNull())
            .addColumn("title", "varchar(255)", (c) => c.notNull())
            .addColumn("body", sql.raw(text))
            .addColumn("published_at", sql.raw(stamp))
            .addColumn("votes", "integer", (c) => c.notNull().defaultTo(0))
    ).execute();
    await timestamps(
        id(db.schema.createTable("comments"))
            .addColumn("commentable_type", "varchar(100)")
            .addColumn("commentable_id", "integer")
            .addColumn("user_id", "integer")
            .addColumn("body", "varchar(255)", (c) => c.notNull())
    ).execute();
    await timestamps(id(db.schema.createTable("videos")).addColumn("title", "varchar(255)", (c) => c.notNull())).execute();
    await id(db.schema.createTable("images"))
        .addColumn("imageable_type", "varchar(100)", (c) => c.notNull())
        .addColumn("imageable_id", "integer", (c) => c.notNull())
        .addColumn("url", "varchar(255)", (c) => c.notNull())
        .execute();
    await id(db.schema.createTable("tags"))
        .addColumn("name", "varchar(100)", (c) => c.notNull())
        .execute();
    await db.schema
        .createTable("taggables")
        .addColumn("tag_id", "integer", (c) => c.notNull())
        .addColumn("taggable_type", "varchar(100)", (c) => c.notNull())
        .addColumn("taggable_id", "integer", (c) => c.notNull())
        .execute();
    await timestamps(
        id(db.schema.createTable("roles")).addColumn("name", "varchar(100)", (c) => c.notNull()),
        true
    ).execute();
    await timestamps(
        db.schema
            .createTable("role_user")
            .addColumn("user_id", "integer", (c) => c.notNull())
            .addColumn("role_id", "integer", (c) => c.notNull())
            .addColumn("expires_at", sql.raw(stamp))
            .addPrimaryKeyConstraint("role_user_pkey", ["user_id", "role_id"]),
        true
    ).execute();
    await id(db.schema.createTable("projects"))
        .addColumn("name", "varchar(100)", (c) => c.notNull())
        .execute();
    await id(db.schema.createTable("environments"))
        .addColumn("project_id", "integer", (c) => c.notNull())
        .addColumn("name", "varchar(100)", (c) => c.notNull())
        .execute();
    await id(db.schema.createTable("deployments"))
        .addColumn("environment_id", "integer", (c) => c.notNull())
        .addColumn("commit_hash", "varchar(100)", (c) => c.notNull())
        .execute();
    await id(db.schema.createTable("mechanics"))
        .addColumn("name", "varchar(100)", (c) => c.notNull())
        .execute();
    await id(db.schema.createTable("cars"))
        .addColumn("mechanic_id", "integer", (c) => c.notNull())
        .addColumn("model", "varchar(100)", (c) => c.notNull())
        .execute();
    await id(db.schema.createTable("owners"))
        .addColumn("car_id", "integer", (c) => c.notNull())
        .addColumn("name", "varchar(100)", (c) => c.notNull())
        .execute();
    await timestamps(
        id(db.schema.createTable("orders"))
            .addColumn("user_id", "integer", (c) => c.notNull())
            .addColumn("total", sql.raw(money), (c) => c.notNull())
    ).execute();
    await timestamps(
        db.schema
            .createTable("items")
            .addColumn("id", "varchar(36)", (c) => c.primaryKey())
            .addColumn("name", "varchar(100)", (c) => c.notNull())
    ).execute();
    await id(db.schema.createTable("vaults"))
        .addColumn("secret", sql.raw(text))
        .addColumn("payload", sql.raw(text))
        .addColumn("pin", "varchar(255)")
        .execute();
    await id(db.schema.createTable("logs"))
        .addColumn("message", "varchar(255)", (c) => c.notNull())
        .addColumn("created_at", sql.raw(stamp), (c) => c.notNull())
        .execute();
    await id(db.schema.createTable("employees"))
        .addColumn("name", "varchar(100)", (c) => c.notNull())
        .addColumn("manager_id", "integer")
        .execute();
    await timestamps(
        db.schema
            .createTable("shipments")
            .addColumn("id", "varchar(36)", (c) => c.primaryKey())
            .addColumn("item_id", "varchar(36)", (c) => c.notNull())
            .addColumn("address_line", "varchar(255)")
            .addColumn("address_city", "varchar(100)")
    ).execute();

    const uuid = dialect === "postgres" ? "uuid" : "varchar(36)";
    await timestamps(
        db.schema
            .createTable("bank_customers")
            .addColumn("id", uuid, (c) => c.primaryKey())
            .addColumn("name", "varchar(120)", (c) => c.notNull())
            .addColumn("email", "varchar(255)", (c) => c.notNull().unique())
            .addColumn("bvn", sql.raw(text))
            .addColumn("tier", "varchar(20)", (c) => c.notNull())
            .addColumn("settings", sql.raw(json))
            .addColumn("deleted_at", sql.raw(stamp))
    ).execute();
    await timestamps(
        id(db.schema.createTable("bank_accounts"))
            .addColumn("customer_id", uuid, (c) => c.notNull())
            .addColumn("number", "varchar(10)", (c) => c.notNull().unique())
            .addColumn("type", "varchar(20)", (c) => c.notNull())
            .addColumn("status", "varchar(20)", (c) => c.notNull())
            .addColumn("balance", sql.raw(money), (c) => c.notNull())
            .addColumn("is_dormant", sql.raw(bool), (c) => c.notNull())
            .addColumn("opened_on", sql.raw(date))
            .addColumn("pin", "varchar(255)")
            .addColumn("roles", sql.raw(json))
    ).execute();
}

/**
 * Empty every test table and restart its ids.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped maintenance
export async function truncate(db: Kysely<any>, dialect: DialectName): Promise<void> {
    if (dialect === "postgres") {
        await sql.raw(`truncate ${[...TABLES, ...DEFINED_TABLES].join(", ")} restart identity`).execute(db);
        return;
    }
    for (const table of [...TABLES, ...DEFINED_TABLES]) {
        if (dialect === "mysql" || dialect === "mssql") await sql.raw(`truncate table ${table}`).execute(db);
        else await sql.raw(`delete from ${table}`).execute(db);
    }
    if (dialect === "sqlite")
        await sql
            .raw("delete from sqlite_sequence")
            .execute(db)
            .catch(() => undefined);
}
