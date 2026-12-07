import {
    CompiledQuery,
    expressionBuilder,
    sql,
    type AliasedExpression,
    type Expression,
    type ExpressionBuilder,
    type Kysely,
    type OperationNode,
    type RawBuilder,
    type RawNode,
    type SelectQueryBuilder,
    type SqlBool
} from "kysely";
import { AsyncLocalStorage } from "node:async_hooks";
import { connection as getConnection, transaction, transactionLevel, type Connection } from "#src/database/connection";
import { Collection } from "#src/orm/collection";
import { globalScopesOf, scopeName, type Scope, type ScopeClosure } from "#src/orm/concerns/scopes";
import { MassAssignmentException, ModelNotFoundException, MultipleRecordsFoundException } from "#src/errors";
import { AbstractPaginator, Cursor, CursorPaginator, LengthAwarePaginator, Paginator } from "#src/pagination/paginator";
import type { Model } from "#src/orm/model";
import type { InstanceOf, ListOf, ModelClass, PlainMode, PlainRow, QueryOf, RelationClosure, ResultOf, WithMap } from "#src/orm/relations/types";
import { resolveCast, type CastDefinition } from "#src/orm/casts/casts";
import { copyValues } from "#src/orm/copy";

/*
 * The query builder: a model's query, built by chaining calls. It is mutable — each call changes the builder and
 * returns it — and records what it was asked for; the Kysely query is built when it runs, on
 * the connection's current transaction, with the model's global scopes applied at that moment.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the builder is generic over every table
type AnySelect = SelectQueryBuilder<any, any, any>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- see above
type AnyEb = ExpressionBuilder<any, any>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- see above
type AnyKysely = Kysely<any>;
type Bool = Expression<SqlBool>;
type Row = Record<string, unknown>;

/** Kysely's join methods, loosely typed for dynamic tables. */
type JoinOn = { on(fn: (eb: AnyEb) => Bool): JoinOn };
type AnyJoins = Record<"innerJoin" | "leftJoin" | "rightJoin", (table: unknown, fn: (join: JoinOn) => JoinOn) => AnySelect>;

/** A mass update or delete, as the write path adds its conditions, order and limit. */
type WriteQuery = {
    where(fn: (eb: AnyEb) => Bool): WriteQuery;
    orderBy(expression: Expression<unknown>, direction?: Direction): WriteQuery;
    limit(limit: number): WriteQuery;
    executeTakeFirst(): Promise<unknown>;
};

/** One join: its kind, and how it adds itself to a select (or to MySQL's update and delete, which join the same way). */
type JoinItem = { kind: "innerJoin" | "leftJoin" | "rightJoin" | "crossJoin"; apply: (qb: AnySelect) => AnySelect };

/**
 * A where condition, and how it joins the one before it. A group is a run of conditions folio keeps together (a scope,
 * a relation's definition, a whereHas closure): it gets brackets only where an OR inside it meets an AND outside it. A
 * sealed condition is one of a relation's own (its key and its definition): the conditions added after it never join
 * it with OR.
 */
type Term = { boolean: "and" | "or"; build: (eb: AnyEb) => Bool; group?: readonly Term[]; sealed?: true };

/** One selected item: every column of a table (`{ all }`), or an expression / column. */
type SelectItem = { all: string } | ((eb: AnyEb) => AliasedExpression<unknown, string> | RawBuilder<unknown> | string);

/**
 * One order: the expression and its direction (none for raw SQL, which carries its own), and the column it orders by
 * when it is one (cursorPaginate pages by those).
 */
type OrderItem = { expression: () => Expression<unknown>; column: string | null; direction: Direction | null };

/** The order, limit and offset of a query, or of a union's first member. */
type Page = { orders: OrderItem[]; limit: number | null; offset: number | null };

/** One relation to eager-load. */
export type EagerSpec = { path: string; constraint: ((query: never) => unknown) | null };

/** One aggregate subquery to select (withCount, withSum …). */
type AggregateSpec = {
    relation: string;
    alias: string;
    column: string | null;
    fn: "count" | "sum" | "avg" | "min" | "max" | "exists";
    constraint: ((query: never) => unknown) | null;
};

export type Operator =
    | "="
    | "<"
    | ">"
    | "<="
    | ">="
    | "<>"
    | "!="
    | "like"
    | "not like"
    | "ilike"
    | "not ilike"
    | "is"
    | "is not"
    | "is distinct from"
    | "is not distinct from"
    | "regexp"
    | "~"
    | "~*"
    | "!~"
    | "!~*"
    | "@>"
    | "<@"
    | "&&";

const OPERATORS = new Set<string>([
    "=",
    "<",
    ">",
    "<=",
    ">=",
    "<>",
    "!=",
    "like",
    "not like",
    "ilike",
    "not ilike",
    "is",
    "is not",
    "is distinct from",
    "is not distinct from",
    "regexp",
    "~",
    "~*",
    "!~",
    "!~*",
    "@>",
    "<@",
    "&&"
]);

/** What an in / not-in condition takes: a list of values, or a subquery. */
export type InSource<V> = readonly V[] | Subquery | AnySelect | RawBuilder<unknown>;

/** What select() takes: a column (`"title"`, `"posts.title as heading"`, `"posts.*"`), or an expression. */
export type Selection = string | AliasedExpression<unknown, string> | RawBuilder<unknown>;

/** A primary key value. */
export type Key = string | number;

type Direction = "asc" | "desc";

/** What paginate() takes: per page and page, or a validated query object (`{ page, per_page }`). */
export type PageInput = number | { page?: number; per_page?: number; perPage?: number } | undefined;

/** The page a paginate() call needs, and its options. */
export type PageOptions = { pageName?: string; path?: string; query?: Record<string, string | number> };

/** Set while a fromReplica() query loads its relations: their queries read from the replica too. */
const replicaReads = new AsyncLocalStorage<boolean>();

/** The loose model class the builder works with at run time. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- internal, see above
type ModelStatic = any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- internal, see above
type AnyModel = any;

/** Functions the relations module registers (it imports this one). */
export const relationHooks = {} as {
    eagerLoad(models: AnyModel[], specs: EagerSpec[], model: ModelStatic): Promise<void>;
    eagerLoadPlain(model: ModelStatic, rows: Row[], specs: EagerSpec[]): Promise<void>;
    stripHiddenPlain(model: ModelStatic, rows: Row[]): void;
    existence(
        builder: Builder<ModelClass>,
        relation: string,
        operator: string,
        count: number,
        boolean: "and" | "or",
        not: boolean,
        constraint: ((q: never) => unknown) | null
    ): void;
    aggregate(builder: Builder<ModelClass>, spec: AggregateSpec): AggregateSelect;
    relation(model: ModelStatic, name: string): unknown;
};

/**
 * One withCount / withSum … subquery: the select under its alias, and, where the select reads it in another form than
 * it compares (SQL Server's exact text of a decimal sum), the value to compare and order by.
 */
export type AggregateSelect = {
    select: (eb: AnyEb) => AliasedExpression<unknown, string>;
    value: ((eb: AnyEb) => Expression<unknown>) | null;
};

/** Any model's query used inside another (whereIn, whereExists, union, joinSub): anything that builds a subquery. */
export type Subquery = { toSubquery(eb: AnyEb, mode?: "select" | "exists"): AnySelect; toBase(): unknown };

