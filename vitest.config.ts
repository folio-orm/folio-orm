import { fileURLToPath } from "node:url";
import { defaultServerConditions } from "vite";
import { defineConfig } from "vitest/config";

// The suite runs against one database per run (DB=postgres | mysql | sqlite, default postgres); files share it, so they
// run one at a time. The "folio-orm-source" condition points the package's own imports at src/, never at a build
// in dist/.
//
// Coverage (--coverage) measures src/; v8 skips the templates in src/stubs, which aren't code. Each run writes to its own
// folder, coverage/<database> by default or the folder given with --coverage.reportsDirectory, and
// scripts/coverage-merge.ts adds the four databases' counts together.
export default defineConfig({
    resolve: {
        alias: { "folio-orm": fileURLToPath(new URL("./src/index.ts", import.meta.url)) }
    },
    ssr: {
        resolve: { conditions: ["folio-orm-source", ...defaultServerConditions] }
    },
    test: {
        environment: "node",
        include: ["tests/**/*.test.ts"],
        fileParallelism: false,
        testTimeout: 30_000,
        hookTimeout: 30_000,
        coverage: {
            provider: "v8",
            include: ["src/**"],
            reporter: ["text-summary", "json"],
            // a run with a failing test still reports what it ran
            reportOnFailure: true,
            reportsDirectory: `coverage/${process.env.DB ?? "postgres"}`
        }
    }
});
