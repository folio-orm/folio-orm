import { describe, expectTypeOf, it } from "vitest";
import { Builder, Model, MorphToConstraint } from "folio-orm";
import type { Collection, LengthAwarePaginator, PivotQuery, PlainRow, QueryOf } from "folio-orm";
import type { Comment, Country, Employee, Image, Post, PostQuery, Profile, Role, RoleUser, User, UserQuery } from "#tests/support/models";

/*
 * The typing guarantees, checked by the compiler (tsc --noEmit runs over this file). The types say what a call gives
 * back: models and their attributes, collections, pages, a model's own builder and scopes, a relation's write methods.
 * Column and relation names are plain strings, checked by the database and the package when the query runs. Nothing
 * here runs a query; the functions are never called.
 */

describe("types", () => {
    it("are checked by tsc", () => {
        expectTypeOf<1>().toEqualTypeOf<1>();
    });
});

/**
 * What queries give back.
 */
export async function results(UserModel: typeof User, PostModel: typeof Post) {
    // attributes come from the schema
    const user = (await UserModel.find(1))!;
    expectTypeOf(user.name).toEqualTypeOf<string>();
    expectTypeOf(user.country_id).toEqualTypeOf<number | null>();
    expectTypeOf(user.created_at).toEqualTypeOf<Date>();

    // the model's own builder, its scopes kept through every call
    expectTypeOf(UserModel.query()).toMatchTypeOf<UserQuery>();
    expectTypeOf(UserModel.where("votes", ">", 1).active().orderBy("name")).toMatchTypeOf<UserQuery>();

    // reads
    expectTypeOf(await UserModel.query().get()).toEqualTypeOf<Collection<User>>();
    expectTypeOf(await UserModel.query().first()).toEqualTypeOf<User | null>();
    expectTypeOf(await UserModel.query().firstOrFail()).toEqualTypeOf<User>();
    expectTypeOf(await PostModel.query().paginate(10)).toEqualTypeOf<LengthAwarePaginator<Post>>();
    expectTypeOf(await UserModel.query().count()).toEqualTypeOf<number>();
    expectTypeOf(await UserModel.query().sum("votes")).toEqualTypeOf<number | string>();

    // a single value is typed by the caller, unknown until then
    expectTypeOf(await UserModel.query().value("name")).toEqualTypeOf<unknown>();
    expectTypeOf(await UserModel.query().value<string>("name")).toEqualTypeOf<string | null>();
    expectTypeOf(await UserModel.query().pluck<string>("name")).toEqualTypeOf<Collection<string>>();
    expectTypeOf(user.getAttribute<number>("posts_count")).toEqualTypeOf<number>();

    // relations are what the model declares (`declare posts: Collection<Post>`), loaded or not
    const loaded = (await UserModel.with("posts.author", "country", "profile").withCount("posts").first())!;
    expectTypeOf(loaded.posts).toEqualTypeOf<Collection<Post>>();
    expectTypeOf(loaded.posts[0]!.author).toEqualTypeOf<User | null>();
    expectTypeOf(loaded.country).toEqualTypeOf<Country | null>();
    expectTypeOf(loaded.profile).toEqualTypeOf<Profile | null>();

    // relation queries and their writes
    expectTypeOf(await user.related("posts").published().first()).toEqualTypeOf<Post | null>();
    const role = await user.related("roles").create({ name: "x" });
    expectTypeOf(role).toEqualTypeOf<Role>();
    expectTypeOf(role.pivot).toEqualTypeOf<RoleUser>();
    expectTypeOf(role.pivot.expires_at).toEqualTypeOf<Date | null>();

    // any model is a Model; any collection of models a Collection<Model>
    expectTypeOf(user).toMatchTypeOf<Model>();
    expectTypeOf(await UserModel.all()).toMatchTypeOf<Collection<Model>>();

    // a morphTo declared as the union of its targets
    const image = (await ({} as typeof Image).with("imageable").first())!;
    expectTypeOf(image.imageable).toEqualTypeOf<Post | User | null>();
}

/**
 * A subclass that inherits its parent's builder gets its own instances back.
 */