/** A builder of any model, for code that works across models (relations, eager loading). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- see above
export type AnyBuilder = Builder<any>;

export class Builder<C extends ModelClass = ModelClass> {
    readonly model: C;
    #from: string;
    #alias: string | null = null;
    #connectionName: string | null;
    #wheres: Term[] = [];
    #joins: JoinItem[] = [];
    #selects: SelectItem[] | null = null;
    #extraSelects: ((eb: AnyEb) => AliasedExpression<unknown, string>)[] = [];
    #orders: OrderItem[] = [];
    #groups: Expression<unknown>[] = [];
    #havings: Term[] = [];
    #limit: number | null = null;
    #offset: number | null = null;
    #groupColumn: string | null = null;
    #distinct: boolean | string[] = false;
    #lock: ((qb: AnySelect) => AnySelect) | null = null;
    /** The lock as SQL Server writes it: a table hint. */
    #lockHint: string | null = null;
    #fromReplica = false;
    #unions: { query: Subquery | AnySelect; all: boolean }[] = [];
    #firstMember: Page | null = null;
    #modifiers: ((qb: AnySelect) => AnySelect)[] = [];
    #eager: EagerSpec[] = [];
    #aggregates: AggregateSpec[] = [];
    /** Each withCount / withSum … alias and how to build its subquery, so a condition on the alias can name it. */
    #aggregateSelects = new Map<string, AggregateSelect>();
    /** The query a where group's builder belongs to: a condition in the group on an alias names that query's subquery. */
    #outer: Builder<ModelClass> | null = null;
    /** Set by #overUnion(): the union this query reads its rows from, as a derived table under the model's name. */
    #source: Builder<ModelClass> | null = null;
    /** Attributes the query computes rather than reads from the table (counts, raw selects, subqueries). */
    #computed = new Set<string>();
    /** The withSum and withAvg aliases, read as numbers whatever form the driver gives them in. */
    #aggregateReads = new Map<string, "sum" | "avg">();
    /** Bare names a relation's join made ambiguous: in a where, they're the model's own columns (qualifyBareColumns). */
    #ambiguous: ReadonlySet<string> = new Set();
    #removedScopes = new Set<string>();
    #withoutScopes = false;
    /** Set by withoutTrashed() and onlyTrashed(): the soft-delete scope applies even when the other scopes are left out. */
    #keepSoftDeletes = false;
    /** Set by onlyTrashed(): the soft-delete scope keeps the trashed rows instead of leaving them out. */
    #onlyTrashed = false;
    /** The JSON paths the query groups by or is distinct on: an order on one sorts by the same value, as SQL needs. */
    #valuePaths = new Set<string>();
    /** Set by cursorPaginate() on a plain query: each plain row's row as the database gave it, for the cursor. */
    #rawRows: WeakMap<object, Row> | null = null;
    #scopesApplied = false;
    #casts: Record<string, CastDefinition> = {};
    #relation: { relation: unknown; parent: AnyModel } | null = null;
    #plain: { hidden: boolean } | null = null;
    #pendingAttributes: Record<string, unknown> = {};
    #writeCasts = true;
    #beforeQuery: ((query: Builder<ModelClass>) => unknown)[] = [];
    #afterQuery: ((models: AnyModel[]) => unknown)[] = [];

    /**
     * A query of a model class. Usually made by `Model.query()`; a custom builder (scopes) inherits this.
     */
    constructor(model: C) {
        this.model = model;
        const m = model as ModelStatic;
        m.bootIfNotBooted?.();
        this.#from = m.table;
        this.#connectionName = m.connection ?? null;
    }

    // ---------------------------------------------------------------- state

    /**
     * A copy of the builder: changing one leaves the other alone.
     */
    clone(): this {
        const copy = new (this.constructor as new (model: C) => this)(this.model);
        copy.#from = this.#from;
        copy.#alias = this.#alias;
        copy.#connectionName = this.#connectionName;
        copy.#wheres = [...this.#wheres];
        copy.#joins = [...this.#joins];
        copy.#ambiguous = this.#ambiguous;
        copy.#selects = this.#selects ? [...this.#selects] : null;
        copy.#extraSelects = [...this.#extraSelects];
        copy.#orders = [...this.#orders];
        copy.#groups = [...this.#groups];
        copy.#havings = [...this.#havings];
        copy.#limit = this.#limit;
        copy.#offset = this.#offset;
        copy.#groupColumn = this.#groupColumn;
        copy.#distinct = Array.isArray(this.#distinct) ? [...this.#distinct] : this.#distinct;
        copy.#lock = this.#lock;
        copy.#lockHint = this.#lockHint;
        copy.#fromReplica = this.#fromReplica;
        copy.#unions = [...this.#unions];
        copy.#firstMember = this.#firstMember;
        copy.#modifiers = [...this.#modifiers];
        copy.#eager = [...this.#eager];
        copy.#aggregates = [...this.#aggregates];
        copy.#aggregateSelects = new Map(this.#aggregateSelects);
        copy.#computed = new Set(this.#computed);
        copy.#aggregateReads = new Map(this.#aggregateReads);
        copy.#removedScopes = new Set(this.#removedScopes);
        copy.#withoutScopes = this.#withoutScopes;
        copy.#keepSoftDeletes = this.#keepSoftDeletes;
        copy.#onlyTrashed = this.#onlyTrashed;
        copy.#valuePaths = new Set(this.#valuePaths);
        copy.#scopesApplied = this.#scopesApplied;
        copy.#casts = { ...this.#casts };
        copy.#relation = this.#relation;
        copy.#plain = this.#plain;
        copy.#pendingAttributes = { ...this.#pendingAttributes };
        copy.#writeCasts = this.#writeCasts;
        copy.#beforeQuery = [...this.#beforeQuery];
        copy.#afterQuery = [...this.#afterQuery];
        copy.#source = this.#source;
        this.#copyOwnMethods(copy);
        return copy;
    }

    /**
     * Give another builder the methods this one carries of its own (a relation's: pivot filters, writes), so a copy, or
     * a where group's builder, offers what this query does.
     */
    #copyOwnMethods(target: object): void {
        for (const key of Object.getOwnPropertyNames(this)) {
            const descriptor = Object.getOwnPropertyDescriptor(this, key)!;

            if (!descriptor.enumerable && typeof descriptor.value === "function") {
                Object.defineProperty(target, key, descriptor);
            }
        }
    }

    /**
     * Run fn on the query just before each statement it sends: a select, an aggregate (count, sum …), exists, every
     * page of a paginator, chunk or lazy read, and a mass update or delete. It may add conditions, selects, joins …; its
     * conditions join the query's own, ahead of the global scopes. It runs on a copy, so the query itself is unchanged.
     */
    beforeQuery(fn: (query: this) => unknown): this {
        this.#beforeQuery.push(fn as unknown as (query: Builder<ModelClass>) => unknown);
        return this;
    }

    /**
     * Run fn on the models a select returned, before relations load. A value fn returns, anything but undefined,
     * becomes the result in their place: the next callback gets it, a list of models has its relations loaded, and
     * get() returns it (a list as a collection).
     */
    afterQuery(fn: (models: ResultOf<this>[]) => unknown): this {
        this.#afterQuery.push(fn as (models: AnyModel[]) => unknown);
        return this;
    }

    /**
     * The connection the query runs on.
     */
    getConnection(): Connection {
        return getConnection(this.#connectionName);
    }

    /**
     * Run the query on another connection.
     */
    on(connection: string): this {
        this.#connectionName = connection;
        return this;
    }

    /**
     * The table the query reads, with its alias (`users as u`) if it has one.
     */
    getFrom(): string {
        return this.#alias ? `${this.#from} as ${this.#alias}` : this.#from;
    }

    /**
     * The name columns of the model's table go by in this query: its alias, or the table.
     */
    tableName(): string {
        return this.#alias ?? this.#from;
    }

    /**
     * Read the model's table under an alias (`from("users as u")`), as relation subqueries on the same table do.
     */
    as(alias: string): this {
        this.#alias = alias;
        return this;
    }

    /**
     * A model column qualified with the table (or its alias): `name` → `users.name`; a column with a table stays as it
     * is. Its type is the column named with the model's table, which where(), orderBy() and the other conditions take
     * with the column's value type: `q.where(q.qualifyColumn("name"), "Ann")`.
     */
    qualifyColumn(column: string): string {
        return column.includes(".") ? column : `${this.tableName()}.${column}`;
    }

    /**
     * A relation that joins its pivot or intermediate table to this query names that table's columns, as far as folio
     * knows them. A bare name both tables have (the key, the timestamps, a declared attribute) then means the model's
     * own in a where and in a per-parent limit's order: `where("created_at")` on roles joined to role_user is
     * `roles.created_at`, as a query on roles alone reads it. Other bare names stay as written.
     */
    qualifyBareColumns(joinedColumns: Iterable<string>): this {
        const own = new Set(knownColumns(this.model as ModelStatic));

        this.#ambiguous = new Set([...this.#ambiguous, ...[...joinedColumns].filter((column) => own.has(column))]);

        return this;
    }

    /**
     * The relation this query belongs to (a relation query: `user.related("posts")`), if any.
     */
    getRelationContext(): { relation: unknown; parent: AnyModel } | null {
        return this.#relation;
    }

    /**
     * Mark the query as one relation's query for one parent (relations do this, once they've added the parent's key).
     * The conditions so far are sealed, so an orWhere chained on later stays inside the parent's rows.
     */
    setRelationContext(relation: unknown, parent: AnyModel): this {
        this.#relation = { relation, parent };
        this.#wheres = this.#wheres.map((term) => ({ ...term, sealed: true }));

        return this;
    }

    /**
     * Attributes every model this query creates gets, and conditions the query keeps, so it finds the models it makes:
     * `withAttributes({ status: "draft" })` adds `"posts"."status" = ?`, the column named with the table so a join
     * with a column of the same name is no trouble. With `asConditions` false, the attributes only go on the models.
     */
    withAttributes(attributes: Record<string, unknown>, asConditions = true): this {
        Object.assign(this.#pendingAttributes, attributes);

        if (asConditions) {
            for (const [key, value] of Object.entries(attributes)) {
                this.#addWhere("and", this.qualifyColumn(key), "=", value, "withAttributes");
            }
        }

        return this;
    }

    /**
     * Write values as given, without the model's casts: for values already in their database form, as a model's own
     * save gives them.
     */
    withoutWriteCasts(): this {
        this.#writeCasts = false;

        return this;
    }

    /**
     * The attributes models created through this query get, as copies, so each model has values of its own.
     */
    getPendingAttributes(): Record<string, unknown> {
        return copyValues(this.#pendingAttributes);
    }

    /**
     * Change how the Kysely query is built (an escape hatch: joins, CTEs, anything the builder doesn't cover).
     */
    modify(fn: (query: AnySelect) => AnySelect): this {
        this.#modifiers.push(fn);
        return this;
    }

    // ---------------------------------------------------------------- where

    /**
     * Filter the query: `where("votes", 100)`, `where("votes", ">", 100)`, `where({ name, active })`,
     * a nested group `where((q) => q.where(...).orWhere(...))`, or a SQL expression.
     */
    where(column: string, value: unknown): this;
    where(column: string, operator: Operator, value: unknown): this;
    where(conditions: Record<string, unknown>): this;
    where(nested: (query: this) => unknown): this;
    where(expression: Expression<SqlBool>): this;
    where(...args: unknown[]): this {
        return this.#where("and", args);
    }

    /**
     * Or-filter the query; the same forms as where().
     */
    orWhere(column: string, value: unknown): this;
    orWhere(column: string, operator: Operator, value: unknown): this;
    orWhere(conditions: Record<string, unknown>): this;
    orWhere(nested: (query: this) => unknown): this;
    orWhere(expression: Expression<SqlBool>): this;
    orWhere(...args: unknown[]): this {
        return this.#where("or", args);
    }

    /**
     * Rows that don't match: `whereNot((q) => q.where("clearance", true).where("price", "<", 10))`.
     */
    whereNot(column: string, value: unknown): this;
    whereNot(column: string, operator: Operator, value: unknown): this;
    whereNot(nested: (query: this) => unknown): this;
    whereNot(conditions: Record<string, unknown>): this;
    whereNot(...args: unknown[]): this {
        return this.#negated("and", args);
    }

    /**
     * Or rows that don't match.
     */
    orWhereNot(column: string, value: unknown): this;
    orWhereNot(column: string, operator: Operator, value: unknown): this;
    orWhereNot(nested: (query: this) => unknown): this;
    orWhereNot(conditions: Record<string, unknown>): this;
    orWhereNot(...args: unknown[]): this {
        return this.#negated("or", args);
    }

    /**
     * A where clause from SQL, with `?` placeholders for the bindings (or a Kysely `sql` expression). SQL holding an OR
     * goes in brackets, so the OR stays inside it.
     */
    whereRaw(expression: string | RawBuilder<unknown>, bindings: readonly unknown[] = []): this {
        const raw = rawCondition(rawSql(expression, bindings, this.getConnection().grammar.dialect));

        return this.#push("and", () => raw);
    }

    /**
     * Or a raw where clause, bracketed like whereRaw's.
     */
    orWhereRaw(expression: string | RawBuilder<unknown>, bindings: readonly unknown[] = []): this {
        const raw = rawCondition(rawSql(expression, bindings, this.getConnection().grammar.dialect));

        return this.#push("or", () => raw);
    }

    /**
     * A where clause from a Kysely expression (an escape hatch, also how relations constrain their queries).
     */
    whereExpression(fn: (eb: AnyEb) => Expression<SqlBool>, boolean: "and" | "or" = "and"): this {
        return this.#push(boolean, fn);
    }

    /**
     * Run a callback on this query and keep the conditions it adds together: when they hold an OR, the first one's
     * included (`q.orWhere(…)` alone), they become one group joined to the conditions the query already has with AND,
     * so the OR can't reach past them (a relation's key, the parent key of a whereHas). Relations run their definitions
     * and the whereHas, withCount and eager-load closures this way, and so do scopes.
     */
    groupConditions(fn: (q: this) => unknown): this {
        const before = this.#wheres;

        this.#wheres = [];
        fn(this);

        const added = this.#wheres;

        if (termsHoldOr(added)) {
            this.#wheres = [...before, groupOf(added)];
        } else {
            this.#wheres = [...before, ...added];
        }

        return this;
    }

    /**
     * Run a scope (Model.define's scopes()) on the query, its conditions kept together the way a scope reads: the
     * conditions before it and the scope's own are each bracketed when they hold an OR, and the scope's group joins
     * the conditions before it with its first condition's boolean. So a scope that starts with orWhere is an OR:
     * `where(a)` and a scope `orWhere(b)` give `a or b`, and a scope `where(b).orWhere(c)` gives `a and (b or c)`. A
     * relation's own conditions (its key) stay first and hold whatever the scope adds.
     */
    groupScope(fn: (q: this) => unknown): this {
        const before = this.#wheres;

        this.#wheres = [];
        fn(this);

        const added = this.#wheres;

        if (!added.length) {
            this.#wheres = before;

            return this;
        }

        // a relation's sealed conditions come first and are joined to the rest with AND when the query is built
        const sealed = before.filter((term) => term.sealed);
        const own = before.filter((term) => !term.sealed);
        const head = termsHoldOr(own) ? [groupOf(own)] : own;
        const tail = termsHoldOr(added) ? [{ ...groupOf(added), boolean: added[0]!.boolean }] : added;

        this.#wheres = [...sealed, ...head, ...tail];

        return this;
    }

    /**
     * The column is one of the values (a list, or another query's select).
     */
    whereIn(column: string, values: InSource<unknown>): this {
        return this.#in("and", column, values, false);
    }

    /**
     * Or the column is one of the values.
     */
    orWhereIn(column: string, values: InSource<unknown>): this {
        return this.#in("or", column, values, false);
    }

    /**
     * The column is none of the values.
     */
    whereNotIn(column: string, values: InSource<unknown>): this {
        return this.#in("and", column, values, true);
    }

    /**
     * Or the column is none of the values.
     */
    orWhereNotIn(column: string, values: InSource<unknown>): this {
        return this.#in("or", column, values, true);
    }

    /**
     * The column is one of these integers, written into the SQL instead of bound, so the
     * list can be longer than a query's bound parameters allow. Each value is made an integer first.
     */
    whereIntegerInRaw(column: string, values: Iterable<unknown>): this {
        return this.#integersIn("and", column, values, false);
    }

    /**
     * Or the column is one of these integers, written into the SQL.
     */
    orWhereIntegerInRaw(column: string, values: Iterable<unknown>): this {
        return this.#integersIn("or", column, values, false);
    }

    /**
     * The column is none of these integers, written into the SQL.
     */
    whereIntegerNotInRaw(column: string, values: Iterable<unknown>): this {
        return this.#integersIn("and", column, values, true);
    }

    /**
     * Or the column is none of these integers, written into the SQL.
     */
    orWhereIntegerNotInRaw(column: string, values: Iterable<unknown>): this {
        return this.#integersIn("or", column, values, true);
    }

    /**
     * The column is null (several columns: all of them).
     */
    whereNull(columns: string | readonly string[]): this {
        for (const column of list(columns)) {
            this.#push("and", (eb) => this.#isNull(eb, column, false));
        }

        return this;
    }

    /**
     * Or the column is null.
     */
    orWhereNull(column: string): this {
        return this.#push("or", (eb) => this.#isNull(eb, column, false));
    }

    /**
     * The column is not null (several columns: all of them).
     */
    whereNotNull(columns: string | readonly string[]): this {
        for (const column of list(columns)) {
            this.#push("and", (eb) => this.#isNull(eb, column, true));
        }

        return this;
    }

    /**
     * Or the column is not null.
     */
    orWhereNotNull(column: string): this {
        return this.#push("or", (eb) => this.#isNull(eb, column, true));
    }

    /**
     * `column is null`, or `is not null`; at a JSON path a JSON null counts as null too.
     */
    #isNull(eb: AnyEb, column: string, not: boolean): Bool {
        if (column.includes("->")) {
            const [base, path] = this.#ownJson(column);

            return this.getConnection().grammar.jsonNull(sql.ref(base), path, not);
        }

        return eb(this.#ref(eb, column), not ? "is not" : "is", null);
    }

    /**
     * The column lies between two values, inclusive.
     */
    whereBetween(column: string, range: readonly [unknown, unknown]): this {
        return this.#push("and", (eb) => eb.between(...this.#range(eb, column, range)));
    }

    /**
     * Or the column lies between two values.
     */
    orWhereBetween(column: string, range: readonly [unknown, unknown]): this {
        return this.#push("or", (eb) => eb.between(...this.#range(eb, column, range)));
    }

    /**
     * The column lies outside two values.
     */
    whereNotBetween(column: string, range: readonly [unknown, unknown]): this {
        return this.#push("and", (eb) => notBetween(...this.#range(eb, column, range)));
    }

    /**
     * Or the column lies outside two values.
     */
    orWhereNotBetween(column: string, range: readonly [unknown, unknown]): this {
        return this.#push("or", (eb) => notBetween(...this.#range(eb, column, range)));
    }

    /**
     * The column lies between two other columns.
     */
    whereBetweenColumns(column: string, range: readonly [string, string]): this {
        return this.#push("and", (eb) => eb.between(this.#ref(eb, column), this.#ref(eb, range[0]) as never, this.#ref(eb, range[1]) as never));
    }

    /**
     * The column lies outside two other columns.
     */
    whereNotBetweenColumns(column: string, range: readonly [string, string]): this {
        return this.#push("and", (eb) => notBetween(this.#ref(eb, column), this.#ref(eb, range[0]), this.#ref(eb, range[1])));
    }

    /**
     * A value lies between two columns.
     */
    whereValueBetween(value: unknown, range: readonly [string, string]): this {
        return this.#push("and", (eb) => eb.between(eb.val(this.#value(value)), this.#ref(eb, range[0]) as never, this.#ref(eb, range[1]) as never));
    }

    /**
     * Compare two columns: `whereColumn("updated_at", ">", "created_at")`, or pairs of them.
     */
    whereColumn(first: string, second: string): this;
    whereColumn(first: string, operator: Operator, second: string): this;
    whereColumn(pairs: readonly (readonly [string, string] | readonly [string, Operator, string])[]): this;
    whereColumn(first: unknown, operator?: unknown, second?: unknown): this {
        return this.#column("and", first, operator, second);
    }

    /**
     * Or compare two columns.
     */
    orWhereColumn(first: string, second: string): this;
    orWhereColumn(first: string, operator: Operator, second: string): this;
    orWhereColumn(first: unknown, operator?: unknown, second?: unknown): this {
        return this.#column("or", first, operator, second);
    }

    /**
     * Compare the date part of a column: `whereDate("created_at", "2024-01-31")`.
     */
    whereDate(column: string, operator: Operator | Date | string, value?: Date | string): this {
        return this.#datePart("and", "date", column, operator, value);
    }

    /**
     * Or compare the date part of a column.
     */
    orWhereDate(column: string, operator: Operator | Date | string, value?: Date | string): this {
        return this.#datePart("or", "date", column, operator, value);
    }

    /**
     * Compare the time part of a column (`"14:00:00"`).
     */
    whereTime(column: string, operator: Operator | Date | string, value?: Date | string): this {
        return this.#datePart("and", "time", column, operator, value);
    }

    /**
     * Or compare the time part of a column.
     */
    orWhereTime(column: string, operator: Operator | Date | string, value?: Date | string): this {
        return this.#datePart("or", "time", column, operator, value);
    }

    /**
     * Compare the day of the month of a column.
     */
    whereDay(column: string, operator: Operator | Date | string | number, value?: Date | string | number): this {
        return this.#datePart("and", "day", column, operator, value);
    }

    /**
     * Or compare the day of the month.
     */
    orWhereDay(column: string, operator: Operator | Date | string | number, value?: Date | string | number): this {
        return this.#datePart("or", "day", column, operator, value);
    }

    /**
     * Compare the month of a column (1–12).
     */
    whereMonth(column: string, operator: Operator | Date | string | number, value?: Date | string | number): this {
        return this.#datePart("and", "month", column, operator, value);
    }

    /**
     * Or compare the month.
     */
    orWhereMonth(column: string, operator: Operator | Date | string | number, value?: Date | string | number): this {
        return this.#datePart("or", "month", column, operator, value);
    }

    /**
     * Compare the year of a column.
     */
    whereYear(column: string, operator: Operator | Date | string | number, value?: Date | string | number): this {
        return this.#datePart("and", "year", column, operator, value);
    }

    /**
     * Or compare the year.
     */
    orWhereYear(column: string, operator: Operator | Date | string | number, value?: Date | string | number): this {
        return this.#datePart("or", "year", column, operator, value);
    }

    /**
     * The column is before now (several columns: all of them). A date column's day counts from its midnight, so a date
     * of today is in the past, on every database.
     */
    wherePast(columns: string | readonly string[]): this {
        const grammar = this.getConnection().grammar;

        for (const column of list(columns)) {
            this.#push("and", (eb) => eb(this.#ref(eb, column), "<", grammar.instant(this.#value(new Date())) as never));
        }

        return this;
    }

    /**
     * The column is after now (several columns: all of them). A date of today is not in the future: its day began.
     */
    whereFuture(columns: string | readonly string[]): this {
        const grammar = this.getConnection().grammar;

        for (const column of list(columns)) {
            this.#push("and", (eb) => eb(this.#ref(eb, column), ">", grammar.instant(this.#value(new Date())) as never));
        }

        return this;
    }

    /**
     * The column's date is today.
     */
    whereToday(columns: string | readonly string[]): this {
        for (const column of list(columns)) this.#datePart("and", "date", column, "=", new Date());
        return this;
    }

    /**
     * The JSON at a column path contains a value (an array element, or a sub-object): `whereJsonContains("options->languages", "en")`.
     */
    whereJsonContains(column: string, value: unknown): this {
        return this.#json("and", column, value, false);
    }

    /**
     * Or the JSON contains a value.
     */
    orWhereJsonContains(column: string, value: unknown): this {
        return this.#json("or", column, value, false);
    }

    /**
     * The JSON doesn't contain a value.
     */
    whereJsonDoesntContain(column: string, value: unknown): this {
        return this.#json("and", column, value, true);
    }

    /**
     * The JSON has a key (or an array index) at the path, even with a null value there:
     * `whereJsonContainsKey("settings->theme")`, `whereJsonContainsKey("settings->languages[1]")`.
     */
    whereJsonContainsKey(column: string): this {
        return this.#jsonKey("and", column, false);
    }

    /**
     * Or the JSON has a key at the path.
     */
    orWhereJsonContainsKey(column: string): this {
        return this.#jsonKey("or", column, false);
    }

    /**
     * The JSON has no key at the path (a row with no document matches too).
     */
    whereJsonDoesntContainKey(column: string): this {
        return this.#jsonKey("and", column, true);
    }

    /**
     * Or the JSON has no key at the path.
     */
    orWhereJsonDoesntContainKey(column: string): this {
        return this.#jsonKey("or", column, true);
    }

    /**
     * The JSON array at the path shares at least one value with these: `whereJsonOverlaps("settings->languages",
     * ["en", "fr"])`.
     */
    whereJsonOverlaps(column: string, values: readonly unknown[]): this {
        return this.#jsonOverlap("and", column, values, false);
    }

    /**
     * Or the JSON array shares a value with these.
     */
    orWhereJsonOverlaps(column: string, values: readonly unknown[]): this {
        return this.#jsonOverlap("or", column, values, false);
    }

    /**
     * The JSON array shares no value with these (a row with no document doesn't match).
     */
    whereJsonDoesntOverlap(column: string, values: readonly unknown[]): this {
        return this.#jsonOverlap("and", column, values, true);
    }

    /**
     * Or the JSON array shares no value with these.
     */
    orWhereJsonDoesntOverlap(column: string, values: readonly unknown[]): this {
        return this.#jsonOverlap("or", column, values, true);
    }

    /**
     * The JSON array at a path has a length: `whereJsonLength("options->languages", ">", 1)`.
     */
    whereJsonLength(column: string, operator: Operator | number, value?: number): this {
        const [op, length] = value === undefined ? ["=", operator as number] : [operator as string, value];
        return this.#push("and", (eb) => {
            const [base, path] = this.#ownJson(column as string);
            return eb(this.getConnection().grammar.jsonLength(eb.ref(base), path), op as "=", length);
        });
    }

    /**
     * A LIKE match, case-insensitive unless asked: `whereLike("name", "ad%")`.
     */
    whereLike(column: string, value: string, caseSensitive = false): this {
        return this.#push("and", (eb) =>
            this.getConnection().grammar.like(this.#ref(eb, column), value, caseSensitive, false, column.includes("->"))
        );
    }

    /**
     * Or a LIKE match.
     */
    orWhereLike(column: string, value: string, caseSensitive = false): this {
        return this.#push("or", (eb) => this.getConnection().grammar.like(this.#ref(eb, column), value, caseSensitive, false, column.includes("->")));
    }

    /**
     * A NOT LIKE match.
     */
    whereNotLike(column: string, value: string, caseSensitive = false): this {
        return this.#push("and", (eb) => this.getConnection().grammar.like(this.#ref(eb, column), value, caseSensitive, true, column.includes("->")));
    }

    /**
     * Or a NOT LIKE match.
     */
    orWhereNotLike(column: string, value: string, caseSensitive = false): this {
        return this.#push("or", (eb) => this.getConnection().grammar.like(this.#ref(eb, column), value, caseSensitive, true, column.includes("->")));
    }

    /**
     * Any of the columns compares to the value: `whereAny(["name", "email"], "like", "ad%")`.
     */
    whereAny(columns: readonly string[], operator: Operator | unknown, value?: unknown): this {
        return this.#many("and", "any", columns, operator, value);
    }

    /**
     * Or any of the columns compares to the value.
     */
    orWhereAny(columns: readonly string[], operator: Operator | unknown, value?: unknown): this {
        return this.#many("or", "any", columns, operator, value);
    }

    /**
     * Every column compares to the value.
     */
    whereAll(columns: readonly string[], operator: Operator | unknown, value?: unknown): this {
        return this.#many("and", "all", columns, operator, value);
    }

    /**
     * Or every column compares to the value.
     */
    orWhereAll(columns: readonly string[], operator: Operator | unknown, value?: unknown): this {
        return this.#many("or", "all", columns, operator, value);
    }

    /**
     * None of the columns compares to the value.
     */
    whereNone(columns: readonly string[], operator: Operator | unknown, value?: unknown): this {
        return this.#many("and", "none", columns, operator, value);
    }

    /**
     * Or none of the columns compares to the value.
     */
    orWhereNone(columns: readonly string[], operator: Operator | unknown, value?: unknown): this {
        return this.#many("or", "none", columns, operator, value);
    }

    /**
     * A subquery returns a row: another model's query, or a Kysely select built on the expression builder.
     */
    whereExists(query: Subquery | ((eb: AnyEb) => AnySelect)): this {
        return this.#push("and", (eb) => eb.exists(this.#subquery(eb, query)));
    }

    /**
     * Or a subquery returns a row.
     */
    orWhereExists(query: Subquery | ((eb: AnyEb) => AnySelect)): this {
        return this.#push("or", (eb) => eb.exists(this.#subquery(eb, query)));
    }

    /**
     * A subquery returns no row.
     */
    whereNotExists(query: Subquery | ((eb: AnyEb) => AnySelect)): this {
        return this.#push("and", (eb) => eb.not(eb.exists(this.#subquery(eb, query))));
    }

    /**
     * Or a subquery returns no row.
     */
    orWhereNotExists(query: Subquery | ((eb: AnyEb) => AnySelect)): this {
        return this.#push("or", (eb) => eb.not(eb.exists(this.#subquery(eb, query))));
    }

    /**
     * Full-text search. Postgres: `to_tsvector(…) @@ plainto_tsquery(…)`, with the modes "plain" (the default),
     * "phrase" and "websearch" and a language ("english" by default); several columns are joined with `||`, a null one
     * counting as no text. MySQL: `match (…) against (…)`, with the modes "natural" (the default) and "boolean" and no
     * language. A mode or language the database doesn't have is refused; SQL Server and SQLite have no full-text search.
     */
    whereFullText(
        columns: string | readonly string[],
        value: string,
        options: { language?: string; mode?: "natural" | "boolean" | "websearch" | "phrase" | "plain" } = {}
    ): this {
        return this.#push("and", (eb) => this.#fullText(eb, list(columns), value, options, "whereFullText"));
    }

    /**
     * Or full-text search, with whereFullText's modes and options.
     */
    orWhereFullText(
        columns: string | readonly string[],
        value: string,
        options: { language?: string; mode?: "natural" | "boolean" | "websearch" | "phrase" | "plain" } = {}
    ): this {
        return this.#push("or", (eb) => this.#fullText(eb, list(columns), value, options, "orWhereFullText"));
    }

    /**
     * The model's primary key is one value or one of several.
     */
    whereKey(id: unknown): this {
        return this.#whereKey(id, false);
    }

    /**
     * The model's primary key is not this value (or none of several).
     */
    whereKeyNot(id: unknown): this {
        return this.#whereKey(id, true);
    }

    /**
     * whereKey and whereKeyNot. A key that can't be one matches no row: null or undefined, or, for an integer key, a
     * value that isn't a whole number ("1.5", "abc", "1e3"), which would otherwise become another key (1, 0, 1000).
     */
    #whereKey(id: unknown, not: boolean): this {
        const Model = this.model as ModelStatic;
        const key = this.qualifyColumn(Model.primaryKey);
        const many = Array.isArray(id) || (id !== null && typeof id === "object" && Symbol.iterator in id);
        const integers = Model.hasIntegerKey();
        const keys = (many ? [...(id as Iterable<unknown>)] : [id]).map((value) => modelKey(value)).filter((value) => isKeyValue(value, integers));

        if (!keys.length) {
            // nothing can match: whereKey keeps no row, whereKeyNot every row
            return not ? this : this.#push("and", () => sql<SqlBool>`0 = 1`);
        }

        if (!many) {
            return this.#addWhere("and", key, not ? "!=" : "=", keys[0]);
        }

        const method = not ? "whereKeyNot" : "whereKey";

        return integers ? this.#integersIn("and", key, keys, not, method) : this.#in("and", key, keys, not, method);
    }

    // ---------------------------------------------------------------- shape

    /**
     * Select these columns instead of every column of the table.
     */
    select(...columns: (Selection | readonly Selection[])[]): this {
        this.#selects = columns.flat().map((column) => this.#selectItem(column));
        return this;
    }

    /**
     * Select more columns (the table's columns stay when nothing was selected yet).
     */
    addSelect(...columns: (Selection | readonly Selection[])[]): this {
        if (!this.#selects) this.#selects = [{ all: this.tableName() }];
        this.#selects.push(...columns.flat().map((column) => this.#selectItem(column)));
        return this;
    }

    /**
     * Select a SQL expression, with `?` bindings.
     */
    selectRaw(expression: string | RawBuilder<unknown>, bindings: readonly unknown[] = []): this {
        const raw = rawSql(expression, bindings, this.getConnection().grammar.dialect);
        if (!this.#selects) this.#selects = [];
        this.#selects.push(() => raw);

        // `count(*) as total`: the alias is no column of the table
        const alias = typeof expression === "string" ? /\sas\s+["`[]?(\w+)["`\]]?\s*$/i.exec(expression)?.[1] : undefined;

        if (alias) {
            this.#computed.add(alias);
        }

        return this;
    }

    /**
     * Select a subquery under an alias: `selectSub(Post.query().select("title").whereColumn(...).limit(1), "latest_title")`.
     */
    selectSub(query: Subquery | ((eb: AnyEb) => AnySelect), as: string): this {
        if (!this.#selects) this.#selects = [{ all: this.tableName() }];
        this.#selects.push((eb) => this.#subquery(eb, query).as(as));
        this.#computed.add(as);
        return this;
    }

    /**
     * Select any Kysely selection (relations use this for pivot columns).
     */
    selectExpression(...selections: ((eb: AnyEb) => AliasedExpression<unknown, string> | RawBuilder<unknown> | string)[]): this {
        if (!this.#selects) this.#selects = [{ all: this.tableName() }];
        this.#selects.push(...selections);
        return this;
    }

    /**
     * Whether the query names its own columns.
     */
    hasSelects(): boolean {
        return this.#selects !== null;
    }

    /**
     * Only distinct rows (on Postgres, optionally distinct on some columns).
     */
    distinct(...columns: string[]): this {
        this.#distinct = columns.length ? (columns as string[]) : true;

        for (const column of columns as string[]) {
            if (column.includes("->")) {
                this.#valuePaths.add(column);
            }
        }

        return this;
    }

    /**
     * Inner join: `join("posts", "users.id", "=", "posts.user_id")`, or with a closure for more conditions.
     */
    join(table: string, first: string, operator: Operator, second: string): this;
    join(table: string, first: string, second: string): this;
    join(table: string, on: (join: JoinClause) => unknown): this;
    join(table: string, first: unknown, operator?: unknown, second?: unknown): this {
        return this.#join("innerJoin", table, first, operator, second);
    }

    /**
     * Left join.
     */
    leftJoin(table: string, first: string, operator: Operator, second: string): this;
    leftJoin(table: string, first: string, second: string): this;
    leftJoin(table: string, on: (join: JoinClause) => unknown): this;
    leftJoin(table: string, first: unknown, operator?: unknown, second?: unknown): this {
        return this.#join("leftJoin", table, first, operator, second);
    }

    /**
     * Right join.
     */
    rightJoin(table: string, first: string, operator: Operator, second: string): this;
    rightJoin(table: string, first: string, second: string): this;
    rightJoin(table: string, on: (join: JoinClause) => unknown): this;
    rightJoin(table: string, first: unknown, operator?: unknown, second?: unknown): this {
        return this.#join("rightJoin", table, first, operator, second);
    }

    /**
     * Cross join.
     */
    crossJoin(table: string): this {
        this.#joins.push({ kind: "crossJoin", apply: (qb) => qb.crossJoin(table) });
        return this;
    }

    /**
     * Join a subquery under an alias: `joinSub(Post.query().select("user_id").groupBy("user_id"), "p", "p.user_id", "=", "users.id")`.
     */
    joinSub(query: Subquery | AnySelect, as: string, first: string, operator: Operator | string, second?: string): this {
        return this.#joinSub("innerJoin", query, as, first, operator, second);
    }

    /**
     * Left-join a subquery under an alias.
     */
    leftJoinSub(query: Subquery | AnySelect, as: string, first: string, operator: Operator | string, second?: string): this {
        return this.#joinSub("leftJoin", query, as, first, operator, second);
    }

    /**
     * Order by a column (or a counted alias, or an expression).
     */
    orderBy(column: string | Expression<unknown>, direction: Direction | "ASC" | "DESC" = "asc"): this {
        const dir = direction.toLowerCase() as Direction;

        if (typeof column !== "string") {
            this.#orders.push({ expression: () => column as Expression<unknown>, column: null, direction: dir });

            return this;
        }

        // an aggregate selected in another form than it compares (SQL Server's exact text of a decimal sum) orders by
        // its value, looked up when the query is built, so a withSum later in the chain counts too
        // a JSON path the query groups by or is distinct on sorts by that same value, as SQL needs
        // a bare column a relation's join made ambiguous is the model's own, as in a where
        this.#orders.push({
            expression: () =>
                this.#comparableAggregate(column) ??
                (this.#valuePaths.has(column) ? this.#columnRef(this.#own(column)) : this.#orderRef(this.#own(column))),
            column,
            direction: dir
        });

        return this;
    }

    /**
     * The value an aggregate alias compares and orders by, when its select reads it in another form: `(select
     * sum("orders"."total") …)` for SQL Server's `convert(nvarchar(100), sum(…), 3)`. Null for any other name.
     */
    #comparableAggregate(column: string): Expression<unknown> | null {
        const value = this.#aggregateSelects.get(column)?.value;

        return value ? value(expressionBuilder() as AnyEb) : null;
    }

    /**
     * Order by a column, descending.
     */
    orderByDesc(column: string | Expression<unknown>): this {
        return this.orderBy(column, "desc");
    }

    /**
     * Order by SQL, with `?` bindings.
     */
    orderByRaw(expression: string | RawBuilder<unknown>, bindings: readonly unknown[] = []): this {
        const raw = rawSql(expression, bindings, this.getConnection().grammar.dialect);
        this.#orders.push({ expression: () => raw, column: null, direction: null });
        return this;
    }

    /**
     * Newest first, by `created_at` (or another column).
     */
    latest(column?: string | Expression<unknown>): this {
        return this.orderBy(column ?? (this.#createdAt() as string), "desc");
    }

    /**
     * Oldest first, by `created_at` (or another column).
     */
    oldest(column?: string | Expression<unknown>): this {
        return this.orderBy(column ?? (this.#createdAt() as string), "asc");
    }

    /**
     * Random order.
     */
    inRandomOrder(seed?: number | string): this {
        this.#orders.push({ expression: () => this.getConnection().grammar.random(seed), column: null, direction: null });
        return this;
    }

    /**
     * Remove every order, then optionally order by a column.
     */
    reorder(column?: string | Expression<unknown>, direction: Direction = "asc"): this {
        this.#orders = [];
        return column === undefined ? this : this.orderBy(column, direction);
    }

    /**
     * Whether the query has an order.
     */
    hasOrders(): boolean {
        return this.#orders.length > 0;
    }

    /**
     * Group by columns.
     */
    groupBy(...columns: (string | Expression<unknown>)[]): this {
        for (const column of columns) {
            if (typeof column === "string" && column.includes("->")) {
                // the value at the path, as select() reads it, so a selected path and its group are the same expression
                this.#valuePaths.add(column);
                this.#groups.push(this.#columnRef(this.#own(column)));
            } else {
                this.#groups.push(typeof column === "string" ? sqlRef(this.#own(column)) : column);
            }
        }

        return this;
    }

    /**
     * Group by SQL.
     */
    groupByRaw(expression: string | RawBuilder<unknown>, bindings: readonly unknown[] = []): this {
        const raw = rawSql(expression, bindings, this.getConnection().grammar.dialect);
        this.#groups.push(raw);
        return this;
    }

    /**
     * A having clause: `having("posts_count", ">", 3)`.
     */
    having(column: string | Expression<unknown>, operator: Operator | unknown, value?: unknown): this {
        return this.#having("and", column, operator, value);
    }

    /**
     * having and orHaving. A withCount / withSum … alias names its subquery; on a query without groups that condition
     * goes in the where, where a row-by-row filter belongs (a having without a group by would make one group of it all).
     */
    #having(boolean: "and" | "or", column: string | Expression<unknown>, operator: Operator | unknown, value?: unknown): this {
        const [op, v] = value === undefined && !isOperator(operator) ? ["=", operator] : [operator as string, value];

        if (typeof column === "string" && this.#aggregateSelects.has(column) && !this.#groups.length) {
            return this.#push(boolean, (eb) => eb(this.#aggregateRef(eb, column)!, op as "=", this.#value(this.#forColumn(column, v))));
        }

        this.#havings.push({
            boolean,
            build: (eb) => eb(this.#havingTarget(eb, column), op as "=", this.#value(typeof column === "string" ? this.#forColumn(column, v) : v))
        });

        return this;
    }

    /**
     * Or a having clause.
     */
    orHaving(column: string | Expression<unknown>, operator: Operator | unknown, value?: unknown): this {
        return this.#having("or", column, operator, value);
    }

    /**
     * A having clause between two values.
     */
    havingBetween(column: string | Expression<unknown>, range: readonly [unknown, unknown]): this {
        const bound = (v: unknown) => this.#value(typeof column === "string" ? this.#forColumn(column, v) : v);

        this.#havings.push({
            boolean: "and",
            build: (eb) => eb.between(this.#havingTarget(eb, column), bound(range[0]), bound(range[1]))
        });
        return this;
    }

    /**
     * What a having clause compares: an aggregate alias's subquery, the value at a JSON path (as groupBy() and select()
     * read it), a column, or an expression as it is.
     */
    #havingTarget(eb: AnyEb, column: string | Expression<unknown>): Expression<unknown> {
        if (typeof column !== "string") {
            return column as Expression<unknown>;
        }

        const aggregate = this.#aggregateRef(eb, column);

        if (aggregate) {
            return aggregate;
        }

        if (!column.includes("->")) {
            return sqlRef(this.#own(column));
        }

        // MySQL reads a HAVING's columns from the select list and the groups, where the JSON column itself isn't
        // (refused as the query is built, so its promise rejects)
        if (this.getConnection().grammar.dialect === "mysql") {
            throw new Error(
                `having() can't name the JSON path [${column}] on MySQL, which finds a HAVING's columns in the select list: select the path under an alias and name the alias, select("${column} as ${selectedName(column)}").having("${selectedName(column)}", …).`
            );
        }

        return this.#columnRef(this.#own(column));
    }

    /**
     * A having clause from SQL, bracketed like whereRaw's when it holds an OR.
     */
    havingRaw(expression: string | RawBuilder<unknown>, bindings: readonly unknown[] = []): this {
        const raw = rawCondition(rawSql(expression, bindings, this.getConnection().grammar.dialect));
        this.#havings.push({ boolean: "and", build: () => raw });

        return this;
    }

    /**
     * At most this many rows.
     */
    limit(count: number): this {
        const n = Number(count);

        // Infinity is no limit; a negative or NaN count would mean every row, so it's refused
        if (n === Infinity) {
            this.#limit = null;

            return this;
        }

        this.#limit = wholeCount(n, "limit()");

        return this;
    }

    /**
     * At most this many rows.
     */
    take(count: number): this {
        return this.limit(count);
    }

    /**
     * Skip this many rows.
     */
    offset(count: number): this {
        this.#offset = wholeCount(Number(count), "offset()");

        return this;
    }

    /**
     * Skip this many rows.
     */
    skip(count: number): this {
        return this.offset(count);
    }

    /**
     * One page: `forPage(3, 15)` is rows 31–45.
     */
    forPage(page: number, perPage = 15): this {
        // as you'd write it: `forPage(1, 0)` is limit 0; a negative or NaN page size is refused by limit()
        const size = wholeCount(Number(perPage), "forPage()");

        return this.offset((pageNumber(page) - 1) * size).limit(size);
    }

    /**
     * The page of rows before a key, highest first, for "load more" lists: `where id < ? order by id desc limit ?`.
     * Only the query's orders on the column are removed; its other orders come first. A null last key reads from the
     * highest (`where id is not null`); 0, the default, is a key like any other (`id < 0`).
     */
    forPageBeforeId(perPage = 15, lastId: unknown = 0, column = (this.model as ModelStatic).primaryKey as string): this {
        return this.#forPageById(perPage, lastId, column, "desc", "forPageBeforeId");
    }

    /**
     * The page of rows after a key, lowest first: `where id > ? order by id asc limit ?`. Only the query's orders on
     * the column are removed; its other orders come first. A null last key reads from the lowest (`where id is not
     * null`); 0, the default, is a key like any other (`id > 0`).
     */
    forPageAfterId(perPage = 15, lastId: unknown = 0, column = (this.model as ModelStatic).primaryKey as string): this {
        return this.#forPageById(perPage, lastId, column, "asc", "forPageAfterId");
    }

    /**
     * forPageBeforeId and forPageAfterId.
     */
    #forPageById(perPage: number, lastId: unknown, column: string, direction: Direction, method: string): this {
        // the page's condition must read the union's rows, in a query around it, and this method changes the query
        // in place
        if (this.#unions.length) {
            throw new Error(
                `${method}() can't page a union in place: its condition would reach the union's first query only. Page it with ` +
                    "chunkById(), lazyById() or cursorPaginate(), which read the union's rows."
            );
        }

        const qualified = this.qualifyColumn(column);

        this.#orders = this.#orders.filter((order) => order.column === null || this.qualifyColumn(order.column) !== qualified);

        // the key's condition joins the query's own with AND, so an orWhere among them can't reach past it
        this.#andOwn((q) => {
            if (lastId === null) {
                q.whereNotNull(qualified as string);
            } else {
                q.#addWhere("and", qualified, direction === "desc" ? "<" : ">", lastId, method);
            }
        });

        return this.orderBy(qualified as string, direction).limit(perPage);
    }

    /**
     * At most this many rows for each value of the column, not in all: `groupLimit(3,
     * "posts.user_id")` is each user's first 3 posts in the query's order.
     */
    groupLimit(count: number, column: string): this {
        const n = Number(count);

        // a negative or NaN count would mean every row, so it's refused, as take(-1) is
        if (n !== Infinity) {
            wholeCount(n, "groupLimit()");
        }

        return this.limit(n).limitPerGroup(column);
    }

    /**
     * Apply the query's limit and offset to each value of the column instead of to all its rows: eager loads do, so
     * that `with({ posts: (q) => q.latest().limit(3) })` gives each user their 3 latest posts.
     */
    limitPerGroup(column: string): this {
        this.#groupColumn = column;
        return this;
    }

    /**
     * Combine with another query's rows (duplicates removed).
     */
    union(query: Subquery | AnySelect): this {
        return this.#union(query, false);
    }

    /**
     * Combine with another query's rows (duplicates kept).
     */
    unionAll(query: Subquery | AnySelect): this {
        return this.#union(query, true);
    }

    /**
     * Add a union member. An order, limit or offset set before the first union belongs to this query as the union's
     * first member; one set after it orders and pages the whole union.
     */
    #union(query: Subquery | AnySelect, all: boolean): this {
        if (!this.#unions.length && (this.#orders.length || this.#limit !== null || this.#offset !== null)) {
            this.#firstMember = { orders: this.#orders, limit: this.#limit, offset: this.#offset };
            this.#orders = [];
            this.#limit = null;
            this.#offset = null;
        }

        this.#unions.push({ query, all });

        return this;
    }

    /**
     * Read from one of the connection's read replicas (the main server when it has none, or inside a transaction).
     * Queries read from the main server otherwise. A replica can be a moment behind the main server: use it for
     * reports and exports, not for a read that must see a write just made. Relations it loads come from the replica too.
     */
    fromReplica(): this {
        this.#fromReplica = true;
        return this;
    }

    /**
     * Lock the selected rows for update until the transaction ends (`for update`; ignored by SQLite).
     */
    lockForUpdate(options: { skipLocked?: boolean; noWait?: boolean } = {}): this {
        // Postgres can't lock the nullable side of an outer join: with joins, the lock names the model's own table
        this.#lock = (qb) =>
            withLockOptions(
                this.#joins.length && this.getConnection().grammar.dialect === "postgres"
                    ? qb.forUpdate([this.tableName()] as never)
                    : qb.forUpdate(),
                options
            );
        this.#lockHint = sqlServerHint("updlock, rowlock", options);
        return this;
    }

    /**
     * Lock the selected rows against updates until the transaction ends (`for share`; ignored by SQLite).
     */
    sharedLock(options: { skipLocked?: boolean; noWait?: boolean } = {}): this {
        this.#lock = (qb) =>
            withLockOptions(
                this.#joins.length && this.getConnection().grammar.dialect === "postgres" ? qb.forShare([this.tableName()] as never) : qb.forShare(),
                options
            );
        this.#lockHint = sqlServerHint("holdlock, rowlock", options);
        return this;
    }

    /**
     * Run fn with the builder and the value when the value is truthy (otherwise `otherwise`, if given), and go on
     * chaining: `when(search, (q, term) => q.whereLike("name", `%${term}%`))`. Truthy as JavaScript reads it: an empty
     * array, an empty object and "0" are true, so test a list by its length, `when(tags.length, …)`.
     */
    when(condition: unknown, fn: WhenCallback<this>, otherwise?: WhenCallback<this>): this {
        const value = typeof condition === "function" ? (condition as () => unknown)() : condition;

        if (value) {
            fn(this, value);
        } else {
            otherwise?.(this, value);
        }

        return this;
    }

    /**
     * Run fn with the builder unless the value is truthy (then `otherwise`, if given).
     */
    unless(condition: unknown, fn: WhenCallback<this>, otherwise?: WhenCallback<this>): this {
        const value = typeof condition === "function" ? (condition as () => unknown)() : condition;

        if (!value) {
            fn(this, value);
        } else {
            otherwise?.(this, value);
        }

        return this;
    }

    /**
     * Run fn with the builder and go on: a reusable step.
     */
    tap(fn: (query: this) => unknown): this {
        fn(this);
        return this;
    }

    /**
     * Apply reusable steps: `pipe(active, recent)` — each takes the builder.
     */
    pipe(...steps: ((query: this) => unknown)[]): this {
        for (const step of steps) step(this);
        return this;
    }

    /**
     * Cast attributes of this query's models: `withCasts({ last_posted_at: "datetime" })`. Each cast is read here, as
     * a model's casts are when its class boots, so one that can't be read (`"decimal"` without its scale) throws now,
     * before any query is sent, whether rows come back or not.
     */
    withCasts(casts: Record<string, CastDefinition>): this {
        const model = (this.model as ModelStatic).name;

        for (const [column, definition] of Object.entries(casts)) {
            resolveCast(definition, model, column);
        }

        Object.assign(this.#casts, casts);

        return this;
    }

    // ---------------------------------------------------------------- scopes

    /**
     * Leave out one global scope (by name or class). Naming the soft-delete scope undoes an earlier withoutTrashed() or
     * onlyTrashed(), as withTrashed() does.
     */
    withoutGlobalScope(scope: string | Scope | (new () => Scope)): this {
        const name = scopeName(scope);

        this.#removedScopes.add(name);

        if (name === SOFT_DELETES) {
            this.#keepSoftDeletes = false;
            this.#onlyTrashed = false;
        }

        return this;
    }

    /**
     * Leave out these global scopes, or every one. Every one leaves an earlier withoutTrashed() or onlyTrashed() in
     * place, as a list that names the soft-delete scope doesn't.
     */
    withoutGlobalScopes(scopes?: readonly (string | Scope | (new () => Scope))[]): this {
        if (!scopes) {
            this.#withoutScopes = true;

            return this;
        }

        for (const scope of scopes) {
            this.withoutGlobalScope(scope);
        }

        return this;
    }

    /**
     * Only these global scopes, the rest left out.
     */
    withoutGlobalScopesExcept(scopes: readonly (string | Scope | (new () => Scope))[]): this {
        const keep = new Set(scopes.map(scopeName));
        for (const name of globalScopesOf(this.model).keys()) if (!keep.has(name)) this.#removedScopes.add(name);
        return this;
    }

    /**
     * The names of the global scopes this query leaves out.
     */
    removedScopes(): string[] {
        const removed = this.#withoutScopes ? [...globalScopesOf(this.model).keys()] : [...this.#removedScopes];

        return this.#keepSoftDeletes ? removed.filter((name) => name !== SOFT_DELETES) : removed;
    }

    /**
     * Include soft-deleted rows (only on a model that soft deletes): the soft-delete scope adds nothing. The last of
     * withTrashed(), onlyTrashed() and withoutTrashed() is the one that counts.
     */
    withTrashed(withTrashed = true): this {
        if (!withTrashed) {
            return this.withoutTrashed();
        }

        this.#requireSoftDeletes("withTrashed");

        return this.withoutGlobalScope(SOFT_DELETES);
    }

    /**
     * Only soft-deleted rows: the soft-delete scope adds `deleted_at is not null` in place of `is null`, as its own
     * group, so an OR in the query's conditions can't bring a row that isn't trashed back. It applies even after
     * withoutGlobalScopes(); withTrashed() or withoutTrashed() after it undo it.
     */
    onlyTrashed(): this {
        this.#requireSoftDeletes("onlyTrashed");

        this.#removedScopes.delete(SOFT_DELETES);
        this.#keepSoftDeletes = true;
        this.#onlyTrashed = true;

        return this;
    }

    /**
     * Leave soft-deleted rows out (the default; undoes withTrashed() and onlyTrashed()). The soft-delete condition
     * applies even after withoutGlobalScopes(), before or after this call, as its own group: an OR in the query's
     * conditions can't bring a trashed row back. withTrashed() or onlyTrashed() after it undo it.
     */
    withoutTrashed(): this {
        this.#requireSoftDeletes("withoutTrashed");

        this.#removedScopes.delete(SOFT_DELETES);
        this.#keepSoftDeletes = true;
        this.#onlyTrashed = false;

        return this;
    }

    /**
     * A copy with the global scopes applied (once). Your conditions and each scope's are kept as groups, so an OR in
     * one can't reach into another: `("a" = ? or "b" = ?) and "users"."deleted_at" is null`.
     */
    applyScopes(): this {
        if (this.#scopesApplied) {
            return this;
        }

        const q = this.clone();
        q.#scopesApplied = true;

        if (this.#withoutScopes && !this.#keepSoftDeletes) {
            return q;
        }

        const scopes = globalScopesOf(this.model);
        if (!scopes.size) {
            return q;
        }

        const own = q.#wheres;
        const groups: Term[] = own.length ? [groupOf(own)] : [];
        const removed = new Set(this.removedScopes());

        for (const [name, scope] of scopes) {
            if (removed.has(name)) {
                continue;
            }

            q.#wheres = [];
            if (name === SOFT_DELETES && this.#onlyTrashed) {
                // onlyTrashed() turns the soft-delete scope around: it keeps the trashed rows instead
                q.whereNotNull(q.qualifyColumn((this.model as ModelStatic).DELETED_AT) as string);
            } else if (typeof scope === "function") {
                (scope as ScopeClosure)(q as never);
            } else {
                (scope as Scope).apply(q as never, this.model as never);
            }

            const added = q.#wheres;
            if (added.length) {
                groups.push(groupOf(added));
            }
        }

        q.#wheres = groups;

        return q;
    }

    // ---------------------------------------------------------------- relations

    /**
     * Eager-load relations: `with("posts", "posts.author")`, `with({ posts: (q) => q.whereNotNull("published_at") })`,
     * `with("posts", (q) => …)`, columns: `with("posts:id,title,user_id")`. One query per relation per level. A
     * closure's query is a builder; name its type to use more: `(q: PostQuery) => q.published()`, a belongsToMany's
     * `(q: PivotQuery) => q.wherePivot(…)`, a morphTo's `(morph: MorphToConstraint) => morph.morphWith(…)`.
     */
    with(...paths: string[]): this;
    with<Q = AnyBuilder>(path: string, constraint: (query: Q) => unknown): this;
    with(paths: WithMap): this;
    with(...args: unknown[]): this {
        for (const spec of parseWith(args)) this.#addEager(spec);
        return this;
    }

    /**
     * Don't load relations the model always loads (`static alwaysWith`), or that were asked for earlier, however they
     * were asked for (`"posts:id,title"` included). Dropping a relation drops the relations nested under it; dropping
     * a nested one (`"posts.author"`) keeps its parent.
     */
    without(...paths: string[]): this {
        const drop = new Set(paths.map((path) => path.split(":")[0]!));

        this.#eager = this.#eager.filter((spec) => {
            const path = spec.path.split(":")[0]!;

            return !drop.has(path) && ![...drop].some((p) => path.startsWith(`${p}.`));
        });

        return this;
    }

    /**
     * Load exactly these relations, replacing every other eager load.
     */
    withOnly(...paths: string[]): this {
        this.#eager = [];
        return this.with(...(paths as never[])) as never;
    }

    /**
     * The relations this query eager-loads.
     */
    getEagerLoads(): EagerSpec[] {
        return [...this.#eager];
    }

    /**
     * Replace the eager loads (relations use this for nested paths).
     */
    setEagerLoads(specs: EagerSpec[]): this {
        this.#eager = [...specs];
        return this;
    }

    /**
     * Rows with at least one related row (or a count of them): `has("posts")`, `has("posts", ">=", 3)`, `has("posts.comments")`.
     */
    has(relation: string, operator: Operator = ">=", count = 1, constraint?: RelationClosure): this {
        relationHooks.existence(this as never, relation, operator, count, "and", false, (constraint ?? null) as never);
        return this;
    }

    /**
     * Or rows with related rows.
     */
    orHas(relation: string, operator: Operator = ">=", count = 1): this {
        relationHooks.existence(this as never, relation, operator, count, "or", false, null);
        return this;
    }

    /**
     * Rows without related rows.
     */
    doesntHave(relation: string, constraint?: RelationClosure): this {
        relationHooks.existence(this as never, relation, ">=", 1, "and", true, (constraint ?? null) as never);
        return this;
    }

    /**
     * Or rows without related rows.
     */
    orDoesntHave(relation: string): this {
        relationHooks.existence(this as never, relation, ">=", 1, "or", true, null);
        return this;
    }

    /**
     * Rows with related rows matching the closure: `whereHas("posts", (q) => q.published())`.
     */
    whereHas(relation: string, constraint?: RelationClosure, operator: Operator = ">=", count = 1): this {
        relationHooks.existence(this as never, relation, operator, count, "and", false, (constraint ?? null) as never);
        return this;
    }

    /**
     * Or rows with related rows matching the closure.
     */
    orWhereHas(relation: string, constraint?: RelationClosure, operator: Operator = ">=", count = 1): this {
        relationHooks.existence(this as never, relation, operator, count, "or", false, (constraint ?? null) as never);
        return this;
    }

    /**
     * Rows without related rows matching the closure.
     */
    whereDoesntHave(relation: string, constraint?: RelationClosure): this {
        relationHooks.existence(this as never, relation, ">=", 1, "and", true, (constraint ?? null) as never);
        return this;
    }

    /**
     * Or rows without related rows matching the closure.
     */
    orWhereDoesntHave(relation: string, constraint?: RelationClosure): this {
        relationHooks.existence(this as never, relation, ">=", 1, "or", true, (constraint ?? null) as never);
        return this;
    }

    /**
     * Rows with a related row whose column compares to a value: `whereRelation("posts", "published", true)`.
     */
    whereRelation(relation: string, column: string, operator: unknown, value?: unknown): this {
        return this.whereHas(relation, Builder.#relatedComparison(column, operator, value, "whereRelation") as never);
    }

    /**
     * Or rows with a related row whose column compares to a value.
     */
    orWhereRelation(relation: string, column: string, operator: unknown, value?: unknown): this {
        return this.orWhereHas(relation, Builder.#relatedComparison(column, operator, value, "orWhereRelation") as never);
    }

    /**
     * Rows without a related row whose column compares to a value.
     */
    whereDoesntHaveRelation(relation: string, column: string, operator: unknown, value?: unknown): this {
        return this.whereDoesntHave(relation, Builder.#relatedComparison(column, operator, value, "whereDoesntHaveRelation") as never);
    }

    /**
     * The closure of whereRelation and its variants: one comparison on the related query, as where(column, operator,
     * value) adds it, a refusal naming `method`, the method called.
     */
    static #relatedComparison(column: string, operator: unknown, value: unknown, method: string): (q: AnyBuilder) => unknown {
        return (q) =>
            value === undefined ? q.#addWhere("and", column, "=", operator, method) : q.#addWhere("and", column, operator as string, value, method);
    }

    /**
     * whereHas and eager-load the same relation with the same constraint.
     */
    withWhereHas(relation: string, constraint?: RelationClosure): this {
        this.whereHas(relation, constraint);
        this.#addEager({ path: relation, constraint: (constraint ?? null) as never });
        return this as never;
    }

    /**
     * Rows that belong to a model (or any of several) through a belongsTo: `Post.whereBelongsTo(user)` or with the
     * relation's name: `whereBelongsTo(user, "author")`.
     */
    whereBelongsTo(related: Model | readonly Model[] | Collection<Model>, relationName?: string, boolean: "and" | "or" = "and"): this {
        const models = Array.isArray(related) ? [...(related as readonly Model[])] : [related as Model];
        if (!models.length) return this.#push(boolean, () => sql<SqlBool>`0 = 1`);
        const relation = findRelation(this.model, relationName, "belongsTo", models[0]!.constructor) as {
            foreignKey: string;
            ownerKey: string | null;
        };
        const ownerKey = relation.ownerKey ?? (models[0]!.constructor as ModelStatic).primaryKey;
        const column = this.qualifyColumn(relation.foreignKey);
        const keys = models.map((m) => (m as AnyModel).getAttribute(ownerKey));
        const method = orForm(boolean, "whereBelongsTo");

        return keys.length === 1 ? this.#addWhere(boolean, column, "=", keys[0], method) : this.#in(boolean, column, keys, false, method);
    }

    /**
     * Or rows that belong to a model through a belongsTo.
     */
    orWhereBelongsTo(related: Model | readonly Model[] | Collection<Model>, relationName?: string): this {
        return this.whereBelongsTo(related, relationName, "or");
    }

    /**
     * Rows linked to a model (or any of several) through a belongsToMany.
     */
    whereAttachedTo(related: Model | readonly Model[] | Collection<Model>, relationName?: string): this {
        const models = Array.isArray(related) ? [...(related as readonly Model[])] : [related as Model];
        const target = models[0]?.constructor as ModelStatic | undefined;
        const name = relationName ?? (findRelationName(this.model, ["belongsToMany", "morphToMany", "morphedByMany"], target) as string);
        const keys = models.map((m) => m.getKey());
        return this.whereHas(name as never, ((q: AnyBuilder) => q.whereKey(keys)) as never);
    }

    /**
     * Rows whose morphTo relation points at a model (or a class / morph alias): `whereMorphedTo("commentable", post)`.
     */
    whereMorphedTo(relationName: string, related: Model | ModelClass | string | null, boolean: "and" | "or" = "and"): this {
        const relation = relationHooks.relation(this.model, relationName) as {
            morphType: string;
            foreignKey: string;
            morphAliasOf(target: unknown): string;
        };
        if (related === null) return this.#push(boolean, (eb) => eb(eb.ref(this.qualifyColumn(relation.morphType)), "is", null));
        if (typeof related === "string" || typeof related === "function") {
            const alias = relation.morphAliasOf(related);
            return this.#addWhere(boolean, this.qualifyColumn(relation.morphType), "=", alias);
        }
        const alias = relation.morphAliasOf(related.constructor);
        return this.#push(boolean, (eb) =>
            eb.and([
                eb(eb.ref(this.qualifyColumn(relation.morphType) as string), "=", alias),
                eb(eb.ref(this.qualifyColumn(relation.foreignKey) as string), "=", this.#value(related.getKey()))
            ])
        );
    }

    /**
     * Rows whose morphTo relation doesn't point at a model (or class / alias). A row whose type or key is null points
     * at nothing, so it is kept: `not ("commentable_type" is not distinct from ? and "commentable_id" is not distinct
     * from ?)`, in each database's null-safe form.
     */
    whereNotMorphedTo(relationName: string, related: Model | ModelClass | string): this {
        const relation = relationHooks.relation(this.model, relationName) as {
            morphType: string;
            foreignKey: string;
            morphAliasOf(target: unknown): string;
        };
        const grammar = this.getConnection().grammar;
        const type = this.qualifyColumn(relation.morphType);

        if (typeof related === "string" || typeof related === "function") {
            const alias = relation.morphAliasOf(related);

            return this.#push("and", (eb) => eb.not(eb.parens(grammar.nullSafeEquals(eb.ref(type), alias))));
        }

        const alias = relation.morphAliasOf(related.constructor);
        const key = this.qualifyColumn(relation.foreignKey);

        return this.#push("and", (eb) =>
            eb.not(eb.and([grammar.nullSafeEquals(eb.ref(type), alias), grammar.nullSafeEquals(eb.ref(key), this.#value(related.getKey()))]))
        );
    }

    /**
     * Rows whose morphTo target is one of these types and matches the closure: `whereHasMorph("commentable", [Post,
     * Video], (q, type) => …)`. For each type, `"commentable_type" = ? and exists (…)`, the types joined with or; the
     * closure's conditions stay together inside the target's rows, so an OR in it can't reach past the target's key.
     */
    whereHasMorph(
        relationName: string,
        types: readonly (ModelClass | string)[] | "*",
        constraint?: MorphClosure,
        operator: Operator = ">=",
        count = 1
    ): this {
        return this.#hasMorph("and", false, relationName, types as never, (constraint ?? null) as never, operator, count);
    }

    /**
     * Or rows whose morphTo target is one of these types and matches the closure, as whereHasMorph() checks it.
     */
    orWhereHasMorph(relationName: string, types: readonly (ModelClass | string)[] | "*", constraint?: MorphClosure): this {
        return this.#hasMorph("or", false, relationName, types as never, (constraint ?? null) as never, ">=", 1);
    }

    /**
     * Rows of these types whose morphTo target doesn't match the closure, or no longer exists: for each type,
     * `"commentable_type" = ? and not exists (…)`, the types joined with or. A row of another type, or of none, is left
     * out.
     */
    whereDoesntHaveMorph(relationName: string, types: readonly (ModelClass | string)[] | "*", constraint?: MorphClosure): this {
        return this.#hasMorph("and", true, relationName, types as never, (constraint ?? null) as never, ">=", 1);
    }

    /**
     * Count to-many relations onto the rows: `withCount("posts")` → `posts_count`; with an alias and a constraint:
     * `withCount({ "posts as drafts_count": (q) => q.whereNull("published_at") })`.
     */
    withCount(...relations: string[]): this;
    withCount(relations: Record<string, RelationClosure>): this;
    withCount(...args: unknown[]): this {
        return this.#aggregate(args, null, "count", "withCount");
    }

    /**
     * Sum a column of a relation onto the rows: `withSum("posts", "votes")` → `posts_sum_votes`, a number on every
     * database (a decimal column's sum is its exact text at the column's scale), null for a row with no related rows.
     */
    withSum(relation: string | Record<string, RelationClosure>, column: string): this {
        return this.#aggregate([relation], column, "sum", "withSum") as never;
    }

    /**
     * Average a column of a relation onto the rows: `posts_avg_votes`, a number on every database, null for a row with
     * no related rows.
     */
    withAvg(relation: string | Record<string, RelationClosure>, column: string): this {
        return this.#aggregate([relation], column, "avg", "withAvg") as never;
    }

    /**
     * The smallest value of a relation's column onto the rows: `posts_min_votes`.
     */
    withMin(relation: string | Record<string, RelationClosure>, column: string): this {
        return this.#aggregate([relation], column, "min", "withMin") as never;
    }

    /**
     * The largest value of a relation's column onto the rows: `posts_max_votes`.
     */
    withMax(relation: string | Record<string, RelationClosure>, column: string): this {
        return this.#aggregate([relation], column, "max", "withMax") as never;
    }

    /**
     * Whether each row has related rows: `withExists("posts")` → `posts_exists`.
     */
    withExists(...relations: string[]): this;
    withExists(relations: Record<string, RelationClosure>): this;
    withExists(...relations: unknown[]): this {
        return this.#aggregate(relations, null, "exists", "withExists") as never;
    }

    /**
     * Any aggregate of a relation's column: `withAggregate("posts", "votes", "sum")` → `posts_sum_votes`, and a count
     * of a column too, `withAggregate("posts", "votes", "count")` → `posts_count_votes`.
     */
    withAggregate(relation: string, column: string, fn: "count" | "sum" | "avg" | "min" | "max"): this {
        return this.#aggregate([relation], column, fn, "withAggregate") as never;
    }

    /**
     * The aggregate subqueries this query selects.
     */
    getAggregates(): AggregateSpec[] {
        return [...this.#aggregates];
    }

    // ---------------------------------------------------------------- reading

    /**
     * Run the query: its models, with their relations loaded.
     */
    async get(): Promise<ListOf<this>> {
        const rows = await this.#rows();

        if (this.#plain) {
            return (await this.#plainRows(rows)) as ListOf<this>;
        }

        const result = await this.#afterQueryResult(await this.#hydrate(rows));

        // a callback's own value that isn't a list is the result as it gave it
        if (!Array.isArray(result)) {
            return result as ListOf<this>;
        }

        const models = result.filter((item) => typeof (item as AnyModel)?.getKey === "function");

        if (models.length) {
            await this.eagerLoadRelations(models);
        }

        return (result instanceof Collection ? result : Collection.make(result)) as ListOf<this>;
    }

    /**
     * The afterQuery callbacks over what a select returned, in order: each gets the result so far, and a value it
     * returns (anything but undefined) becomes the result.
     */
    async #afterQueryResult(result: unknown): Promise<unknown> {
        for (const fn of this.#afterQuery) {
            const replaced = await fn(result as AnyModel[]);

            if (replaced !== undefined) {
                result = replaced;
            }
        }

        return result;
    }

    /**
     * Plain objects instead of models: get(), first(), find(), paginate(), chunk() … return the rows as plain data —
     * the table's columns cast the way the model casts them, and relations loaded with with() as plain objects and
     * arrays — with none of a model's bookkeeping (no change tracking, events, accessors or methods). Hidden columns are
     * left out unless `{ hidden: true }`. For reading many rows fast: an export, a report, a batch job.
     */
    plain<R = PlainRow>(options: { hidden?: boolean } = {}): this & PlainMode<R> {
        this.#plain = { hidden: options.hidden ?? false };
        return this as this & PlainMode<R>;
    }

    /**
     * Whether the query returns plain objects (plain()).
     */
    isPlain(): boolean {
        return this.#plain !== null;
    }

    /**
     * A plain query's rows as plain data: cast, relations loaded, then the hidden columns removed.
     */
    async #plainRows(rows: Row[]): Promise<Row[]> {
        this.#readAggregates(rows);

        const Model = this.model as ModelStatic;
        const casts = Object.keys(this.#casts).length ? this.#casts : undefined;
        const cast = Model.plainRows(rows, casts) as Row[];

        if (this.#rawRows) {
            cast.forEach((row, i) => this.#rawRows!.set(row, rows[i]!));
        }

        const result = await this.#afterQueryResult(cast);

        // a callback's own value that isn't a list is the result as it gave it
        if (!Array.isArray(result)) {
            return result as Row[];
        }

        const plain = result as Row[];
        const specs = [...this.#eager];
        if (plain.length && specs.length) await this.#loading(() => relationHooks.eagerLoadPlain(Model, plain, specs));
        if (!this.#plain!.hidden) relationHooks.stripHiddenPlain(Model, plain);
        return plain;
    }

    /**
     * Load this query's eager loads onto models (get() does it; cursor() can't).
     */
    async eagerLoadRelations(models: AnyModel[]): Promise<void> {
        const specs = [...this.#eager];
        if (specs.length) await this.#loading(() => relationHooks.eagerLoad(models, specs, this.model));
    }

    /**
     * Load relations: from the replica when this query reads from it.
     */
    #loading<R>(load: () => Promise<R>): Promise<R> {
        return this.#fromReplica ? replicaReads.run(true, load) : load();
    }

    /**
     * The first model, or null. A query limited to no rows (`limit(0)`) has no first one.
     */
    async first(): Promise<ResultOf<this> | null> {
        const models = await this.clone()
            .limit(this.#limit === 0 ? 0 : 1)
            .get();
        return (models[0] ?? null) as ResultOf<this> | null;
    }

    /**
     * The first model, or ModelNotFoundException.
     */
    async firstOrFail(): Promise<ResultOf<this>> {
        const model = await this.first();
        if (!model) throw new ModelNotFoundException((this.model as ModelStatic).name);
        return model;
    }

    /**
     * The first model, or what fn returns.
     */
    async firstOr<R>(fn: () => R | Promise<R>): Promise<ResultOf<this> | R> {
        return (await this.first()) ?? (await fn());
    }

    /**
     * The first model matching a condition.
     */
    async firstWhere(column: string, operator: Operator | unknown, value?: unknown): Promise<ResultOf<this> | null> {
        const q = this.#readable(false);

        q.#andOwn((own) => {
            if (value === undefined) {
                own.#addWhere("and", column, "=", operator, "firstWhere");
            } else {
                own.#addWhere("and", column, operator as string, value, "firstWhere");
            }
        });

        return q.first();
    }

    /**
     * The only model matching: ModelNotFoundException when none, MultipleRecordsFoundException when more than one.
     */
    async sole(): Promise<ResultOf<this>> {
        const models = await this.clone().limit(2).get();
        if (!models.length) throw new ModelNotFoundException((this.model as ModelStatic).name);
        if (models.length > 1) throw new MultipleRecordsFoundException(models.length);
        return models[0] as ResultOf<this>;
    }

    /**
     * The model with this primary key, or null; with several keys, a collection of those found.
     */
    find(id: Key): Promise<ResultOf<this> | null>;
    find(ids: readonly Key[]): Promise<ListOf<this>>;
    async find(id: unknown): Promise<unknown> {
        if (Array.isArray(id)) {
            return this.findMany(id);
        }

        return this.#readable(false)
            .#andOwn((q) => q.whereKey(id as Key))
            .first();
    }

    /**
     * The models with these primary keys (those found).
     */
    async findMany(ids: readonly Key[]): Promise<ListOf<this>> {
        if (!ids.length) return (this.#plain ? [] : Collection.make<ResultOf<this>>()) as ListOf<this>;
        return this.#readable(false)
            .#andOwn((q) => q.whereKey(ids))
            .get();
    }

    /**
     * The model with this key, or ModelNotFoundException; with several keys, all of them or the exception.
     */
    findOrFail(id: Key): Promise<ResultOf<this>>;
    findOrFail(ids: readonly Key[]): Promise<ListOf<this>>;
    async findOrFail(id: unknown): Promise<unknown> {
        if (Array.isArray(id)) {
            const found = await this.findMany(id);
            const unique = new Set(id.map(String));
            if (found.length !== unique.size) {
                const key = (this.model as ModelStatic).primaryKey as string;
                const have = new Set(found.map((row) => String(readValue(row, key))));
                throw new ModelNotFoundException(
                    (this.model as ModelStatic).name,
                    [...unique].filter((k) => !have.has(k))
                );
            }
            return found;
        }
        const model = await this.find(id as Key);
        if (!model) throw new ModelNotFoundException((this.model as ModelStatic).name, [id]);
        return model;
    }

    /**
     * The model with this key, or what fn returns.
     */
    async findOr<R>(id: Key, fn: () => R | Promise<R>): Promise<ResultOf<this> | R> {
        return (await this.find(id)) ?? (await fn());
    }

    /**
     * The model with this key, or a new unsaved one.
     */
    async findOrNew(id: Key): Promise<ResultOf<this> | InstanceOf<C>> {
        return (await this.find(id)) ?? (this.newModelInstance() as InstanceOf<C>);
    }

    /**
     * One column of the first row (cast like the model casts it), or null.
     */
    async value<V = unknown>(column: string): Promise<V | null> {
        const model = await this.#readable(false)
            .select(column as Selection)
            .first();
        return model ? (readValue(model, selectedName(column)) as V) : null;
    }

    /**
     * One column of the first row, or ModelNotFoundException.
     */
    async valueOrFail<V = unknown>(column: string): Promise<V> {
        const model = await this.#readable(false)
            .select(column as Selection)
            .firstOrFail();
        return readValue(model, selectedName(column)) as V;
    }

    /**
     * One column of the only row, or the sole() exceptions.
     */
    async soleValue<V = unknown>(column: string): Promise<V> {
        const model = await this.#readable(false)
            .select(column as Selection)
            .sole();
        return readValue(model, selectedName(column)) as V;
    }

    /**
     * One column of every row (cast like the model casts it); with `key`, an object of value by key.
     */
    pluck<V = unknown>(column: string): Promise<Collection<V>>;
    pluck<V = unknown>(column: string, key: string): Promise<Record<string, V>>;
    async pluck(column: string, key?: string): Promise<unknown> {
        const q = this.#readable(false);
        q.#eager = [];
        q.#aggregates = [];
        q.select(...((key ? [column, key] : [column]) as Selection[]));
        const models = await q.get();
        const values = models.map((m) => readValue(m, selectedName(column)));
        if (!key) return Collection.make(values);
        return Object.fromEntries(models.map((m, i) => [String(readValue(m, selectedName(key))), values[i]]));
    }

    /**
     * Whether any row matches.
     */
    async exists(): Promise<boolean> {
        const q = this.#forExecution();
        const kysely = q.#kysely(true);
        // a union's rows are every member's: `exists (select … union select …)`
        const inner = q.#build(kysely, q.#unions.length ? "select" : "exists");
        // SQL Server can't select a condition: it selects 1 or 0 for it
        const row = await (
            q.getConnection().grammar.dialect === "mssql"
                ? kysely.selectNoFrom(sql`case when exists ${inner} then 1 else 0 end`.as("exists"))
                : kysely.selectNoFrom((eb) => eb.exists(inner).as("exists"))
        ).executeTakeFirst();
        return Boolean(row && toBool((row as Row).exists));
    }

    /**
     * Whether no row matches.
     */
    async doesntExist(): Promise<boolean> {
        return !(await this.exists());
    }

    /**
     * Run fn when a row exists, or the other one when none does; returns whichever ran.
     */
    async existsOr<R>(fn: () => R | Promise<R>): Promise<true | R> {
        return (await this.exists()) ? true : await fn();
    }

    /**
     * How many rows match (a grouped or distinct query is counted as a subquery, so groups count once each; a grouped
     * count's subquery selects only the groups).
     */
    async count(column: string = "*"): Promise<number> {
        return Number((await this.#aggregateValue("count", column)) ?? 0);
    }

    /**
     * The smallest value of a column.
     */
    async min<V = unknown>(column: string): Promise<V | null> {
        return this.#castAggregate(column, await this.#aggregateValue("min", column)) as V | null;
    }

    /**
     * The largest value of a column.
     */
    async max<V = unknown>(column: string): Promise<V | null> {
        return this.#castAggregate(column, await this.#aggregateValue("max", column)) as V | null;
    }

    /**
     * The sum of a column: a number, or for a column cast as a decimal its exact text at the cast's scale (0, or
     * "0.00", when no rows).
     */
    async sum(column: string): Promise<number | string> {
        const value = (await this.#aggregateValue("sum", column)) ?? 0;
        const name = column.split(".").pop()!;

        if ((this.model as ModelStatic).castsAsDecimal?.(name)) {
            return this.#castAggregate(column, value) as string;
        }

        return numeric(value) as number;
    }

    /**
     * The average of a column, or null when no rows: a full double on every database, whether the column holds
     * integers, floats or decimals (MySQL would keep four places more than the column, SQL Server six).
     */
    async avg(column: string): Promise<number | null> {
        const value = await this.#aggregateValue("avg", column);
        return value === null || value === undefined ? null : Number(value);
    }

    /**
     * The average of a column, as avg() gives it.
     */
    async average(column: string): Promise<number | null> {
        return this.avg(column);
    }

    /**
     * Run fn with the models a page at a time (ordered by the primary key unless the query has an order); fn returning
     * false stops. Returns false when stopped. The query's own limit and offset are kept: the pages start at its offset
     * and end at its limit.
     */
    async chunk(count: number, fn: (models: ListOf<this>, page: number) => unknown): Promise<boolean> {
        let page = 0;

        for await (const models of this.#pages(count, "chunk")) {
            page++;

            if ((await fn(models, page)) === false) {
                return false;
            }
        }

        return true;
    }

    /**
     * Run fn a page at a time, paging by the key (`where id > last`), so rows changed by fn don't shift the pages. The
     * query's limit is kept, and its offset skips rows before the first page. The key must be among the selected
     * columns, or it is refused before fn sees a page.
     */
    async chunkById(
        count: number,
        fn: (models: ListOf<this>, page: number) => unknown,
        column?: string,
        alias?: string,
        descending = false
    ): Promise<boolean> {
        return this.#chunkById(count, fn, column, alias, descending, descending ? "chunkByIdDesc" : "chunkById");
    }

    /**
     * chunkById, descending.
     */
    async chunkByIdDesc(count: number, fn: (models: ListOf<this>, page: number) => unknown, column?: string, alias?: string): Promise<boolean> {
        return this.#chunkById(count, fn, column, alias, true, "chunkByIdDesc");
    }

    /**
     * chunkById and its variants; a refusal names `method`, the method called.
     */
    async #chunkById(
        count: number,
        fn: (models: ListOf<this>, page: number) => unknown,
        column: string | undefined,
        alias: string | undefined,
        descending: boolean,
        method: string
    ): Promise<boolean> {
        let page = 0;

        for await (const models of this.#pagesById(count, column, alias, descending, method)) {
            page++;

            if ((await fn(models, page)) === false) {
                return false;
            }
        }

        return true;
    }

    /**
     * Run fn for every model, loading them a page at a time (as chunk() does); fn returning false stops.
     */
    async each(fn: (model: ResultOf<this>, index: number) => unknown, count = 1000): Promise<boolean> {
        let index = 0;

        for await (const models of this.#pages(count, "each")) {
            for (const model of models) {
                if ((await fn(model as ResultOf<this>, index++)) === false) {
                    return false;
                }
            }
        }

        return true;
    }

    /**
     * Run fn for every model, paging by the key (as chunkById() does).
     */
    async eachById(fn: (model: ResultOf<this>, index: number) => unknown, count = 1000, column?: string, alias?: string): Promise<boolean> {
        let index = 0;

        for await (const models of this.#pagesById(count, column, alias, false, "eachById")) {
            for (const model of models) {
                if ((await fn(model as ResultOf<this>, index++)) === false) {
                    return false;
                }
            }
        }

        return true;
    }

    /**
     * Every model, one at a time, loaded a page at a time (as chunk() reads them): `for await (const user of
     * User.lazy())`.
     */
    async *lazy(chunkSize = 1000): AsyncGenerator<ResultOf<this>> {
        for await (const models of this.#pages(chunkSize, "lazy")) {
            for (const model of models) {
                yield model as ResultOf<this>;
            }
        }
    }

    /**
     * Every model, paging by the key (as chunkById() reads them).
     */
    async *lazyById(chunkSize = 1000, column?: string, alias?: string, descending = false): AsyncGenerator<ResultOf<this>> {
        for await (const models of this.#pagesById(chunkSize, column, alias, descending, descending ? "lazyByIdDesc" : "lazyById")) {
            for (const model of models) {
                yield model as ResultOf<this>;
            }
        }
    }

    /**
     * lazyById, descending.
     */
    lazyByIdDesc(chunkSize = 1000, column?: string, alias?: string): AsyncGenerator<ResultOf<this>> {
        return this.lazyById(chunkSize, column, alias, true);
    }

    /**
     * The pages of chunk(), each() and lazy(): `limit ? offset ?` a page at a time, in the query's order (the primary
     * key's when it has none). The query's own offset is where the first page starts, and its limit is how many rows
     * the pages hold in all; a page shorter than the size is the last.
     */
    async *#pages(count: number, method: string): AsyncGenerator<ListOf<this>> {
        const size = chunkSize(count, method);
        const q = this.#ordered();
        const skip = q.#offset ?? 0;
        let remaining = q.#limit;

        for (let page = 1; ; page++) {
            const limit = remaining === null ? size : Math.min(size, remaining);

            if (limit === 0) {
                return;
            }

            const models = await q
                .clone()
                .offset((page - 1) * size + skip)
                .limit(limit)
                .get();

            if (!models.length) {
                return;
            }

            if (remaining !== null) {
                remaining = Math.max(remaining - models.length, 0);
            }

            yield models;

            if (models.length < size) {
                return;
            }
        }
    }

    /**
     * The pages of chunkById(), eachById() and lazyById(): ordered by the key alone, each after (or before) the last key
     * of the page before it. The query's offset skips rows before the first page only, and its limit is how many rows
     * the pages hold in all. A page whose last row has no key (the select leaves it out) is refused before it is
     * handed over, since the next page couldn't start after it.
     */
    async *#pagesById(
        count: number,
        column: string | undefined,
        alias: string | undefined,
        descending: boolean,
        method: string
    ): AsyncGenerator<ListOf<this>> {
        const size = chunkSize(count, method);
        const key = (column ?? (this.model as ModelStatic).primaryKey) as string;
        const attribute = alias ?? (key.includes(".") ? key.split(".").pop()! : key);
        let remaining = this.#limit;
        let last: unknown = null;

        for (let page = 1; ; page++) {
            const limit = remaining === null ? size : Math.min(size, remaining);

            if (limit === 0) {
                return;
            }

            const q = this.#readable(true);
            q.#orders = [];

            // the next pages start after the last key, so the offset has done its work
            if (page > 1) {
                q.#offset = null;
            }

            if (last !== null) {
                q.#andOwn((own) => own.#addWhere("and", own.qualifyColumn(key), descending ? "<" : ">", last, method));
            }

            const models = await q
                .orderBy(q.qualifyColumn(key) as string, descending ? "desc" : "asc")
                .limit(limit)
                .get();

            if (!models.length) {
                return;
            }

            last = readValue(models[models.length - 1], attribute);

            if (last === null || last === undefined) {
                throw new Error(
                    `${method}: the column [${attribute}] is missing from the results. Select it, so each page can start after the last one.`
                );
            }

            if (remaining !== null) {
                remaining = Math.max(remaining - models.length, 0);
            }

            yield models;

            if (models.length < size) {
                return;
            }
        }
    }

    /**
     * Every model from one query, made one at a time as the loop asks for it; relations aren't eager-loaded. The path
     * is chosen by the database and the transaction, never by an error:
     * - Postgres: one query; the driver hands over every row it read, and the models are made one at a time;
     * - MySQL and SQL Server: one query whose rows the driver streams, a few hundred at a time, holding its connection
     *   until the loop ends; inside a transaction, which has the one connection a query in the loop would wait for, a
     *   page at a time, as lazy() reads them;
     * - SQLite: a page at a time, since its one connection would wait for a stream too.
     */
    async *cursor(): AsyncGenerator<ResultOf<this>> {
        const dialect = this.getConnection().grammar.dialect;

        if (dialect === "sqlite" || (dialect !== "postgres" && transactionLevel(this.getConnection().name) > 0)) {
            for await (const model of this.lazy()) {
                yield model;
            }

            return;
        }

        const q = this.#forExecution();
        const kysely = q.#kysely(true);
        const query = q.#build(kysely, "select");
        // one row's model, or what the afterQuery callbacks put in its place (nothing, when they leave an empty list)
        const one = async (row: Row) => {
            const result = this.#plain ? await this.#plainRows([row]) : await this.#afterQueryResult(await this.#hydrate([row]));

            return (Array.isArray(result) ? result[0] : result) as ResultOf<this> | undefined;
        };

        // the Postgres driver reads every row of a query before it hands them over (folio sets up no server cursor):
        // one query, the rows it gave, a model at a time
        if (dialect === "postgres") {
            for (const row of (await query.execute()) as Row[]) {
                const model = await one(row);

                if (model !== undefined && model !== null) {
                    yield model;
                }
            }

            return;
        }

        const stream = query.stream(500) as AsyncIterableIterator<Row>;

        // the stream holds a connection until it ends: a loop that stops early (break, return, a throw) ends it here,
        // and closing the connection ends it too
        const streams = this.getConnection().streams;
        streams.add(stream);

        try {
            for await (const row of { [Symbol.asyncIterator]: () => stream }) {
                const model = await one(row);

                if (model !== undefined && model !== null) {
                    yield model;
                }
            }
        } finally {
            streams.delete(stream);
            await stream.return?.();
        }
    }

    /**
     * One page and the total: counted first, the page fetched only when there are rows.
     * `paginate(25, page)`, `paginate({ page, per_page })`, or no arguments: the model's perPage and the resolved page.
     */
    async paginate(perPage?: PageInput, page?: number, options: PageOptions = {}): Promise<LengthAwarePaginator<ResultOf<this>>> {
        const [size, current] = this.#page(perPage, page, options.pageName);
        const total = await this.#countForPagination();
        const items = (total ? await this.#keyLast().forPage(current, size).get() : this.#plain ? [] : Collection.make()) as ResultOf<this>[];

        return new LengthAwarePaginator(items, total, size, current, options);
    }

    /**
     * One page without a total: one extra row says whether there is a next page.
     */
    async simplePaginate(perPage?: PageInput, page?: number, options: PageOptions = {}): Promise<Paginator<ResultOf<this>>> {
        const [size, current] = this.#page(perPage, page, options.pageName);
        const items = await this.#keyLast()
            .offset((current - 1) * size)
            .limit(size + 1)
            .get();

        return new Paginator(items as ResultOf<this>[], size, current, options);
    }

    /**
     * A copy ordered by the primary key last, unless its order has the key already: pages need an order that tells every
     * row apart, or rows with the same value can land on two pages or none (SQL Server pages them differently each
     * time). A grouped, distinct or union query has no key to order by, and is left as it is.
     */
    #keyLast(): this {
        const q = this.clone();
        const key = (this.model as ModelStatic).primaryKey as string;

        if (q.#groups.length || q.#unions.length || q.#distinct !== false || q.#groupColumn !== null || q.#joins.length) {
            return q;
        }

        if (q.#orders.some((o) => o.column !== null && o.column.split(".").pop() === key)) {
            return q;
        }

        q.orderBy(q.qualifyColumn(key) as string, q.#orders.at(-1)?.direction ?? "asc");

        return q;
    }

    /**
     * One page after (or before) a cursor, in the query's order: stable under inserts, no
     * offset. Orders by the primary key when the query has no order.
     */
    async cursorPaginate(
        perPage?: number,
        cursor?: Cursor | string | null,
        options: PageOptions & { cursorName?: string } = {}
    ): Promise<CursorPaginator<ResultOf<this>>> {
        const size = perPage ?? (this.model as ModelStatic).perPage ?? 15;
        const name = options.cursorName ?? "cursor";
        const current = cursor instanceof Cursor ? cursor : Cursor.fromEncoded(cursor ?? AbstractPaginator.resolveCurrentCursor(name));
        const q = this.#readable(true);
        const key = (this.model as ModelStatic).primaryKey as string;

        // A page ends after a row, so the order must tell every row apart: the key comes last, after the query's own
        // order, unless that order already has it (rows with the same value would be skipped or repeated otherwise).
        if (!q.#orderColumns.some((o) => o.attribute === key)) {
            q.orderBy(q.qualifyColumn(key) as string, q.#orderColumns.at(-1)?.direction ?? "asc");
        }

        const orders = q.#orderColumns;

        if (orders.length !== q.#orders.length) {
            throw new Error("cursorPaginate() needs every order to be a column (orderBy(column, direction)).");
        }

        const backwards = current?.pointsToPreviousItems() ?? false;
        // where NULLs sort for an ascending order: last on Postgres, first on the others
        const nullsLast = this.getConnection().grammar.dialect === "postgres";

        const grammar = this.getConnection().grammar;

        if (current) {
            q.#andOwn((own) =>
                own.#push("and", (eb) =>
                    cursorCondition(
                        eb,
                        orders,
                        current,
                        backwards,
                        nullsLast,
                        key,
                        // a JSON path compares as its order sorts it: its value by type, as jsonOrder() reads it
                        (column, v) => (column.includes("->") ? (grammar.jsonCursorBinding(v) as never) : this.#value(v)),
                        (column) => (column.includes("->") ? q.#orderRef(q.#own(column)) : q.#ref(eb, column))
                    )
                )
            );
        }

        if (backwards) {
            q.#orders = [];
            for (const o of orders) q.orderBy(o.column as string, o.direction === "asc" ? "desc" : "asc");
        }
        // a plain row keeps only its cast values, so the rows as read are kept for the cursor
        const raw = this.#plain ? new WeakMap<object, Row>() : null;
        q.#rawRows = raw;

        let items = [...(await q.limit(size + 1).get())] as ResultOf<this>[];
        const hasMore = items.length > size;
        if (hasMore) items = items.slice(0, size);
        if (backwards) items = items.reverse();
        if (!this.#plain) items = Collection.make(items);
        const paramsOf = (model: AnyModel) => Object.fromEntries(orders.map((o) => [o.attribute, this.#cursorValue(model, o.attribute, raw)]));
        const firstItem = items[0] as AnyModel | undefined;
        const lastItem = items[items.length - 1] as AnyModel | undefined;
        const next = (backwards ? current !== null : hasMore) && lastItem ? new Cursor(paramsOf(lastItem), true) : null;
        const previous = (backwards ? hasMore : current !== null) && firstItem ? new Cursor(paramsOf(firstItem), false) : null;
        return new CursorPaginator(items as ResultOf<this>[], size, current, { next, previous, hasMore }, { ...options, cursorName: name });
    }

    /**
     * The value a cursor holds for one order column of a row: the value as the database gave it, not as a cast turned
     * it, so the next page compares it with the column as it's stored (a date column's `2005-01-11` on SQLite, not a
     * time; a decimal sum as SQLite's number, not text). A JSON path holds the value at the path, in the form its order
     * compares (jsonCursorValue). A value JSON can't carry as it is (MySQL's bit, read as bytes) is the model's own.
     */
    #cursorValue(row: AnyModel, attribute: string, raw: WeakMap<object, Row> | null): unknown {
        const model = typeof row?.getRawOriginal === "function";
        const read = (name: string): [boolean, unknown] => {
            if (model) {
                return Object.prototype.hasOwnProperty.call(row, name) ? [true, row.getRawOriginal(name)] : [false, undefined];
            }

            const stored = raw?.get(row);

            return stored && name in stored ? [true, stored[name]] : [false, undefined];
        };

        if (attribute.includes("->")) {
            const [base, path] = splitJson(attribute);
            const [found, document] = read(base);

            if (!found) {
                throw new Error(
                    `cursorPaginate(): the column [${base}] is missing from the results. Select it, so the next page can start after this one.`
                );
            }

            return this.getConnection().grammar.jsonCursorValue(typeof document === "string" ? JSON.parse(document) : document, path);
        }

        const [found, value] = read(attribute);

        if (found && cursorSafe(value)) {
            return value;
        }

        return readValue(row, attribute);
    }

    /**
     * The query's SQL with `?`-style placeholders (as Kysely compiles it for this database).
     */
    toSql(): string {
        const q = this.#forExecution();
        return q.#build(q.#kysely(), "select").compile().sql;
    }

    /**
     * The query's SQL and its bindings.
     */
    toCompiled(): { sql: string; parameters: readonly unknown[] } {
        const q = this.#forExecution();
        const compiled = q.#build(q.#kysely(), "select").compile();
        return { sql: compiled.sql, parameters: compiled.parameters };
    }

    /**
     * The query's SQL with its bindings written in (for reading and debugging only; never run it).
     */
    toRawSql(): string {
        const { sql: text, parameters } = this.toCompiled();
        return inlineBindings(text, parameters, this.getConnection().grammar.dialect);
    }

    /**
     * The Kysely select this builder makes (global scopes applied), on the current transaction: plain rows, Kysely's types.
     */
    toBase(): SelectQueryBuilder<Record<string, Record<string, unknown>>, string, Record<string, unknown>> {
        const q = this.applyScopes();
        return q.#build(q.#kysely(true), "select") as never;
    }

    /**
     * The query as Kysely reads an expression: its select (global scopes applied), so a query can go inside the sql tag
     * as a subquery, `sql\`id in ${query}\`` giving `id in (select …)`.
     */
    toOperationNode(): OperationNode {
        const q = this.applyScopes();

        return q.#build(q.#kysely(true), "select").toOperationNode();
    }

    /**
     * The query as a subquery of another (whereHas, withCount, whereIn): built on that query's expression builder.
     */
    toSubquery(eb: AnyEb, mode: "select" | "exists" = "select"): AnySelect {
        const q = this.applyScopes();

        // SQL Server refuses an ORDER BY in a subquery without TOP or OFFSET; there it orders nothing anyway, so it goes
        if (q.getConnection().grammar.dialect === "mssql" && q.#orders.length && q.#limit === null && q.#offset === null) {
            const unordered = q.clone();
            unordered.#orders = [];

            return unordered.#build(eb as unknown as AnyKysely, mode);
        }

        return q.#build(eb as unknown as AnyKysely, mode);
    }

    /**
     * The query as the subquery of an aggregate (withCount, withSum, has("posts", ">=", 3)): `value` over its rows,
     * where `ref` names a column of them. A query with its own limit or offset (a relation defined as a top three) is
     * read as a derived table first, so the aggregate is of the rows it keeps: `(select count(*) from (select … limit
     * 3) as "limited")`, as you'd write it.
     */
    aggregateSubquery(eb: AnyEb, value: (ref: (column: string) => Expression<unknown>) => Expression<unknown>): AnySelect {
        if (this.#limit === null && !this.#offset) {
            return this.toSubquery(eb, "exists")
                .clearSelect()
                .select(value((column) => eb.ref(column)) as never);
        }

        const limited = this.toSubquery(eb, "select").as("limited");

        return eb
            .selectFrom(limited as never)
            .select(value((column) => eb.ref(`limited.${column.slice(column.lastIndexOf(".") + 1)}`)) as never) as AnySelect;
    }

    // ---------------------------------------------------------------- writing

    /**
     * A new model of the query's class, with the query's pending attributes (a relation query's foreign key), not saved.
     */
    newModelInstance(attributes: Record<string, unknown> = {}): InstanceOf<C> {
        return this.#newModel(attributes, false);
    }

    /**
     * A new model with the attributes given (fillable only, unless forced), then the query's pending attributes: a
     * relation's foreign key and morph type come last, so the attributes given can't move the model to another parent.
     */
    #newModel(attributes: Row, force: boolean): InstanceOf<C> {
        const Model = this.model as ModelStatic;
        const model = new Model();
        const pending = this.getPendingAttributes();

        // set first, the relation's columns lead the insert; set again last, they win over the attributes given
        model.forceFill?.(pending);

        if (force) {
            model.forceFill(attributes);
        } else {
            model.fill(attributes);
        }

        model.forceFill?.(pending);

        if (this.#connectionName) {
            model.setConnection(this.#connectionName);
        }

        return model as InstanceOf<C>;
    }

    /**
     * A new model, saved: fillable attributes only.
     */
    async create(attributes: Record<string, unknown> = {}): Promise<InstanceOf<C>> {
        const model = this.newModelInstance(attributes) as AnyModel;
        await model.save();
        return model;
    }

    /**
     * create() without firing model events.
     */
    async createQuietly(attributes: Record<string, unknown> = {}): Promise<InstanceOf<C>> {
        const model = this.newModelInstance(attributes) as AnyModel;
        await model.saveQuietly();
        return model;
    }

    /**
     * A new model saved with every attribute given, guarded or not.
     */
    async forceCreate(attributes: Record<string, unknown>): Promise<InstanceOf<C>> {
        const model = this.#newModel(attributes as Row, true) as AnyModel;
        await model.save();

        return model;
    }

    /**
     * forceCreate() without firing model events.
     */
    async forceCreateQuietly(attributes: Record<string, unknown>): Promise<InstanceOf<C>> {
        const model = this.#newModel(attributes as Row, true) as AnyModel;
        await model.saveQuietly();

        return model;
    }

    /**
     * A new unsaved model.
     */
    make(attributes: Record<string, unknown> = {}): InstanceOf<C> {
        return this.newModelInstance(attributes);
    }

    /**
     * The first model matching `attributes`, or a new unsaved one with `values` too.
     */
    async firstOrNew(attributes: Record<string, unknown> = {}, values: Record<string, unknown> = {}): Promise<ResultOf<this> | InstanceOf<C>> {
        const found = await this.#matching(attributes as Row).first();
        return found ?? this.newModelInstance({ ...attributes, ...values });
    }

    /**
     * The first model matching `attributes`, or a new one created with `values` too.
     */
    async firstOrCreate(attributes: Record<string, unknown> = {}, values: Record<string, unknown> = {}): Promise<ResultOf<this> | InstanceOf<C>> {
        const found = await this.#matching(attributes as Row).first();
        if (found) return found;
        return this.createOrFirst(attributes, values);
    }

    /**
     * Create a model; when a unique constraint says it already exists, return that one.
     */
    async createOrFirst(attributes: Record<string, unknown> = {}, values: Record<string, unknown> = {}): Promise<ResultOf<this> | InstanceOf<C>> {
        this.#checkSearchKeys(attributes as Row);

        try {
            return await transaction(() => this.create({ ...attributes, ...values }), { connection: this.#connectionName ?? undefined });
        } catch (err) {
            if (!isUniqueViolation(err)) throw err;
            const existing = await this.#matching(attributes as Row).first();
            if (!existing) throw err;
            return existing;
        }
    }

    /**
     * Refuse a search key the new model couldn't get: fill() leaves out a column that isn't fillable, so the row made
     * when nothing matches wouldn't have the value it was searched by (and a NOT NULL column would fail).
     */
    #checkSearchKeys(attributes: Row): void {
        const model = new (this.model as ModelStatic)() as AnyModel;
        const pending = this.#pendingAttributes;

        for (const key of Object.keys(attributes)) {
            if (!(key in pending) && !model.isFillable(key)) {
                throw new MassAssignmentException(
                    `[${key}] is a search key that isn't fillable on [${(this.model as ModelStatic).name}], so a new row couldn't have it. ` +
                        "Add it to fillable, or create the row with forceCreate()."
                );
            }
        }
    }

    /**
     * Update the first model matching `attributes` with `values`, or create one with both.
     */
    async updateOrCreate(attributes: Record<string, unknown>, values: Record<string, unknown> = {}): Promise<ResultOf<this> | InstanceOf<C>> {
        const found = (await this.#matching(attributes as Row).first()) as AnyModel | null;
        if (!found) {
            const model = (await this.createOrFirst(attributes, values)) as AnyModel;

            // another call made the row first: this one's values still go on it
            if (!model.wasRecentlyCreated) {
                model.fill(values);
                model.forceFill?.(this.getPendingAttributes());
                await model.save();
            }

            return model;
        }

        // as on a new model, the relation's own attributes come last
        found.fill(values);
        found.forceFill?.(this.getPendingAttributes());
        await found.save();

        return found;
    }

    /**
     * Update the first row matching `attributes` with `values`, or insert one row of both when none matches. Rows as
     * insert() writes them: no models, events or timestamps, each value through its column's cast. `values` may be a
     * function of whether the row exists. Returns whether it ran. A union is refused, as update() refuses it.
     */
    async updateOrInsert(
        attributes: Record<string, unknown>,
        values: Record<string, unknown> | Row | ((exists: boolean) => Record<string, unknown> | Row) = {}
    ): Promise<boolean> {
        this.#refuseUnionWrite("updateOrInsert");

        const matching = this.#matching(attributes as Row);
        const exists = await matching.exists();
        const resolved = (typeof values === "function" ? values(exists) : values) as Row;
        if (!exists) return this.#insert({ ...attributes, ...resolved }, "updateOrInsert");
        if (!Object.keys(resolved).length) return true;
        return (await matching.limit(1).#update(resolved, "updateOrInsert")) > 0;
    }

    /**
     * The first model matching `attributes`, trashed or not, restored; or a new one created with `values` too. After
     * withoutTrashed() it looks among the live rows only, after onlyTrashed() among the trashed rows only.
     */
    async restoreOrCreate(attributes: Record<string, unknown> = {}, values: Record<string, unknown> = {}): Promise<ResultOf<this> | InstanceOf<C>> {
        this.#requireSoftDeletes("restoreOrCreate");
        const model = (await this.#includingTrashed().firstOrCreate(attributes, values)) as AnyModel;
        await model.restore();
        return model;
    }

    /**
     * Create a model; when a unique constraint says it already exists (trashed or not), restore that one. After
     * withoutTrashed() or onlyTrashed() the row it reads back must also be live, or trashed, as that switch says.
     */
    async createOrRestore(attributes: Record<string, unknown> = {}, values: Record<string, unknown> = {}): Promise<ResultOf<this> | InstanceOf<C>> {
        this.#requireSoftDeletes("createOrRestore");
        const model = (await this.#includingTrashed().createOrFirst(attributes, values)) as AnyModel;
        await model.restore();
        return model;
    }

    /**
     * Add to a column of the first model matching `attributes`, or create it with the column at `default`.
     */
    async incrementOrCreate(
        attributes: Record<string, unknown>,
        column = "count",
        defaultValue = 1,
        step = 1,
        extra: Record<string, unknown> = {}
    ): Promise<ResultOf<this> | InstanceOf<C>> {
        const found = (await this.#matching(attributes as Row).first()) as AnyModel | null;
        if (!found) return this.createOrFirst(attributes, { [column]: defaultValue, ...extra } as never);
        await found.increment(column, step, extra);
        return found;
    }

    /**
     * Update every matching row (no model events, timestamps moved on): the number of rows changed.
     */
    async update(values: Record<string, unknown>): Promise<number> {
        // an undefined value is no value: its column stays as it is, and with nothing left to set, nothing runs
        const given = Object.fromEntries(Object.entries(values as Row).filter(([, value]) => value !== undefined));

        if (!Object.keys(given).length) {
            return 0;
        }

        return this.#update(this.#withUpdatedAt(given), "update");
    }

    /**
     * Add to a column of every matching row (and set `extra`): the number of rows changed. The amount is a finite
     * number or numeric text (`"0.10"`); NaN, Infinity and anything else are refused before anything is sent.
     */
    async increment(column: string, amount: number | string = 1, extra: Record<string, unknown> = {}): Promise<number> {
        return this.#step({ [column]: amount }, extra as Row, "+", "increment");
    }

    /**
     * Take from a column of every matching row; the amount as increment() takes it.
     */
    async decrement(column: string, amount: number | string = 1, extra: Record<string, unknown> = {}): Promise<number> {
        return this.#step({ [column]: amount }, extra as Row, "-", "decrement");
    }

    /**
     * Add to several columns at once: `incrementEach({ votes: 5, balance: 100 })`; each amount as increment() takes it.
     */
    async incrementEach(columns: Record<string, number | string>, extra: Record<string, unknown> = {}): Promise<number> {
        return this.#step(columns as Record<string, number | string>, extra as Row, "+", "incrementEach");
    }

    /**
     * Take from several columns at once; each amount as increment() takes it.
     */
    async decrementEach(columns: Record<string, number | string>, extra: Record<string, unknown> = {}): Promise<number> {
        return this.#step(columns as Record<string, number | string>, extra as Row, "-", "decrementEach");
    }

    /**
     * Delete every matching row (a soft delete for a model that soft deletes): the number of rows.
     */
    async delete(): Promise<number> {
        const Model = this.model as ModelStatic;
        if (Model.softDeletes) {
            const column = Model.DELETED_AT as string;
            const now = Model.freshTimestamp();
            const q = this.clone();

            // with the soft-delete scope left out (withTrashed) or turned around (onlyTrashed), the rows already
            // trashed keep their deleted_at
            if (q.removedScopes().includes(SOFT_DELETES) || q.#onlyTrashed) {
                q.#andOwn((own) => own.whereNull(own.qualifyColumn(column) as string));
            }

            return q.#update(q.#withUpdatedAt({ [column]: now }, now), "delete");
        }

        return this.#delete("delete");
    }

    /**
     * Delete every matching row for good, trashed rows included: the soft-delete condition is left out, the other
     * global scopes still apply. After onlyTrashed() it deletes only the trashed rows, after withoutTrashed() only the
     * live ones: the last switch counts.
     */
    async forceDelete(): Promise<number> {
        return this.#includingTrashed().#delete("forceDelete");
    }

    /**
     * Restore every matching soft-deleted row (no model events): the number of rows. After onlyTrashed() it changes only
     * the trashed rows, after withoutTrashed() only the live ones (so it restores nothing): the last switch counts.
     */
    async restore(): Promise<number> {
        this.#requireSoftDeletes("restore");
        const q = this.#includingTrashed();
        const Model = this.model as ModelStatic;
        return q.#update(q.#withUpdatedAt({ [Model.DELETED_AT]: null }), "restore");
    }

    /**
     * Refuse a soft-delete call on a model that doesn't soft delete: it would read or change every row without a word.
     */
    #requireSoftDeletes(method: string): void {
        const Model = this.model as ModelStatic;

        if (!Model.softDeletes) {
            throw new Error(`${method}() needs a model that soft deletes; [${Model.name}] doesn't (add column.softDeletes()).`);
        }
    }

    /**
     * A copy that reaches the trashed rows, for forceDelete(), restore(), restoreOrCreate() and createOrRestore(): the
     * soft-delete condition left out, unless withoutTrashed() or onlyTrashed() was the last switch the query was
     * given, which keeps the condition as that switch set it (live rows only, or trashed rows only).
     */
    #includingTrashed(): this {
        const q = this.clone();

        if (!q.#keepSoftDeletes) {
            q.withoutGlobalScope(SOFT_DELETES);
        }

        return q;
    }

    /**
     * Insert rows (no models, events or timestamps; each value through its column's cast). Returns whether it ran. A
     * `column->key` value makes the new row's document of its keys: `{ "settings->theme": "dark" }` inserts settings
     * `{ "theme": "dark" }` (documentsOf, which says what it refuses).
     */
    async insert(rows: Record<string, unknown> | readonly Record<string, unknown>[]): Promise<boolean> {
        return this.#insert(rows as Row | readonly Row[], "insert");
    }

    /**
     * insert(), a refusal naming `method`, the method called.
     */
    async #insert(rows: Row | readonly Row[], method: string): Promise<boolean> {
        const list = (Array.isArray(rows) ? rows : [rows]) as Row[];

        if (!list.length) {
            return true;
        }

        await this.#inBatches(
            list.map((r) => this.#prepare(documentsOf(r, method))),
            async (batch) => {
                // rows of defaults only: `values (), ()` on MySQL, one `default values` insert per row elsewhere
                if (!Object.keys(batch[0]!).length) {
                    await this.#insertDefaults(batch.length);

                    return batch.length;
                }

                await this.#kysely().insertInto(this.#from).values(batch).execute();

                return batch.length;
            }
        );

        return true;
    }

    /**
     * Insert rows that give no column, each the table's defaults.
     */
    async #insertDefaults(count: number): Promise<void> {
        const kysely = this.#kysely();

        if (this.getConnection().grammar.dialect === "mysql") {
            await sql`insert into ${sql.table(this.#from)} () values ${sql.join(Array.from({ length: count }, () => sql`()`))}`.execute(kysely);

            return;
        }

        for (let i = 0; i < count; i++) {
            await kysely.insertInto(this.#from).defaultValues().execute();
        }
    }

    /**
     * Insert one row and return its new key.
     */
    async insertGetId(row: Record<string, unknown>, sequence?: string): Promise<Key> {
        const kysely = this.#kysely();
        const key = sequence ?? (this.model as ModelStatic).primaryKey;
        const query = kysely.insertInto(this.#from).values(this.#prepare(documentsOf(row as Row, "insertGetId")));
        const grammar = this.getConnection().grammar;
        if (grammar.supportsReturning) {
            const inserted = await query.returning(key).executeTakeFirstOrThrow();
            return (inserted as Row)[key] as Key;
        }
        if (grammar.supportsOutput) {
            const inserted = await insertReadingBack(kysely, query, `${this.getConnection().name}.${this.#from}`, [key as string], key as string);

            return inserted?.[key as string] as Key;
        }

        const result = await query.executeTakeFirstOrThrow();

        // MySQL reads back only an auto-increment key: a key the database makes some other way comes back as 0
        if (!result.insertId) {
            throw new Error(
                `insertGetId() reads the new key from MySQL's auto-increment, and [${this.#from}] gave none. ` +
                    "Make the key yourself (a uuid), or use create(), which reads the row back."
            );
        }

        return Number(result.insertId) as Key;
    }

    /**
     * Insert rows, skipping those a unique constraint rejects: the number inserted. Postgres and SQLite send `on conflict
     * do nothing`. MySQL's `insert ignore` would also turn other errors into warnings (a NULL in a NOT NULL column, a
     * value too long for its column), so MySQL and SQL Server send a plain insert and skip a duplicate in their own way
     * (#insertSkippingDuplicatesOnMysql, #insertSkippingDuplicatesOnSqlServer); every other error still throws.
     */
    async insertOrIgnore(rows: Record<string, unknown> | readonly Record<string, unknown>[]): Promise<number> {
        const list = (Array.isArray(rows) ? rows : [rows]) as Row[];

        if (!list.length) {
            return 0;
        }

        const dialect = this.getConnection().grammar.dialect;

        return this.#inBatches(
            list.map((r) => this.#prepare(documentsOf(r, "insertOrIgnore"))),
            async (batch) => {
                const query = this.#kysely().insertInto(this.#from).values(batch);

                if (dialect === "mssql") {
                    return this.#insertSkippingDuplicatesOnSqlServer(batch);
                }

                if (dialect === "mysql") {
                    return this.#insertSkippingDuplicatesOnMysql(batch);
                }

                const result = await query.onConflict((oc) => oc.doNothing()).executeTakeFirst();

                return Number(result?.numInsertedOrUpdatedRows ?? 0);
            }
        );
    }

    /**
     * insertOrIgnore() on MySQL, and upsert() there with nothing to update: the inserted rows. One row is a plain
     * insert, a duplicate-key error read as the row skipped (MySQL rolls the one statement back): the connection counts
     * a row it found as changed (found rows), so `on duplicate key update` couldn't tell a skipped row from an inserted
     * one. Several rows go in one insert whose duplicates update nothing, `on duplicate key update "t"."c" = "t"."c"`,
     * and MySQL counts the duplicates. The column is one the rows give that the database doesn't number: setting the
     * numbered key to itself fails for a row the same statement numbered, so two rows that share a unique key could
     * not go in together, and a table without that key (a pivot) has no such column at all.
     */
    async #insertSkippingDuplicatesOnMysql(rows: Row[]): Promise<number> {
        const kysely = this.#kysely();

        if (rows.length === 1) {
            try {
                await kysely.insertInto(this.#from).values(rows).execute();

                return 1;
            } catch (err) {
                if (isUniqueViolation(err)) {
                    return 0;
                }

                throw err;
            }
        }

        const key = (this.model as ModelStatic).primaryKey as string;
        const numbered = this.#numberedKey();
        const columns = Object.keys(rows[0]!);
        const column = columns.find((c) => !(numbered && c === key)) ?? columns[0] ?? key;
        const query = kysely
            .insertInto(this.#from)
            .values(rows)
            .onDuplicateKeyUpdate({ [column]: sql.ref(`${this.#from}.${column}`) } as never);
        const result = await kysely.executeQuery(query.compile());

        return rows.length - Number((result as { numChangedRows?: bigint }).numChangedRows ?? 0);
    }

    /**
     * Whether the database numbers the model's key (an auto-increment or identity column): the class says it
     * increments, and the key isn't one of its unique ids (a uuid or ulid folio makes).
     */
    #numberedKey(): boolean {
        const Model = this.model as ModelStatic;
        const ids: string[] = Model.uniqueIdColumns?.() ?? [];

        return Model.incrementing !== false && !ids.includes(Model.primaryKey as string);
    }

    /**
     * insertOrIgnore() on SQL Server, which has no "on conflict do nothing": the rows in one insert, or, when one of
     * them repeats a unique key, each row on its own with the duplicates skipped.
     */
    async #insertSkippingDuplicatesOnSqlServer(rows: Row[]): Promise<number> {
        const insert = (batch: Row[]) => this.#kysely().insertInto(this.#from).values(batch).execute();

        if (rows.length > 1) {
            try {
                await transaction(() => insert(rows), { connection: this.#connectionName ?? undefined });

                return rows.length;
            } catch (err) {
                if (!isUniqueViolation(err)) {
                    throw err;
                }
            }
        }

        let inserted = 0;

        for (const row of rows) {
            try {
                await insert([row]);
                inserted++;
            } catch (err) {
                if (!isUniqueViolation(err)) {
                    throw err;
                }
            }
        }

        return inserted;
    }

    /**
     * Insert the rows another query selects into these columns.
     */
    async insertUsing(columns: readonly string[], query: Subquery | AnySelect): Promise<number> {
        const path = (columns as readonly string[]).find((column) => column.includes("->"));

        if (path) {
            throw new Error(`insertUsing() takes columns, not the JSON key [${path}]: select the whole document into the column.`);
        }

        const kysely = this.#kysely();
        const select = isSubquery(query) ? query.toBase() : query;
        const result = await kysely
            .insertInto(this.#from)
            .columns(columns as unknown as string[])
            .expression(select as AnySelect)
            .executeTakeFirst();
        return Number(result?.numInsertedOrUpdatedRows ?? 0);
    }

    /**
     * Insert rows, updating those that already exist by `uniqueBy`: timestamps and unique ids
     * filled in like model inserts. `update` lists the columns to change (default: every column given).
     */
    async upsert(
        rows: Record<string, unknown> | readonly Record<string, unknown>[],
        uniqueBy: string | readonly string[],
        update?: readonly string[]
    ): Promise<number> {
        const items = (Array.isArray(rows) ? rows : [rows]) as Row[];
        if (!items.length) return 0;

        // an insert would make the document of the key, an update set the key inside the document there: two meanings
        const path = items.flatMap((row) => Object.keys(row)).find((key) => key.includes("->"));

        if (path) {
            throw new Error(
                `upsert() takes columns, not the JSON key [${path}]: its insert would make the document of the key, and its update ` +
                    "would set the key inside the document there. Give the whole column, or set the key with update()."
            );
        }

        const Model = this.model as ModelStatic;
        const now = Model.freshTimestamp?.() ?? new Date();
        const uses = Model.usesTimestamps?.() ?? false;
        const ids: string[] = Model.uniqueIdColumns?.() ?? [];
        const prepared = items.map((row) => {
            const out: Row = { ...row };
            for (const column of ids) out[column] ??= Model.generateUniqueId();
            if (uses) {
                if (Model.CREATED_AT) out[Model.CREATED_AT] ??= now;
                if (Model.UPDATED_AT) out[Model.UPDATED_AT] ??= now;
            }
            return this.#prepare(out);
        });
        const unique = list(uniqueBy as unknown as string | string[]);
        // a cast of several columns named in `update` updates the columns it writes (address: address_line, address_city)
        const updating = update?.flatMap((column) => {
            const given = items.find((row) => Object.hasOwn(row, column as string));

            return given ? this.#storedColumns(column as string, given[column as string]) : [column as string];
        });

        // the same key twice is one row, the last one given (Postgres and SQL Server refuse a statement that writes a
        // row twice; MySQL and SQLite keep the last)
        const byKey = new Map<string, Row>();

        for (const row of prepared) {
            const id = JSON.stringify(unique.map((column) => row[column] ?? null));

            byKey.delete(id);
            byKey.set(id, row);
        }

        prepared.splice(0, prepared.length, ...byKey.values());

        // the key and unique ids a row gets made for it are its own: an existing row keeps its own
        const generated = new Set([Model.primaryKey as string, ...ids]);
        const grammar = this.getConnection().grammar;

        return this.#inBatches(prepared, async (batch) => {
            const columns = Object.keys(batch[0]!);
            // each batch updates the columns its rows give: a row that leaves one out keeps the existing value
            let changed = updating ? updating.filter((c) => columns.includes(c)) : columns.filter((c) => !unique.includes(c) && !generated.has(c));

            if (uses && Model.UPDATED_AT && !changed.includes(Model.UPDATED_AT)) {
                changed = [...changed, Model.UPDATED_AT];
            }

            if (Model.CREATED_AT) {
                changed = changed.filter((c) => c !== Model.CREATED_AT || updating?.includes(c));
            }

            if (grammar.dialect === "mssql") {
                return this.#merge(batch, columns, unique, changed as string[]);
            }

            if (grammar.dialect === "mysql") {
                // with nothing to update, a row that meets an existing one is skipped, as insertOrIgnore() skips it
                return changed.length ? this.#upsertOnMysql(batch, columns, changed as string[]) : this.#insertSkippingDuplicatesOnMysql(batch);
            }

            let query = this.#kysely().insertInto(this.#from).values(batch);

            query = changed.length
                ? query.onConflict((oc) => oc.columns(unique).doUpdateSet(Object.fromEntries(changed.map((c) => [c, sql.ref(`excluded.${c}`)]))))
                : query.onConflict((oc) => oc.columns(unique).doNothing());

            const result = await query.executeTakeFirst();

            return Number(result?.numInsertedOrUpdatedRows ?? 0);
        });
    }

    /**
     * Rows a write sends, split into statements: consecutive rows with the same columns go together, since one insert
     * has one column list (a row that leaves a column out goes in a statement of its own, where the database gives it
     * its default), in batches under the database's limit of bound values.
     */
    #writeBatches(rows: Row[]): Row[][] {
        const batches: Row[][] = [];
        let current: Row[] = [];
        let shape = "";

        for (const row of rows) {
            const columns = Object.keys(row);
            const rowShape = [...columns].sort().join("\u0000");
            const perBatch = rowsPerInsert(this.getConnection().grammar.dialect, columns.length);

            if (current.length && (rowShape !== shape || current.length >= perBatch)) {
                batches.push(current);
                current = [];
            }

            current.push(row);
            shape = rowShape;
        }

        if (current.length) {
            batches.push(current);
        }

        return batches;
    }

    /**
     * Run a write per batch of rows (#writeBatches), adding up the counts; several statements run in one transaction,
     * so the rows are written all together or not at all.
     */
    async #inBatches(rows: Row[], write: (batch: Row[]) => Promise<number>): Promise<number> {
        const batches = this.#writeBatches(rows);

        if (batches.length === 1) {
            return write(batches[0]!);
        }

        return transaction(
            async () => {
                let count = 0;

                for (const batch of batches) {
                    count += await write(batch);
                }

                return count;
            },
            { connection: this.#connectionName ?? undefined }
        );
    }

    /**
     * upsert() on MySQL with columns to update: `insert … values (…) as "new" on duplicate key update "name" =
     * "new"."name"`. MySQL counts an updated row twice; this returns one per row written, as the other databases do.
     * With nothing to update, upsert() goes through #insertSkippingDuplicatesOnMysql instead.
     */
    async #upsertOnMysql(rows: Row[], columns: string[], changed: string[]): Promise<number> {
        const values = sql.join(rows.map((row) => sql`(${sql.join(columns.map((column) => row[column] ?? null))})`));
        const sets = Object.fromEntries(changed.map((c) => [c, sql.ref(`new.${c}`)]));

        const kysely = this.#kysely();
        const query = kysely
            .insertInto(this.#from)
            .columns(columns as never)
            .expression(sql`values ${values} as ${sql.id("new")}` as never)
            .onDuplicateKeyUpdate(sets as never);
        await kysely.executeQuery(query.compile());

        return rows.length;
    }

    // ---------------------------------------------------------------- internals

    /**
     * upsert() on SQL Server: one MERGE of a batch of rows, updating the rows that match on `unique` and inserting the
     * rest. The target takes holdlock: without it two MERGEs running at once can both find no match and both insert,
     * and the second fails on the unique key; with it the second waits for the first and then updates its row.
     */
    async #merge(rows: Row[], columns: string[], unique: string[], changed: string[]): Promise<number> {
        const cols = sql.join(columns.map((c) => sql.id(c)));
        const on = sql.join(
            unique.map((u) => sql`${sql.ref(`t.${u}`)} = ${sql.ref(`s.${u}`)}`),
            sql` and `
        );
        const update = changed.length
            ? sql` when matched then update set ${sql.join(changed.map((c) => sql`${sql.ref(`t.${c}`)} = ${sql.ref(`s.${c}`)}`))}`
            : sql``;
        // an identity key a row carries matches on the other columns; a new row lets SQL Server make its key
        const Model = this.model as ModelStatic;
        const key = Model.primaryKey as string;
        const identity = this.#numberedKey() && columns.includes(key);
        const insertColumns = identity && !unique.includes(key) ? columns.filter((c) => c !== key) : columns;
        const insertList = sql.join(insertColumns.map((c) => sql.id(c)));
        const inserted = sql.join(insertColumns.map((c) => sql.ref(`s.${c}`)));
        const values = sql.join(rows.map((row) => sql`(${sql.join(columns.map((c) => row[c] ?? null))})`));
        const table = sql.table(this.#from);
        const merge = sql`merge into ${table} with (holdlock) as ${sql.id("t")} using (values ${values}) as ${sql.id("s")} (${cols}) on ${on}${update} when not matched then insert (${insertList}) values (${inserted});`;

        // matched on the identity key, a new row keeps the key it was given: SQL Server takes it only with
        // identity_insert on, in the same batch (a SET inside the driver's sp_executesql ends with it)
        const statement = identity && unique.includes(key) ? sql`set identity_insert ${table} on; ${merge} set identity_insert ${table} off;` : merge;
        const result = await statement.execute(this.#kysely());

        return Number(result.numAffectedRows ?? 0);
    }

    /**
     * Add a where term.
     */
    #push(boolean: "and" | "or", build: (eb: AnyEb) => Bool): this {
        this.#wheres.push({ boolean, build });
        return this;
    }

    /**
     * Add conditions of folio's own to the query's (a cursor's place, a page's last key, a lookup's key or attributes,
     * the soft-delete check of a write): the query's conditions so far become one group, and `add` joins them with AND,
     * so an OR among them can't reach past what folio adds: `("a" = ? or "b" = ?) and "id" > ?`.
     */
    #andOwn(add: (q: this) => unknown): this {
        if (this.#wheres.length > 1) {
            this.#wheres = [groupOf(this.#wheres)];
        }

        add(this);

        return this;
    }

    /**
     * A copy that keeps to the rows matching `attributes` among the query's own: what firstOrCreate, updateOrCreate
     * and the other find-or-create methods look for.
     */
    #matching(attributes: Row): this {
        return this.#readable(false).#andOwn((q) => q.where(attributes as Record<string, unknown>));
    }

    /**
     * A copy to add folio's own conditions to (find(), firstWhere(), a page after a key …): the query itself, or for a
     * union one that reads the union's rows as a derived table under the model's name, as you'd write it: `select
     * "users".* from (… union …) as "users" where "users"."id" = ?`. A condition added to the union itself would reach
     * its first query only.
     */
    #readable(paging: boolean): this {
        return this.#unions.length ? this.#overUnion(paging) : this.clone();
    }

    /**
     * A query of the union's rows (#readable). The union keeps its queries, scopes and hooks. Its order goes to the
     * outer query, which returns the rows; its limit and offset stay inside, where they pick the union's rows, with
     * the order they page by, unless `paging`, when they go out too, to shape the pages (chunkById, cursorPaginate). An
     * order without a limit or offset stays out of the derived table, where it would order nothing (and SQL Server
     * refuses it). Loads, casts and plain() apply to the rows the outer query reads.
     */
    #overUnion(paging: boolean): this {
        const source = this.clone();
        const outer = new (this.constructor as new (model: C) => this)(this.model);

        this.#copyOwnMethods(outer);
        outer.#source = source as unknown as Builder<ModelClass>;
        outer.#from = this.#from;
        outer.#alias = this.#alias;
        outer.#connectionName = this.#connectionName;
        outer.#fromReplica = this.#fromReplica;
        // the union's queries apply their own scopes; the outer query reads what they kept
        outer.#withoutScopes = true;
        outer.#eager = source.#eager;
        outer.#afterQuery = source.#afterQuery;
        outer.#plain = source.#plain;
        outer.#casts = { ...source.#casts };
        outer.#computed = new Set(source.#computed);
        outer.#aggregateReads = new Map(source.#aggregateReads);
        outer.#relation = source.#relation;
        source.#eager = [];
        source.#afterQuery = [];

        // the order reads the rows the outer query returns; a limit or offset of the union's own, outside paging,
        // picks the union's rows, so it stays inside with the order it pages by
        outer.#orders = [...source.#orders];

        if (paging) {
            outer.#limit = source.#limit;
            outer.#offset = source.#offset;
            source.#limit = null;
            source.#offset = null;
        }

        if (source.#limit === null && source.#offset === null) {
            source.#orders = [];
        }

        return outer;
    }

    /**
     * where / orWhere with any of their argument forms; a refusal names `method`, the method called.
     */
    #where(boolean: "and" | "or", args: unknown[], method = orForm(boolean, "where")): this {
        const [first] = args;

        if (typeof first === "function") {
            return this.#nested(boolean, first as (q: this) => unknown, false);
        }

        if (args.length === 1 && isExpression(first)) {
            // raw SQL (the sql tag) holding an OR goes in brackets, so the OR stays inside it
            const condition = isRaw(first) ? rawCondition(first) : (first as Bool);

            return this.#push(boolean, () => condition);
        }

        if (args.length === 1 && first && typeof first === "object") {
            const entries = Object.entries(first as Row);
            if (!entries.length) {
                return this;
            }

            return this.#push(boolean, (eb) => eb.and(entries.map(([column, value]) => this.#comparison(eb, column, "=", value, method))));
        }

        if (args.length === 2) {
            return this.#addWhere(boolean, first as string, "=", args[1], method);
        }

        return this.#addWhere(boolean, first as string, args[1] as string, args[2], method);
    }

    /**
     * whereNot / orWhereNot with any of their argument forms.
     */
    #negated(boolean: "and" | "or", args: unknown[]): this {
        const inner = this.#blank();
        inner.#where("and", args, orForm(boolean, "whereNot"));

        const terms = inner.#wheres;
        if (!terms.length) {
            return this;
        }

        return this.#push(boolean, (eb) => eb.not(compileTerms(eb, terms)));
    }

    /**
     * A group you write as a closure, which gets a fresh builder of the same model (its scopes included). The group
     * always gets one pair of brackets, even around a single condition, so the SQL keeps the shape of your code.
     */
    #nested(boolean: "and" | "or", fn: (q: this) => unknown, not: boolean): this {
        const inner = this.#blank();
        fn(inner);

        const terms = inner.#wheres;
        if (!terms.length) {
            return this;
        }

        return this.#push(boolean, (eb) => {
            const group = eb.parens(compileTerms(eb, terms));

            return not ? eb.not(group) : group;
        });
    }

    /**
     * A builder of the same class, model and table alias, with nothing in it.
     */
    #blank(): this {
        const inner = new (this.constructor as new (model: C) => this)(this.model);
        inner.#alias = this.#alias;
        inner.#connectionName = this.#connectionName;
        inner.#outer = this as unknown as Builder<ModelClass>;
        this.#copyOwnMethods(inner);
        return inner;
    }

    /**
     * Add one comparison; a refusal names `method`, the method called.
     */
    #addWhere(boolean: "and" | "or", column: string, operator: string, value: unknown, method = orForm(boolean, "where")): this {
        return this.#push(boolean, (eb) => this.#comparison(eb, column, operator, value, method));
    }

    /**
     * One comparison as SQL: `= null` means IS NULL, `!= null` IS NOT NULL; a builder value is a subquery.
     */
    #comparison(eb: AnyEb, column: string, operator: string, value: unknown, method = "where"): Bool {
        const op = checkComparison(column, operator, value, method);

        // a JSON value compared with a number or a boolean compares by its type, not as text
        if (typeof column === "string" && column.includes("->") && (typeof value === "number" || typeof value === "boolean")) {
            const [base, path] = this.#ownJson(column);
            const [left, right] = this.getConnection().grammar.jsonTyped(sql.ref(base), path, value);

            return eb(left, op as "=", (isExpression(right) ? right : this.#value(right, eb)) as never);
        }

        if (value === null && typeof column === "string" && column.includes("->")) {
            const [base, path] = this.#ownJson(column);

            return this.getConnection().grammar.jsonNull(sql.ref(base), path, !(op === "=" || op === "is"));
        }

        const ref = this.#ref(eb, column);

        if (value === null) {
            return eb(ref, op === "=" || op === "is" ? "is" : "is not", null);
        }

        return eb(ref, op as "=", this.#value(this.#forColumn(column, value), eb));
    }

    /**
     * A value compared with a column, in the column's form: a Date compared with a date column is its day,
     * `YYYY-MM-DD` (a date column's value is that day's UTC midnight), as the column holds it on every database.
     */
    #forColumn(column: string, value: unknown): unknown {
        // SQLite sorts text after every number, and an aggregate's value has no column type that would read numeric text
        // as a number there: `having("orders_sum_total", "<=", "99.10")` compares the number SQLite computed
        if (
            typeof value === "string" &&
            typeof column === "string" &&
            this.#numericAggregate(column) &&
            this.getConnection().grammar.dialect === "sqlite"
        ) {
            const n = Number(value);

            return value.trim() !== "" && Number.isFinite(n) ? n : value;
        }

        if (!(value instanceof Date) || typeof column !== "string" || column.includes("->")) {
            return value;
        }

        const name = column.split(".").pop()!;
        const cast = (this.model as ModelStatic).builtinCastOf?.(name);

        if (cast !== "date" && cast !== "immutable_date") {
            return value;
        }

        if (Number.isNaN(value.getTime())) {
            return value;
        }

        return value.toISOString().slice(0, 10);
    }

    /**
     * Whether a name is the alias of an aggregate whose value is a number: a count, a sum or an average, or the smallest
     * or largest value of a column cast as a number. Inside a where group, an alias of the query around it.
     */
    #numericAggregate(column: string): boolean {
        const spec = this.#aggregates.find((aggregate) => aggregate.alias === column);

        if (!spec) {
            return this.#outer ? this.#outer.#numericAggregate(column) : false;
        }

        if (spec.fn === "count" || spec.fn === "sum" || spec.fn === "avg") {
            return true;
        }

        const cast = this.#casts[column];

        return typeof cast === "string" && /^(decimal|int|integer|float|double|real)\b/.test(cast);
    }

    /**
     * A column reference: `name`, `users.name`, or a JSON path `options->language`.
     */
    #ref(eb: AnyEb, column: string): Expression<unknown> {
        if (typeof column !== "string") {
            return column as Expression<unknown>;
        }

        const aggregate = this.#aggregateRef(eb, column);

        if (aggregate) {
            return aggregate;
        }

        const own = this.#own(column);

        return own.includes("->") ? this.#columnRef(own) : eb.ref(own);
    }

    /**
     * A bare column a relation's join made ambiguous, qualified with the model's table (qualifyBareColumns): in a
     * relation's query a bare column means the related model's own, at every level of it (a where group's query asks
     * the query it belongs to).
     */
    #own(column: string): string {
        const base = column.split("->")[0]!;

        return this.#isAmbiguous(base) ? this.qualifyColumn(column) : column;
    }

    /**
     * Whether a relation's join made this bare name ambiguous in this query, or in the query a where group belongs to.
     */
    #isAmbiguous(name: string): boolean {
        return this.#ambiguous.has(name) || (this.#outer !== null && this.#outer.#isAmbiguous(name));
    }

    /**
     * A column's table-qualified name and JSON path, for the JSON conditions: `settings->theme` as the model's own
     * column when a relation's join made it ambiguous.
     */
    #ownJson(column: string): [string, string[]] {
        return splitJson(this.#own(column));
    }

    /**
     * A between's column and its two ends, bound in the column's form; a JSON path between numbers compares by type.
     */
    #range(eb: AnyEb, column: string, range: readonly unknown[]): [never, never, never] {
        const [low, high] = range;

        if (column.includes("->") && typeof low === "number" && typeof high === "number") {
            const [base, path] = this.#ownJson(column);
            const grammar = this.getConnection().grammar;
            const [left, from] = grammar.jsonTyped(sql.ref(base), path, low);
            const [, to] = grammar.jsonTyped(sql.ref(base), path, high);
            const bound = (v: unknown) => (isExpression(v) ? v : this.#value(v, eb));

            return [left, bound(from), bound(to)] as never;
        }

        return [this.#ref(eb, column), this.#value(this.#forColumn(column, low)), this.#value(this.#forColumn(column, high))] as never;
    }

    /**
     * The subquery a withCount / withSum … alias names (`posts_count` is `(select count(*) from "posts" where …)`),
     * for a condition on it: a where or a having can't name a select's alias on Postgres, SQL Server or SQLite.
     */
    #aggregateRef(eb: AnyEb, column: string): Expression<unknown> | null {
        const aggregate = this.#aggregateSelects.get(column);

        if (aggregate) {
            return aggregate.value ? aggregate.value(eb) : (aggregate.select(eb) as unknown as { expression: Expression<unknown> }).expression;
        }

        // inside a where group, the alias is one the query around the group adds (when it runs, so a withCount after
        // the group counts too)
        return this.#outer ? this.#outer.#aggregateRef(eb, column) : null;
    }

    /**
     * A column to order by, or the value at a JSON path in it by its type (numbers sort as numbers).
     */
    #orderRef(column: string): Expression<unknown> {
        if (!column.includes("->")) {
            return sqlRef(column);
        }

        const [base, path] = splitJson(column);

        return this.getConnection().grammar.jsonOrder(sql.ref(base), path);
    }

    /**
     * A column, or the value at a JSON path in it (`settings->theme`), as an expression.
     */
    #columnRef(column: string): Expression<unknown> {
        if (!column.includes("->")) {
            return sqlRef(column);
        }

        const [base, path] = splitJson(column);

        return this.getConnection().grammar.jsonValue(sql.ref(base), path);
    }

    /**
     * A value as a query takes it: an expression or a builder (a subquery) as it is, a model by its key, anything else a
     * bound parameter the driver can take.
     */
    #value(value: unknown, eb?: AnyEb): never {
        if (value instanceof Builder) {
            if (!eb) throw new Error("A subquery value needs the expression builder.");
            return value.toSubquery(eb) as never;
        }
        if (isExpression(value)) return value as never;
        if (
            value &&
            typeof value === "object" &&
            typeof (value as AnyModel).getKey === "function" &&
            typeof (value as AnyModel).getTable === "function"
        ) {
            return this.getConnection().grammar.prepareValue((value as AnyModel).getKey()) as never;
        }
        return this.getConnection().grammar.prepareValue(value) as never;
    }

    /**
     * whereIn and its variants. An empty list matches nothing (whereIn) or everything (whereNotIn). A refusal names
     * `method`, the method called.
     */
    #in(boolean: "and" | "or", column: string, values: unknown, not: boolean, method = orForm(boolean, not ? "whereNotIn" : "whereIn")): this {
        // null is neither a list nor a query (refused as the query is built, so its promise rejects)
        if (values === null || values === undefined) {
            return this.#push(boolean, () => {
                throw new Error(`${method}() takes a list or a query for [${column}]; it got ${String(values)}.`);
            });
        }

        if (Array.isArray(values)) {
            if (!values.length) {
                return this.#push(boolean, () => (not ? sql<SqlBool>`1 = 1` : sql<SqlBool>`0 = 1`));
            }

            const grammar = this.getConnection().grammar;

            return this.#push(boolean, (eb) => {
                // SQL's in (…) never matches NULL, so a null in the list would quietly match nothing (refused as the
                // query is built, so its promise rejects)
                if (values.some((v) => v === null || v === undefined)) {
                    throw new Error(
                        `${method}() got null or undefined in the list for [${column}]: SQL's IN never matches NULL. ` +
                            `Leave it out and add ${not ? "whereNotNull" : "orWhereNull"}("${column}") for the null rows.`
                    );
                }

                const prepared = [...new Set(values.map((v) => modelKey(v)))].map((v) => this.#value(this.#forColumn(column, v)));

                return grammar.inList(this.#ref(eb, column), prepared, not);
            });
        }
        const mysql = this.getConnection().grammar.dialect === "mysql";

        return this.#push(boolean, (eb) => {
            let sub = this.#subquery(eb, values as Builder<ModelClass>);
            const node = sub.toOperationNode() as { limit?: unknown; offset?: unknown };

            // MySQL refuses a LIMIT inside IN (…): a limited subquery goes in through a derived table
            if (mysql && (node.limit || node.offset)) {
                sub = eb.selectFrom(sub.as("t") as never).selectAll() as AnySelect;
            }

            return eb(this.#ref(eb, column), not ? "not in" : "in", sub);
        });
    }

    /**
     * whereIntegerInRaw and its variants: every value made an integer and written into the SQL. An empty list matches
     * nothing (in) or everything (not in). A refusal names `method`, the method called.
     */
    #integersIn(
        boolean: "and" | "or",
        column: string,
        values: Iterable<unknown>,
        not: boolean,
        method = orForm(boolean, not ? "whereIntegerNotInRaw" : "whereIntegerInRaw")
    ): this {
        // something that isn't a list (null, a number) is refused as the query is built, so its promise rejects
        if (values === null || typeof (values as { [Symbol.iterator]?: unknown })?.[Symbol.iterator] !== "function") {
            return this.#push(boolean, () => {
                throw new Error(`${method}() takes a list for [${column}]; it got ${String(values)}.`);
            });
        }

        const integers = [...new Set([...values].map(integerLiteral))];
        if (!integers.length) return this.#push(boolean, () => (not ? sql<SqlBool>`1 = 1` : sql<SqlBool>`0 = 1`));
        if (integers.length > 1000 && this.getConnection().grammar.dialect === "mssql") {
            // SQL Server rejects a very long IN list: the integers go in as one JSON array instead
            const json = `[${integers.join(",")}]`;
            return this.#push(
                boolean,
                (eb) =>
                    sql<SqlBool>`${this.#ref(eb, column)} ${sql.raw(not ? "not in" : "in")} (select cast([value] as bigint) from openjson(${json}))`
            );
        }
        const list = sql.raw(integers.join(", "));
        return this.#push(boolean, (eb) => sql<SqlBool>`${this.#ref(eb, column)} ${sql.raw(not ? "not in" : "in")} (${list})`);
    }

    /**
     * A subquery from a builder, a Kysely select, a raw expression, or a closure over the expression builder.
     */
    #subquery(eb: AnyEb, query: unknown): AnySelect {
        if (isSubquery(query)) {
            this.#checkConnection(query);

            return query.toSubquery(eb);
        }

        if (typeof query === "function") {
            return (query as (eb: AnyEb) => AnySelect)(eb);
        }

        return query as AnySelect;
    }

    /**
     * Refuse a subquery of a model on another connection: inside this query it would read this connection's tables of
     * that name, not its own.
     */
    #checkConnection(query: unknown): void {
        if (!(query instanceof Builder)) {
            return;
        }

        const theirs = query.getConnection().name;
        const ours = this.getConnection().name;

        if (theirs !== ours) {
            throw new Error(
                `A subquery of a model on connection [${theirs}] can't go inside a query on connection [${ours}]: it would read [${ours}]'s tables. ` +
                    "Run it on its own first (pluck() its values), or keep both models on one connection."
            );
        }
    }

    /**
     * whereColumn and orWhereColumn.
     */
    #column(boolean: "and" | "or", first: unknown, operator: unknown, second: unknown): this {
        if (Array.isArray(first)) {
            const pairs = first as unknown[][];
            return this.#push(boolean, (eb) =>
                eb.and(
                    pairs.map((pair) => {
                        const [a, op, b] = pair.length === 2 ? [pair[0], "=", pair[1]] : pair;
                        return eb(this.#ref(eb, a as string), op as "=", this.#ref(eb, b as string));
                    })
                )
            );
        }
        const [op, b] = second === undefined ? ["=", operator] : [operator, second];
        return this.#push(boolean, (eb) => eb(this.#ref(eb, first as string), op as "=", this.#ref(eb, b as string)));
    }

    /**
     * whereDate / whereTime / whereDay / whereMonth / whereYear.
     */
    #datePart(boolean: "and" | "or", part: "date" | "day" | "month" | "year" | "time", column: string, operator: unknown, value: unknown): this {
        const [op, v] = value === undefined ? ["=", operator] : [operator as string, value];
        const grammar = this.getConnection().grammar;
        return this.#push(boolean, (eb) => eb(grammar.datePart(part, this.#ref(eb, column)), op as "=", grammar.datePartValue(part, v)));
    }

    /**
     * whereJsonContains and its variants.
     */
    #json(boolean: "and" | "or", column: string, value: unknown, not: boolean): this {
        const grammar = this.getConnection().grammar;
        return this.#push(boolean, (eb) => {
            const [base, path] = this.#ownJson(column);

            return grammar.jsonContains(eb.ref(base), path, value, not);
        });
    }

    /**
     * whereJsonContainsKey and its variants; a refusal names the method called.
     */
    #jsonKey(boolean: "and" | "or", column: string, not: boolean): this {
        const grammar = this.getConnection().grammar;
        const method = orForm(boolean, not ? "whereJsonDoesntContainKey" : "whereJsonContainsKey");

        return this.#push(boolean, (eb) => {
            const [base, path] = this.#ownJson(column);

            if (!path.length) {
                throw new Error(`${method}() needs a path inside the column: "${base}->key".`);
            }

            return grammar.jsonContainsKey(eb.ref(base), path, not);
        });
    }

    /**
     * whereJsonOverlaps and its variants.
     */
    #jsonOverlap(boolean: "and" | "or", column: string, values: readonly unknown[], not: boolean): this {
        const grammar = this.getConnection().grammar;
        return this.#push(boolean, (eb) => {
            const [base, path] = this.#ownJson(column);

            return grammar.jsonOverlaps(eb.ref(base), path, values, not);
        });
    }

    /**
     * whereAny / whereAll / whereNone.
     */
    #many(boolean: "and" | "or", kind: "any" | "all" | "none", columns: readonly string[], operator: unknown, value: unknown): this {
        const [op, v] = value === undefined && !isOperator(operator) ? ["=", operator] : [operator as string, value];
        const method = orForm(boolean, { any: "whereAny", all: "whereAll", none: "whereNone" }[kind]);

        return this.#push(boolean, (eb) => {
            const each = columns.map((c) => this.#comparison(eb, c, op, v, method));
            if (kind === "all") return eb.and(each);
            return kind === "any" ? eb.or(each) : eb.not(eb.or(each));
        });
    }

    /**
     * Full-text search SQL for this database. An option the database has no form of is refused, never swapped for
     * another: Postgres's modes are plain, phrase and websearch, and it takes a language; MySQL's are natural and
     * boolean, and it takes none.
     */
    #fullText(eb: AnyEb, columns: readonly string[], value: string, options: { language?: string; mode?: string }, method: string): Bool {
        const grammar = this.getConnection().grammar;
        const refs = columns.map((c) => this.#ref(eb, c));

        if (grammar.dialect === "postgres") {
            const fn = POSTGRES_TEXT_SEARCH.get(options.mode ?? "plain");

            if (!fn) {
                throw new Error(
                    `${method}() has no mode "${options.mode}" on Postgres, whose modes are "plain" (the default), "phrase" and "websearch". ` +
                        "Pick one of those, or leave the mode out."
                );
            }

            const language = sql.lit(options.language ?? "english");

            // joined with ||, one null column would make the whole text null: with several, a null counts as no text
            const document = sql.join(
                refs.map((r) => (refs.length > 1 ? sql`to_tsvector(${language}, coalesce(${r}, ''))` : sql`to_tsvector(${language}, ${r})`)),
                sql` || `
            );

            return sql<SqlBool>`(${document}) @@ ${sql.raw(fn)}(${language}, ${value})`;
        }

        if (grammar.dialect === "mysql") {
            if (options.language !== undefined) {
                throw new Error(
                    `${method}() has no language option on MySQL: the full-text index decides how words are read. Leave the language out.`
                );
            }

            if (options.mode !== undefined && options.mode !== "natural" && options.mode !== "boolean") {
                throw new Error(
                    `${method}() has no mode "${options.mode}" on MySQL, whose modes are "natural" (the default) and "boolean". ` +
                        "Pick one of those, or leave the mode out."
                );
            }

            const mode = options.mode === "boolean" ? sql.raw("in boolean mode") : sql.raw("in natural language mode");

            return sql<SqlBool>`match (${sql.join(refs)}) against (${value} ${mode})`;
        }

        throw new Error(`${method}() isn't supported on ${grammar.dialect}.`);
    }

    /**
     * Joins of every kind.
     */
    #join(kind: "innerJoin" | "leftJoin" | "rightJoin", table: string, first: unknown, operator: unknown, second: unknown): this {
        if (typeof first === "function") {
            const clause = new JoinClause((v, eb) => this.#value(v, eb));
            (first as (j: JoinClause) => unknown)(clause);
            this.#joins.push({ kind, apply: (qb) => (qb as AnyJoins)[kind](table, (join: JoinOn) => join.on((eb: AnyEb) => clause.compile(eb))) });
            return this;
        }
        const [op, b] = second === undefined ? ["=", operator] : [operator, second];
        this.#joins.push({
            kind,
            apply: (qb) =>
                (qb as AnyJoins)[kind](table, (join: JoinOn) => join.on((eb: AnyEb) => eb(eb.ref(first as string), op as "=", eb.ref(b as string))))
        });
        return this;
    }

    /**
     * joinSub / leftJoinSub.
     */
    #joinSub(kind: "innerJoin" | "leftJoin", query: Subquery | AnySelect, as: string, first: string, operator: string, second?: string): this {
        const [op, b] = second === undefined ? ["=", operator] : [operator, second];
        this.#joins.push({
            kind,
            apply: (qb) => {
                this.#checkConnection(query);

                // as a subquery, so SQL Server leaves out an order it refuses there
                const sub = ((isSubquery(query) ? query.toSubquery(expressionBuilder() as AnyEb) : query) as AnySelect).as(as);

                return (qb as AnyJoins)[kind](sub, (join: JoinOn) => join.on((eb: AnyEb) => eb(eb.ref(first), op as "=", eb.ref(b))));
            }
        });
        return this;
    }

    /**
     * The table whose columns `table.*` selects. SQLite takes `audit.events.*` nowhere in a select list, but knows the
     * table by its own name in the query: `events.*`.
     */
    #allOf(table: string): string {
        if (this.getConnection().grammar.dialect !== "sqlite" || !table.includes(".")) {
            return table;
        }

        return table.slice(table.lastIndexOf(".") + 1);
    }

    /**
     * A select item for a column: `table.*` / `*` selects every column of a table.
     */
    #selectItem(column: unknown): SelectItem {
        if (typeof column === "string" && (column === "*" || column.endsWith(".*"))) {
            return { all: column === "*" ? this.tableName() : column.slice(0, -2) };
        }

        return (eb: AnyEb) => {
            this.#checkShadowedKey(column);

            return this.#selection(eb, column);
        };
    }

    /**
     * Refuse another table's column named like the model's key without an alias: the row's key would be that table's
     * (`addSelect("posts.id")` on users makes each user's id its post's), and save() would write another row.
     */
    #checkShadowedKey(column: unknown): void {
        if (typeof column !== "string" || /\s+as\s+/i.test(column) || !column.includes(".")) {
            return;
        }

        const key = (this.model as ModelStatic).primaryKey as string;
        const [table, name] = [column.slice(0, column.lastIndexOf(".")), column.slice(column.lastIndexOf(".") + 1)];

        if (name === key && table !== this.tableName() && table !== this.#from) {
            throw new Error(
                `select() of [${column}] would replace the model's own [${key}]. Give it an alias: "${column} as ${table.split(".").pop()}_${key}".`
            );
        }
    }

    /**
     * One selected column or expression.
     */
    #selection(eb: AnyEb, column: unknown): AliasedExpression<unknown, string> | RawBuilder<unknown> | string {
        if (typeof column !== "string") return column as AliasedExpression<unknown, string>;
        const match = /^(.+?)\s+as\s+(\S+)$/i.exec(column);
        if (match) {
            const [, expr, alias] = match;
            return expr!.includes("->")
                ? ((this.#ref(eb, expr!.trim()) as RawBuilder<unknown>).as(alias!) as never)
                : `${this.#own(expr!.trim())} as ${alias}`;
        }
        if (column.includes("->")) {
            const [base, path] = this.#ownJson(column);
            return this.getConnection()
                .grammar.jsonValue(eb.ref(base), path)
                .as(path[path.length - 1]!.replace(/\[\d+\]$/, "")) as never;
        }
        // a bare column a relation's join made ambiguous is the model's own; its name in the row stays the same
        return this.#own(column);
    }

    /**
     * Add one eager load, with the paths above it (loading `posts.author` loads `posts`).
     */
    #addEager(spec: EagerSpec): void {
        const segments = spec.path.split(".");
        for (let i = 1; i < segments.length; i++) {
            const parent = segments.slice(0, i).join(".");
            if (!this.#eager.some((e) => e.path === parent || e.path.startsWith(`${parent}:`))) this.#eager.push({ path: parent, constraint: null });
        }
        const at = this.#eager.findIndex((e) => e.path.split(":")[0] === spec.path.split(":")[0]);
        if (at === -1) this.#eager.push(spec);
        else this.#eager[at] = spec.constraint || spec.path.includes(":") ? spec : this.#eager[at]!;
    }

    /**
     * withCount / withSum / … with any of their argument forms.
     */
    #aggregate(args: unknown[], column: string | null, fn: AggregateSpec["fn"], method: string): this {
        refuseJsonPath(method, column, true);
        const specs: { relation: string; constraint: ((q: never) => unknown) | null }[] = [];
        for (const arg of args.flat()) {
            if (typeof arg === "string") specs.push({ relation: arg, constraint: null });
            else if (arg && typeof arg === "object") {
                for (const [relation, constraint] of Object.entries(arg as Record<string, unknown>)) {
                    specs.push({ relation, constraint: typeof constraint === "function" ? (constraint as (q: never) => unknown) : null });
                }
            }
        }
        if (!this.#selects) this.#selects = [{ all: this.tableName() }];
        for (const { relation, constraint } of specs) {
            const [name, alias] = relation.split(/\s+as\s+/i) as [string, string | undefined];
            const column_ = column ? column.split(".").pop()! : null;
            // a count of a column (withAggregate(relation, column, "count")) is named after it, as the other aggregates are
            const defaultAlias = fn === "exists" || column_ === null || column_ === "*" ? `${name}_${fn}` : `${name}_${fn}_${column_}`;
            const spec: AggregateSpec = { relation: name.trim(), alias: (alias ?? defaultAlias).trim(), column, fn, constraint };

            this.#aggregates.push(spec);

            const aggregate = relationHooks.aggregate(this as never, spec);
            this.#aggregateSelects.set(spec.alias, aggregate);
            this.#computed.add(spec.alias);

            if (fn === "sum" || fn === "avg") {
                this.#aggregateReads.set(spec.alias, fn);
            }

            this.#extraSelects.push((eb) => {
                // Postgres cuts a name past 63 bytes, so the value would come back under another name and read as null
                // (refused as the query is built, so its promise rejects)
                if (this.getConnection().grammar.dialect === "postgres" && Buffer.byteLength(spec.alias) > 63) {
                    throw new Error(
                        `The alias [${spec.alias}] is longer than the 63 bytes Postgres keeps of a name. ` +
                            `Give it a shorter one: "${spec.relation} as ${spec.relation.slice(0, 40)}_${fn}".`
                    );
                }

                return aggregate.select(eb);
            });
        }
        return this;
    }

    /**
     * whereHasMorph and its variants: for each type, `type = ? and exists (…)` (whereDoesntHaveMorph: `not exists`),
     * the types joined with or, as one group. The closure's conditions are kept together inside each subquery, as
     * whereHas keeps them, so an OR in it can't reach past the target's key.
     */
    #hasMorph(
        boolean: "and" | "or",
        not: boolean,
        relationName: string,
        types: readonly (ModelClass | string)[] | "*",
        constraint: ((q: Builder<ModelClass>, type: string) => unknown) | null,
        operator: string,
        count: number
    ): this {
        const relation = relationHooks.relation(this.model, relationName) as {
            morphType: string;
            foreignKey: string;
            ownerKey: string | null;
            morphAliasOf(target: unknown): string;
            morphClassFor(alias: string): ModelStatic;
            knownTypes(): Promise<string[]> | string[];
        };
        const aliases = types === "*" ? (relation.knownTypes() as string[]) : types.map((t) => relation.morphAliasOf(t));

        // no type: whereHasMorph keeps no row, whereDoesntHaveMorph every row
        if (!aliases.length) {
            return this.#push(boolean, () => (not ? sql<SqlBool>`1 = 1` : sql<SqlBool>`0 = 1`));
        }

        const morphType: string = this.qualifyColumn(relation.morphType);
        const terms: Term[] = [];

        aliases.forEach((alias, i) => {
            const Target = relation.morphClassFor(alias);
            const sub = Target.query() as Builder<ModelClass>;

            // a target on this query's own table reads its rows under the relation's name, so the key can tell them apart
            if (sub.tableName() === this.tableName()) {
                sub.as(relationName === this.tableName() ? `${relationName}_morph` : relationName);
            }

            sub.whereColumn(
                sub.qualifyColumn(relation.ownerKey ?? Target.primaryKey) as never,
                "=",
                this.qualifyColumn(relation.foreignKey) as never
            );

            if (constraint) {
                sub.groupConditions((q) => constraint(q, alias));
            }

            terms.push({ boolean: i === 0 ? "and" : "or", build: (eb) => eb(eb.ref(morphType), "=", alias) });
            terms.push({ boolean: "and", build: (eb) => existenceOf(eb, sub, operator, count, not) });
        });

        this.#wheres.push({ ...groupOf(terms), boolean });

        return this;
    }

    /**
     * The model's created-at column, qualified.
     */
    #createdAt(): string {
        const column = (this.model as ModelStatic).CREATED_AT ?? "created_at";
        return this.qualifyColumn(column);
    }

    /**
     * The orders cursorPaginate can page by: column orders, with the attribute each one reads.
     */
    get #orderColumns(): { column: string; attribute: string; direction: Direction }[] {
        return this.#orders
            .filter((o): o is OrderItem & { column: string; direction: Direction } => o.column !== null && o.direction !== null)
            .map((o) => ({ column: o.column, attribute: o.column.split(".").pop()!, direction: o.direction }));
    }

    /**
     * A copy ordered by the primary key when it has no order (chunk and lazy need a stable order).
     */
    #ordered(): this {
        const q = this.clone();

        if (q.#orders.length) {
            return q;
        }

        // a grouped query has one row per group, so its groups give the order
        if (q.#groups.length) {
            for (const group of q.#groups) {
                q.orderBy(group as never);
            }

            return q;
        }

        q.orderBy(q.qualifyColumn((this.model as ModelStatic).primaryKey) as string);

        return q;
    }

    /**
     * The page size and page number for paginate() and friends.
     */
    #page(perPage: PageInput, page: number | undefined, pageName = "page"): [number, number] {
        const Model = this.model as ModelStatic;
        const fallback = Model.perPage ?? 15;

        // a page size or page from a query string may be text, NaN, 0, negative or fractional: each becomes a whole
        // number the page can use (the default size, page 1, or the number rounded down)
        if (perPage && typeof perPage === "object") {
            const size = perPage.per_page ?? perPage.perPage;

            return [pageSize(size, fallback), pageNumber(perPage.page ?? AbstractPaginator.resolveCurrentPage(pageName))];
        }

        return [pageSize(perPage, fallback), pageNumber(page ?? AbstractPaginator.resolveCurrentPage(pageName))];
    }

    /**
     * Where the query runs: the connection's current transaction, or else the main server; a read of a fromReplica()
     * query (or of the relations one loads), when not locking, goes to a read replica.
     */
    #kysely(read = false): AnyKysely {
        const conn = this.getConnection();
        return read && (this.#fromReplica || replicaReads.getStore() === true) && !this.#lock ? conn.reader() : conn.current();
    }

    /**
     * The limit and offset as SQL Server writes them: `top (n)` for a limit alone, `offset … rows fetch next … rows
     * only` once there's an offset (which needs an order: `(select null)` when the query has none).
     */
    #pageForSqlServer(qb: AnySelect, page: Page, union: boolean): AnySelect {
        const offset = page.offset ?? 0;

        // SQL Server refuses `fetch next 0 rows`: no rows is `top(0)`, and an offset has nothing left to skip
        if (page.limit === 0 && !union) {
            return qb.top(0);
        }

        // top() would bind to a union's first member only, so a union pages with offset … fetch
        if (offset === 0 && !union) {
            return page.limit !== null ? qb.top(page.limit) : qb;
        }

        if (offset === 0 && page.limit === null) {
            return qb;
        }

        // an offset needs an order; a union or distinct select may order only by what it selects, so by its first column
        if (!page.orders.length) {
            qb = qb.orderBy(union || this.#distinct !== false ? sql`1` : sql`(select null)`);
        }

        qb = qb.offset(offset);

        return page.limit !== null ? qb.fetch(page.limit) : qb;
    }

    /**
     * Order and page a select: `order by … limit ? offset ?`, or SQL Server's `top` / `offset … fetch`.
     */
    #orderAndPage(qb: AnySelect, page: Page, union: boolean): AnySelect {
        const ordered = new Set<string>();

        for (const order of page.orders) {
            // a column's second order changes nothing (and SQL Server refuses it), so its first order is the one sent
            if (order.column !== null) {
                const column = order.column.startsWith(`${this.tableName()}.`) ? order.column.slice(this.tableName().length + 1) : order.column;

                if (ordered.has(column)) {
                    continue;
                }

                ordered.add(column);
            }

            qb = order.direction ? qb.orderBy(order.expression(), order.direction) : qb.orderBy(order.expression());
        }

        const dialect = this.getConnection().grammar.dialect;

        if (dialect === "mssql") {
            return this.#pageForSqlServer(qb, page, union);
        }

        if (page.limit !== null) {
            qb = qb.limit(page.limit);
        }

        if (page.offset !== null && page.offset > 0) {
            // MySQL and SQLite have no offset without a limit
            if (page.limit === null && dialect !== "postgres") {
                qb = qb.limit(sql.raw(MAX_LIMIT[dialect] ?? "-1") as never);
            }

            qb = qb.offset(page.offset);
        }

        return qb;
    }

    /**
     * The union: each member with its own order or page becomes a derived table, `select * from (…) as "u2"`, so its
     * order and page stay its own; the query's order and page then apply to the whole union.
     */
    #withUnions(on: AnyKysely, first: AnySelect): AnySelect {
        let qb = first;

        if (this.#firstMember) {
            qb = on.selectFrom(this.#orderAndPage(first, this.#firstMember, false).as("u1") as never).selectAll() as AnySelect;
        }

        this.#unions.forEach(({ query, all }, index) => {
            let member = isSubquery(query) ? query.toSubquery(on as unknown as AnyEb) : query;

            if (hasOwnPage(member)) {
                member = on.selectFrom(member.as(`u${index + 2}`) as never).selectAll() as AnySelect;
            }

            qb = all ? qb.unionAll(member) : qb.union(member);
        });

        // a union of no rows on SQL Server: top would bind to its first member only, and `fetch next 0 rows` is refused
        if (this.#limit === 0 && this.getConnection().grammar.dialect === "mssql") {
            return on
                .selectFrom(qb.as("u") as never)
                .selectAll()
                .top(0) as AnySelect;
        }

        return this.#orderAndPage(qb, { orders: this.#orders, limit: this.#limit, offset: this.#offset }, true);
    }

    /**
     * The rows of the query (scopes applied).
     */
    async #rows(): Promise<Row[]> {
        const q = this.#forExecution();
        const rows = (await q.#build(q.#kysely(true), "select").execute()) as Row[];
        if (q.#groupColumn !== null) for (const row of rows) delete row[GROUP_ROW];
        return rows;
    }

    /**
     * The query as it runs, for every statement it sends (a select, an aggregate, exists, an update or a delete): the
     * beforeQuery callbacks run on a copy first, so what they add joins the query's own conditions, then the global
     * scopes apply, each as its own group (an OR a callback adds can't reach the soft-delete condition).
     */
    #forExecution(): this {
        if (!this.#beforeQuery.length) {
            return this.applyScopes();
        }

        const copy = this.clone();
        const callbacks = copy.#beforeQuery;
        copy.#beforeQuery = [];

        for (const fn of callbacks) {
            fn(copy as never);
        }

        return copy.applyScopes();
    }

    /**
     * Models from rows, `retrieved` fired for each.
     */
    async #hydrate(rows: Row[]): Promise<AnyModel[]> {
        this.#readAggregates(rows);

        const Model = this.model as ModelStatic;
        const casts = Object.keys(this.#casts).length ? this.#casts : undefined;
        const models = Model.hydrateRows(rows, this.#connectionName, casts) as AnyModel[];

        if (this.#computed.size) {
            for (const model of models) {
                model.markComputed?.([...this.#computed]);
            }
        }

        if (models.length && Model.hasRetrievedListeners?.()) for (const model of models) await model.fireRetrieved();
        return models;
    }

    /**
     * withSum and withAvg values in the same JavaScript form on every database: a sum the driver gives as text
     * (Postgres's bigint and numeric, MySQL's decimal) is a number, unless it's decimal text, which stays exact, as
     * sum() gives it; an average is a number, as avg() gives it. A value a cast reads (a decimal column's sum, at its
     * scale) is left to the cast.
     */
    #readAggregates(rows: Row[]): void {
        for (const [alias, fn] of this.#aggregateReads) {
            if (alias in this.#casts) {
                continue;
            }

            for (const row of rows) {
                const value = row[alias];

                if (value !== null && value !== undefined) {
                    row[alias] = fn === "avg" ? Number(value) : numeric(value);
                }
            }
        }
    }

    /**
     * The table with SQL Server's lock hint: `"posts" with (updlock, rowlock)`, or `"posts" as "p" with (…)` when the
     * query has an alias.
     */
    #hintedFrom(hint: string): RawBuilder<unknown> {
        const table = this.#alias ? sql`${sql.table(this.#from)} as ${sql.id(this.#alias)}` : sql.table(this.#from);

        return sql`${table} with (${sql.raw(hint)})`;
    }

    /**
     * The Kysely select for this builder's state, on a Kysely instance or a subquery's expression builder.
     */
    #build(on: AnyKysely, mode: "select" | "count" | "exists"): AnySelect {
        const sqlServer = this.getConnection().grammar.dialect === "mssql";
        // SQL Server locks rows through a hint on the table in FROM
        const hint = mode === "select" && sqlServer ? this.#lockHint : null;
        // a query of a union's rows reads them as a derived table under the model's name (#overUnion)
        const from = this.#source ? (this.#source.#forExecution().#build(on, "select").as(this.tableName()) as never) : this.getFrom();
        let qb = (hint && !this.#source ? on.selectFrom(this.#hintedFrom(hint) as never) : on.selectFrom(from)) as AnySelect;
        for (const join of this.#joins) {
            qb = join.apply(qb);
        }

        // a modify() callback may add a condition of its own, which Kysely joins to these with AND
        const joinable = this.#modifiers.length ? compileJoinable : compileTerms;

        if (this.#wheres.length) {
            const wheres = this.#wheres;
            qb = qb.where((eb) => joinable(eb, wheres));
        }
        if (this.#groups.length) {
            qb = qb.groupBy(this.#groups as never);
        }

        if (this.#havings.length) {
            const havings = this.#havings;
            qb = qb.having((eb) => joinable(eb, havings));
        }
        if (mode === "exists") {
            // `select 1`, as you would write it
            qb = qb.select(sql.lit(1) as never);
        } else if (mode === "select") {
            const selects = this.#selects ?? [{ all: this.tableName() }];
            for (const item of selects) {
                if (typeof item !== "function") {
                    qb = qb.selectAll(this.#allOf(item.all));
                }
            }

            const expressions = selects.filter((item): item is Exclude<SelectItem, { all: string }> => typeof item === "function");
            const grouped = this.#groupColumn !== null && (this.#limit !== null || (this.#offset ?? 0) > 0);
            if (expressions.length || this.#extraSelects.length || grouped) {
                qb = qb.select(
                    (eb) =>
                        [
                            ...expressions.map((s) => s(eb)),
                            ...this.#extraSelects.map((s) => s(eb)),
                            ...(grouped ? [this.#rowNumber(eb)] : [])
                        ] as never
                );
            }
            if (this.#distinct === true) qb = qb.distinct();
            else if (Array.isArray(this.#distinct)) qb = qb.distinctOn(this.#distinct.map((column) => this.#columnRef(this.#own(column))) as never);
            if (grouped) {
                for (const modify of this.#modifiers) qb = modify(qb);
                return this.#limitedPerGroup(on, qb);
            }
            if (this.#unions.length) {
                qb = this.#withUnions(on, qb);
            } else {
                qb = this.#orderAndPage(qb, { orders: this.#orders, limit: this.#limit, offset: this.#offset }, false);
            }

            if (this.#lock && this.getConnection().grammar.supportsLocks && !sqlServer) {
                qb = this.#lock(qb);
            }
        } else {
            for (const item of this.#selects ?? []) {
                qb = typeof item === "function" ? qb.select((eb) => item(eb) as never) : qb.selectAll(this.#allOf(item.all));
            }
            if (this.#distinct === true) qb = qb.distinct();
        }
        for (const modify of this.#modifiers) qb = modify(qb);
        return qb;
    }

    /**
     * Each row's number within its group (limitPerGroup), in the query's order: `row_number() over (partition by …
     * order by …)`.
     */
    #rowNumber(eb: AnyEb): AliasedExpression<unknown, string> {
        const column = this.#groupColumn!;
        return eb.fn
            .agg("row_number")
            .over((ob) => {
                let over = ob.partitionBy(column as never);
                for (const order of this.#orders) {
                    // a select's alias means nothing inside the window, so only the model's own columns are qualified
                    const expression =
                        order.column && this.#isAmbiguous(order.column.split("->")[0]!)
                            ? this.#orderRef(this.#own(order.column))
                            : order.expression();
                    over = order.direction ? over.orderBy(expression as never, order.direction) : over.orderBy(expression as never);
                }
                // SQL Server needs an order for row_number()
                if (!this.#orders.length && this.getConnection().grammar.dialect === "mssql") over = over.orderBy(sql`(select null)` as never);
                return over;
            })
            .as(GROUP_ROW);
    }

    /**
     * The numbered select wrapped, keeping each group's rows within the limit and past the offset: `select * from (…)
     * as ranked where row_in_parent <= ? order by row_in_parent`.
     */
    #limitedPerGroup(on: AnyKysely, numbered: AnySelect): AnySelect {
        const offset = this.#offset ?? 0;
        let qb = on.selectFrom(numbered.as("ranked") as never).selectAll() as AnySelect;
        if (this.#limit !== null) qb = qb.where(GROUP_ROW as never, "<=", (offset + this.#limit) as never);
        if (offset > 0) qb = qb.where(GROUP_ROW as never, ">", offset as never);
        return qb.orderBy(GROUP_ROW as never);
    }

    /**
     * Run one aggregate (count, sum …) over the query. A distinct query counts distinct values: `count(distinct
     * "user_id")`. A grouped, union or paged query is aggregated as a derived table, `from (…) as "t"`, which keeps its
     * order when it's paged, so the aggregate reads the rows the page picks.
     */
    async #aggregateValue(fn: "count" | "sum" | "avg" | "min" | "max", column: string): Promise<unknown> {
        refuseJsonPath(fn, column, false);

        const q = this.#forExecution();
        const kysely = q.#kysely(true);
        const ofValues = column !== "*";
        const distinct = q.#distinct === true && ofValues;
        // a limit per group picks its rows by row number, so it isn't a page of the query's order
        const paged = (q.#limit !== null || q.#offset !== null) && q.#groupColumn === null;
        const derived =
            q.#limit !== null ||
            q.#offset !== null ||
            q.#groups.length > 0 ||
            q.#havings.length > 0 ||
            q.#unions.length > 0 ||
            (q.#distinct !== false && !distinct);
        const name = column.split(".").pop()!.split(" as ").pop()!;
        // SQL Server's driver reads a decimal as a float: a decimal column's sum, min and max come back as exact text
        const exactText =
            (fn === "sum" || fn === "min" || fn === "max") &&
            q.getConnection().grammar.dialect === "mssql" &&
            (q.model as ModelStatic).castsAsDecimal?.(name) === true;

        const aggregate = (eb: AnyEb, target: string) => {
            if (fn === "count" && !ofValues) {
                return eb.fn.countAll();
            }

            if (exactText) {
                const call = distinct ? sql`${sql.raw(fn)}(distinct ${eb.ref(target)})` : sql`${sql.raw(fn)}(${eb.ref(target)})`;

                return sql`convert(nvarchar(100), ${call}, 3)`;
            }

            // an average is a full double on every database: SQL Server averages integers as an integer (2 and 3 give
            // 2) and a decimal to six places, MySQL integers and decimals to four more places than the column has
            const double = { mssql: "float", mysql: "double" }[q.getConnection().grammar.dialect as string];

            if (fn === "avg" && double) {
                const value = sql`cast(${eb.ref(target)} as ${sql.raw(double)})`;

                return distinct ? sql`avg(distinct ${value})` : sql`avg(${value})`;
            }

            const call = (eb.fn as unknown as Record<string, (ref: unknown) => ReturnType<AnyEb["fn"]["sum"]>>)[fn]!(eb.ref(target));

            return distinct ? call.distinct() : call;
        };

        if (!derived) {
            const plain = q.clone();
            plain.#distinct = false;

            const row = await plain
                .#build(kysely, "count")
                .clearSelect()
                .select((eb) => aggregate(eb, ofValues ? q.#own(column) : column).as("aggregate"))
                .executeTakeFirst();

            return (row as Row | undefined)?.aggregate ?? null;
        }

        const inner = q.clone();

        // a count of groups reads only the groups, so a column the groups don't hold (a relation's pivot column, which
        // a beforeQuery callback selects) can't make the database refuse it; a having or a distinct may need the
        // select, so it stays then
        const countsGroups = !ofValues && inner.#groups.length > 0 && !inner.#unions.length && !inner.#havings.length && inner.#distinct === false;

        // with no select of its own, the derived table holds the column the aggregate reads, or the groups it counts
        if (countsGroups) {
            inner.#selects = inner.#groups.map((group) => () => group as never);
            inner.#extraSelects = [];
        } else if (inner.#selects === null && ofValues && !inner.#unions.length) {
            // (a union keeps its queries' selects: narrowing the first one's would leave the members unequal)
            inner.select(column as never);
        } else if (inner.#selects === null && inner.#groups.length && !inner.#unions.length) {
            inner.#selects = inner.#groups.map((group) => () => group as never);
        }

        let table = inner.#build(kysely, "select");

        // a derived table keeps its order only to pick a page (SQL Server allows nothing else)
        if (!paged) {
            table = table.clearOrderBy();
        }

        const row = await kysely
            .selectFrom(table.as("t"))
            .select((eb) => aggregate(eb, ofValues ? `t.${name}` : "*").as("aggregate"))
            .executeTakeFirst();

        return (row as Row | undefined)?.aggregate ?? null;
    }

    /**
     * The total paginate() shows: the matching rows, grouped queries counted as a subquery.
     */
    async #countForPagination(): Promise<number> {
        const q = this.clone();
        q.#limit = null;
        q.#offset = null;
        q.#orders = [];
        return q.count();
    }

    /**
     * An aggregate's value cast the way the model casts the column.
     */
    #castAggregate(column: string, value: unknown): unknown {
        if (value === null || value === undefined) return null;
        const Model = this.model as ModelStatic;
        const name = column.includes(".") ? column.split(".").pop()! : column;
        return Model.castAttributeValue?.(name, value) ?? value;
    }

    /**
     * Run an UPDATE over the matching rows (scopes applied): directly, or by key through a subquery when the query
     * joins, orders or limits.
     */
    async #update(values: Row, method: string): Promise<number> {
        const q = this.#forExecution();
        const kysely = q.#kysely();
        const form = q.#writeForm(method);
        const prepared = q.#updateSet(values);
        // MySQL's join form puts the joins after the table: `update "posts" inner join "users" on … set …`
        const table = form === "joined" ? q.#joinedTable(kysely) : q.#writtenTable();
        let update = kysely.updateTable(table as never) as unknown as WriteQuery & { set(column: unknown, value?: unknown): WriteQuery };

        if (form === "joined") {
            // with the other tables joined, each column names its table: `set "posts"."title" = ?`
            for (const [column, value] of Object.entries(prepared)) {
                update = update.set(`${q.#from}.${column}`, value) as never;
            }
        } else {
            update = update.set(prepared) as never;
        }

        const result = await q.#pickRowsToWrite(update, form, kysely).executeTakeFirst();

        return Number((result as { numUpdatedRows?: bigint }).numUpdatedRows ?? 0);
    }

    /**
     * Run a DELETE over the matching rows (scopes applied).
     */
    async #delete(method: string): Promise<number> {
        const q = this.#forExecution();
        const kysely = q.#kysely();
        const form = q.#writeForm(method);
        let query = kysely.deleteFrom(q.#writtenTable() as never) as unknown as WriteQuery;

        // MySQL deletes through a join as `delete from "posts" using "posts" inner join …`
        if (form === "joined") {
            query = (query as unknown as { using(table: string): WriteQuery }).using(q.#from);

            for (const join of q.#joins) {
                query = join.apply(query as never) as never;
            }
        }

        const result = await q.#pickRowsToWrite(query, form, kysely).executeTakeFirst();

        return Number((result as { numDeletedRows?: bigint }).numDeletedRows ?? 0);
    }

    /**
     * How a mass update or delete picks its rows, as you'd write it by hand:
     * - "plain": the query's own conditions;
     * - "ordered": MySQL's own `… where … order by … limit ?`;
     * - "joined": MySQL's own join form, `update "posts" inner join "users" on … set … where …`;
     * - "keys": `"posts"."id" in (the query's keys)`, for what the database's update and delete can't say (a join,
     *   limit or offset elsewhere, an alias). The keys keep the query's order when it's paged, so the write changes
     *   the rows the order picks.
     * A grouped query is refused: SQL has no grouped update or delete. So is a union (#refuseUnionWrite), naming
     * `method`, the method called.
     */
    #writeForm(method: string): "plain" | "ordered" | "joined" | "keys" {
        this.#refuseUnionWrite(method);

        if (this.#groups.length || this.#havings.length) {
            throw new Error(
                "A query with groupBy() or having() can't update or delete rows: SQL has no grouped update or delete. " +
                    "Pick the rows with whereIn(column, query), where the query does the grouping, or use db() for SQL the " +
                    "models don't cover."
            );
        }

        if (this.#alias) {
            return "keys";
        }

        if (this.getConnection().grammar.dialect !== "mysql") {
            return this.#joins.length || this.#limit !== null || this.#offset !== null ? "keys" : "plain";
        }

        // MySQL refuses a write whose subquery reads the table it writes (error 1093), and an offset in a write
        if (this.#offset !== null || this.#readsTable(this.#from)) {
            return "keys";
        }

        if (this.#joins.length) {
            // MySQL's join form takes no order or limit, and has no cross join in Kysely
            const plainJoins = this.#joins.every((join) => join.kind !== "crossJoin");

            return plainJoins && this.#limit === null ? "joined" : "keys";
        }

        return this.#orders.length || this.#limit !== null ? "ordered" : "plain";
    }

    /**
     * Refuse a write through a union, before anything is sent: SQL has no update or delete of a union, and its
     * members may be queries of other tables, so no one row set of this table is the one meant.
     */
    #refuseUnionWrite(method: string): void {
        if (this.#unions.length || this.#source) {
            throw new Error(
                `${method}() can't write through a union: SQL has no update or delete of a union. Pick the rows with ` +
                    `whereIn(key, query), where the query selects the keys and holds the union, or write through each query ` +
                    `on its own.`
            );
        }
    }

    /**
     * Add to a mass update or delete what picks its rows, in the form #writeForm() chose.
     */
    #pickRowsToWrite(query: WriteQuery, form: "plain" | "ordered" | "joined" | "keys", kysely: AnyKysely): WriteQuery {
        const wheres = this.#wheres;

        if (form !== "keys") {
            if (wheres.length) {
                query = query.where((eb) => compileTerms(eb, wheres));
            }

            if (form === "ordered") {
                for (const order of this.#orders) {
                    query = order.direction ? query.orderBy(order.expression(), order.direction) : query.orderBy(order.expression());
                }

                if (this.#limit !== null) {
                    query = query.limit(this.#limit);
                }
            }

            return query;
        }

        const key = (this.model as ModelStatic).primaryKey as string;
        const column = `${this.tableName()}.${key}`;
        const paged = this.#limit !== null || this.#offset !== null;

        const inner = this.clone();
        inner.#extraSelects = [];
        inner.#scopesApplied = true;

        // Without a limit or an offset the order picks nothing, and SQL Server refuses an ORDER BY in a subquery that
        // has no TOP or OFFSET.
        if (!paged) {
            inner.#orders = [];
        }

        // MySQL refuses a LIMIT inside IN (…), and a subquery that reads the table being written: it gets the keys
        // through a derived table. The other databases take the subquery as it is.
        if (this.getConnection().grammar.dialect === "mysql") {
            inner.#selects = [() => `${column} as ${key}`];
            const keys = inner.#build(kysely, "select");

            return query.where((eb) => eb(eb.ref(`${this.#from}.${key}`), "in", eb.selectFrom(keys.as("write_keys")).select(`write_keys.${key}`)));
        }

        inner.#selects = [() => column];
        const keys = inner.#build(kysely, "select");
        const picked = query.where((eb) => eb(eb.ref(`${this.#writtenName()}.${key}`), "in", keys as never));

        // Postgres picks the keys from the statement's snapshot and, once it has waited for a row another transaction
        // was writing, checks only the outer condition again: the query's own conditions go on the outer statement
        // too, so a row that no longer matches is left alone (two `where("votes", 50).limit(1).update()` at once change
        // it once). A join's tables aren't in the outer statement, so a joined query can't repeat them.
        if (this.getConnection().grammar.dialect === "postgres" && wheres.length && !this.#joins.length) {
            return picked.where((eb) => compileJoinable(eb, wheres));
        }

        return picked;
    }

    /**
     * The table a mass update or delete writes: on Postgres under the query's alias, as `update "users" as "u"`, since
     * the query's conditions go on the outer statement there too and name the alias.
     */
    #writtenTable(): string {
        return this.#writtenName() === this.#from ? this.#from : `${this.#from} as ${this.#alias}`;
    }

    /**
     * The name the outer statement of a mass update or delete gives the written table: the query's alias on Postgres,
     * the table elsewhere.
     */
    #writtenName(): string {
        return this.#alias && this.getConnection().grammar.dialect === "postgres" ? this.#alias : this.#from;
    }

    /**
     * The written table with the query's joins after it, for MySQL's `update "posts" inner join "users" on … set …`.
     */
    #joinedTable(kysely: AnyKysely): RawBuilder<unknown> {
        let select = kysely.selectFrom(this.#from) as AnySelect;

        for (const join of this.#joins) {
            select = join.apply(select);
        }

        const joins = (select.toOperationNode().joins ?? []).map((node) => ({ toOperationNode: () => node }));

        return sql`${sql.table(this.#from)} ${sql.join(joins, sql` `)}`;
    }

    /**
     * Whether a condition's subquery reads a table (MySQL can't write a table that the write's own subquery reads).
     */
    #readsTable(table: string): boolean {
        const wheres = this.#wheres;

        if (!wheres.length) {
            return false;
        }

        const node = compileTerms(expressionBuilder() as AnyEb, wheres).toOperationNode();

        return subqueryReads(node, table);
    }

    /**
     * Mass increments / decrements: `column = column + amount`, bound as a parameter. An amount that isn't a finite
     * number or numeric text is refused, naming `method`, the method called: NaN or Infinity would write NULL, an
     * error or a value no row had.
     */
    async #step(columns: Record<string, number | string>, extra: Row, op: "+" | "-", method: string): Promise<number> {
        for (const [column, amount] of Object.entries(columns)) {
            if (column.includes("->")) {
                throw new Error(`${method}() takes a column, not the JSON path [${column}]: set the value with update({ "${column}": … }).`);
            }

            const finite = typeof amount === "number" ? Number.isFinite(amount) : typeof amount === "string" && /^-?\d+(\.\d+)?$/.test(amount);

            if (!finite) {
                throw new Error(
                    `Non-numeric value passed to ${method}() for column [${column}]: give a finite number or numeric text, not ${String(amount)}.`
                );
            }
        }
        const Model = this.model as ModelStatic;
        // updated_at goes last, as every update writes it, also when `extra` gives it (a model's step does, to hold the
        // same time as the row)
        const stamp = Model.UPDATED_AT && Object.hasOwn(extra, Model.UPDATED_AT) ? (Model.UPDATED_AT as string) : null;
        const sets: Row = Object.fromEntries(Object.entries(extra).filter(([column]) => column !== stamp));

        // MySQL adds decimal text as a double; as a decimal, `amount + 0.10` stays exact past 15 digits
        const decimalText = this.getConnection().grammar.dialect === "mysql";

        for (const [column, amount] of Object.entries(columns)) {
            const value = decimalText && typeof amount === "string" ? sql`cast(${amount} as decimal(65, 30))` : sql`${amount}`;

            sets[column] = sql`${sql.ref(this.#ownColumn(column))} ${sql.raw(op)} ${value}`;
        }

        if (stamp) {
            sets[stamp] = extra[stamp];
        }

        return this.#update(this.#withUpdatedAt(sets), method);
    }

    /**
     * A column of the written table as an update's value reads it: named with its table when the query joins another
     * (which may have a column of the same name).
     */
    #ownColumn(column: string): string {
        return this.#joins.length && !column.includes(".") ? `${this.#from}.${column}` : column;
    }

    /**
     * Values with the model's updated-at column set to now, when it uses timestamps and the values don't set it: `now`
     * when the write has read the clock already (a soft delete's deleted_at), so one write holds one time.
     */
    #withUpdatedAt(values: Row, now?: Date): Row {
        const Model = this.model as ModelStatic;
        if (!Model.usesTimestamps?.() || !Model.UPDATED_AT || Model.UPDATED_AT in values) return values;
        return { ...values, [Model.UPDATED_AT]: now ?? Model.freshTimestamp() };
    }

    /**
     * Values as a write stores them: through the model's casts, then as the driver takes them (SQLite: booleans and dates).
     */
    #prepare(values: Row): Row {
        const grammar = this.getConnection().grammar;
        // the model's casts first, so a column means the same whether a model or a query writes it
        // an undefined value is no value: its column is left out
        const given = Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined));
        const cast = this.#writeCasts
            ? ((this.model as ModelStatic).valuesForDatabase?.(given, this.getConnection().grammar.dialect) ?? given)
            : given;
        const out: Row = {};

        for (const [key, value] of Object.entries(cast)) {
            out[key] = isExpression(value) ? value : grammar.prepareValue(value);
        }

        return out;
    }

    /**
     * The columns a value given for `column` is stored in: the column itself, or the columns a cast of several columns
     * writes (address in address_line and address_city). Without write casts, the column as named.
     */
    #storedColumns(column: string, value: unknown): string[] {
        const Model = this.model as ModelStatic;

        if (!this.#writeCasts || isExpression(value) || !Model.castsToSeveralColumns?.(column)) {
            return [column];
        }

        return Object.keys(Model.valuesForDatabase({ [column]: value }, this.getConnection().grammar.dialect));
    }

    /**
     * The SET of an update: columns prepared for the driver, and `column->path` keys grouped per JSON column and
     * written inside it (`settings->theme` changes that key, the rest of the document stays).
     */
    #updateSet(values: Row): Row {
        const columns: Row = {};
        const keys = new Map<string, { path: string[]; value: unknown }[]>();
        // the columns in the order they were given (a JSON column where its first key was), so the set list reads as written
        const order: string[] = [];

        for (const [key, value] of Object.entries(values)) {
            if (!key.includes("->")) {
                columns[key] = value;
                order.push(key);
                continue;
            }

            const [qualified, path] = splitJson(key);
            const column = qualified.split(".").pop()!;

            if (!keys.has(column)) {
                keys.set(column, []);
                order.push(column);
            }

            keys.get(column)!.push({ path, value });
        }

        for (const column of keys.keys()) {
            if (column in columns) {
                throw new Error(`update() sets [${column}] and keys inside it at once; set one or the other.`);
            }
        }

        const prepared = this.#prepare(columns);
        const grammar = this.getConnection().grammar;
        // a cast of several columns stores its value in the columns it writes (address in address_line and address_city)
        const written = Object.keys(prepared).filter((column) => !(column in columns));
        const out: Row = {};

        for (const column of order) {
            if (keys.has(column)) {
                out[column] = grammar.jsonSet(sql.ref(this.#ownColumn(column)), keys.get(column)!);
            } else if (column in prepared) {
                out[column] = prepared[column];
            } else {
                // the columns a cast of several columns writes take its place in the set list
                for (const each of written.splice(0)) {
                    out[each] = prepared[each];
                }
            }
        }

        return out;
    }
}

const SOFT_DELETES = "SoftDeletingScope";

/** Postgres's text-search query function for each whereFullText mode it has. */
const POSTGRES_TEXT_SEARCH = new Map([
    ["plain", "plainto_tsquery"],
    ["phrase", "phraseto_tsquery"],
    ["websearch", "websearch_to_tsquery"]
]);
/** The LIMIT MySQL and SQLite need before an OFFSET (they don't take an OFFSET alone). */
/** The row-number column of a query limited per group (removed from the rows before they become models). */
const GROUP_ROW = "row_in_parent";

const MAX_LIMIT: Record<string, string> = { mysql: "18446744073709551615", sqlite: "-1", mssql: "2147483647" };

/**
 * How many rows of `columns` values one insert binds on a database, under its limit of bound values.
 */
export function rowsPerInsert(dialect: string, columns: number): number {
    return Math.max(1, Math.floor((PARAMETER_LIMIT[dialect] ?? Infinity) / Math.max(1, columns)));
}

/**
 * The most values one statement binds on each database, with room for the rest of the statement: SQL Server takes
 * 2,100 parameters, Postgres 65,535 and SQLite 32,766. MySQL's driver writes the values into the SQL text itself.
 */
const PARAMETER_LIMIT: Record<string, number> = { mssql: 2000, postgres: 65000, sqlite: 32000 };

/** A when() / unless() callback: the query, and the condition's value (trusted: the caller knows what it passed). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- trusted on purpose
type WhenCallback<Q> = (query: Q, value: any) => unknown;

/** A whereHasMorph() closure: one target class's query (name its type to call its scopes), and its morph type. */
type MorphClosure = { narrow(query: AnyBuilder, type: string): unknown }["narrow"];

export type { QueryOf };

export class JoinClause {
    #terms: Term[] = [];

    /**
     * A join's conditions; values are bound the way the query binds them.
     */
    constructor(bind: (value: unknown, eb: AnyEb) => never) {
        this.bind = bind;
    }

    private readonly bind: (value: unknown, eb: AnyEb) => never;

    /**
     * Join on two columns comparing.
     */
    on(first: string, operator: string, second?: string): this {
        const [op, b] = second === undefined ? ["=", operator] : [operator, second];
        this.#terms.push({ boolean: "and", build: (eb) => eb(eb.ref(first), op as "=", eb.ref(b)) });
        return this;
    }

    /**
     * Or join on two columns comparing.
     */
    orOn(first: string, operator: string, second?: string): this {
        const [op, b] = second === undefined ? ["=", operator] : [operator, second];
        this.#terms.push({ boolean: "or", build: (eb) => eb(eb.ref(first), op as "=", eb.ref(b)) });
        return this;
    }

    /**
     * Join only where a column compares to a value: `where("posts.votes", ">", 5)`, or `where("posts.title", "One")`
     * for `=`. A null value means whereNull() with `=`, whereNotNull() with `!=` or `<>`, as in a query's where().
     */
    where(column: string, value: unknown): this;
    where(column: string, operator: string, value: unknown): this;
    where(column: string, ...args: unknown[]): this {
        return this.#compare("and", column, args, "where");
    }

    /**
     * Or where a column compares to a value; the same forms as where(), a null value included.
     */
    orWhere(column: string, value: unknown): this;
    orWhere(column: string, operator: string, value: unknown): this;
    orWhere(column: string, ...args: unknown[]): this {
        return this.#compare("or", column, args, "orWhere");
    }

    /**
     * Join only where a column is one of the values.
     */
    whereIn(column: string, values: readonly unknown[]): this {
        return this.#in("and", column, values);
    }

    /**
     * Or where a column is one of the values.
     */
    orWhereIn(column: string, values: readonly unknown[]): this {
        return this.#in("or", column, values);
    }

    /**
     * Join only where a column is null.
     */
    whereNull(column: string): this {
        return this.#null("and", column, false);
    }

    /**
     * Or where a column is null.
     */
    orWhereNull(column: string): this {
        return this.#null("or", column, false);
    }

    /**
     * Join only where a column is not null.
     */
    whereNotNull(column: string): this {
        return this.#null("and", column, true);
    }

    /**
     * Or where a column is not null.
     */
    orWhereNotNull(column: string): this {
        return this.#null("or", column, true);
    }

    /**
     * One comparison of a where form, checked as a query's where() checks it (a known operator, a value given, null
     * only with `=`, `!=` or `<>`), so `= null` joins on `is null` and `!= null` on `is not null` whichever form adds
     * it. `method` is the form called, for the errors.
     */
    #compare(boolean: "and" | "or", column: string, args: unknown[], method: string): this {
        const [operator, value] = args.length === 1 ? ["=", args[0]] : [String(args[0]), args[1]];
        const op = checkComparison(column, operator, value, method);

        if (value === null) {
            return this.#null(boolean, column, !(op === "=" || op === "is"));
        }

        this.#terms.push({ boolean, build: (eb) => eb(eb.ref(column), op as "=", this.bind(value, eb)) });

        return this;
    }

    /**
     * A column in a list of values; an empty list matches no row.
     */
    #in(boolean: "and" | "or", column: string, values: readonly unknown[]): this {
        this.#terms.push({
            boolean,
            build: (eb) =>
                values.length
                    ? eb(
                          eb.ref(column),
                          "in",
                          values.map((v) => this.bind(v, eb))
                      )
                    : sql<SqlBool>`0 = 1`
        });

        return this;
    }

    /**
     * A column that is null, or with `not` that isn't.
     */
    #null(boolean: "and" | "or", column: string, not: boolean): this {
        this.#terms.push({ boolean, build: (eb) => eb(eb.ref(column), not ? "is not" : "is", null) });

        return this;
    }

    /**
     * The join's condition.
     */
    compile(eb: AnyEb): Bool {
        return this.#terms.length ? compileTerms(eb, this.#terms) : sql<SqlBool>`1 = 1`;
    }
}

