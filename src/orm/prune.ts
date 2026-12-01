import type { AnyBuilder } from "#src/orm/builder";

/*
 * Pruning: each model class says which rows are stale in
 * prunable(); prune() deletes them. Without class discovery, the classes are passed in.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- model classes at run time
type AnyClass = any;

export type PruneOptions = {
    /** Models deleted per page (one by one, events firing); default 1000. */
    chunk?: number;
    /** Count what would be pruned without deleting anything. */
    pretend?: boolean;
};

/**
 * Delete every model class's prunable rows: one by one with their events (and each model's pruning() hook), or in bulk
 * for `static massPrunable = true`. Soft-deleting models are deleted for good. Returns the count per class.
 */
export async function prune(models: readonly AnyClass[], options: PruneOptions = {}): Promise<Record<string, number>> {
    const totals: Record<string, number> = {};
    for (const Class of models) {
        Class.bootIfNotBooted();
        const template = Object.create(Class.prototype) as { prunable?: () => AnyBuilder; pruning?: () => unknown };
        if (typeof template.prunable !== "function") throw new Error(`${Class.name} has no prunable() method.`);
        const query = () => {
            const q = template.prunable!.call(template) as AnyBuilder;
            return Class.softDeletes ? q.withoutGlobalScope("SoftDeletingScope") : q;
        };
        if (options.pretend) {
            totals[Class.name] = await query().count();
            continue;
        }
        if (Class.massPrunable) {
            totals[Class.name] = Class.softDeletes ? await query().forceDelete() : await query().delete();
            continue;
        }
        let total = 0;
        await query().chunkById(options.chunk ?? 1000, async (chunk) => {
            for (const model of chunk as AnyClass[]) {
                if (typeof model.pruning === "function") await model.pruning();
                const deleted = Class.softDeletes ? await model.forceDelete() : await model.delete();
                if (deleted) total++;
            }
        });
        totals[Class.name] = total;
    }
    return totals;
}
