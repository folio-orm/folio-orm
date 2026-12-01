import { EnumArrayCast, EnumValues, enumValues, type CastDefinition, type CastsAttributes, type EnumLike } from "#src/orm/casts/casts";

/*
 * The columns a model made by Model.define() describes: each column's TypeScript type, how the model converts it, and
 * how the model treats it (fillable, hidden, hashed, a starting value). How a column is stored (its length, indexes,
 * foreign keys) belongs to the migrations, which are written by hand.
 */

/** What a column holds, which decides its cast. */
type ColumnKind =
    "id" | "uuid" | "string" | "integer" | "float" | "decimal" | "boolean" | "date" | "datetime" | "json" | "enum" | "enumArray" | "cast";

/** A column's settings at run time. */
export type ColumnSettings = {
    readonly kind: ColumnKind;
    /** How the model converts the value (none: the value is used as the driver returns it). */
    readonly cast: CastDefinition | undefined;
    readonly fillable: boolean;
    readonly hidden: boolean;
    readonly primary: boolean;
    /** Whether new models start with `defaultValue`. */
    readonly hasDefault: boolean;
    readonly defaultValue: unknown;
    readonly mutator: ((value: never, model: never) => unknown) | undefined;
    /** Marks the soft-delete column of `column.softDeletes()`. */
    readonly softDeletes: boolean;
    /** The enum values, for `.array()`. */
    readonly values: readonly (string | number)[] | undefined;
};

/**
 * One column of a defined model. Its type parameter is the value a read gives (R); it exists only for TypeScript.
 */
export class Column<R = unknown> {
    /** The value a read gives (type-only, never set). */
    declare readonly read: R;

    readonly settings: ColumnSettings;

    /**
     * A column with these settings (the `column` helpers make them).
     */
    constructor(settings: ColumnSettings) {
        this.settings = settings;
    }

    /**
     * The column can hold null; an insert may leave it out.
     */
    nullable(): Column<R | null> {
        return this.#with({});
    }

    /**
     * fill(), create() and update() may set the column (from a request body, say). Columns are guarded until marked.
     */
    fillable(): Column<R> {
        return this.#with({ fillable: true });
    }

    /**
     * Left out of toJSON() and plain rows.
     */
    hidden(): Column<R> {
        return this.#with({ hidden: true });
    }

    /**
     * The value new models start with; an insert may leave the column out. Each model gets a copy of its own of a
     * list, an object, a Date or binary data. An object of a class of your own is given to every model as it is, so use
     * one that never changes.
     */
    default(value: unknown): Column<R> {
        return this.#with({ hasDefault: true, defaultValue: value });
    }

    /**
     * Normalise values as they are set: `.mutate((v) => v.trim().toLowerCase())`.
     */
    mutate(mutator: (value: R) => R): Column<R> {
        return this.#with({ mutator: mutator as ColumnSettings["mutator"] });
    }

    /**
     * Stored as a password hash: a value is hashed when saved (an already hashed value is kept). A string column only.
     */
    hashed(): Column<R> {
        if (this.settings.kind !== "string") throw new Error(`Only a string column can be hashed (this one is ${this.settings.kind}).`);
        return this.#with({ cast: "hashed" });
    }

    /**
     * Stored encrypted with the application key, read back decrypted. A string or JSON column only.
     */
    encrypted(): Column<R> {
        if (this.settings.kind === "string") return this.#with({ cast: "encrypted" });
        if (this.settings.kind === "json") return this.#with({ cast: "encrypted:json" });
        throw new Error(`Only a string or JSON column can be encrypted (this one is ${this.settings.kind}).`);
    }

    /**
     * The primary key, when it isn't the column named `id`; an insert may leave it out.
     */
    primary(): Column<R> {
        return this.#with({ primary: true });
    }

    /**
     * A copy of this column with some settings changed (each helper returns a new column).
     */
    #with<T>(changes: Partial<ColumnSettings>): T {
        return new Column({ ...this.settings, ...changes }) as T;
    }
}

