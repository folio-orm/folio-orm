/*
 * The naming conventions relations default to: snake_case, plurals, joining tables.
 */

/**
 * `UserProfile` → `user_profile`, `latestPost` → `latest_post`.
 */
export function snakeCase(name: string): string {
    return name
        .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
        .replace(/([A-Z])([A-Z][a-z])/g, "$1_$2")
        .toLowerCase();
}

/**
 * An English plural for a table-like name: `taggable` → `taggables`, `category` → `categories`.
 */
export function plural(word: string): string {
    if (/[^aeiou]y$/i.test(word)) return `${word.slice(0, -1)}ies`;
    if (/(s|x|z|ch|sh)$/i.test(word)) return `${word}es`;
    return `${word}s`;
}

/**
 * The default pivot table for two models: their snake names in alphabetical order (`role_user`).
 */
export function joiningTable(a: string, b: string): string {
    return [snakeCase(a), snakeCase(b)].sort().join("_");
}
