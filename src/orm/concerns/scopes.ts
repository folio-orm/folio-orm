/*
 * Global scopes: constraints added to every query of a model class, at the moment the
 * query runs, so withoutGlobalScope() can still remove them.
 */

/** A global scope as a class. */
export interface Scope {
    /** Add the scope's constraints to the builder. */
    apply(builder: never, model: never): void;
}

/** A global scope as a closure: `(query) => query.where("active", true)`. */
export type ScopeClosure = (builder: never) => unknown;

const registry = new WeakMap<object, Map<string, Scope | ScopeClosure>>();

/**
 * The name a scope is registered under: its given name, or its class name.
 */
export function scopeName(scope: string | Scope | (new () => Scope)): string {
    if (typeof scope === "string") return scope;
    if (typeof scope === "function") return scope.name;
    return scope.constructor.name;
}

/**
 * Register a global scope for a model class.
 */
export function addGlobalScope(model: object, scope: string | Scope | (new () => Scope), implementation?: Scope | ScopeClosure): void {
    let scopes = registry.get(model);
    if (!scopes) registry.set(model, (scopes = new Map()));
    if (typeof scope === "string") {
        if (!implementation) throw new Error(`Global scope [${scope}] needs an implementation (a closure or a Scope).`);
        scopes.set(scope, implementation);
        return;
    }
    scopes.set(scopeName(scope), typeof scope === "function" ? new (scope as new () => Scope)() : scope);
}

/**
 * Every global scope of a model class, by name.
 */
export function globalScopesOf(model: object): ReadonlyMap<string, Scope | ScopeClosure> {
    return registry.get(model) ?? new Map();
}

/**
 * Whether a model class has a global scope.
 */
export function hasGlobalScope(model: object, scope: string | Scope | (new () => Scope)): boolean {
    return registry.get(model)?.has(scopeName(scope)) ?? false;
}

/**
 * Remove every global scope of a model class (tests).
 */
export function clearGlobalScopes(model: object): void {
    registry.delete(model);
}