/**
 * Where terms as one condition, written the way SQL reads: `a and b or c`, with no brackets SQL's own precedence
 * doesn't need. A group (a scope, a relation's definition, a whereHas closure) gets brackets only where an OR inside it
 * meets an AND outside it.
 */
export function compileTerms(eb: AnyEb, terms: readonly Term[]): Bool {
    // A relation's own conditions come first, then the conditions added after them, each as a group, so an OR added
    // later can't reach past the relation's key.
    const sealedCount = terms.findIndex((term) => !term.sealed);

    if (sealedCount > 0) {
        return compileTerms(eb, [groupOf(terms.slice(0, sealedCount)), groupOf(terms.slice(sealedCount))]);
    }

    const runs = andRuns(terms);

    const ands = runs.map((run) => {
        const inAnd = run.length > 1;

        return joined(
            run.map((term) => compiledTerm(eb, term, inAnd)),
            "and"
        );
    });

    return joined(ands, "or");
}

/**
 * Where terms as one condition that Kysely may join another to with AND (`where(…).where(…)`): in brackets when an OR
 * sits at their top level, since Kysely brackets only the conditions it builds itself.
 */
export function compileJoinable(eb: AnyEb, terms: readonly Term[]): Bool {
    const condition = compileTerms(eb, terms);

    return holdsTopLevelOr(terms) ? eb.parens(condition) : condition;
}

