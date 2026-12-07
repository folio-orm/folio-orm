import { InvalidCastException } from "#src/errors";
import { Encrypter } from "#src/orm/casts/encrypter";
import { Hash } from "#src/orm/casts/hash";

/*
 * Attribute casting: a column's value is cast when a row is hydrated (`get`) and cast
 * back when the model is written (`set`).
 */

/** A custom cast: how one attribute leaves and enters the database. */
export interface CastsAttributes<TGet = unknown, TSet = TGet> {
    /** The attribute's value in the model, from its database value. */
    get(model: object, key: string, value: unknown, attributes: Record<string, unknown>): TGet;
    /** The database value of the attribute; with `multiple`, an object of several columns' values. */
    set(model: object, key: string, value: TSet, attributes: Record<string, unknown>): unknown;
    /** `set` returns several columns' values (a value object stored across columns). */
    readonly multiple?: boolean;
    /** How the value appears in toJSON() (default: as it is). */
    serialize?(model: object, key: string, value: TGet, attributes: Record<string, unknown>): unknown;
}

/** A class that names its own cast: `{ price: Money }` → `Money.castUsing([])`. */
export interface Castable {
    castUsing(args: string[]): CastsAttributes;
}

/** An enum, TypeScript's or a plain `as const` object of values. */
export type EnumLike = Record<string, string | number>;

export type BuiltInCast =
    | "boolean"
    | "bool"
    | "integer"
    | "int"
    | "float"
    | "double"
    | "real"
    | "string"
    | "date"
    | "datetime"
    | "immutable_date"
    | "immutable_datetime"
    | "timestamp"
    | "json"
    | "array"
    | "object"
    | "collection"
    | "encrypted"
    | "encrypted:json"
    | "encrypted:array"
    | "encrypted:object"
    | "encrypted:collection"
    | "hashed"
    | `decimal:${number}`
    | `date:${string}`
    | `datetime:${string}`
    | `immutable_date:${string}`
    | `immutable_datetime:${string}`;

/** What a model's `casts` maps a column to. */
export type CastDefinition = BuiltInCast | CastsAttributes | Castable | (new () => CastsAttributes) | EnumLike | EnumArrayCast | EnumValues;

/** A resolved cast: a built-in kind with its argument, or a custom one. */
export type Cast =
    | { kind: "builtin"; type: string; arg: string | undefined }
    | { kind: "custom"; cast: CastsAttributes }
    | { kind: "enum"; values: Set<string | number>; name: string; onRead?: boolean }
    | { kind: "enumArray"; values: Set<string | number>; name: string };

export class EnumArrayCast {
    /**
     * An array of an enum's values stored as JSON.
     */
    constructor(enumObject: EnumLike) {
        this.enumObject = enumObject;
    }

    readonly enumObject: EnumLike;

    /**
     * The cast for an array of this enum's values.
     */
    static of(enumObject: EnumLike): EnumArrayCast {
        return new EnumArrayCast(enumObject);
    }
}

export class EnumValues {
    /**
     * A column limited to these values, checked when the value is set or saved and not when a row is read (the
     * database keeps the values it stores in range): what `column.enum()` casts with.
     */
    constructor(values: readonly (string | number)[]) {
        this.values = values;
    }

    readonly values: readonly (string | number)[];
}

/** The built-in casts written as a name alone, with nothing after a colon. */
const BUILT_IN = new Set([
    "boolean",
    "bool",
    "integer",
    "int",
    "float",
    "double",
    "real",
    "string",
    "date",
    "datetime",
    "immutable_date",
    "immutable_datetime",
    "timestamp",
    "json",
    "array",
    "object",
    "collection",
    "encrypted",
    "encrypted:json",
    "encrypted:array",
    "encrypted:object",
    "encrypted:collection",
    "hashed"
]);

/** The date casts that may take a format after a colon (`"datetime:Y-m-d H:i"`). */
const FORMATTED = new Set(["date", "datetime", "immutable_date", "immutable_datetime"]);

/**
 * The cast a model's `casts` entry stands for, or a loud error naming the model and column.
 */