export async function subclasses(UserModel: typeof User) {
    class Reader extends UserModel {
        declare favourite: Post | null;
    }

    const reader = (await Reader.query().first())!;
    expectTypeOf(reader).toEqualTypeOf<Reader>();
    expectTypeOf(reader.favourite).toEqualTypeOf<Post | null>();
    expectTypeOf(Reader.query()).toMatchTypeOf<UserQuery>();
}

/**
 * Plain rows: a plain object, or the row type the caller names.
 */
export async function plainRows(UserModel: typeof User) {
    expectTypeOf(await UserModel.query().plain().get()).toEqualTypeOf<PlainRow[]>();

    type NameRow = { name: string; posts: { title: string }[] };
    const row = (await UserModel.query().with("posts").plain<NameRow>().first())!;
    expectTypeOf(row).toEqualTypeOf<NameRow>();
    expectTypeOf(row.posts[0]!.title).toEqualTypeOf<string>();
}

/**
 * A relation closure's query: a builder, unless the closure names another type; nested callbacks are typed too.
 */
export async function closures(UserModel: typeof User, CommentModel: typeof Comment) {
    await UserModel.whereHas("posts", (q) => {
        expectTypeOf(q).toMatchTypeOf<Builder>();
        return q.where((group) => group.where("votes", ">", 1).orWhere("title", "Pinned"));
    }).get();

    // a scope: name the related model's query type
    await UserModel.whereHas("posts", (q: QueryOf<typeof Post>) => q.published()).get();
    await UserModel.with({ posts: (q: PostQuery) => q.published() }).get();

    // a belongsToMany's pivot filters
    await UserModel.query()
        .whereHas("roles", (q: PivotQuery) => q.wherePivotNull("expires_at").orWherePivot("expires_at", ">", new Date()))
        .withCount({ roles: (q: PivotQuery) => q.wherePivotNotNull("expires_at") })
        .get();

    // a morphTo's options, in with()'s two-argument form
    await CommentModel.with("commentable", (morph: MorphToConstraint) => morph.morphWith({ post: ["author"] })).get();
}

/**
 * when() and unless() hand on the query; the value is the caller's.
 */
export function conditional(UserModel: typeof User, search: string | undefined) {
    UserModel.query().when(search, (q, term: string) => {
        expectTypeOf(q).toMatchTypeOf<UserQuery>();
        return q.where("name", "like", `%${term}%`);
    });

    // the chain goes on with the model's own query
    expectTypeOf(UserModel.query().when(search, (q) => q.active())).toMatchTypeOf<UserQuery>();
    expectTypeOf(UserModel.when(search, (q) => q.active()).active()).toMatchTypeOf<UserQuery>();
    expectTypeOf(UserModel.unless(search, (q) => q.active()).active()).toMatchTypeOf<UserQuery>();
}

/**
 * Names are trusted: any column, relation or alias compiles, and the database or the package refuses a wrong one when
 * the query runs.
 */
export function trustedNames(UserModel: typeof User, EmployeeModel: typeof Employee) {
    UserModel.where("users.votes", ">", 1).orderBy("posts_count").with("posts.author");
    UserModel.withCount("posts").having("posts_count", ">", 1);
    expectTypeOf(UserModel.query().qualifyColumn("name")).toEqualTypeOf<string>();
    void EmployeeModel.whereHas("manager", (q) => q.where(q.qualifyColumn("name"), "Ann"));
}

/**
 * What still doesn't compile: the types say what a call gives back, so a call that gives nothing back is caught.
 */
export async function mistakes(UserModel: typeof User, user: User) {
    // @ts-expect-error another model's scope
    UserModel.query().published();
    // @ts-expect-error a relation the model doesn't define
    user.related("nope");
    // @ts-expect-error a pivot write on a hasMany's query
    await user.related("posts").attach(1);
    // @ts-expect-error a hasMany write on a belongsToMany's query
    await user.related("roles").saveQuietly({} as Role);
    // @ts-expect-error a relation the model doesn't declare
    void user.nope;
}