/**
 * Terms split into the runs that `or` separates: `a and b or c` is the runs `[a, b]` and `[c]`.
 */
function andRuns(terms: readonly Term[]): Term[][] {
    const runs: Term[][] = [];

    terms.forEach((term, i) => {
        if (i === 0 || term.boolean === "or") {
            runs.push([]);
        }

        runs[runs.length - 1]!.push(term);
    });

    return runs;
}

/**
 * One term's condition. A group inside an AND run gets brackets when an OR sits at its top level.
 */
function compiledTerm(eb: AnyEb, term: Term, inAnd: boolean): Bool {
    if (!term.group) {
        return term.build(eb);
    }

    const condition = compileTerms(eb, term.group);

    return inAnd && holdsTopLevelOr(term.group) ? eb.parens(condition) : condition;
}

/**
 * Whether conditions added together hold an OR, the first one's included: they're kept as one group then. An OR first
 * among them joins nothing inside the group, but left loose it would join the conditions before them.
 */
function termsHoldOr(terms: readonly Term[]): boolean {
    return terms.some((term) => term.boolean === "or");
}

/**
 * Whether terms, written out, have an OR at their top level, outside any brackets.
 */
function holdsTopLevelOr(terms: readonly Term[]): boolean {
    const sealed = terms.some((term) => term.sealed);
    const unsealed = terms.some((term) => !term.sealed);

    // the relation's conditions and the ones after them are joined with AND
    if (sealed && unsealed) {
        return false;
    }

    const runs = andRuns(terms);
    if (runs.length > 1) {
        return true;
    }

    // a lone group isn't bracketed, so its own top-level OR is this one's
    const only = runs[0]?.length === 1 ? runs[0][0]! : undefined;

    return Boolean(only?.group && holdsTopLevelOr(only.group));
}