export function resolveCast(definition: CastDefinition, model: string, column: string): Cast {
    if (typeof definition === "string") {
        return resolveNamedCast(definition, model, column);
    }
    if (definition instanceof EnumArrayCast) return { kind: "enumArray", values: enumValues(definition.enumObject), name: column };
    if (definition instanceof EnumValues) return { kind: "enum", values: new Set(definition.values), name: column, onRead: false };
    if (typeof definition === "function") {
        const ctor = definition as unknown as { castUsing?: (args: string[]) => CastsAttributes; new (): CastsAttributes };
        if (typeof ctor.castUsing === "function") return { kind: "custom", cast: ctor.castUsing([]) };
        return { kind: "custom", cast: new ctor() };
    }
    if (isCustomCast(definition)) return { kind: "custom", cast: definition };
    if (typeof (definition as Castable).castUsing === "function") return { kind: "custom", cast: (definition as Castable).castUsing([]) };
    return { kind: "enum", values: enumValues(definition as EnumLike), name: column };
}

/**
 * A built-in cast written as text: a name alone, a decimal with its scale (`"decimal:2"`), or a date cast with a
 * format. A decimal without its scale, an empty format, or an argument on a cast that takes none is refused.
 */
function resolveNamedCast(definition: string, model: string, column: string): Cast {
    if (BUILT_IN.has(definition)) {
        return { kind: "builtin", type: definition, arg: undefined };
    }

    // a decimal's scale is part of the cast: without it every value would lose its decimal places
    if (definition === "decimal") {
        throw new Error(`The decimal cast on [${column}] in model [${model}] needs its scale: write "decimal:2" for 2 decimal places.`);
    }

    const [type, arg] = splitCast(definition);

    if (type === "decimal" && arg !== undefined && /^\d+$/.test(arg)) {
        return { kind: "builtin", type, arg };
    }

    if (FORMATTED.has(type) && arg) {
        return { kind: "builtin", type, arg };
    }

    throw new InvalidCastException(model, column, definition);
}

/**
 * `"decimal:2"` → `["decimal", "2"]`; a date format after the colon is kept whole (`"datetime:Y-m-d H:i"`).
 */
function splitCast(definition: string): [string, string | undefined] {
    const at = definition.indexOf(":");
    if (at === -1) return [definition, undefined];
    return [definition.slice(0, at), definition.slice(at + 1)];
}

/**
 * Whether a value is a custom cast object (has get and set).
 */
function isCustomCast(value: unknown): value is CastsAttributes {
    return (
        typeof value === "object" &&
        value !== null &&
        typeof (value as CastsAttributes).get === "function" &&
        typeof (value as CastsAttributes).set === "function"
    );
}

/**
 * An enum's values. A numeric TypeScript enum also maps its values back to its names; those names aren't values.
 */
export function enumValues(enumObject: EnumLike): Set<string | number> {
    const values = Object.values(enumObject);
    const numeric = values.filter((v) => typeof v === "number");
    return new Set(numeric.length ? numeric : values);
}

/**
 * An attribute's value in the model from its database value.
 */
export function castFromDatabase(cast: Cast, value: unknown, model: object, key: string, attributes: Record<string, unknown>): unknown {
    if (cast.kind === "custom") return cast.cast.get(model, key, value, attributes);
    if (value === null || value === undefined) return value ?? null;
    if (cast.kind === "enum") return cast.onRead === false ? value : checkEnum(cast, value, key);
    if (cast.kind === "enumArray") {
        const list = typeof value === "string" ? JSON.parse(value) : value;
        return (list as unknown[]).map((v) => checkEnum(cast, v, key));
    }
    switch (cast.type) {
        case "boolean":
        case "bool":
            return toBoolean(value);
        case "integer":
        case "int":
            return toInteger(value);
        case "float":
        case "double":
        case "real":
            return toFloat(value);
        case "string":
            return String(value);
        case "decimal":
            return toDecimal(value, Number(cast.arg));
        case "date":
        case "immutable_date":
            return isZeroDate(value) ? null : toDate(value, true);
        case "datetime":
        case "immutable_datetime":
            return isZeroDate(value) ? null : toDate(value, false);
        case "timestamp":
            return isZeroDate(value) ? null : Math.floor(toDate(value, false).getTime() / 1000);
        case "json":
        case "array":
        case "object":
        case "collection":
            return typeof value === "string" ? JSON.parse(value) : value;
        case "encrypted":
            return Encrypter.decrypt(String(value));
        case "encrypted:json":
        case "encrypted:array":
        case "encrypted:object":
        case "encrypted:collection":
            return JSON.parse(Encrypter.decrypt(String(value)));
        case "hashed":
            return value;
    }
    return value;
}

