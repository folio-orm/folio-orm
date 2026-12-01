/*
 * Dates finer than a millisecond. A JavaScript Date keeps milliseconds, and Postgres, MySQL and SQLite keep
 * microseconds (SQL Server a tenth of one): a value read back and compared with its own row would miss it, and a cursor
 * page that ends on it would start again before it.
 */

/**
 * A Date read from the database with more precision than a millisecond. The database's own text of the value comes with
 * it, so writing it back or comparing with it matches the row it came from. The text counts only while the Date still
 * holds the instant it was read with: after a setHours() it's an ordinary Date.
 */
export class PreciseDate extends Date {
    readonly #text: string;
    readonly #time: number;

    /**
     * The instant (in milliseconds) and the database's text of it (`2026-01-01 10:00:00.000123`).
     */
    constructor(time: number, text: string) {
        super(time);
        this.#time = time;
        this.#text = text;
    }

    /**
     * The database's own text of the value, or null once the Date was changed.
     */
    databaseText(): string | null {
        return this.getTime() === this.#time ? this.#text : null;
    }
}

/**
 * Whether time text has more than three fractional digits (`10:00:00.000123`), which a Date can't hold.
 */
export function finerThanMilliseconds(text: string): boolean {
    return /:\d{2}\.\d{4,}/.test(text);
}

/**
 * The database's own text of a Date read with more precision than a millisecond, or null for any other value.
 */
export function databaseText(value: unknown): string | null {
    return value instanceof PreciseDate ? value.databaseText() : null;
}
