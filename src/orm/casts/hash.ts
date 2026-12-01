import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

/*
 * Password hashing for the `hashed` cast. The default hasher is scrypt from node:crypto; an
 * application with bcrypt or argon2 hashes sets its own with Hash.use().
 */

export type Hasher = {
    /** A new hash of value. */
    make(value: string): string;
    /** Whether value matches hash. */
    check(value: string, hash: string): boolean;
    /** Whether value is already a hash this hasher (or a known algorithm) made. */
    isHashed(value: string): boolean;
};

const N = 16384;
const r = 8;
const p = 1;
const KEY_LENGTH = 64;

/** scrypt hashes as `$scrypt$n=16384,r=8,p=1$<salt>$<hash>` (base64). */
const scrypt: Hasher = {
    make(value) {
        const salt = randomBytes(16);
        const hash = scryptSync(value, salt, KEY_LENGTH, { N, r, p });
        return `$scrypt$n=${N},r=${r},p=${p}$${salt.toString("base64")}$${hash.toString("base64")}`;
    },
    check(value, hashed) {
        const match = /^\$scrypt\$n=(\d+),r=(\d+),p=(\d+)\$([^$]+)\$([^$]+)$/.exec(hashed);
        if (!match) return false;
        const [, n, rr, pp, salt, hash] = match;
        const expected = Buffer.from(hash!, "base64");
        const actual = scryptSync(value, Buffer.from(salt!, "base64"), expected.length, { N: Number(n), r: Number(rr), p: Number(pp) });
        return actual.length === expected.length && timingSafeEqual(actual, expected);
    },
    isHashed(value) {
        return /^\$(scrypt|2[aby]|argon2(id|i|d))\$/.test(value);
    }
};

let current: Hasher = scrypt;

export const Hash = {
    /**
     * Use another hasher (bcrypt, argon2) for the `hashed` cast and Hash.make / check.
     */
    use(hasher: Hasher): void {
        current = hasher;
    },

    /**
     * Hash a value.
     */
    make(value: string): string {
        return current.make(value);
    },

    /**
     * Whether a plain value matches a hash.
     */
    check(value: string, hash: string): boolean {
        return current.check(value, hash);
    },

    /**
     * Whether a value is already a hash.
     */
    isHashed(value: string): boolean {
        return current.isHashed(value);
    }
};