/** An enum column: one of the values, or with `.array()` (called first) a list of them. */
export class EnumColumn<V> extends Column<V> {
    /**
     * A list of the enum's values, stored as JSON.
     */
    array(): Column<V[]> {
        const values = this.settings.values ?? [];
        return new Column({
            ...this.settings,
            kind: "enumArray",
            cast: EnumArrayCast.of(Object.fromEntries(values.map((value) => [String(value), value])))
        }) as never;
    }
}

/** Any column. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- any column's types
export type AnyColumn = Column<any>;

/** What Model.define() takes: the columns by name. */
export type ColumnMap = Record<string, AnyColumn>;

/**
 * A new column's settings.
 */
function newSettings(kind: ColumnKind, cast?: CastDefinition, values?: readonly (string | number)[]): ColumnSettings {
    return {
        kind,
        cast,
        fillable: false,
        hidden: false,
        primary: false,
        hasDefault: false,
        defaultValue: undefined,
        mutator: undefined,
        softDeletes: false,
        values
    };
}

/**
 * The columns of a defined model:
 *
 * ```ts
 * class Account extends Model.define("accounts", {
 *     id: column.uuid(),
 *     customer_id: column.uuid().fillable(),
 *     type: column.enum(["savings", "current"]).fillable(),
 *     balance: column.decimal(2).default("0.00"),
 *     pin: column.string().nullable().hidden().hashed(),
 *     ...column.timestamps()
 * }) {}
 * ```
 */
export const column = {
    /**
     * An auto-increment integer primary key, filled by the database.
     */
    id(): Column<number> {
        return new Column({ ...newSettings("id"), primary: true });
    },

    /**
     * A UUID, as text. As the primary key, the model fills it with a new UUIDv7 on insert when it isn't set.
     */
    uuid(): Column<string> {
        return new Column(newSettings("uuid"));
    },

    /**
     * Text (varchar, text, char: the length is the migration's).
     */
    string(): Column<string> {
        return new Column(newSettings("string"));
    },

    /**
     * An integer, as the driver returns it (a number for integer columns; Postgres returns bigint as text).
     */
    integer(): Column<number> {
        return new Column(newSettings("integer"));
    },

    /**
     * A floating-point number, as the driver returns it.
     */
    float(): Column<number> {
        return new Column(newSettings("float"));
    },

    /**
     * An exact decimal, as text with `places` decimal places (`"1500.00"`): no floating-point rounding.
     */
    decimal(places: number): Column<string> {
        return new Column(newSettings("decimal", `decimal:${places}`));
    },

    /**
     * true or false (MySQL's and SQLite's 1 and 0 included).
     */
    boolean(): Column<boolean> {
        return new Column(newSettings("boolean", "boolean"));
    },

    /**
     * A calendar date, as a Date at midnight UTC.
     */
    date(): Column<Date> {
        return new Column(newSettings("date", "date"));
    },

    /**
     * A date and time, as a Date.
     */
    datetime(): Column<Date> {
        return new Column(newSettings("datetime", "datetime"));
    },

    /**
     * A JSON document, typed as T: `column.json<{ theme?: string }>()`.
     */
    json<T = unknown>(): Column<T> {
        return new Column(newSettings("json", "json"));
    },

    /**
     * One of a list of values, `column.enum(["savings", "current"])`, or of an enum's (a TypeScript enum or an
     * `as const` object). Checked when set and saved; reads use the value as it is.
     */
    enum: (<const V extends string | number>(values: readonly V[] | Readonly<Record<string, V>>): EnumColumn<V> => {
        const list = Array.isArray(values) ? (values as readonly V[]) : ([...enumValues(values as EnumLike)] as V[]);
        return new EnumColumn<V>(newSettings("enum", new EnumValues(list), list));
    }) as {
        <const V extends string | number>(values: readonly V[]): EnumColumn<V>;
        <E extends EnumLike>(enumObject: E): EnumColumn<E[keyof E]>;
    },

    /**
     * A column converted by a cast of its own (a class or object with get() and set()), typed by what get() returns.
     */
    cast: ((definition: CastDefinition) => new Column(newSettings("cast", definition))) as {
        <G, S = G>(cast: CastsAttributes<G, S> | (new () => CastsAttributes<G, S>)): Column<G>;
        <T = unknown>(definition: CastDefinition): Column<T>;
    },

    /**
     * created_at and updated_at, set by the model when it is created and saved.
     */
    timestamps(): { created_at: Column<Date>; updated_at: Column<Date> } {
        return { created_at: new Column(newSettings("datetime", "datetime")), updated_at: new Column(newSettings("datetime", "datetime")) };
    },

    /**
     * deleted_at, which turns on soft deletes: delete() sets it, and queries leave deleted rows out.
     */
    softDeletes(): { deleted_at: Column<Date | null> } {
        return { deleted_at: new Column({ ...newSettings("datetime", "datetime"), softDeletes: true }) as Column<Date | null> };
    }
};

