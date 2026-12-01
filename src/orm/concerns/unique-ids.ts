import { randomBytes } from "node:crypto";

/*
 * Unique ids for `static uniqueIds`: time-ordered, so new rows append to the index.
 */

let lastMs = 0;
let sequence = 0;

/**
 * A UUIDv7 (RFC 9562): 48 bits of Unix milliseconds, then random bits; ids made in the same millisecond still sort in
 * the order they were made.
 */
export function uuidv7(): string {
    let ms = Date.now();
    if (ms <= lastMs) {
        sequence = (sequence + 1) & 0xfff;
        if (sequence === 0) lastMs++;
        ms = lastMs;
    } else {
        lastMs = ms;
        sequence = randomBytes(2).readUInt16BE() & 0x7ff;
    }
    const bytes = randomBytes(16);
    bytes.writeUIntBE(ms, 0, 6);
    bytes[6] = 0x70 | ((sequence >> 8) & 0x0f);
    bytes[7] = sequence & 0xff;
    bytes[8] = (bytes[8]! & 0x3f) | 0x80;
    const hex = bytes.toString("hex");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/**
 * A ULID: 10 characters of time, 16 of randomness, Crockford base 32, in lower case.
 */
export function ulid(): string {
    let time = Date.now();
    let out = "";
    for (let i = 0; i < 10; i++) {
        out = CROCKFORD[time % 32]! + out;
        time = Math.floor(time / 32);
    }
    const random = randomBytes(16);
    for (let i = 0; i < 16; i++) out += CROCKFORD[random[i]! % 32];
    return out.toLowerCase();
}
