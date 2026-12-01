import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/*
 * Encryption for the `encrypted` casts: AES-256-GCM, payload `base64(JSON { iv, value, tag })`.
 * The key is the application's secret: 32 bytes, given as a Buffer or base64 (`base64:` prefix allowed).
 */

let key: Buffer | null = null;
let previousKeys: Buffer[] = [];

/**
 * A 32-byte key from a Buffer or base64 text, or a loud error.
 */
function parseKey(input: Buffer | string): Buffer {
    const buffer = typeof input === "string" ? Buffer.from(input.replace(/^base64:/, ""), "base64") : input;
    if (buffer.length !== 32) throw new Error("The encryption key must be 32 bytes (AES-256).");
    return buffer;
}

export const Encrypter = {
    /**
     * Set the key; `previous` keys still decrypt old values.
     */
    setKey(next: Buffer | string, previous: (Buffer | string)[] = []): void {
        key = parseKey(next);
        previousKeys = previous.map(parseKey);
    },

    /**
     * A new random key, as base64 with a `base64:` prefix (the form setKey() reads from an environment variable).
     */
    generateKey(): string {
        return `base64:${randomBytes(32).toString("base64")}`;
    },

    /**
     * Encrypt text.
     */
    encrypt(value: string): string {
        if (!key) throw new Error("No encryption key: call Encrypter.setKey(...) before using encrypted casts.");
        const iv = randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", key, iv);
        const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
        const payload = { iv: iv.toString("base64"), value: encrypted.toString("base64"), tag: cipher.getAuthTag().toString("base64") };
        return Buffer.from(JSON.stringify(payload)).toString("base64");
    },

    /**
     * Decrypt text encrypted with the current key or a previous one.
     */
    decrypt(payload: string): string {
        if (!key) throw new Error("No encryption key: call Encrypter.setKey(...) before using encrypted casts.");
        const { iv, value, tag } = JSON.parse(Buffer.from(payload, "base64").toString("utf8")) as { iv: string; value: string; tag: string };
        for (const candidate of [key, ...previousKeys]) {
            try {
                const decipher = createDecipheriv("aes-256-gcm", candidate, Buffer.from(iv, "base64"));
                decipher.setAuthTag(Buffer.from(tag, "base64"));
                return Buffer.concat([decipher.update(Buffer.from(value, "base64")), decipher.final()]).toString("utf8");
            } catch {
                /* try the next key */
            }
        }
        throw new Error("The payload is invalid or was encrypted with another key.");
    }
};
