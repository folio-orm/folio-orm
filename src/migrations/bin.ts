#!/usr/bin/env node
import { access } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { closeConnections } from "#src/database/connection";
import { runCommand, type FolioConfig } from "#src/migrations/cli";

/*
 * The `folio` command: reads folio.config.ts (or .mts / .js / .mjs) from the current folder, which connects to the
 * database, then runs the command. TypeScript files load on Node 22.18 and later as they are; on older versions, run
 * the command through tsx.
 */

const NAMES = ["folio.config.ts", "folio.config.mts", "folio.config.js", "folio.config.mjs"];

/**
 * The config file's default export, or an empty config when there's no file (make:migration needs none).
 */
async function loadConfig(): Promise<FolioConfig> {
    for (const name of NAMES) {
        const path = resolve(name);
        const found = await access(path).then(
            () => true,
            () => false
        );
        if (found) return ((await import(pathToFileURL(path).href)) as { default?: FolioConfig }).default ?? {};
    }
    return {};
}

const args = process.argv.slice(2);
let code = 1;
try {
    code = await runCommand(args, args[0] === "make:migration" ? await loadConfig().catch(() => ({})) : await loadConfig());
} catch (err) {
    console.error(err instanceof Error ? err.message : err);
} finally {
    await closeConnections().catch(() => undefined);
}
process.exit(code);
