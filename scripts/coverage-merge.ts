import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";

/*
 * Adds the four databases' coverage together. Each database's run (npm run test:coverage with DB=...) writes
 * coverage/<database>/coverage-final.json; this script reads the ones that exist and writes coverage/merged/:
 *
 *   coverage-final.json   the union: each statement, branch and function's hit counts added across the databases
 *   summary.txt           per src file: statements, branches and functions run on at least one database, each
 *                         database's own statement share, and the lines no database runs
 *   <database>.txt        the same summary for one database alone
 *   branches.txt          per src file: the branch paths no database takes, and each database's untaken paths
 *
 *   node scripts/coverage-merge.ts                    coverage/ in the current folder
 *   node scripts/coverage-merge.ts --dir some/folder  another folder holding the <database> folders
 *
 * Counts are matched by their place in the source (line and column), not by their ids, so two runs that numbered
 * the same statements differently still add up.
 */

const DATABASES = ["postgres", "mysql", "mssql", "sqlite"] as const;

/** A place in a source file, as the coverage files write it (an if without an else gives its missing else no place). */
type Position = { line?: number; column?: number | null };

/** A stretch of a source file. */
type Range = { start: Position; end: Position };

/** One function in a coverage file. */
type FunctionEntry = { name: string; decl: Range; loc: Range; line: number };

/** One branch point (an if, a ternary, a ||, a default value) and its paths. */
type BranchEntry = { type: string; loc: Range; locations: Range[]; line: number };

/** One source file's coverage, as a coverage-final.json holds it. */
type FileCoverage = {
    path: string;
    statementMap: Record<string, Range>;
    fnMap: Record<string, FunctionEntry>;
    branchMap: Record<string, BranchEntry>;
    s: Record<string, number>;
    f: Record<string, number>;
    b: Record<string, number[]>;
};

/** A whole coverage-final.json: file path to its coverage. */
type CoverageMap = Record<string, FileCoverage>;

/** The covered and total counts of one kind (statements, branch paths or functions). */
type Tally = { covered: number; total: number };

/** One file's summary. */
type FileSummary = { statements: Tally; branches: Tally; functions: Tally; neverRun: number[] };

/** The options read from the command line. */
type Options = { dir: string };

/**
 * Read the command line: --dir names the folder that holds the <database> folders (coverage/ by default).
 */
function readOptions(argv: string[]): Options {
    const options: Options = { dir: "coverage" };

    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === "--dir" && argv[i + 1] !== undefined) {
            options.dir = argv[i + 1] as string;
            i++;
        }
    }

    return options;
}

/**
 * The key a range is matched on across files: its start and end line and column.
 */
function rangeKey(range: Range): string {
    return `${range.start.line}:${range.start.column ?? 0}-${range.end.line}:${range.end.column ?? 0}`;
}

/**
 * The key a branch is matched on: its own range and every path's range.
 */
function branchKey(branch: BranchEntry): string {
    return [rangeKey(branch.loc), ...branch.locations.map(rangeKey)].join("|");
}

/**
 * Read each database's coverage-final.json that exists, keyed by database.
 */
function readCoverage(dir: string): Map<string, CoverageMap> {
    const runs = new Map<string, CoverageMap>();

    for (const database of DATABASES) {
        const file = join(dir, database, "coverage-final.json");

        if (!existsSync(file)) {
            console.warn(`no coverage for ${database} (${file} is missing)`);
            continue;
        }

        runs.set(database, JSON.parse(readFileSync(file, "utf8")) as CoverageMap);
    }

    return runs;
}

/**
 * An empty coverage record for a file, to add counts into.
 */
function emptyFile(path: string): FileCoverage {
    return { path, statementMap: {}, fnMap: {}, branchMap: {}, s: {}, f: {}, b: {} };
}

/**
 * Add one file's counts into the union's record of that file. The lookups map each place key to its id in the union.
 */
function addFile(
    target: FileCoverage,
    source: FileCoverage,
    lookups: { s: Map<string, string>; f: Map<string, string>; b: Map<string, string> }
): void {
    for (const [id, range] of Object.entries(source.statementMap)) {
        const key = rangeKey(range);
        let targetId = lookups.s.get(key);

        if (targetId === undefined) {
            targetId = String(lookups.s.size);
            lookups.s.set(key, targetId);
            target.statementMap[targetId] = range;
            target.s[targetId] = 0;
        }

        target.s[targetId] = (target.s[targetId] ?? 0) + (source.s[id] ?? 0);
    }

    for (const [id, fn] of Object.entries(source.fnMap)) {
        const key = rangeKey(fn.loc);
        let targetId = lookups.f.get(key);

        if (targetId === undefined) {
            targetId = String(lookups.f.size);
            lookups.f.set(key, targetId);
            target.fnMap[targetId] = fn;
            target.f[targetId] = 0;
        }

        target.f[targetId] = (target.f[targetId] ?? 0) + (source.f[id] ?? 0);
    }

    for (const [id, branch] of Object.entries(source.branchMap)) {
        const key = branchKey(branch);
        let targetId = lookups.b.get(key);

        if (targetId === undefined) {
            targetId = String(lookups.b.size);
            lookups.b.set(key, targetId);
            target.branchMap[targetId] = branch;
            target.b[targetId] = branch.locations.map(() => 0);
        }

        const counts = source.b[id] ?? [];
        const sums = target.b[targetId] as number[];

        for (let i = 0; i < sums.length; i++) {
            sums[i] = (sums[i] ?? 0) + (counts[i] ?? 0);
        }
    }
}