/**
 * Terms kept together as one group.
 */
function groupOf(terms: readonly Term[]): Term {
    return { boolean: "and", build: (eb) => compileTerms(eb, terms), group: terms };
}

/**
 * Conditions joined by a plain `and` or `or`, without the brackets Kysely's own `and` and `or` add around a list.
 */
function joined(conditions: Bool[], word: "and" | "or"): Bool {
    if (conditions.length === 1) {
        return conditions[0]!;
    }

    return sql.join(conditions, word === "and" ? sql` and ` : sql` or `) as Bool;
}

/**
 * Refuse a JSON path where an aggregate takes a column (min(), withMin(), loadMin() …): the value at a path has no one
 * type on every database (text, JSON or a number), so the aggregate is yours to say. A relation's (`ofRelation`) is
 * written as a subquery.
 */
export function refuseJsonPath(method: string, column: string | null, ofRelation: boolean): void {
    if (column?.includes("->")) {
        throw new Error(
            `${method}() takes a column, not the JSON path [${column}]: write the aggregate ${ofRelation ? "as a subquery " : ""}with selectRaw(), the value at the path cast to the type you mean.`
        );
    }
}

/**
 * The relation-count subquery of whereHas with a count (`(select count(*) …)`).
 */
export function countSubquery(eb: AnyEb, sub: Builder<ModelClass>): Expression<unknown> {
    return sub.aggregateSubquery(eb, () => eb.fn.countAll());
}

