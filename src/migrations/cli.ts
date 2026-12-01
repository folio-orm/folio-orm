import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Migrator } from "#src/migrations/migrator";
import { plural, snakeCase } from "#src/orm/relations/naming";

/*
 * The commands: `folio migrate`, `folio make:migration create_accounts_table`, `folio make:model Account -m`, … Run them
 * with the `folio` command (it reads folio.config.ts), or call runCommand() from a script of your own. New files start
 * from the stubs in src/stubs.
 */

/**
 * The stubs: src/stubs. From src/migrations (tests) and from dist/migrations (the built package, which ships src too) it
 * is the same path, so the stubs live only in src.
 */
const PACKAGE_STUBS = fileURLToPath(new URL("../../src/stubs/", import.meta.url));

/** The stubs the make commands start from. */
type StubName = "model" | "migration" | "migration.create" | "migration.update";

/** The settings the commands read: where the migrations and models are, which connection the migrations run on. */
export type FolioConfig = {
    models?: {
        /** The folder make:model writes models to (default "src/models"). */
        directory?: string;
    };
    migrations?: {
        /** The folder of migration files (default "database/migrations"). */
        directory?: string;
        /** The table recording which migrations ran (default "migrations"). */
        table?: string;
        /** The connection (default: the default one). */
        connection?: string;
    };
};

/**
 * folio.config.ts's default export, typed:
 *
 * ```ts
 * import "./src/database.ts"; // where addConnection() is called
 * export default defineConfig({ migrations: { directory: "database/migrations" } });
 * ```
 */
export function defineConfig(config: FolioConfig): FolioConfig {
    return config;
}

const HELP = `Usage: folio <command> [options]

  make:model <Name>          write a new model (FoodCategory: food-category.ts, table food_categories)
      -m, --migration          and a migration that creates its table
      --table=<table>          the table, when it isn't the name's plural
  make:migration <name>      write a new migration (create_x_table and add_y_to_x_table get a matching start)
      --create=<table>         a migration that creates <table>
      --table=<table>          a migration that changes <table>
  migrate                    run the migrations that haven't run
  migrate:rollback           undo the last batch
      --step=<n>               undo the last n migrations instead
  migrate:reset              undo every migration
  migrate:fresh              drop every table, then run every migration (refused when NODE_ENV=production, unless --force)
  migrate:status             list the migrations and whether each has run`;

/**
 * Run one command (`["migrate:rollback", "--step=2"]`) with the config; output goes to `out`. Returns the exit code.
 */
export async function runCommand(args: readonly string[], config: FolioConfig = {}, out: (line: string) => void = console.log): Promise<number> {
    const [command, ...rest] = args;
    const options = parseOptions(rest);
    const settings = config.migrations ?? {};
    const directory = settings.directory ?? "database/migrations";
    const migrator = () => new Migrator({ directory, table: settings.table, connection: settings.connection, log: out });
    switch (command) {
        case "make:model": {
            const name = options.positional[0];
            if (!name) {
                out("make:model needs a name: folio make:model Account");
                return 1;
            }
            const model = await makeModel(config.models?.directory ?? "src/models", name, { table: options.named.table });
            out(`Created ${model.path}`);
            if (options.named.migration !== undefined || options.named.m !== undefined) {
                out(`Created ${await makeMigration(directory, `create_${model.table}_table`, { create: model.table })}`);
            }
            return 0;
        }
        case "make:migration": {
            const name = options.positional[0];
            if (!name) {
                out("make:migration needs a name: folio make:migration create_accounts_table");
                return 1;
            }
            const path = await makeMigration(directory, name, { create: options.named.create, table: options.named.table });
            out(`Created ${path}`);
            return 0;
        }
        case "migrate": {
            const ran = await migrator().run();
            out(ran.length ? `Ran ${ran.length} migration${ran.length === 1 ? "" : "s"}.` : "Nothing to migrate.");
            return 0;
        }
        case "migrate:rollback": {
            const step = options.named.step;

            // a count that isn't a whole number of 1 or more (-1, 0, 1.5, none after the =) is refused, not read as
            // the last batch or as some other count
            if (step !== undefined && !/^[1-9][0-9]*$/.test(step)) {
                out(`--step needs a whole number of migrations, 1 or more: folio migrate:rollback --step=2 (it was given "${step}").`);
                return 1;
            }

            const undone = await migrator().rollback({ steps: step === undefined ? undefined : Number(step) });
            out(undone.length ? `Rolled back ${undone.length} migration${undone.length === 1 ? "" : "s"}.` : "Nothing to roll back.");
            return 0;
        }
        case "migrate:reset": {
            const undone = await migrator().reset();
            out(undone.length ? `Rolled back ${undone.length} migration${undone.length === 1 ? "" : "s"}.` : "Nothing to roll back.");
            return 0;
        }
        case "migrate:fresh": {
            if (process.env.NODE_ENV === "production" && options.named.force === undefined) {
                out("migrate:fresh drops every table. NODE_ENV is production: add --force to run it anyway.");
                return 1;
            }
            const ran = await migrator().fresh();
            out(`Dropped every table and ran ${ran.length} migration${ran.length === 1 ? "" : "s"}.`);
            return 0;
        }
        case "migrate:status": {
            const status = await migrator().status();
            if (!status.length) out("No migrations.");
            for (const row of status) {
                const state = row.missing ? "ran, file missing" : row.ran ? `ran (batch ${row.batch})` : "pending";
                out(`${state.padEnd(20)} ${row.name}`);
            }
            return 0;
        }
        case undefined:
        case "help":
        case "--help":
            out(HELP);
            return 0;
        default:
            out(`Unknown command ${command}.\n\n${HELP}`);
            return 1;
    }
}

