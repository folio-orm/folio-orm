import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
    {
        ignores: [
            "reference",
            "dist",
            "node_modules",
            "coverage",
            "docs/api",
            "docs/.vitepress/dist",
            "docs/.vitepress/cache",
            "docs/node_modules",
            "tests/.migrations",
            "bench"
        ]
    },
    js.configs.recommended,
    ...tseslint.configs.recommended,
    {
        rules: {
            "@typescript-eslint/no-unused-vars": ["warn", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }]
        }
    }
);