/**
 * An attribute's database value from its value in the model. Several columns come back as an object only from a
 * custom cast marked `multiple`.
 */
export function castToDatabase(cast: Cast, value: unknown, model: object, key: string, attributes: Record<string, unknown>): unknown {
    if (cast.kind === "custom") return cast.cast.set(model, key, value as never, attributes);
    if (value === null || value === undefined) return value ?? null;
    if (cast.kind === "enum") return checkEnum(cast, value, key);
    if (cast.kind === "enumArray") return JSON.stringify((value as unknown[]).map((v) => checkEnum(cast, v, key)));
    switch (cast.type) {
        case "boolean":
        case "bool":
            return toBoolean(value);
        case "integer":
        case "int":
            return toInteger(numberToWrite(value, "integer"));
        case "float":
        case "double":
        case "real":
            return toFloat(numberToWrite(value, "float"));
        case "string":
            return String(value);
        case "decimal":
            return toDecimal(value, Number(cast.arg));
        case "date":
        case "immutable_date":
            return formatDateOnly(toDate(value, true));
        case "datetime":
        case "immutable_datetime":
            return toDate(value, false);
        case "timestamp":
            return typeof value === "number" ? new Date(value * 1000) : toDate(value, false);
        case "json":
        case "array":
        case "object":
        case "collection":
            return JSON.stringify(value);
        case "encrypted":
            return Encrypter.encrypt(String(value));
        case "encrypted:json":
        case "encrypted:array":
        case "encrypted:object":
        case "encrypted:collection":
            return Encrypter.encrypt(JSON.stringify(value));
        case "hashed":
            return Hash.isHashed(String(value)) ? value : Hash.make(String(value));
    }
    return value;
}

/**
 * Whether a cast's value in the model is a date (for serialisation and comparison).
 */
export function isDateCast(cast: Cast | undefined): boolean {
    return cast?.kind === "builtin" && ["date", "datetime", "immutable_date", "immutable_datetime"].includes(cast.type);
}

/**
 * Whether two values of an attribute are the same, the way the cast sees them.
 */
export function equivalent(cast: Cast | undefined, a: unknown, b: unknown): boolean {
    if (a === b) return true;
    if (a === null || a === undefined || b === null || b === undefined) return (a ?? null) === (b ?? null);
    if (cast?.kind === "builtin") {
        if (cast.type === "decimal") return toDecimal(a, Number(cast.arg)) === toDecimal(b, Number(cast.arg));
        if (["integer", "int", "float", "double", "real"].includes(cast.type)) return Number(a) === Number(b);
        if (cast.type === "boolean" || cast.type === "bool") return toBoolean(a) === toBoolean(b);
        if (cast.type === "hashed") return false;
    }
    if (a instanceof Date || b instanceof Date) {
        const ta = a instanceof Date ? a.getTime() : new Date(a as string).getTime();
        const tb = b instanceof Date ? b.getTime() : new Date(b as string).getTime();
        return ta === tb;
    }
    if (typeof a === "object" || typeof b === "object") return stableJson(a) === stableJson(b);
    if (typeof a === "number" || typeof b === "number" || typeof a === "bigint" || typeof b === "bigint") return String(a) === String(b);
    return false;
}

/**
 * JSON with object keys sorted, so `{a, b}` and `{b, a}` compare equal.
 */
function stableJson(value: unknown): string {
    return JSON.stringify(value, (_key, v: unknown) => {
        if (v && typeof v === "object" && !Array.isArray(v) && !(v instanceof Date)) {
            return Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)));
        }
        return v;
    });
}

/**
 * An enum value, or a loud error for one the enum doesn't have.
 */
export function checkEnum(cast: { values: Set<string | number>; name: string }, value: unknown, key: string): string | number {
    if (cast.values.has(value as string | number)) return value as string | number;
    const asNumber = Number(value);
    if (typeof value === "string" && cast.values.has(asNumber)) return asNumber;
    throw new Error(`"${String(value)}" is not a valid value of the enum cast on [${key}].`);
}

/**
 * PHP's boolean cast: false, 0, "0", "" and "false"-like database values are false; anything else is true.
 */
