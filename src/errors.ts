/**
 * The errors the package throws, one class per kind of mistake, so callers can catch the one they expect.
 */

export class ModelNotFoundException extends Error {
    readonly model: string;
    readonly ids: unknown[];

    /**
     * No row of `model` matched (`findOrFail`, `firstOrFail`, `sole`), optionally for these keys.
     */
    constructor(model: string, ids: unknown[] = [], message?: string) {
        super(message ?? (ids.length ? `No query results for model [${model}] ${ids.join(", ")}` : `No query results for model [${model}].`));
        this.name = "ModelNotFoundException";
        this.model = model;
        this.ids = ids;
    }
}

export class MultipleRecordsFoundException extends Error {
    readonly count: number;

    /**
     * `sole()` found more than one row.
     */
    constructor(count: number) {
        super(`${count} records were found.`);
        this.name = "MultipleRecordsFoundException";
        this.count = count;
    }
}

export class MassAssignmentException extends Error {
    /**
     * A key that isn't fillable reached fill() / create() while discarding is turned off.
     */
    constructor(message: string) {
        super(message);
        this.name = "MassAssignmentException";
    }
}

export class RelationNotFoundException extends Error {
    /**
     * A relation name the model doesn't declare.
     */
    constructor(model: string, relation: string) {
        super(`Call to undefined relationship [${relation}] on model [${model}].`);
        this.name = "RelationNotFoundException";
    }
}

export class RelationNotLoadedException extends Error {
    /**
     * A relation was read before it was loaded. There is no lazy loading: load it with with() or load() first.
     */
    constructor(model: string, relation: string) {
        super(`Relation [${relation}] on model [${model}] is not loaded. Load it first: ${model}.with("${relation}") or model.load("${relation}").`);
        this.name = "RelationNotLoadedException";
    }
}

export class MissingAttributeException extends Error {
    /**
     * An attribute the query didn't select was read while missing attributes are prevented.
     */
    constructor(model: string, key: string) {
        super(`The attribute [${key}] either does not exist or was not retrieved for model [${model}].`);
        this.name = "MissingAttributeException";
    }
}

export class ClassMorphViolationException extends Error {
    /**
     * A model was stored in a polymorphic relation without an entry in the enforced morph map.
     */
    constructor(model: string) {
        super(`No morph map defined for model [${model}].`);
        this.name = "ClassMorphViolationException";
    }
}

export class InvalidCastException extends Error {
    /**
     * A cast kind the package doesn't know.
     */
    constructor(model: string, column: string, cast: string) {
        super(`Call to undefined cast [${cast}] on column [${column}] in model [${model}].`);
        this.name = "InvalidCastException";
    }
}

export class ColumnCollisionException extends Error {
    /**
     * A column is named like one of the model's methods or relations, so it can't be an attribute.
     */
    constructor(model: string, column: string) {
        super(
            `Column [${column}] of model [${model}] has the name of a model method, accessor or relation. Select it under another name (select("${column} as ${column}_value")) or rename the method.`
        );
        this.name = "ColumnCollisionException";
    }
}

export class ConnectionTimeoutException extends Error {
    /**
     * A query couldn't get a database connection in time: every connection of the pool was in use for longer than
     * `pool.acquireTimeout`, or `pool.queueLimit` queries were already waiting.
     */
    constructor(message: string) {
        super(message);
        this.name = "ConnectionTimeoutException";
    }
}