/** A static shortcut's parameters, and the builder method's it hands the call to. */
type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

/**
 * Each static shortcut (`User.whereIn(…)`) takes what the builder method it hands the call to takes. An overloaded
 * method is compared by its last form.
 */
export function staticShortcuts(UserModel: typeof User, CommentModel: typeof Comment) {
    const q = UserModel.query();

    expectTypeOf<Same<Parameters<typeof UserModel.avg<typeof User>>, Parameters<typeof q.avg>>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Parameters<typeof UserModel.chunk<typeof User>>, Parameters<typeof q.chunk>>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Parameters<typeof UserModel.chunkById<typeof User>>, Parameters<typeof q.chunkById>>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Parameters<typeof UserModel.count<typeof User>>, Parameters<typeof q.count>>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Parameters<typeof UserModel.create<typeof User>>, Parameters<typeof q.create>>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Parameters<typeof UserModel.createOrFirst<typeof User>>, Parameters<typeof q.createOrFirst>>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Parameters<typeof UserModel.createOrRestore<typeof User>>, Parameters<typeof q.createOrRestore>>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Parameters<typeof UserModel.createQuietly<typeof User>>, Parameters<typeof q.createQuietly>>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Parameters<typeof UserModel.cursor<typeof User>>, Parameters<typeof q.cursor>>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Parameters<typeof UserModel.cursorPaginate<typeof User>>, Parameters<typeof q.cursorPaginate>>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Parameters<typeof UserModel.each<typeof User>>, Parameters<typeof q.each>>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Parameters<typeof UserModel.exists<typeof User>>, Parameters<typeof q.exists>>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Parameters<typeof UserModel.find<typeof User>>, Parameters<typeof q.find>>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Parameters<typeof UserModel.findMany<typeof User>>, Parameters<typeof q.findMany>>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Parameters<typeof UserModel.findOrFail<typeof User>>, Parameters<typeof q.findOrFail>>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Parameters<typeof UserModel.findOrNew<typeof User>>, Parameters<typeof q.findOrNew>>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Parameters<typeof UserModel.first<typeof User>>, Parameters<typeof q.first>>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Parameters<typeof UserModel.firstOrCreate<typeof User>>, Parameters<typeof q.firstOrCreate>>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Parameters<typeof UserModel.firstOrFail<typeof User>>, Parameters<typeof q.firstOrFail>>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Parameters<typeof UserModel.firstOrNew<typeof User>>, Parameters<typeof q.firstOrNew>>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Parameters<typeof UserModel.firstWhere<typeof User>>, Parameters<typeof q.firstWhere>>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Parameters<typeof UserModel.forceCreate<typeof User>>, Parameters<typeof q.forceCreate>>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Parameters<typeof UserModel.forceCreateQuietly<typeof User>>, Parameters<typeof q.forceCreateQuietly>>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Parameters<typeof UserModel.incrementOrCreate<typeof User>>, Parameters<typeof q.incrementOrCreate>>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Parameters<typeof UserModel.insert<typeof User>>, Parameters<typeof q.insert>>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Parameters<typeof UserModel.latest<typeof User>>, Parameters<typeof q.latest>>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Parameters<typeof UserModel.lazy<typeof User>>, Parameters<typeof q.lazy>>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Parameters<typeof UserModel.lazyById<typeof User>>, Parameters<typeof q.lazyById>>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Parameters<typeof UserModel.limit<typeof User>>, Parameters<typeof q.limit>>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Parameters<typeof UserModel.make<typeof User>>, Parameters<typeof q.make>>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Parameters<typeof UserModel.oldest<typeof User>>, Parameters<typeof q.oldest>>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Parameters<typeof UserModel.on<typeof User>>, Parameters<typeof q.on>>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Parameters<typeof UserModel.onlyTrashed<typeof User>>, Parameters<typeof q.onlyTrashed>>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Parameters<typeof UserModel.orderBy<typeof User>>, Parameters<typeof q.orderBy>>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Parameters<typeof UserModel.orderByDesc<typeof User>>, Parameters<typeof q.orderByDesc>>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Parameters<typeof UserModel.paginate<typeof User>>, Parameters<typeof q.paginate>>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Parameters<typeof UserModel.restoreOrCreate<typeof User>>, Parameters<typeof q.restoreOrCreate>>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Parameters<typeof UserModel.select<typeof User>>, Parameters<typeof q.select>>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Parameters<typeof UserModel.simplePaginate<typeof User>>, Parameters<typeof q.simplePaginate>>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Parameters<typeof UserModel.sole<typeof User>>, Parameters<typeof q.sole>>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Parameters<typeof UserModel.sum<typeof User>>, Parameters<typeof q.sum>>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Parameters<typeof UserModel.take<typeof User>>, Parameters<typeof q.take>>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Parameters<typeof UserModel.updateOrCreate<typeof User>>, Parameters<typeof q.updateOrCreate>>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Parameters<typeof UserModel.upsert<typeof User>>, Parameters<typeof q.upsert>>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Parameters<typeof UserModel.where<typeof User>>, Parameters<typeof q.where>>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Parameters<typeof UserModel.whereBelongsTo<typeof User>>, Parameters<typeof q.whereBelongsTo>>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Parameters<typeof UserModel.whereBetween<typeof User>>, Parameters<typeof q.whereBetween>>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Parameters<typeof UserModel.whereDoesntHave<typeof User>>, Parameters<typeof q.whereDoesntHave>>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Parameters<typeof UserModel.whereHas<typeof User>>, Parameters<typeof q.whereHas>>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Parameters<typeof UserModel.whereIn<typeof User>>, Parameters<typeof q.whereIn>>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Parameters<typeof UserModel.whereKey<typeof User>>, Parameters<typeof q.whereKey>>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Parameters<typeof UserModel.whereNotIn<typeof User>>, Parameters<typeof q.whereNotIn>>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Parameters<typeof UserModel.whereNotNull<typeof User>>, Parameters<typeof q.whereNotNull>>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Parameters<typeof UserModel.whereNull<typeof User>>, Parameters<typeof q.whereNull>>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Parameters<typeof UserModel.whereRelation<typeof User>>, Parameters<typeof q.whereRelation>>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Parameters<typeof UserModel.has<typeof User>>, Parameters<typeof q.has>>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Parameters<typeof UserModel.doesntHave<typeof User>>, Parameters<typeof q.doesntHave>>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Parameters<typeof UserModel.withCasts<typeof User>>, Parameters<typeof q.withCasts>>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Parameters<typeof UserModel.withTrashed<typeof User>>, Parameters<typeof q.withTrashed>>>().toEqualTypeOf<true>();
    expectTypeOf<Same<Parameters<typeof UserModel.withoutGlobalScope<typeof User>>, Parameters<typeof q.withoutGlobalScope>>>().toEqualTypeOf<true>();
    expectTypeOf<
        Same<Parameters<typeof UserModel.withoutGlobalScopes<typeof User>>, Parameters<typeof q.withoutGlobalScopes>>
    >().toEqualTypeOf<true>();
    expectTypeOf<Same<Parameters<typeof UserModel.findOr<typeof User, number>>, Parameters<typeof q.findOr<number>>>>().toEqualTypeOf<true>();

    // overloads compared by their forms
    UserModel.withCount("posts", "roles as granted_count");
    UserModel.withCount({ posts: (posts) => posts.where("votes", ">", 1) });
    UserModel.withSum("posts", "votes");
    UserModel.withSum({ posts: (posts) => posts.where("votes", ">", 1) }, "votes");
    expectTypeOf(UserModel.pluck<string>("name")).toEqualTypeOf(q.pluck<string>("name"));
    expectTypeOf(UserModel.pluck<string>("name", "email")).toEqualTypeOf(q.pluck<string>("name", "email"));

    // a subquery of another model in whereNotIn, a closure in has and doesntHave
    UserModel.whereNotIn("id", CommentModel.query().select("user_id"));
    UserModel.has("posts", ">=", 2, (posts) => posts.where("votes", ">", 1));
    UserModel.doesntHave("posts", (posts) => posts.where("votes", ">", 1));
}