/**
 * Whether a correlated subquery has the rows asked for, written as whereHas writes it: `exists (…)` for at least one,
 * `not exists (…)` for none, and its count compared otherwise; `not` asks for the opposite.
 */
function existenceOf(eb: AnyEb, sub: Builder<ModelClass>, operator: string, count: number, not: boolean): Bool {
    const atLeastOne = (operator === ">=" && count === 1) || (operator === ">" && count === 0);
    const none = (operator === "<" && count === 1) || ((operator === "=" || operator === "<=") && count === 0);

    if (atLeastOne || none) {
        const exists = eb.exists(sub.toSubquery(eb, "exists"));

        return atLeastOne !== not ? exists : eb.not(exists);
    }

    const compared = eb(countSubquery(eb, sub), operator as "=", count);

    return not ? eb.not(compared) : compared;
}

/**
 * The condition rows after (or before) a cursor satisfy: `(a > x) or (a = x and b > y) …`, per each column's direction.
 */
function cursorCondition(
    eb: AnyEb,
    orders: { column: string; attribute: string; direction: Direction }[],
    cursor: Cursor,
    backwards: boolean,
    nullsLast: boolean,
    key: string,
    bind: (column: string, v: unknown) => never,
    ref: (column: string) => Expression<unknown>
): Bool {
    // a column equal to the cursor's value (a NULL is equal to a NULL here, as in the sort)
    const equal = (o: (typeof orders)[number]) => {
        const value = cursor.parameter(o.attribute);

        return value === null ? eb(ref(o.column), "is", null) : eb(ref(o.column), "=", bind(o.column, value));
    };

    // the ways a column comes after the cursor's value in the order the page reads in, NULLs where the database sorts them
    const after = (o: (typeof orders)[number]): Bool[] => {
        const value = cursor.parameter(o.attribute);
        const ascending = (o.direction === "asc") !== backwards;
        const nullsAfter = nullsLast === ascending;

        if (value === null) {
            return nullsAfter ? [] : [eb(ref(o.column), "is not", null)];
        }

        const beyond = eb(ref(o.column), ascending ? ">" : "<", bind(o.column, value));

        // the key is never NULL
        return nullsAfter && o.attribute !== key ? [beyond, eb(ref(o.column), "is", null)] : [beyond];
    };

    // one flat or: each later column after the cursor, with the earlier ones equal to it
    const clauses: Bool[] = [];

    for (let i = 0; i < orders.length; i++) {
        const before = orders.slice(0, i).map(equal);

        for (const alternative of after(orders[i]!)) {
            clauses.push(before.length ? eb.and([...before, alternative]) : alternative);
        }
    }

    return clauses.length ? eb.or(clauses) : sql<SqlBool>`0 = 1`;
}

