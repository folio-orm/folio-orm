import type { Relation } from "#src/orm/relations/relation";

/*
 * Each model class's relation definitions: its relations(), called once on a bare instance (no constructor, no
 * attributes) and cached, each definition named after its key.
 */

export type RelationDefinitions = Record<string, Relation>;

const cache = new WeakMap<object, RelationDefinitions>();

/**
 * The relation definitions of a model class.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- any model class
export function relationDefinitions(model: any): RelationDefinitions {
    const cached = cache.get(model);
    if (cached) return cached;
    const prototype = model.prototype as { relations?: () => RelationDefinitions };
    const definitions = typeof prototype.relations === "function" ? prototype.relations.call(Object.create(prototype)) : {};
    for (const [name, definition] of Object.entries(definitions)) {
        if (!definition || typeof definition !== "object" || typeof (definition as Relation).eagerLoad !== "function") {
            throw new Error(`relations() of [${model.name}]: [${name}] isn't a relation (use this.hasMany(...), this.belongsTo(...) …).`);
        }
        (definition as Relation).name = name;
    }
    cache.set(model, definitions);
    return definitions;
}