export function toBoolean(value: unknown): boolean {
    if (typeof value === "boolean") return value;
    if (typeof value === "number" || typeof value === "bigint") return Number(value) !== 0;
    if (typeof value === "string") return !["", "0", "f", "false"].includes(value.toLowerCase());

    // MySQL's bit(1) comes as a Buffer of its bytes: true when any bit is set
    if (value instanceof Uint8Array) {
        return value.some((byte) => byte !== 0);
    }

    return Boolean(value);
}

/**
 * A float, including the spellings "Infinity", "-Infinity" and "NaN".
 */
function toFloat(value: unknown): number {
    if (value === "Infinity") return Infinity;
    if (value === "-Infinity") return -Infinity;
    if (value === "NaN") return NaN;
    return Number(value);
}

/**
 * A value set or written through an integer or float cast: text with no number in it ("", " ", "-", "abc") is refused,
 * where Number() would make a blank 0 and the rest NaN. A value read from the database is taken as the column holds it.
 */
export function numberToWrite(value: unknown, kind: "integer" | "float"): unknown {
    if (typeof value !== "string") return value;
    const number = Number(value);
    const blank = value.trim() === "";

    if (kind === "integer" && (blank || !Number.isFinite(number))) {
        throw new Error(`"${value.trim()}" is not an integer.`);
    }

    if (kind === "float" && (blank || (Number.isNaN(number) && value !== "NaN"))) {
        throw new Error(`"${value.trim()}" is not a number.`);
    }

    return value;
}

/**
 * A decimal as a string with exactly `scale` decimals, rounded half away from zero — computed on the digits, never
 * through a float.
 */
export function toDecimal(value: unknown, scale: number): string {
    const text = typeof value === "number" ? numberToPlain(value) : String(value).trim();
    const match = /^([+-])?(\d*)(?:\.(\d*))?$/.exec(text);

    // a number has a digit before or after its point, so "", "-" and "." are refused, never read as zero
    if (!match || !(match[2] || match[3])) {
        throw new Error(`"${text}" is not a decimal number.`);
    }

    const negative = match[1] === "-";
    const whole = match[2] || "0";
    const fraction = match[3] ?? "";
    const digits = BigInt(whole + fraction.padEnd(scale + 1, "0").slice(0, scale + 1));
    const rounded = (digits + 5n) / 10n;
    const str = rounded.toString().padStart(scale + 1, "0");
    const intPart = scale ? str.slice(0, -scale) : str;
    const fracPart = scale ? str.slice(-scale) : "";
    const isZero = rounded === 0n;
    return `${negative && !isZero ? "-" : ""}${intPart}${scale ? `.${fracPart}` : ""}`;
}

/**
 * Refuse a decimal SQLite can't keep: SQLite stores a decimal as a float, so a value past about 15 significant digits
 * would read back as another number (12345678901234567.89 as 12345678901234568.00). The value is kept when the float
 * reads back as the same decimal.
 */
export function checkSqliteDecimal(stored: unknown, scale: number, column: string): void {
    if (stored === null || stored === undefined || (typeof stored !== "string" && typeof stored !== "number")) {
        return;
    }

    const exact = toDecimal(stored, scale);
    const kept = toDecimal(Number(exact), scale);

    if (kept !== exact) {
        throw new Error(
            `SQLite keeps a decimal as a float, so ${exact} would be stored as ${kept} in [${column}]. Keep decimals past 15 digits on Postgres or MySQL.`
        );
    }
}

/**
 * A number in plain decimal notation, never exponent form (1e-7 → "0.0000001", 1e21 → "1000000000000000000000"): the
 * digits JavaScript prints for it, with the decimal point moved, so no digit is added or lost.
 */
export function numberToPlain(value: number): string {
    if (!Number.isFinite(value)) {
        throw new Error(`${value} is not a decimal number.`);
    }

    const text = String(value);
    const match = /^(-?)(\d+)(?:\.(\d+))?e([+-]\d+)$/.exec(text);

    if (!match) {
        return text;
    }

    const [, sign, whole, fraction = "", exponent] = match;
    const digits = `${whole}${fraction}`;
    const point = whole!.length + Number(exponent);

    if (point <= 0) {
        return `${sign}0.${"0".repeat(-point)}${digits}`;
    }

    if (point >= digits.length) {
        return `${sign}${digits}${"0".repeat(point - digits.length)}`;
    }

    return `${sign}${digits.slice(0, point)}.${digits.slice(point)}`;
}

/**
 * A Date from a database value: a Date, a date / datetime string, or a Unix timestamp. With `dateOnly`, midnight UTC of
 * the calendar date (a driver's local-midnight Date keeps its local calendar date).
 */