/**
 * `with()` arguments as eager specs: names, `name:cols`, `(name, closure)`, `{ name: closure | true | nested list }`.
 */
export function parseWith(args: unknown[]): EagerSpec[] {
    if (args.length === 2 && typeof args[0] === "string" && typeof args[1] === "function") return [{ path: args[0], constraint: args[1] as never }];
    const specs: EagerSpec[] = [];
    for (const arg of args) collectSpecs(arg, "", specs);
    return specs;
}

/**
 * Add the specs one with() argument names, under a path prefix: a path, a list of them, or an object whose values are
 * constraints, `true`, or a nested list (`{ author: ["contacts", { publisher: (q) => … }] }` names author,
 * author.contacts and author.publisher).
 */
function collectSpecs(arg: unknown, prefix: string, specs: EagerSpec[]): void {
    if (typeof arg === "string") {
        specs.push({ path: prefix + arg, constraint: null });
        return;
    }
    if (!arg || typeof arg !== "object") return;
    if (Array.isArray(arg)) {
        for (const item of arg) collectSpecs(item, prefix, specs);
        return;
    }
    for (const [key, value] of Object.entries(arg as Record<string, unknown>)) {
        specs.push({ path: prefix + key, constraint: typeof value === "function" ? (value as never) : null });
        if (value && typeof value === "object") collectSpecs(value, `${prefix}${key.split(":")[0]}.`, specs);
    }
}

