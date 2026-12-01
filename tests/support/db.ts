import { afterAll, beforeAll, beforeEach } from "vitest";
import { addConnection, closeConnections, connection, Encrypter, type ConnectionConfig, type DialectName } from "folio-orm";
import { createSchema, truncate } from "#tests/support/schema";

/*
 * The database the suite runs against: DB=postgres (default), mysql, mssql or sqlite. Local test databases only:
 * folio_orm_test on the local Postgres, MySQL and SQL Server servers, an in-memory SQLite database.
 */

export const dialect = (process.env.DB ?? "postgres") as DialectName;

/** The test database's name: folio_orm_test, or DB_NAME (so separate runs can use separate databases). */
const database = process.env.DB_NAME ?? "folio_orm_test";

/**
 * The connection settings for the chosen database.
 */
export function connectionConfig(): ConnectionConfig {
    if (dialect === "mysql") return { driver: "mysql", host: "localhost", user: "root", database, pool: { max: 5 } };
    if (dialect === "sqlite") return { driver: "sqlite", filename: ":memory:" };
    if (dialect === "mssql") {
        // a local SQL Server container, whose sa password is a throwaway test value. To make it and its database:
        //   docker run -d --name folio-mssql -e ACCEPT_EULA=Y -e MSSQL_PID=Developer -e MSSQL_SA_PASSWORD=Folio-test-Passw0rd \
        //     -p 1433:1433 mcr.microsoft.com/mssql/server:2022-latest
        //   docker exec folio-mssql /opt/mssql-tools18/bin/sqlcmd -S localhost -U sa -P Folio-test-Passw0rd -C \
        //     -Q "create database folio_orm_test"
        const password = process.env.MSSQL_PASSWORD ?? "Folio-test-Passw0rd";
        return { driver: "mssql", host: "localhost", user: "sa", password, database, ssl: false, pool: { max: 5 } };
    }
    return { driver: "postgres", database, pool: { max: 5 } };
}

/**
 * Connect, build the schema once per file and empty it before each test.
 */
export function useDatabase(): void {
    beforeAll(async () => {
        Encrypter.setKey(Buffer.alloc(32, 7));
        addConnection(connectionConfig());
        await createSchema(connection().kysely, dialect);
    });
    beforeEach(async () => {
        await truncate(connection().kysely, dialect);
    });
    afterAll(async () => {
        await closeConnections();
    });
}

/**
 * Connect only, for tests that build their own tables (the migrations' tests).
 */
export function useConnection(): void {
    beforeAll(() => {
        addConnection(connectionConfig());
    });
    afterAll(async () => {
        await closeConnections();
    });
}
