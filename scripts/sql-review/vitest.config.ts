import { defineConfig, mergeConfig } from "vitest/config";
import base from "../../vitest.config.ts";

/*
 * The suite's settings with the SQL review's runner (which notes the part of each test running) and its recorder
 * loaded first in every test file, and each test's line noted.
 */
export default mergeConfig(
    base,
    defineConfig({
        test: {
            runner: "scripts/sql-review/runner.ts",
            setupFiles: ["scripts/sql-review/recorder.ts"],
            includeTaskLocation: true
        }
    })
);
