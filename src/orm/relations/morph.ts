import { ClassMorphViolationException } from "#src/errors";

/*
 * The morph map: the names stored in polymorphic `_type` columns and the classes they
 * stand for. JavaScript has no class registry, so resolving a morphTo needs the map; without one, the class name is
 * stored and resolved from the map's classes or the classes registered so far. Requiring the map checks what is
 * stored, never what is read: a class name stored before the map listed its class still resolves.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- any model class
type ModelStatic = any;

const aliases = new Map<string, ModelStatic>();
const known = new Map<string, ModelStatic>();
let enforced = false;

/**
 * Add entries to the morph map (or replace it with `merge` false), and return it.
 */
export function morphMap(map?: Record<string, ModelStatic>, merge = true): Record<string, ModelStatic> {
    if (map) {
        if (!merge) {
            aliases.clear();
        }

        // a mapped class is known by its name too, so a row that holds the class name still finds it
        for (const [alias, model] of Object.entries(map)) {
            aliases.set(alias, model);
            rememberModel(model);
        }
    }

    return Object.fromEntries(aliases);
}

/**
 * Set the morph map and require it: storing a model without an entry throws ClassMorphViolationException.
 */
export function enforceMorphMap(map: Record<string, ModelStatic>, merge = true): void {
    morphMap(map, merge);
    enforced = true;
}

/**
 * Require a morph map entry for every model a polymorphic relation stores: storing one without an entry throws
 * ClassMorphViolationException. Reads aren't checked, so a type column holding a class name still loads.
 */
export function requireMorphMap(value = true): void {
    enforced = value;
}

/**
 * The class a morph alias (or class name) stands for, or null.
 */
export function getMorphedModel(alias: string): ModelStatic | null {
    return aliases.get(alias) ?? known.get(alias) ?? null;
}

/**
 * Remember a class by its name, so a morphTo can resolve class names without a map.
 */
export function rememberModel(model: ModelStatic): void {
    if (!known.has(model.name)) known.set(model.name, model);
}

/**
 * The name stored for a model class: its morph-map alias, its `morphClass`, or its class name. With the map required, a
 * class without an entry throws ClassMorphViolationException.
 */
export function morphAliasFor(model: ModelStatic): string {
    const alias = mappedAlias(model);

    if (alias !== null) {
        return alias;
    }

    if (enforced) {
        throw new ClassMorphViolationException(model.name);
    }

    return ownMorphName(model);
}

/**
 * A model class's alias in the morph map, or null when the map doesn't list it.
 */
export function mappedAlias(model: ModelStatic): string | null {
    for (const [alias, mapped] of aliases) {
        if (mapped === model) {
            return alias;
        }
    }

    return null;
}

/**
 * The name a class is stored under without a map entry: its `morphClass`, or its class name. The class is remembered,
 * so the name resolves again.
 */
export function ownMorphName(model: ModelStatic): string {
    rememberModel(model);

    return model.morphClass ?? model.name;
}

/**
 * Every alias in the morph map.
 */
export function morphAliases(): string[] {
    return [...aliases.keys()];
}

/**
 * Forget the morph map (tests).
 */
export function clearMorphMap(): void {
    aliases.clear();
    enforced = false;
}
