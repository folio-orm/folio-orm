import type { AnyBuilder } from "#src/orm/builder";
import { fire } from "#src/orm/concerns/events";
import { Model } from "#src/orm/model";
import { pivotRuntime } from "#src/orm/relations/belongs-to-many";
import type { Attributes, TableName } from "#src/types";

/*
 * Pivot models: one row of a pivot table, as each model loaded through a
 * belongsToMany carries it (`role.pivot`). A pivot has no key of its own; it is found by its two foreign keys.
 */

type Row = Record<string, unknown>;
/** How a relation's pivot is keyed and stamped. */
export type PivotOptions = {
    foreignKey: string;
    relatedKey: string;
    timestamps: { created: string | null; updated: string | null } | null;
    morphType: string | null;
    morphClass: string | null;
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- pivot classes made at run time
type PivotClass = any;
const generated = new Map<string, PivotClass>();

/**
 * The base class Pivot.table() makes for one pivot table: the Pivot statics (forTable, fromRawAttributes), and
 * instances with the table's columns and what a pivot knows of its link (pivotParent and its keys).
 */
export type PivotTableBase<T extends TableName> = Omit<typeof Pivot, "prototype" | "table"> & {
    readonly table: T;
    new (attributes?: Row): Model & Attributes<T> & Pick<Pivot, "pivotParent" | "getForeignKeyName" | "getRelatedKeyName">;
};

export class Pivot extends Model {
    static override incrementing = false;
    static override guarded: readonly string[] = [];
    static override timestamps = false;
    /** The base class for one pivot table's model: `class RoleUser extends Pivot.table("role_user") {}`. */
    declare static table: <T extends TableName>(table: T) => PivotTableBase<T>;
    #parent: Model | null = null;
    #options: PivotOptions | null = null;

    /**
     * A pivot inserts its row without reading it back, unless its class gives it a generated key.
     */
    protected override readsBackAfterInsert(): boolean {
        return this.getIncrementing();
    }

    /**
     * A pivot for one link of a relation: read from the database (`exists`) or about to be written.
     */
    static fromRawAttributes(parent: Model | null, attributes: Row, table: string, exists: boolean, options: PivotOptions): Pivot {
        const Class = this.forTable(table, options.timestamps);
        const extra = timestampCasts(options.timestamps);
        const pivot = (exists ? Class.newFromBuilder(attributes, null, extra) : new Class()) as Pivot;
        if (!exists) {
            if (extra) pivot.mergeCasts(extra);
            pivot.forceFill(attributes);
        }
        pivot.#parent = parent;
        pivot.#options = options;
        return pivot;
    }

    /**
     * The pivots of rows a plain query read, as plain rows: each column cast as a loaded pivot model casts it (the
     * class's casts, and withTimestamps()'s columns as dates), so a plain pivot reads the same on every database.
     */
    static plainPivots(rows: readonly Row[], table: string, timestamps: PivotOptions["timestamps"]): Row[] {
        return this.forTable(table, timestamps).plainRows(rows, timestampCasts(timestamps));
    }

    /**
     * This class for a pivot table: itself when it names its table (a custom pivot), otherwise a class per table.
     */
    static forTable(table: string, timestamps: PivotOptions["timestamps"]): PivotClass {
        if (Object.prototype.hasOwnProperty.call(this, "table") || typeof (this as PivotClass).table === "string") return this;
        const key = `${this.name}:${table}:${timestamps?.created ?? ""}:${timestamps?.updated ?? ""}`;
        let Class = generated.get(key);
        if (!Class) {
            Class = class extends (this as PivotClass) {};
            Object.defineProperty(Class, "table", { value: table, writable: true, configurable: true });
            Object.defineProperty(Class, "name", { value: this.name });
            Class.timestamps = Boolean(timestamps);
            Class.CREATED_AT = timestamps?.created ?? null;
            Class.UPDATED_AT = timestamps?.updated ?? null;
            generated.set(key, Class);
        }
        return Class;
    }

    /**
     * The model the pivot was loaded through.
     */
    get pivotParent(): Model | null {
        return this.#parent;
    }

    /**
     * The pivot column pointing at the parent.
     */
    getForeignKeyName(): string {
        return this.#options?.foreignKey ?? "";
    }

    /**
     * The pivot column pointing at the related model.
     */
    getRelatedKeyName(): string {
        return this.#options?.relatedKey ?? "";
    }

    /**
     * A pivot is saved and deleted by its two foreign keys (and its morph type), unless it has its own key.
     */
    protected override setKeysForSaveQuery(query: AnyBuilder): AnyBuilder {
        if (this.getKey() !== null && this.getKey() !== undefined) return super.setKeysForSaveQuery(query);
        const options = this.#options;
        if (!options) throw new Error("A pivot needs its relation's keys to be saved.");
        const original = this.getOriginal() as Row;
        query.where(options.foreignKey as never, (original[options.foreignKey] ?? this.getAttribute(options.foreignKey)) as never);
        query.where(options.relatedKey as never, (original[options.relatedKey] ?? this.getAttribute(options.relatedKey)) as never);
        if (options.morphType && options.morphClass) query.where(options.morphType as never, options.morphClass as never);
        return query;
    }

    /**
     * Delete the pivot row (by its foreign keys): deleting / deleted fire.
     */
    override async delete(): Promise<boolean | null> {
        if (this.getKey() !== null && this.getKey() !== undefined) return super.delete();
        if (!(await fire(this.constructor, "deleting", this, true))) return false;
        await this.touchOwners();
        const count = await this.setKeysForSaveQuery(this.newModelQuery() as AnyBuilder).forceDelete();
        this.exists = false;
        await fire(this.constructor, "deleted", this, false);
        return count > 0;
    }
}

export class MorphPivot extends Pivot {}

/**
 * The casts a relation's withTimestamps() gives its pivot's stamps: dates, on a custom pivot class too, so they read
 * the same however the pivot was loaded. Nothing when the relation keeps no stamps.
 */
function timestampCasts(timestamps: PivotOptions["timestamps"]): Record<string, "datetime"> | undefined {
    const casts: Record<string, "datetime"> = {};

    if (timestamps?.created) {
        casts[timestamps.created] = "datetime";
    }

    if (timestamps?.updated) {
        casts[timestamps.updated] = "datetime";
    }

    return Object.keys(casts).length ? casts : undefined;
}

pivotRuntime.Pivot = Pivot;
pivotRuntime.MorphPivot = MorphPivot;