/**
 * `--step=2`, `--force`, short flags (`-m`) and positional arguments.
 */
function parseOptions(args: readonly string[]): { positional: string[]; named: Record<string, string | undefined> } {
    const positional: string[] = [];
    const named: Record<string, string | undefined> = {};
    for (const arg of args) {
        const long = /^--([^=]+)(?:=(.*))?$/.exec(arg);
        const short = /^-([a-zA-Z]+)$/.exec(arg);
        if (long) named[long[1]!] = long[2] ?? "";
        else if (short) for (const flag of short[1]!) named[flag] = "";
        else positional.push(arg);
    }
    return { positional, named };
}

/**
 * Write a new model file: `Account` → `<directory>/account.ts` for the table `accounts`, `Billing/Invoice` →
 * `<directory>/billing/invoice.ts`. Returns its path, class and table.
 */
export async function makeModel(
    directory: string,
    name: string,
    options: { table?: string } = {}
): Promise<{ path: string; className: string; table: string }> {
    const segments = name.split(/[\\/]/).filter(Boolean);
    const className = pascalCase(segments.pop() ?? "");
    if (!/^[A-Z][A-Za-z0-9]*$/.test(className)) throw new Error(`"${name}" isn't a class name: write it like Account or FoodCategory.`);
    const kebab = (part: string) => snakeCase(pascalCase(part)).replace(/_/g, "-");
    const table = options.table ?? plural(snakeCase(className));
    const path = join(directory, ...segments.map(kebab), `${kebab(className)}.ts`);
    await mkdir(dirname(path), { recursive: true });
    const text = await renderStub("model", { class: className, table });
    await writeFile(path, text, { flag: "wx" }).catch((err: NodeJS.ErrnoException) => {
        throw err.code === "EEXIST" ? new Error(`${path} already exists.`) : err;
    });
    return { path, className, table };
}

/**
 * `food_category`, `food-category` or `foodCategory` → `FoodCategory`.
 */
function pascalCase(name: string): string {
    const joined = name.replace(/[^A-Za-z0-9]+(.)?/g, (_, next: string | undefined) => (next ? next.toUpperCase() : ""));
    return joined.charAt(0).toUpperCase() + joined.slice(1);
}

/**
 * Write a new migration file, `YYYY_MM_DD_HHMMSS_<name>.ts`, starting as the name suggests. Returns its path.
 */
export async function makeMigration(directory: string, name: string, options: { create?: string; table?: string; now?: Date } = {}): Promise<string> {
    const slug = name
        .trim()
        .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
        .replace(/[^A-Za-z0-9]+/g, "_")
        .toLowerCase();
    const create = options.create ?? /^create_(\w+?)_table$/.exec(slug)?.[1];
    const table = create ? undefined : (options.table ?? /_(?:to|from|in)_(\w+?)_table$/.exec(slug)?.[1]);
    const now = options.now ?? new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    const stamp = `${now.getFullYear()}_${pad(now.getMonth() + 1)}_${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    const path = join(directory, `${stamp}_${slug}.ts`);
    await mkdir(directory, { recursive: true });
    const text = create
        ? await renderStub("migration.create", { table: create })
        : table
          ? await renderStub("migration.update", { table })
          : await renderStub("migration", {});
    await writeFile(path, text, { flag: "wx" });
    return path;
}

/**
 * A stub's text with its placeholders filled (`{{ class }}`, `{{ table }}`).
 */
async function renderStub(name: StubName, values: Record<string, string>): Promise<string> {
    const text = await readFile(join(PACKAGE_STUBS, `${name}.stub`), "utf8");
    return text.replace(/\{\{\s*(\w+)\s*\}\}/g, (match, key: string) => values[key] ?? match);
}