// ------------------------------------------------------------ the row type of a defined model

/** The attributes a defined model's instances have: each column's read type. */
export type RowOf<D> = { [K in keyof D]: D[K] extends { readonly read: infer R } ? R : never };

/** The static settings Model.define() works out from the columns. */
export type DefinedSettings = {
    fillable: string[];
    hidden: string[];
    casts: Record<string, CastDefinition>;
    mutators: Record<string, (value: never, model: never) => unknown>;
    attributes: Record<string, unknown>;
    primaryKey: string;
    keyType: "int" | "string";
    incrementing: boolean;
    uniqueIds: string[];
    timestamps: boolean;
    CREATED_AT: string | null;
    UPDATED_AT: string | null;
    softDeletes?: true;
    DELETED_AT?: string;
};

/**
 * The static settings of a defined model, from its columns: fillable, hidden, casts, mutators, defaults, the primary
 * key, timestamps and soft deletes. Mistakes (two primary keys) throw here, when the class is defined.
 */
export function definedSettings(table: string, columns: ColumnMap): DefinedSettings {
    const fillable: string[] = [];
    const hidden: string[] = [];
    const casts: Record<string, CastDefinition> = {};
    const mutators: DefinedSettings["mutators"] = {};
    const attributes: Record<string, unknown> = {};
    const primary: string[] = [];
    let softDeletes: string | undefined;

    for (const [name, definition] of Object.entries(columns)) {
        if (!(definition instanceof Column)) {
            throw new Error(`Column [${name}] of [${table}] isn't a column: write it with the column helpers.`);
        }

        const settings = definition.settings;

        if (settings.fillable) {
            fillable.push(name);
        }

        if (settings.hidden) {
            hidden.push(name);
        }

        if (settings.cast !== undefined) {
            casts[name] = settings.cast;
        }

        if (settings.mutator) {
            mutators[name] = settings.mutator;
        }

        if (settings.hasDefault) {
            attributes[name] = settings.defaultValue;
        }

        if (settings.primary) {
            primary.push(name);
        }

        if (settings.softDeletes) {
            softDeletes = name;
        }
    }

    // the column marked primary (column.id() is) is the key, or else the column named id
    if (primary.length > 1) {
        throw new Error(`[${table}] has more than one primary key: ${primary.join(", ")}.`);
    }

    const primaryKey = primary[0] ?? "id";
    const key = columns[primaryKey]?.settings.kind;
    const integerKey = key === undefined || key === "id" || key === "integer";

    return {
        fillable,
        hidden,
        casts,
        mutators,
        attributes,
        primaryKey,
        keyType: integerKey ? "int" : "string",
        incrementing: key === undefined || key === "id",
        uniqueIds: key === "uuid" ? [primaryKey] : [],
        timestamps: "created_at" in columns || "updated_at" in columns,
        CREATED_AT: "created_at" in columns ? "created_at" : null,
        UPDATED_AT: "updated_at" in columns ? "updated_at" : null,
        ...(softDeletes ? { softDeletes: true as const, DELETED_AT: softDeletes } : {})
    };
}