/**
 * The relation of a kind on a model class pointing at a class (by name when given).
 */
function findRelation(model: ModelClass, name: string | undefined, kind: string, target: unknown): unknown {
    if (name) return relationHooks.relation(model, name);
    const found = findRelationName(model, [kind], target);
    return relationHooks.relation(model, found);
}

/**
 * The name of a model's first relation of one of these kinds pointing at a class.
 */
function findRelationName(model: ModelClass, kinds: string[], target: unknown): string {
    const relations = (model as ModelStatic).relationsOf() as Record<string, { type: string; related?: () => unknown }>;
    for (const [name, relation] of Object.entries(relations)) {
        if (kinds.includes(relation.type) && (!target || relation.related?.() === target)) return name;
    }
    throw new Error(
        `${(model as ModelStatic).name} has no ${kinds.join(" / ")} relation to ${(target as { name?: string })?.name ?? "that model"}; name it.`
    );
}

/**
 * Whether a value is a query that builds a subquery (a builder of any model).
 */
function isSubquery(value: unknown): value is Subquery {
    return Boolean(value && typeof value === "object" && typeof (value as Subquery).toSubquery === "function");
}

/**
 * A limit or an offset as a whole number of rows: text is read as a number, a fraction rounded down; a negative or NaN
 * count is refused (a limit of -1 would otherwise mean every row).
 */
function wholeCount(count: number, method: string): number {
    if (!Number.isFinite(count) || count < 0) {
        throw new Error(`${method} takes a whole number of rows, 0 or more; it got ${String(count)}.`);
    }

    return Math.floor(count);
}

/**
 * The page size of a chunk or lazy method: a whole number of 1 or more (a fraction rounded down). Anything less is
 * refused before anything is sent: a size of 0 would read the same empty page for ever.
 */
function chunkSize(count: unknown, method: string): number {
    const size = Math.floor(Number(count));

    if (!Number.isFinite(size) || size < 1) {
        throw new Error(`The chunk size should be at least 1: ${method}() got ${String(count)}.`);
    }

    return size;
}

/**
 * A page size as a whole number of 1 or more: text is read as a number, a fraction rounded down, and anything else
 * (0, negative, NaN, none) is the default size.
 */
function pageSize(size: unknown, fallback: number): number {
    const n = Math.floor(Number(size));

    return Number.isFinite(n) && n >= 1 ? n : fallback;
}

/**
 * A page number as a whole number of 1 or more: anything else (0, negative, NaN, none) is page 1.
 */
function pageNumber(page: unknown): number {
    const n = Math.floor(Number(page));

    return Number.isFinite(n) && n >= 1 ? n : 1;
}

/**
 * Whether a value can be a primary key: not null or undefined, and for an integer key a whole number (or its text).
 */
function isKeyValue(value: unknown, integer: boolean): boolean {
    if (value === null || value === undefined) {
        return false;
    }

    if (!integer) {
        return true;
    }

    if (typeof value === "bigint") {
        return true;
    }

    if (typeof value === "number") {
        return Number.isInteger(value);
    }

    return typeof value === "string" && /^\s*-?\d+\s*$/.test(value);
}

/**
 * A value as integer SQL text, the way PHP's (int) reads it: a model's key, a number truncated, a string of digits as
 * it is (big keys keep every digit); anything else is 0. Only digits and a sign come out.
 */
function integerLiteral(value: unknown): string {
    const v = modelKey(value);
    if (typeof v === "bigint") return v.toString();
    if (typeof v === "string" && /^\s*-?\d+\s*$/.test(v)) return BigInt(v.trim()).toString();
    const n = typeof v === "number" ? v : Number(v);
    return Number.isFinite(n) ? BigInt(Math.trunc(n)).toString() : "0";
}

/**
 * The name a selected column comes back under: an alias (`name as n`), a JSON path's last key (`settings->theme` is
 * `theme`, as select() names it), or a column without its table.
 */
function selectedName(column: string): string {
    const alias = /\s+as\s+(\S+)$/i.exec(column);

    if (alias) {
        return alias[1]!;
    }

    if (column.includes("->")) {
        return column
            .split("->")
            .pop()!
            .replace(/\[\d+\]$/, "");
    }

    return column.includes(".") ? column.split(".").pop()! : column;
}

/**
 * Whether a value read from the database goes into a cursor as it is: what JSON carries, and a Date (the cursor keeps
 * its instant and the database's text of it).
 */
function cursorSafe(value: unknown): boolean {
    return (
        value === null ||
        value instanceof Date ||
        typeof value === "string" ||
        typeof value === "boolean" ||
        (typeof value === "number" && Number.isFinite(value))
    );
}

/**
 * One column of a result: a model's attribute, or a plain row's property.
 */
function readValue(row: unknown, column: string): unknown {
    return typeof (row as AnyModel).getAttribute === "function" ? (row as AnyModel).getAttribute(column) : (row as Row)[column];
}

/**
 * A model's key for a model, the value otherwise.
 */
function modelKey(value: unknown): unknown {
    if (value && typeof value === "object" && typeof (value as AnyModel).getKey === "function" && typeof (value as AnyModel).getTable === "function")
        return (value as AnyModel).getKey();
    return value;
}

/**
 * One item or a list as a list.
 */
function list<T>(value: T | readonly T[]): T[] {
    return Array.isArray(value) ? [...value] : [value as T];
}

/**
 * A comparison's operator, checked with its value as the query is built (so the query's promise rejects): undefined is
 * refused (it's no value, so neither "= NULL" nor "no condition" would be what you meant), and so is null with any
 * operator but =, != and <> (a comparison with NULL matches no row). Each refusal names the method called, and an or
 * form's advice names or forms. Gives the operator in lower case.
 */
function checkComparison(column: string, operator: string, value: unknown, method = "where"): string {
    const op = operator.toLowerCase();
    const or = (name: string) => (method.startsWith("or") ? orForm("or", name) : name);

    if (!OPERATORS.has(op)) {
        throw new Error(`Unknown operator [${operator}] in ${method}().`);
    }

    if (value === undefined) {
        throw new Error(
            `${method}() got undefined for [${column}]. Give a value, or use ${or("whereNull")}("${column}") for the rows where it is null.`
        );
    }

    if (value === null && !["=", "!=", "<>", "is", "is not"].includes(op)) {
        throw new Error(
            `${method}() compares [${column}] ${operator} null, which matches no row. Use ${or("whereNull")}() or ${or("whereNotNull")}(), or give a value.`
        );
    }

    if (Array.isArray(value)) {
        throw new Error(`${method}() got a list for [${column}]. Use ${or("whereIn")}("${column}", list) to match any of its values.`);
    }

    if (isPlainObject(value)) {
        throw new Error(
            `${method}() got an object for [${column}], where one value belongs. For a JSON column, use ${or("where")}("${column}->key", value) or ${or("whereJsonContains")}().`
        );
    }

    return op;
}

/**
 * A method's name for a boolean: `whereIn` as it is for "and", `orWhereIn` for "or".
 */
function orForm(boolean: "and" | "or", name: string): string {
    return boolean === "or" ? `or${name[0]!.toUpperCase()}${name.slice(1)}` : name;
}

/**
 * Whether a value is a plain object (a request body's nested value, say), not one a comparison takes: a Date, binary
 * data, a model, a query or an SQL expression.
 */
function isPlainObject(value: unknown): boolean {
    if (value === null || typeof value !== "object" || value instanceof Date || ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
        return false;
    }

    if (isExpression(value) || isSubquery(value) || value instanceof Builder || typeof (value as { getKey?: unknown }).getKey === "function") {
        return false;
    }

    return true;
}

/** The tables (by connection) whose trigger refuses an OUTPUT clause: their inserts read the key back another way. */
const triggerTables = new Set<string>();

/**
 * A SQL Server insert that reads the new row back: `output inserted.*` (or the columns named), as you'd write it. A table
 * with a trigger refuses OUTPUT without INTO (error 334, before anything is written); there the insert runs with
 * `select scope_identity()` in one batch, which gives the new identity key under `key` (the caller reads the rest of
 * the row by it). The table is remembered, so its later inserts go that way at once.
 */
export async function insertReadingBack(
    kysely: AnyKysely,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- any table's insert
    insert: any,
    table: string,
    columns: string[] | "*",
    key: string
): Promise<Row | undefined> {
    if (!triggerTables.has(table)) {
        try {
            const query = columns === "*" ? insert.outputAll("inserted") : insert.output(columns.map((c) => `inserted.${c}`));

            return (await query.executeTakeFirst()) as Row | undefined;
        } catch (err) {
            if (Number((err as { number?: unknown }).number) !== 334) {
                throw err;
            }

            triggerTables.add(table);
        }
    }

    const compiled = insert.compile() as { sql: string; parameters: readonly unknown[] };
    const result = await kysely.executeQuery(
        CompiledQuery.raw(`${compiled.sql}; select scope_identity() as [${key.replace(/]/g, "]]")}]`, [...compiled.parameters])
    );

    return result.rows[0] as Row | undefined;
}

/**
 * Whether a node holds a subquery that reads a table: `select … from "employees"`, aliased or joined.
 */
function subqueryReads(node: unknown, table: string): boolean {
    if (!node || typeof node !== "object") {
        return false;
    }

    const item = node as { kind?: string; from?: { froms: unknown[] }; joins?: { table: unknown }[] };

    if (item.kind === "SelectQueryNode") {
        const tables = [...(item.from?.froms ?? []), ...(item.joins ?? []).map((join) => join.table)];

        if (tables.some((from) => tableNameOf(from) === table)) {
            return true;
        }
    }

    return Object.values(node).some((child) => (Array.isArray(child) ? child.some((c) => subqueryReads(c, table)) : subqueryReads(child, table)));
}

/**
 * The table a from item names (`"posts"` or `"posts" as "p"`), if it's a table.
 */
function tableNameOf(from: unknown): string | null {
    const item = from as { kind?: string; node?: unknown; table?: { identifier?: { name?: string } } };

    if (item?.kind === "AliasNode") {
        return tableNameOf(item.node);
    }

    return item?.kind === "TableNode" ? (item.table?.identifier?.name ?? null) : null;
}

/**
 * Whether a select has its own order, limit or offset (a union member that has one becomes a derived table).
 */
function hasOwnPage(query: AnySelect): boolean {
    const node = query.toOperationNode() as { orderBy?: unknown; limit?: unknown; offset?: unknown; top?: unknown; fetch?: unknown };

    return Boolean(node.orderBy || node.limit || node.offset || node.top || node.fetch);
}

/**
 * `column not between low and high`, as SQL writes it (rather than `not column between …`).
 */
function notBetween(column: unknown, low: unknown, high: unknown): Bool {
    return sql<SqlBool>`${column} not between ${low} and ${high}`;
}

/**
 * Whether a value is a Kysely expression (has an operation node).
 */
function isExpression(value: unknown): value is Expression<unknown> {
    return Boolean(value && typeof value === "object" && typeof (value as { toOperationNode?: unknown }).toOperationNode === "function");
}

/**
 * Whether an expression is raw SQL (the sql tag), which folio can't see inside.
 */
function isRaw(expression: Expression<unknown>): boolean {
    return expression.toOperationNode().kind === "RawNode";
}

/**
 * A raw condition as you wrote it, in brackets when it holds an OR, so the OR can't reach the conditions around it. When
 * the SQL ends with a `--` line comment, a line break follows it, so the comment can't swallow what comes next.
 */
function rawCondition(raw: Expression<unknown>): Bool {
    const node = raw.toOperationNode();
    const comment = hasLineComment(node);

    if (holdsOr(node)) {
        return comment ? sql<SqlBool>`(${raw}\n)` : sql<SqlBool>`(${raw})`;
    }

    if (comment) {
        return sql<SqlBool>`${raw}\n`;
    }

    return raw as Bool;
}

/**
 * Whether raw SQL holds the word `or`, in its own text or in raw SQL put inside it: outside quotes and comments, and
 * not in the bound values.
 */
function holdsOr(node: OperationNode): boolean {
    if (node.kind !== "RawNode") {
        return false;
    }

    const raw = node as RawNode;

    return raw.sqlFragments.some(textHoldsOr) || raw.parameters.some(holdsOr);
}

/**
 * Whether SQL text holds the word `or` outside quotes and comments.
 */
function textHoldsOr(text: string): boolean {
    let plain = "";
    let quote: string | null = null;

    for (let i = 0; i < text.length; i++) {
        const char = text[i]!;

        if (quote) {
            if (char === quote) {
                quote = null;
            }

            continue;
        }

        if (char === "'" || char === '"' || char === "`") {
            quote = char;
            plain += " ";
        } else if (char === "-" && text[i + 1] === "-") {
            const end = text.indexOf("\n", i);
            i = end === -1 ? text.length : end;
            plain += " ";
        } else if (char === "/" && text[i + 1] === "*") {
            const end = text.indexOf("*/", i + 2);
            i = end === -1 ? text.length : end + 1;
            plain += " ";
        } else {
            plain += char;
        }
    }

    return /\bor\b/i.test(plain);
}

/**
 * Whether raw SQL holds a `--` line comment, in its own text or in raw SQL put inside it.
 */
function hasLineComment(node: OperationNode): boolean {
    if (node.kind !== "RawNode") {
        return false;
    }

    const raw = node as RawNode;

    return raw.sqlFragments.some((text) => text.includes("--")) || raw.parameters.some(hasLineComment);
}

/**
 * Whether a value is one of the comparison operators.
 */
function isOperator(value: unknown): boolean {
    return typeof value === "string" && OPERATORS.has(value.toLowerCase());
}

/**
 * `options->a->b` → `["options", ["a", "b"]]`.
 */
function splitJson(column: string): [string, string[]] {
    const [base, ...path] = column.split("->");
    return [base!, path];
}

/**
 * A new row's values with its `column->key` values made into the column's document: `{ "settings->theme": "dark",
 * "settings->notify->email": true }` gives settings `{ theme: "dark", notify: { email: true } }`, at the place of the
 * first key. A new row has no document to keep, so its keys are the whole of it. Refused, naming `method`: a key beside
 * the column itself, a key with an array index (a new row has no list to put an item in), and two keys of which one
 * holds the other (`a` and `a->b`), whose meaning would hang on their order.
 */
function documentsOf(row: Row, method: string): Row {
    if (!Object.keys(row).some((key) => key.includes("->"))) {
        return row;
    }

    const out: Row = {};
    // the objects made here to hold a key, as against a value given for one
    const made = new WeakSet<object>();
    // the key that set each value, to name both of two keys that clash
    const setBy = new Map<object, Map<string, string>>();

    for (const [key, value] of Object.entries(row)) {
        if (!key.includes("->")) {
            out[key] = value;
            continue;
        }

        const [column, ...path] = key.split("->") as [string, ...string[]];

        if (Object.hasOwn(row, column)) {
            throw new Error(`${method}() sets [${column}] and the key [${key}] inside it at once; set one or the other.`);
        }

        if (path.some((segment) => /\[\d+\]/.test(segment))) {
            throw new Error(
                `${method}() can't build [${column}] from the key [${key}]: a new row has no list to put an item in. Give the list itself: ` +
                    `{ "${key.replace(/\[\d+\].*$/, "")}": [...] }.`
            );
        }

        if (!Object.hasOwn(out, column)) {
            const document: Row = {};

            made.add(document);
            out[column] = document;
        }

        let node = out[column] as Row;
        const clash = (other: string) => {
            const [outer, inner] = other.length < key.length ? [other, key] : [key, other];

            return new Error(`${method}() sets [${outer}] and [${inner}], one inside the other; give the outer key with the inner value in it.`);
        };

        for (const [i, segment] of path.entries()) {
            const last = i === path.length - 1;
            const keys = setBy.get(node) ?? new Map<string, string>();

            setBy.set(node, keys);

            if (Object.hasOwn(node, segment)) {
                const held = node[segment];

                // a value given for this key, or (for the last segment) an object made to hold another key inside it
                if (last || !(held !== null && typeof held === "object" && made.has(held))) {
                    throw clash(keys.get(segment) ?? `${column}->${path.slice(0, i + 1).join("->")}`);
                }

                node = held as Row;
                continue;
            }

            if (last) {
                node[segment] = value;
                keys.set(segment, key);
                continue;
            }

            const inner: Row = {};

            made.add(inner);
            node[segment] = inner;
            keys.set(segment, key);
            node = inner;
        }
    }

    return out;
}

/**
 * The columns folio knows a model's table has: its key, its timestamps, its soft-delete column, and the attributes it
 * declares (fillable, casts).
 */
export function knownColumns(Model: ModelStatic): string[] {
    const columns: unknown[] = [Model.primaryKey, ...(Model.fillable ?? []), ...Object.keys(Model.casts ?? {})];

    if (Model.timestamps) {
        columns.push(Model.CREATED_AT, Model.UPDATED_AT);
    }

    if (Model.softDeletes) {
        columns.push(Model.DELETED_AT);
    }

    return columns.filter((column): column is string => typeof column === "string");
}

/**
 * A column reference that may be `table.column` or an alias.
 */
function sqlRef(column: string): Expression<unknown> {
    return sql.ref(column);
}

/**
 * SQL text with `?` placeholders and their bindings, as raw SQL. Quoted text, line comments and block comments are
 * left alone, and on MySQL a backslash escapes the next character inside quotes, as MySQL reads it. `??` writes a
 * literal `?` (for Postgres's jsonb operators). A binding that is a list becomes one placeholder per value
 * (`id in (?)` with `[1, 2]` is `id in (?, ?)`), and one that is a query becomes its select as a subquery
 * (`id in (?)` with a query is `id in (select …)`).
 */
export function rawSql(expression: string | RawBuilder<unknown>, bindings: readonly unknown[] = [], dialect?: string): RawBuilder<unknown> {
    if (typeof expression !== "string") {
        return expression;
    }

    const parts = splitPlaceholders(expression, dialect === "mysql");

    if (parts.length - 1 !== bindings.length) {
        throw new Error(`The SQL has ${parts.length - 1} placeholders but ${bindings.length} bindings were given.`);
    }

    const pieces: RawBuilder<unknown>[] = [];

    parts.forEach((part, i) => {
        if (i === parts.length - 1) {
            pieces.push(sql.raw(part));
            return;
        }

        const binding = bindings[i];
        const next = parts[i + 1]!;

        if (isSubquery(binding) || binding instanceof Builder) {
            // a subquery brings its own brackets: the ones written around the ? go
            const bracketed = /\(\s*$/.test(part) && /^\s*\)/.test(next);

            pieces.push(sql.raw(bracketed ? part.replace(/\(\s*$/, "") : part));
            pieces.push(sql`${(binding as Builder<ModelClass>).toBase()}`);

            if (bracketed) {
                parts[i + 1] = next.replace(/^\s*\)/, "");
            }

            return;
        }

        pieces.push(sql.raw(part));

        if (Array.isArray(binding)) {
            if (!binding.length) {
                throw new Error("A raw SQL binding is an empty list: an SQL list needs at least one value (whereIn() takes an empty one).");
            }

            const bracketed = /\(\s*$/.test(part) && /^\s*\)/.test(next);
            const values = sql.join(binding.map((value) => sql`${value}`));

            pieces.push(bracketed ? values : sql`(${values})`);

            return;
        }

        pieces.push(sql`${binding}`);
    });

    return sql.join(pieces, sql``);
}

/**
 * Raw SQL text cut at its `?` placeholders, outside quotes and comments; `??` stays as a literal `?`.
 */
function splitPlaceholders(text: string, backslashEscapes: boolean): string[] {
    const parts: string[] = [];
    let current = "";
    let i = 0;

    while (i < text.length) {
        const char = text[i]!;

        // quoted text: '…', "…", `…`, a doubled quote inside it, and on MySQL a backslash-escaped one
        if (char === "'" || char === '"' || char === "`") {
            let j = i + 1;

            while (j < text.length) {
                if (backslashEscapes && text[j] === "\\") {
                    j += 2;
                    continue;
                }

                if (text[j] === char) {
                    if (text[j + 1] === char) {
                        j += 2;
                        continue;
                    }

                    break;
                }

                j++;
            }

            current += text.slice(i, j + 1);
            i = j + 1;
            continue;
        }

        // a line comment, to its end of line
        if (char === "-" && text[i + 1] === "-") {
            const end = text.indexOf("\n", i);
            const stop = end === -1 ? text.length : end;

            current += text.slice(i, stop);
            i = stop;
            continue;
        }

        // a block comment
        if (char === "/" && text[i + 1] === "*") {
            const end = text.indexOf("*/", i + 2);
            const stop = end === -1 ? text.length : end + 2;

            current += text.slice(i, stop);
            i = stop;
            continue;
        }

        if (char === "?") {
            if (text[i + 1] === "?") {
                current += "?";
                i += 2;
                continue;
            }

            parts.push(current);
            current = "";
            i++;
            continue;
        }

        current += char;
        i++;
    }

    parts.push(current);

    return parts;
}

/**
 * SQL with its bindings written in, for reading only.
 */
function inlineBindings(text: string, parameters: readonly unknown[], dialect: string): string {
    const quote = (v: unknown): string => {
        if (v === null || v === undefined) {
            return "null";
        }

        if (typeof v === "number" || typeof v === "bigint") {
            return String(v);
        }

        if (typeof v === "boolean") {
            return v ? "true" : "false";
        }

        if (v instanceof Date) {
            return `'${v.toISOString()}'`;
        }

        return `'${String(typeof v === "object" ? JSON.stringify(v) : v).replace(/'/g, "''")}'`;
    };

    // the dialect's own placeholder: $1 (Postgres), @1 (SQL Server) or ? (MySQL, SQLite); quoted text stays as it is
    const placeholder = dialect === "postgres" ? /^\$(\d+)/ : dialect === "mssql" ? /^@(\d+)/ : /^\?/;
    let out = "";
    let next = 0;
    let i = 0;

    while (i < text.length) {
        const char = text[i]!;

        if (char === "'" || char === '"' || char === "`" || char === "[") {
            const close = char === "[" ? "]" : char;
            let j = i + 1;

            while (j < text.length && !(text[j] === close && text[j + 1] !== close)) {
                j += text[j] === close ? 2 : 1;
            }

            out += text.slice(i, j + 1);
            i = j + 1;
            continue;
        }

        const match = placeholder.exec(text.slice(i));

        if (match) {
            out += quote(match[1] ? parameters[Number(match[1]) - 1] : parameters[next++]);
            i += match[0].length;
            continue;
        }

        out += char;
        i++;
    }

    return out;
}

/**
 * Whether a driver value means true (exists() comes back as 1, true or "1").
 */
function toBool(value: unknown): boolean {
    return value === true || value === 1 || value === "1" || value === 1n || value === "t";
}

/**
 * An aggregate's value: exact decimal text stays text, integers become numbers.
 */
function numeric(value: unknown): number | string {
    if (typeof value === "number") return value;
    if (typeof value === "bigint") return Number(value);
    const text = String(value);
    // whole numbers, and a float in scientific notation (SQL Server's exact text of a float sum), as numbers
    return /^-?\d+$/.test(text) || /e[+-]?\d+$/i.test(text) ? Number(text) : text;
}

/**
 * Whether an error is a unique-constraint violation (Postgres 23505, MySQL 1062, SQLite UNIQUE).
 */
export function isUniqueViolation(err: unknown): boolean {
    const e = err as { code?: unknown; errno?: unknown; message?: unknown } | null;
    if (!e) return false;
    return (
        e.code === "23505" ||
        e.errno === 1062 ||
        e.code === "ER_DUP_ENTRY" ||
        // SQL Server: 2627 unique constraint, 2601 unique index
        (e as { number?: unknown }).number === 2627 ||
        (e as { number?: unknown }).number === 2601 ||
        /UNIQUE constraint failed|duplicate key/i.test(String(e.message ?? ""))
    );
}

/**
 * A SQL Server table hint for a lock: skipLocked reads past locked rows, noWait fails at once.
 */
function sqlServerHint(base: string, options: { skipLocked?: boolean; noWait?: boolean }): string {
    return base + (options.skipLocked ? ", readpast" : "") + (options.noWait ? ", nowait" : "");
}

/**
 * A lock with its SKIP LOCKED / NOWAIT option.
 */
function withLockOptions(qb: AnySelect, options: { skipLocked?: boolean; noWait?: boolean }): AnySelect {
    if (options.skipLocked) return qb.skipLocked();
    if (options.noWait) return qb.noWait();
    return qb;
}
