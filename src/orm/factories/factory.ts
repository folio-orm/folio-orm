import { RelationNotFoundException } from "#src/errors";
import { Collection } from "#src/orm/collection";
import type { InstanceOf, ModelClass } from "#src/orm/relations/types";

/*
 * Model factories: a definition of a model's attributes, with states, counts, sequences, related
 * models created alongside (`has`, `hasAttached`, `for`) and hooks. Every method returns a new factory, so a factory
 * can be shared and refined. No fake-data library is bundled; use one (e.g. @faker-js/faker) in definition().
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- model instances at run time
type AnyModel = any;
/** Attribute values by column name (trusted: the factory's model knows its columns). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- trusted on purpose
type Attrs = Record<string, any>;
/** A state: values to apply, or a function of the values so far. */
type State = Attrs | ((attributes: Attrs, index: number) => Attrs);

const counters = new WeakMap<object, number>();

declare const MANY: unique symbol;
/** Type-only: the factory makes several models (count() was called). */
export type Many = { readonly [MANY]: true };
/** One model, or a collection once count() was called. */
type Made<F, C> = F extends Many ? Collection<InstanceOf<C>> : InstanceOf<C>;

export abstract class Factory<C extends ModelClass> {
    /** The model the factory makes. */
    abstract readonly model: C;
    #count: number | null = null;
    // private fields count in structural checks: loosely typed so every model's factory is a Factory<any>
    #states: State[] = [];
    #has: { factory: Factory<ModelClass>; relation: string | null }[] = [];
    #attached: {
        factory: Factory<ModelClass> | AnyModel[];
        pivot: Record<string, unknown> | ((model: AnyModel) => Record<string, unknown>);
        relation: string | null;
    }[] = [];
    #for: { parent: Factory<ModelClass> | AnyModel; relation: string | null }[] = [];
    #recycle: AnyModel[] = [];
    #afterMaking: ((model: AnyModel) => unknown)[] = [];
    #afterCreating: ((model: AnyModel) => unknown)[] = [];
    #index = 0;

    /**
     * The model's attributes: called once per model (`this.index` is its place in the batch, `this.sequenceNumber`
     * grows across the factory's life — handy for unique values).
     */
    abstract definition(): Attrs;

    /**
     * A factory with configure() applied.
     */
    static new<F>(this: new () => F, attributes?: Record<string, unknown>): F {
        const factory = (new this() as Factory<ModelClass>).configure();
        return (attributes ? factory.state(attributes as never) : factory) as F;
    }

    /**
     * Set the factory up (afterMaking / afterCreating hooks …); override it.
     */
    configure(): this {
        return this;
    }

    /**
     * The model's place in the batch being made (0-based).
     */
    get index(): number {
        return this.#index;
    }

    /**
     * A number that grows by one for every model this factory class makes.
     */
    get sequenceNumber(): number {
        return counters.get(this.constructor) ?? 0;
    }

    /**
     * A copy of the factory, changed by fn.
     */
    #with(fn: (copy: this) => void): this {
        const copy = new (this.constructor as new () => this)();
        Object.assign(copy, this);
        copy.#count = this.#count;
        copy.#states = [...this.#states];
        copy.#has = [...this.#has];
        copy.#attached = [...this.#attached];
        copy.#for = [...this.#for];
        copy.#recycle = [...this.#recycle];
        copy.#afterMaking = [...this.#afterMaking];
        copy.#afterCreating = [...this.#afterCreating];
        copy.#index = 0;
        fn(copy);
        return copy;
    }

    /**
     * Make this many models.
     */
    count(count: number): this & Many {
        return this.#with((f) => (f.#count = count)) as this & Many;
    }

    /**
     * Override attributes, or change them with a function of the attributes so far.
     */
    state(state: State): this {
        return this.#with((f) => f.#states.push(state as State));
    }

    /**
     * Cycle through states, one per model. The factory and the factories made from it share one place in the cycle,
     * so it goes on from model to model across batches, and across the records of createMany().
     */
    sequence(...states: State[]): this {
        let next = 0;

        return this.state((attributes, index) => {
            const state = states[next % states.length]!;

            next++;

            return typeof state === "function" ? state(attributes, index) : state;
        });
    }

    /**
     * Create related models for each model through a hasMany / hasOne / morphMany relation: the one named, which must
     * be one of the model's relations, or without a name the one named after the related model's table (`posts`),
     * else the first of those kinds that points at the related model's class.
     */
    has(factory: Factory<ModelClass>, relation?: string): this {
        return this.#with((f) => f.#has.push({ factory, relation: relation ?? null }));
    }

    /**
     * Attach related models through a belongsToMany relation, with pivot attributes. A relation name given must be one
     * of the model's relations.
     */
    hasAttached(
        factory: Factory<ModelClass> | AnyModel[],
        pivot: Record<string, unknown> | ((model: AnyModel) => Record<string, unknown>) = {},
        relation?: string
    ): this {
        return this.#with((f) => f.#attached.push({ factory, pivot, relation: relation ?? null }));
    }

    /**
     * The parent a belongsTo or morphTo relation points at: a factory (created first) or an existing model. The
     * relation is the one named, which must be one of the model's relations, or without a name the belongsTo named
     * after the parent's class (User: `user`). A morphTo is used only when named; with no relation to use, it throws.
     */
    for(parent: Factory<ModelClass> | AnyModel, relation?: string): this {
        return this.#with((f) => f.#for.push({ parent, relation: relation ?? null }));
    }

    /**
     * Use these existing models instead of creating new ones of their class: for the parents of for(), and for the
     * factories given as attributes in definition(), which get the recycled models in turn.
     */
    recycle(models: AnyModel | AnyModel[]): this {
        return this.#with((f) => f.#recycle.push(...(Array.isArray(models) ? models : [models])));
    }

    /**
     * Run fn after each model is made.
     */
    afterMaking(fn: (model: InstanceOf<C>) => unknown): this {
        return this.#with((f) => f.#afterMaking.push(fn as (model: AnyModel) => unknown));
    }

    /**
     * Run fn after each model is created.
     */
    afterCreating(fn: (model: InstanceOf<C>) => unknown): this {
        return this.#with((f) => f.#afterCreating.push(fn as (model: AnyModel) => unknown));
    }

    /**
     * The attributes of the models (definition + states), without making them: one, or a list with count().
     */
    async raw(attributes: Attrs = {}): Promise<this extends Many ? Attrs[] : Attrs> {
        const list = [];
        for (let i = 0; i < (this.#count ?? 1); i++) list.push(await this.#attributes(i, attributes));
        return (this.#count === null ? list[0]! : list) as never;
    }

    /**
     * Make the model (unsaved); with count(), a collection. Parents given with for() are still created when they're
     * factories, so the made models have real foreign keys.
     */
    async make(attributes: Attrs = {}): Promise<Made<this, C>> {
        const models = await this.#make(attributes);
        return (this.#count === null ? models[0] : Collection.make(models)) as never;
    }

    /**
     * Make exactly one model.
     */
    async makeOne(attributes: Attrs = {}): Promise<InstanceOf<C>> {
        return (await this.count(1).#make(attributes))[0]!;
    }

    /**
     * Create the model (saved, related models too); with count(), a collection.
     */
    async create(attributes: Attrs = {}): Promise<Made<this, C>> {
        const models = await this.#create(attributes);
        return (this.#count === null ? models[0] : Collection.make(models)) as never;
    }

    /**
     * Create exactly one model.
     */
    async createOne(attributes: Attrs = {}): Promise<InstanceOf<C>> {
        return (await this.count(1).#create(attributes))[0]!;
    }

    /**
     * Create several models: a number, or one per attributes object.
     */
    async createMany(records: number | Attrs[] = 1): Promise<Collection<InstanceOf<C>>> {
        if (typeof records === "number") return Collection.make(await this.count(records).#create({}));
        const out = Collection.make<InstanceOf<C>>();
        for (const record of records) out.push(...(await this.count(1).#create(record)));
        return out;
    }

    /**
     * create() without firing any model event: not for these models, nor for the parents of for(), the models of
     * has() and hasAttached(), the factories given as attributes, or what the afterCreating hooks save.
     */
    async createQuietly(attributes: Attrs = {}): Promise<Made<this, C>> {
        const models: InstanceOf<C>[] = await (this.model as AnyModel).withoutEvents(() => this.#create(attributes));
        return (this.#count === null ? models[0] : Collection.make(models)) as never;
    }

    /**
     * One model's attributes: the definition, the states in order, then the attributes given. A factory among them
     * becomes the key of a recycled model of its class, or else of the model it creates, with the recycled models
     * passed on to it.
     */
    async #attributes(index: number, attributes: Attrs): Promise<Attrs> {
        this.#index = index;
        counters.set(this.constructor, (counters.get(this.constructor) ?? 0) + 1);
        let out = { ...this.definition() } as Attrs;
        for (const state of this.#states) out = { ...out, ...(typeof state === "function" ? state(out as never, index) : state) } as Attrs;
        out = { ...out, ...attributes };

        for (const [key, value] of Object.entries(out)) {
            if (value instanceof Factory) {
                const model = this.#recycled(value.model) ?? (await value.recycle(this.#recycle).createOne());

                (out as Record<string, unknown>)[key] = (model as AnyModel).getKey();
            }
        }

        return out;
    }

    /**
     * Make the models: attributes, parents from for() / recycle(), afterMaking. The parents' relations are found
     * first, so a relation the model doesn't have creates no parent.
     */
    async #make(attributes: Attrs): Promise<InstanceOf<C>[]> {
        const Model = this.model as AnyModel;
        const relations = this.#for.map(({ parent, relation }) =>
            this.#parentRelation(Model, relation, parent instanceof Factory ? parent.model : parent.constructor)
        );
        const parents: { relation: AnyModel; parent: AnyModel }[] = [];

        for (const [i, { parent }] of this.#for.entries()) {
            const model = parent instanceof Factory ? (this.#recycled(parent.model) ?? (await parent.createOne())) : parent;

            parents.push({ relation: relations[i], parent: model });
        }

        const models: InstanceOf<C>[] = [];
        for (let i = 0; i < (this.#count ?? 1); i++) {
            const model = new Model();
            model.forceFill(await this.#attributes(i, attributes));
            for (const { relation, parent } of parents) relation.associate(model, parent);
            for (const fn of this.#afterMaking) await fn(model);
            models.push(model);
        }
        return models;
    }

    /**
     * Create the models: make, save, then the related models from has() / hasAttached(), afterCreating. Every
     * relation is found before anything is written, so a relation the model doesn't have writes nothing.
     */
    async #create(attributes: Attrs): Promise<InstanceOf<C>[]> {
        const Model = this.model as AnyModel;
        const children = this.#has.map(({ factory, relation }) => ({
            factory,
            definition: this.#childRelation(Model, relation, factory.model, ["hasMany", "hasOne", "morphMany", "morphOne"])
        }));
        const attached = this.#attached.map(({ factory, pivot, relation }) => ({
            factory,
            pivot,
            definition: this.#childRelation(Model, relation, Array.isArray(factory) ? factory[0]?.constructor : factory.model, [
                "belongsToMany",
                "morphToMany",
                "morphedByMany"
            ])
        }));
        const models = await this.#make(attributes);

        for (const model of models as AnyModel[]) {
            await model.save();

            for (const { factory, definition } of children) {
                const query = model.related(definition.name);
                const children = await factory.#make({});
                for (const child of children as AnyModel[]) await query.save(child);
                model.setRelation(
                    definition.name,
                    definition.type === "hasMany" || definition.type === "morphMany"
                        ? Collection.make(children as AnyModel[])
                        : (children as AnyModel[])[0]
                );
            }
            for (const { factory, pivot, definition } of attached) {
                const related = Array.isArray(factory) ? factory : ((await factory.#create({})) as AnyModel[]);

                for (const item of related) {
                    await model.related(definition.name).attach(item, typeof pivot === "function" ? pivot(model) : pivot);
                }
            }

            for (const fn of this.#afterCreating) await fn(model);
        }

        return models;
    }

    /**
     * A recycled model of a class, if one was given.
     */
    #recycled(Class: unknown): AnyModel | undefined {
        const candidates = this.#recycle.filter((m) => m.constructor === Class);
        return candidates.length ? candidates[Math.floor(Math.random() * candidates.length)] : undefined;
    }

    /**
     * The model's relation of this name, or a RelationNotFoundException (with the hint after its message). A name the
     * model doesn't have is never read as another relation.
     */
    #named(Model: AnyModel, name: string, hint?: string): AnyModel {
        const relation = (Model.relationsOf() as Record<string, AnyModel>)[name];

        if (relation) {
            return relation;
        }

        const error = new RelationNotFoundException(Model.name, name);

        if (hint) {
            error.message = `${error.message} ${hint}`;
        }

        throw error;
    }

    /**
     * The relation for() points the model at its parent through: the one named, or without a name the belongsTo
     * relation named after the parent's class (User: `user`). A morphTo, or a relation found some other way, is never
     * taken as the guess.
     */
    #parentRelation(Model: AnyModel, name: string | null, Parent: AnyModel): AnyModel {
        if (name !== null) {
            return this.#named(Model, name);
        }

        const guess = lowerFirst(String(Parent?.name ?? ""));
        const hint = `for() without a relation name takes the belongsTo relation named after the parent's class (${Parent?.name}: ${guess}); pass the relation's name, as in for(parent, "author").`;
        const relation = this.#named(Model, guess, hint);

        if (relation.type !== "belongsTo") {
            throw new Error(`${Model.name}'s [${guess}] relation is a ${relation.type}, not a belongsTo: ${hint}`);
        }

        return relation;
    }

    /**
     * The relation has() or hasAttached() goes through: the one named, or without a name the one named after the
     * related table (`posts`), else the first of these kinds that points at the related class.
     */
    #childRelation(Model: AnyModel, name: string | null, Target: AnyModel, kinds: string[]): AnyModel {
        if (name !== null) {
            return this.#named(Model, name);
        }

        const relations = Model.relationsOf() as Record<string, AnyModel>;
        const guess = Target ? defaultName(Target) : null;

        if (guess && relations[guess]) {
            return relations[guess];
        }

        for (const relation of Object.values(relations)) {
            if (!kinds.includes(relation.type)) {
                continue;
            }

            try {
                if (relation.related() === Target) {
                    return relation;
                }
            } catch {
                /* a relation whose class isn't loaded */
            }
        }

        throw new Error(`${Model.name} has no ${kinds.join(" / ")} relation${guess ? ` named [${guess}]` : ""} to ${Target?.name ?? "that model"}.`);
    }
}

/**
 * The relation name has() / hasAttached() guess for a class: its table name in camelCase (`posts`, `blogPosts`).
 */
function defaultName(Class: AnyModel): string {
    return String(Class.table).replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
}

/**
 * A class name with its first letter in lower case, the relation name for() guesses: `User` → `user`,
 * `BlogPost` → `blogPost`.
 */
function lowerFirst(name: string): string {
    return name.charAt(0).toLowerCase() + name.slice(1);
}