/**
 * The union of several coverage maps: every statement, function and branch path's counts added together.
 */
function mergeCoverage(maps: CoverageMap[]): CoverageMap {
    const merged: CoverageMap = {};
    const lookups = new Map<string, { s: Map<string, string>; f: Map<string, string>; b: Map<string, string> }>();

    for (const map of maps) {
        for (const [path, file] of Object.entries(map)) {
            if (merged[path] === undefined) {
                merged[path] = emptyFile(path);
                lookups.set(path, { s: new Map(), f: new Map(), b: new Map() });
            }

            addFile(merged[path], file, lookups.get(path) as { s: Map<string, string>; f: Map<string, string>; b: Map<string, string> });
        }
    }

    return merged;
}

/**
 * One file's summary: how many statements, branch paths and functions ran, and the lines whose statements never ran.
 * A line counts as run when any statement that starts on it ran.
 */
function summarise(file: FileCoverage): FileSummary {
    const counts = Object.values(file.s);
    const functionCounts = Object.values(file.f);
    const branchCounts = Object.values(file.b).flat();
    const lines = new Map<number, number>();

    for (const [id, range] of Object.entries(file.statementMap)) {
        const line = range.start.line ?? 0;
        const count = file.s[id] ?? 0;

        lines.set(line, Math.max(lines.get(line) ?? 0, count));
    }

    const neverRun = [...lines.entries()]
        .filter(([, count]) => count === 0)
        .map(([line]) => line)
        .sort((a, b) => a - b);

    return {
        statements: { covered: counts.filter((count) => count > 0).length, total: counts.length },
        branches: { covered: branchCounts.filter((count) => count > 0).length, total: branchCounts.length },
        functions: { covered: functionCounts.filter((count) => count > 0).length, total: functionCounts.length },
        neverRun
    };
}

/**
 * A list of line numbers written as ranges: 3-5, 9, 12-14.
 */
function lineRanges(lines: number[]): string {
    const parts: string[] = [];
    let start: number | null = null;
    let previous: number | null = null;

    for (const line of lines) {
        if (start !== null && previous !== null && line === previous + 1) {
            previous = line;
            continue;
        }

        if (start !== null && previous !== null) {
            parts.push(start === previous ? String(start) : `${start}-${previous}`);
        }

        start = line;
        previous = line;
    }

    if (start !== null && previous !== null) {
        parts.push(start === previous ? String(start) : `${start}-${previous}`);
    }

    return parts.join(", ");
}

/**
 * A tally as a percentage with its counts, padded for the table: " 87.5% (140/160)".
 */
function percent(tally: Tally): string {
    const share = tally.total === 0 ? 100 : (tally.covered / tally.total) * 100;

    return `${share.toFixed(1).padStart(5)}% (${tally.covered}/${tally.total})`.padEnd(22);
}

/**
 * Add one tally into another.
 */
function addTally(total: Tally, tally: Tally): void {
    total.covered += tally.covered;
    total.total += tally.total;
}

/**
 * The summary table for a coverage map: one row per file, a total row, then each file's lines that never ran.
 * The extra columns, when given, show each database's own statement share per file.
 */