export function toDate(value: unknown, dateOnly: boolean): Date {
    let date: Date;

    if (value instanceof Date && Number.isNaN(value.getTime())) {
        throw new Error("An invalid Date can't be written or compared: check the value the Date was made from.");
    }

    if (value instanceof Date) {
        // a date column's value is that day's UTC midnight, so a Date's day is its UTC day
        if (dateOnly) {
            return utcMidnight(value);
        }

        date = value;
    } else if (typeof value === "number" || typeof value === "bigint") {
        date = new Date(Number(value) * 1000);
    } else {
        const text = String(value);
        if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return new Date(`${text}T00:00:00.000Z`);
        if (/^\d+$/.test(text)) {
            date = new Date(Number(text) * 1000);
        } else {
            // "2024-01-31 10:00:00" (MySQL / SQLite text without a zone) is read as UTC, the way it was written.
            const iso = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(text) ? `${text.replace(" ", "T")}Z` : text;
            date = new Date(iso);
        }
    }
    if (Number.isNaN(date.getTime())) throw new Error(`"${String(value)}" is not a date.`);
    if (dateOnly) {
        return utcMidnight(date);
    }

    return date;
}

/**
 * A whole number, exactly: a number while it holds the value exactly, the digits as text past 2^53 (as Postgres gives
 * int8, and MySQL and SQLite past 2^53), so a big key or amount keeps every digit.
 */
export function toInteger(value: unknown): number | string {
    if (typeof value === "bigint") {
        return Number.isSafeInteger(Number(value)) ? Number(value) : value.toString();
    }

    if (typeof value === "string" && /^\s*-?\d+\s*$/.test(value)) {
        const digits = value.trim();

        return Number.isSafeInteger(Number(digits)) ? Number(digits) : BigInt(digits).toString();
    }

    return Math.trunc(Number(value));
}

/**
 * Whether a value is MySQL's zero date (`0000-00-00`, with or without a time): no day at all, so it reads as null.
 */
export function isZeroDate(value: unknown): boolean {
    return typeof value === "string" && /^0000-00-00( 00:00:00(\.0+)?)?$/.test(value);
}

/**
 * The UTC midnight of a Date's UTC day. setUTCFullYear keeps years 0 to 99, which Date.UTC would make 1900 to 1999.
 */
function utcMidnight(date: Date): Date {
    const day = new Date(0);
    day.setUTCFullYear(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());

    return day;
}

/**
 * A Date as `YYYY-MM-DD` (UTC).
 */
function formatDateOnly(date: Date): string {
    return date.toISOString().slice(0, 10);
}

/**
 * A date in a PHP date() format (the part after `date:` / `datetime:` in a cast), in UTC: Y y m n d j H G h g i s v u A a,
 * and `\` to escape a letter.
 */
export function formatDate(date: Date, format: string): string {
    const pad = (n: number, size = 2) => String(n).padStart(size, "0");
    const h = date.getUTCHours();
    let out = "";
    for (let i = 0; i < format.length; i++) {
        const c = format[i]!;
        if (c === "\\") {
            out += format[++i] ?? "";
            continue;
        }
        switch (c) {
            case "Y":
                out += date.getUTCFullYear();
                break;
            case "y":
                out += pad(date.getUTCFullYear() % 100);
                break;
            case "m":
                out += pad(date.getUTCMonth() + 1);
                break;
            case "n":
                out += date.getUTCMonth() + 1;
                break;
            case "d":
                out += pad(date.getUTCDate());
                break;
            case "j":
                out += date.getUTCDate();
                break;
            case "H":
                out += pad(h);
                break;
            case "G":
                out += h;
                break;
            case "h":
                out += pad(h % 12 || 12);
                break;
            case "g":
                out += h % 12 || 12;
                break;
            case "i":
                out += pad(date.getUTCMinutes());
                break;
            case "s":
                out += pad(date.getUTCSeconds());
                break;
            case "v":
                out += pad(date.getUTCMilliseconds(), 3);
                break;
            case "u":
                out += pad(date.getUTCMilliseconds() * 1000, 6);
                break;
            case "A":
                out += h < 12 ? "AM" : "PM";
                break;
            case "a":
                out += h < 12 ? "am" : "pm";
                break;
            default:
                out += c;
        }
    }
    return out;
}
