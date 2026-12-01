/*
 * folio-orm: Active Record models for TypeScript over Kysely, typed from the columns each model describes (or from a
 * registered schema).
 */

// raw SQL pieces (`whereRaw(sql\`…\`)`), and the column types a schema interface is written with
export { sql } from "kysely";
export type { ColumnType, Generated } from "kysely";
export type { Register, Database, TableName, Attributes } from "#src/types";
export {
    addConnection,
    connection,
    db,
    transaction,
    afterCommit,
    outsideTransaction,
    transactionLevel,
    closeConnections,
    setDefaultConnection,
    getDefaultConnection,
    Connection,
    type TransactionOptions
} from "#src/database/connection";
export {
    type ConnectionConfig,
    type PostgresConfig,
    type MysqlConfig,
    type MssqlConfig,
    type SqliteConfig,
    type ReplicaConfig,
    type PoolConfig,
    type PoolStats,
    type SslConfig
} from "#src/database/drivers";
export { Grammar, type DialectName } from "#src/database/grammar";
export { NodeSqliteDatabase } from "#src/database/node-sqlite";
export { Model, type TableBase, type DefinedBase, type ClassOf } from "#src/orm/model";
export { column, Column, EnumColumn, type ColumnMap, type ColumnSettings, type RowOf } from "#src/orm/columns";
export { Builder, JoinClause, type Operator, type Key, type Selection, type PageInput } from "#src/orm/builder";
export { Collection } from "#src/orm/collection";
export { Relation } from "#src/orm/relations/relation";
export { BelongsTo } from "#src/orm/relations/belongs-to";
export { HasOne, HasMany, MorphOne, MorphMany } from "#src/orm/relations/has-one-or-many";
export { BelongsToMany, MorphToMany } from "#src/orm/relations/belongs-to-many";
export { HasOneThrough, HasManyThrough } from "#src/orm/relations/through";
export { MorphTo, MorphToConstraint } from "#src/orm/relations/morph-to";
export { Pivot, MorphPivot } from "#src/orm/relations/pivot";
export { morphMap, enforceMorphMap, requireMorphMap, getMorphedModel, clearMorphMap } from "#src/orm/relations/morph";
export type {
    RelationsOf,
    RelatedQuery,
    RelationClosure,
    PivotQuery,
    WithMap,
    InstanceOf,
    QueryOf,
    ModelClass,
    ResultOf,
    PlainRow
} from "#src/orm/relations/types";
export { EnumArrayCast, EnumValues, type CastsAttributes, type Castable, type CastDefinition, type BuiltInCast } from "#src/orm/casts/casts";
export { Hash, type Hasher } from "#src/orm/casts/hash";
export { Encrypter } from "#src/orm/casts/encrypter";
export type { Scope } from "#src/orm/concerns/scopes";
export type { ModelEvent, Observer, Listener } from "#src/orm/concerns/events";
export { uuidv7, ulid } from "#src/orm/concerns/unique-ids";
export { JsonResource, ResourceCollection, MissingValue, type Output } from "#src/orm/resources/json-resource";
export { Factory } from "#src/orm/factories/factory";
export { prune, type PruneOptions } from "#src/orm/prune";
export { Schema, Blueprint, TableColumn, ForeignKey, indexName, type ForeignAction } from "#src/migrations/schema";
export { Migrator, type MigratorOptions, type MigrationModule, type MigrationFile, type MigrationStatus } from "#src/migrations/migrator";
export { runCommand, makeMigration, makeModel, defineConfig, type FolioConfig } from "#src/migrations/cli";
export { LengthAwarePaginator, Paginator, CursorPaginator, Cursor, AbstractPaginator } from "#src/pagination/paginator";
export * from "#src/errors";