function summaryText(title: string, map: CoverageMap, perDatabase: Map<string, CoverageMap> | null): string {
    const root = process.cwd();
    const paths = Object.keys(map).sort();
    const width = Math.max(...paths.map((path) => relative(root, path).length), 5);
    const totals = { statements: { covered: 0, total: 0 }, branches: { covered: 0, total: 0 }, functions: { covered: 0, total: 0 } };
    const databaseTotals = new Map<string, Tally>();
    const databases = perDatabase === null ? [] : [...perDatabase.keys()];
    const header = [
        "file".padEnd(width),
        "statements".padEnd(22),
        "branches".padEnd(22),
        "functions".padEnd(22),
        ...databases.map((d) => d.padEnd(9))
    ];
    const rows: string[] = [header.join("  ")];
    const gaps: string[] = [];

    for (const path of paths) {
        const file = map[path] as FileCoverage;
        const summary = summarise(file);
        const cells = [relative(root, path).padEnd(width), percent(summary.statements), percent(summary.branches), percent(summary.functions)];

        addTally(totals.statements, summary.statements);
        addTally(totals.branches, summary.branches);
        addTally(totals.functions, summary.functions);

        for (const database of databases) {
            const own = perDatabase?.get(database)?.[path];
            const tally = own === undefined ? { covered: 0, total: summary.statements.total } : summarise(own).statements;
            const total = databaseTotals.get(database) ?? { covered: 0, total: 0 };

            addTally(total, tally);
            databaseTotals.set(database, total);
            cells.push(`${(tally.total === 0 ? 100 : (tally.covered / tally.total) * 100).toFixed(1).padStart(5)}%`.padEnd(9));
        }

        rows.push(cells.join("  "));

        if (summary.neverRun.length > 0) {
            gaps.push(`${relative(root, path)}: ${lineRanges(summary.neverRun)}`);
        }
    }

    const totalCells = ["total".padEnd(width), percent(totals.statements), percent(totals.branches), percent(totals.functions)];

    for (const database of databases) {
        const tally = databaseTotals.get(database) as Tally;

        totalCells.push(`${(tally.total === 0 ? 100 : (tally.covered / tally.total) * 100).toFixed(1).padStart(5)}%`.padEnd(9));
    }

    rows.push(totalCells.join("  "));

    return [title, "", ...rows, "", "Lines no statement of which ran:", "", ...gaps, ""].join("\n");
}

/**
 * Each file's branch paths that never ran in the union, and, per database, the paths that database never took
 * though another database did (the code that runs on some databases only).
 */
function branchText(merged: CoverageMap, runs: Map<string, CoverageMap>): string {
    const root = process.cwd();
    const lines: string[] = ["Branch paths no database takes (line:column of the path):", ""];
    const onlySome: string[] = ["", "Branch paths some databases take and others never do:", ""];

    for (const path of Object.keys(merged).sort()) {
        const file = merged[path] as FileCoverage;
        const untaken: string[] = [];
        const partial: string[] = [];
        const ownKeys = new Map<string, Map<string, number[]>>();

        for (const [database, map] of runs) {
            const own = map[path];
            const keyed = new Map<string, number[]>();

            if (own !== undefined) {
                for (const [id, branch] of Object.entries(own.branchMap)) {
                    keyed.set(branchKey(branch), own.b[id] ?? []);
                }
            }

            ownKeys.set(database, keyed);
        }

        for (const [id, branch] of Object.entries(file.branchMap)) {
            const counts = file.b[id] ?? [];
            const key = branchKey(branch);

            for (let i = 0; i < branch.locations.length; i++) {
                const location = branch.locations[i] as Range;
                const kind = location.start.line === undefined ? `${branch.type}, no else` : branch.type;
                const place = location.start.line === undefined ? `${branch.line}` : `${location.start.line}:${location.start.column ?? 0}`;

                if ((counts[i] ?? 0) === 0) {
                    untaken.push(`${place} (${kind})`);
                    continue;
                }

                const missing = [...ownKeys.entries()].filter(([, keyed]) => ((keyed.get(key) ?? [])[i] ?? 0) === 0).map(([database]) => database);

                if (missing.length > 0) {
                    partial.push(`${place} (${kind}) not on ${missing.join(", ")}`);
                }
            }
        }

        if (untaken.length > 0) {
            lines.push(`${relative(root, path)}: ${untaken.join(", ")}`);
        }

        if (partial.length > 0) {
            onlySome.push(`${relative(root, path)}:`, ...partial.map((entry) => `    ${entry}`));
        }
    }

    return [...lines, ...onlySome, ""].join("\n");
}

/**
 * Read the runs, write the union and its summaries, and print the union's summary.
 */
function main(): void {
    const options = readOptions(process.argv.slice(2));
    const runs = readCoverage(options.dir);

    if (runs.size === 0) {
        console.error(`no coverage-final.json under ${options.dir}/<database>/; run npm run test:coverage first`);
        process.exitCode = 1;
        return;
    }

    const merged = mergeCoverage([...runs.values()]);
    const out = join(options.dir, "merged");
    const summary = summaryText(`Coverage on at least one of: ${[...runs.keys()].join(", ")}`, merged, runs);

    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "coverage-final.json"), JSON.stringify(merged));
    writeFileSync(join(out, "summary.txt"), summary);
    writeFileSync(join(out, "branches.txt"), branchText(merged, runs));

    for (const [database, map] of runs) {
        writeFileSync(join(out, `${database}.txt`), summaryText(`Coverage on ${database}`, map, null));
    }

    console.log(summary);
    console.log(`written to ${out}/`);
}

main();
