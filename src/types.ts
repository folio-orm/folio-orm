import type { Selectable } from "kysely";

/**
 * Where the application can tell the package its database schema, once. Models made with Model.define() carry their
 * own columns and don't need it; models made with Model.table() read their columns from it:
 *
 * ```ts
 * declare module "folio-orm" {
 *     interface Register {
 *         database: DB; // the Kysely schema interface
 *     }
 * }
 * ```
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- filled in by the application (module augmentation)
export interface Register {}

/** The application's schema, or a loose one before it registers its own. */
export type Database = Register extends { database: infer D } ? D : Record<string, Record<string, unknown>>;

/** Every table of the schema. */
export type TableName = keyof Database & string;

/** A schema table's columns as a read returns them (the attributes of a Model.table() model). */
export type Attributes<T extends TableName> = Selectable<Database[T]>;
