import { describe, expect, it } from "vitest";
import { ModelNotFoundException, type ResultOf, type QueryOf, type MorphToConstraint } from "folio-orm";
import { dialect } from "#tests/support/db";
import { Comment, Post, Tag, User, Video } from "#tests/support/models";
import { useApplicationData, type CommentRow, type PostRow } from "#tests/application/support/data";
import { lastPage, like, sortRows, utcDay } from "#tests/application/support/oracle";
import {
    compareIds,
    compareInstant,
    compareValue,
    expectNoDifferences,
    expectSelective,
    idsOf,
    liveUser,
    walkCursor,
    walkLengthAware
} from "#tests/application/support/screens";

/*
 * The content screens of a blogging application, over the application data set:
 * - the post feed: published posts filtered by tag, by the author's country, by a search in the title or the body and
 *   by a least number of comments, sorted by latest, most voted or most commented, read as an infinite scroll through
 *   every cursor page;
 * - comment moderation: the comments on posts and videos with what they are on and who wrote them, filtered by type,
 *   by a date range and to the orphaned ones, page by page;
 * - the tag pages: every tag with its counts, and one tag's posts and videos.
 * Every expected answer is worked out from the in-memory rows.
 */

const data = useApplicationData();

// ------------------------------------------------------------------ the post feed

/** The post feed's filters, as the request gives them. */
interface FeedFilters {
    tag?: string;
    /** Any of several tags. */
    anyTag?: string[];
    /** The author's country, by its code, and the way the feed asks for it. */
    country?: { code: string; via: "whereRelation" | "whereHas" };
    search?: string;
    /** At least this many comments, asked for with has() or with a condition on the counted alias. */
    minComments?: { count: number; via: "has" | "having" };
}

/** The post feed's orders. */
type FeedSort = "latest" | "most voted" | "most commented";

/**
 * The post feed's query, as the feed endpoint builds it: published posts with their author, their tags in name order
 * and their count of comments, filtered and sorted as asked, the key last.
 */
function feed(filters: FeedFilters, sort: FeedSort) {
    const query = Post.query()
        .published()
        .with("author")
        .with({ tags: (q) => q.orderBy("name") })
        .withCount("comments")
        .when(filters.tag, (q, tag) => q.whereRelation("tags", "name", tag))
        .when(filters.anyTag, (q, names) => q.whereHas("tags", (tags) => tags.whereIn("name", names)))
        .when(filters.search, (q, term) => q.where((match) => match.whereLike("title", `%${term}%`).orWhereLike("body", `%${term}%`)));

    if (filters.country?.via === "whereRelation") {
        query.whereRelation("author.country", "code", filters.country.code);
    } else if (filters.country?.via === "whereHas") {
        const code = filters.country.code;

        query.whereHas("author", (author) => author.whereHas("country", (country) => country.where("code", code)));
    }

    if (filters.minComments?.via === "has") {
        query.has("comments", ">=", filters.minComments.count);
    } else if (filters.minComments?.via === "having") {
        query.having("comments_count", ">=", filters.minComments.count);
    }

    if (sort === "latest") {
        return query.latest("published_at").orderByDesc("id");
    }

    return sort === "most voted" ? query.orderByDesc("votes").orderByDesc("id") : query.orderByDesc("comments_count").orderByDesc("id");
}

/** A post as the feed shows it. */
type FeedPost = ResultOf<ReturnType<typeof feed>>;

/**
 * Whether a published post passes the feed's filters, worked out from the rows. An author who is soft-deleted has no
 * country to match, as the User model's queries leave them out.
 */
function inFeed(post: PostRow, filters: FeedFilters): boolean {
    if (filters.tag !== undefined && !data.tagsOf("post", post.id).some((tag) => tag.name === filters.tag)) {
        return false;
    }

    if (filters.anyTag !== undefined && !data.tagsOf("post", post.id).some((tag) => filters.anyTag!.includes(tag.name))) {
        return false;
    }

    if (filters.country !== undefined) {
        const author = liveUser(data, post.user_id);
        const country = data.countries.find((candidate) => candidate.code === filters.country!.code)!;

        if (author === null || author.country_id !== country.id) {
            return false;
        }
    }

    if (filters.search !== undefined && !(like(post.title, `%${filters.search}%`) || like(post.body, `%${filters.search}%`))) {
        return false;
    }

    return filters.minComments === undefined || data.commentsOn("post", post.id).length >= filters.minComments.count;
}

/**
 * The posts the feed should show, in its order.
 */
function expectedFeed(filters: FeedFilters, sort: FeedSort): PostRow[] {
    const rows = data.posts.filter((post) => post.published_at !== null && inFeed(post, filters));
    const key =
        sort === "latest"
            ? (post: PostRow) => post.published_at!.getTime()
            : sort === "most voted"
              ? (post: PostRow) => post.votes
              : (post: PostRow) => data.commentsOn("post", post.id).length;

    return sortRows(
        rows,
        [
            { value: key, direction: "desc" },
            { value: (post) => post.id, direction: "desc" }
        ],
        dialect
    );
}

/**
 * Check every field a post of the feed shows: its own columns, its author (null for a soft-deleted one), its tags in
 * name order and its count of comments.
 */
function checkFeedPosts(out: string[], posts: readonly FeedPost[], where: string): void {
    for (const post of posts) {
        const row = data.post(post.id);
        const at = `${where} post ${post.id}`;
        const author = liveUser(data, row.user_id);
        const tags = sortRows(data.tagsOf("post", row.id), [{ value: (tag) => tag.name, direction: "asc" }], dialect);

        compareValue(out, `${at} title`, post.title, row.title);
        compareValue(out, `${at} body`, post.body, row.body);
        compareValue(out, `${at} votes`, post.votes, row.votes);
        compareInstant(out, `${at} published_at`, post.published_at, row.published_at);
        compareValue(
            out,
            `${at} author`,
            post.author ? { id: post.author.id, name: post.author.name } : null,
            author ? { id: author.id, name: author.name } : null
        );
        compareIds(out, `${at} tags`, idsOf([...post.tags]), idsOf(tags));
        compareValue(out, `${at} comments_count`, post.getAttribute("comments_count"), data.commentsOn("post", row.id).length);
    }
}

/** The feed's filter sets, each named as the screen would show it, its values taken from the data. */
const FEED_FILTERS: { name: string; perPage: number; filters: () => FeedFilters }[] = [
    { name: "nothing", perPage: 50, filters: () => ({}) },
    { name: "a tag", perPage: 20, filters: () => ({ tag: "travel" }) },
    { name: "any of three tags", perPage: 20, filters: () => ({ anyTag: ["food", "garden", "cooking"] }) },
    { name: "the author's country, through whereRelation", perPage: 20, filters: () => ({ country: { code: "FR", via: "whereRelation" } }) },
    { name: "the author's country, through nested whereHas", perPage: 20, filters: () => ({ country: { code: "FR", via: "whereHas" } }) },
    { name: "a word in the title or the body", perPage: 20, filters: () => ({ search: "harbour" }) },
    { name: "at least 4 comments, through has", perPage: 20, filters: () => ({ minComments: { count: 4, via: "has" } }) },
    { name: "at least 4 comments, through the counted alias", perPage: 20, filters: () => ({ minComments: { count: 4, via: "having" } }) },
    {
        name: "a tag, the author's country and at least 2 comments",
        perPage: 5,
        filters: () => ({ tag: "music", country: { code: "DE", via: "whereRelation" }, minComments: { count: 2, via: "has" } })
    }
];

describe(`the post feed on ${dialect}`, () => {
    for (const set of FEED_FILTERS) {
        for (const sort of ["latest", "most voted", "most commented"] as const) {
            it(`filtered by ${set.name}, ${sort} first, scrolled to the end`, async () => {
                const filters = set.filters();
                const expected = expectedFeed(filters, sort);
                const out: string[] = [];

                expectSelective(`the feed filtered by ${set.name}`, expected.length, data.posts.length);
                await walkCursor(
                    out,
                    (cursor) => feed(filters, sort).cursorPaginate(set.perPage, cursor),
                    idsOf(expected),
                    set.perPage,
                    checkFeedPosts
                );
                expectNoDifferences(out, `post feed filtered by ${set.name}, ${sort} first`, () => feed(filters, sort).toSql());
            });
        }
    }

    it("gives the same posts for the author's country through whereRelation and through nested whereHas", async () => {
        const out: string[] = [];

        for (const country of data.countries) {
            const through = await feed({ country: { code: country.code, via: "whereRelation" } }, "most voted").pluck<number>("id");
            const nested = await feed({ country: { code: country.code, via: "whereHas" } }, "most voted").pluck<number>("id");
            const expected = idsOf(expectedFeed({ country: { code: country.code, via: "whereRelation" } }, "most voted"));

            compareIds(out, `${country.code} through whereRelation`, [...through], expected);
            compareIds(out, `${country.code} through nested whereHas`, [...nested], expected);
        }

        expectNoDifferences(out, "post feed by country", () => feed({ country: { code: "GB", via: "whereHas" } }, "most voted").toSql());
    });
});

// ------------------------------------------------------------------ comment moderation

/** The moderation screen's filters, as the request gives them. */
interface ModerationFilters {
    /** The kind of thing commented on, and the way the screen asks for it. */
    type?: { alias: "post" | "video"; via: "column" | "whereHasMorph" };
    /** Only comments on published posts, or only those on posts that aren't published. */
    postState?: "published" | "draft";
    between?: [Date, Date];
    /** The first and last day, as a date picker gives them (YYYY-MM-DD, UTC). */
    days?: [string, string];
    /** Comments nobody wrote ("no user"), or whose writer is gone too: no user, or a soft-deleted one ("author gone"). */
    orphaned?: "no user" | "author gone";
}

/**
 * The moderation screen's query: the comments, newest first, each with what it is on (a post with its author, or a
 * video) and the user who wrote it, filtered as asked.
 */
function moderation(filters: ModerationFilters) {
    const query = Comment.query()
        .with("commentable", (morph: MorphToConstraint) => morph.morphWith({ post: ["author"] }))
        .with("user")
        .when(filters.between, (q, range) => q.whereBetween("created_at", range))
        .when(filters.days, (q, [first, last]) => q.whereDate("created_at", ">=", first).whereDate("created_at", "<=", last));

    if (filters.type?.via === "column") {
        query.where("commentable_type", filters.type.alias);
    } else if (filters.type?.via === "whereHasMorph") {
        query.whereHasMorph("commentable", [filters.type.alias === "post" ? Post : Video]);
    }

    if (filters.postState === "published") {
        query.whereHasMorph("commentable", [Post], (q: QueryOf<typeof Post>) => q.published());
    } else if (filters.postState === "draft") {
        query.whereDoesntHaveMorph("commentable", [Post], (q: QueryOf<typeof Post>) => q.published());
    }

    if (filters.orphaned === "no user") {
        query.whereNull("user_id");
    } else if (filters.orphaned === "author gone") {
        query.whereDoesntHave("user");
    }

    return query.latest().orderByDesc("id");
}

/** A comment as the moderation screen shows it. */
type ModeratedComment = ResultOf<ReturnType<typeof moderation>>;

/**
 * The comments the moderation screen should show, newest first.
 */
function expectedModeration(filters: ModerationFilters): CommentRow[] {
    const rows = data.comments.filter((comment) => {
        if (filters.type !== undefined && comment.commentable_type !== filters.type.alias) {
            return false;
        }

        if (filters.between && (comment.created_at < filters.between[0] || comment.created_at > filters.between[1])) {
            return false;
        }

        if (filters.days && (utcDay(comment.created_at) < filters.days[0] || utcDay(comment.created_at) > filters.days[1])) {
            return false;
        }

        if (filters.postState !== undefined) {
            const published = comment.commentable_type === "post" && data.post(comment.commentable_id).published_at !== null;

            if (comment.commentable_type !== "post" || published !== (filters.postState === "published")) {
                return false;
            }
        }

        if (filters.orphaned === "no user" && comment.user_id !== null) {
            return false;
        }

        return filters.orphaned !== "author gone" || liveUser(data, comment.user_id) === null;
    });

    return sortRows(
        rows,
        [
            { value: (comment) => comment.created_at.getTime(), direction: "desc" },
            { value: (comment) => comment.id, direction: "desc" }
        ],
        dialect
    );
}

/**
 * Check every field a row of the moderation screen shows: the comment, what it is on (the post's title and author, or
 * the video's title) and who wrote it (null when nobody did or the user is soft-deleted).
 */
function checkModeratedComments(out: string[], comments: readonly ModeratedComment[], where: string): void {
    for (const comment of comments) {
        const row = data.comments.find((candidate) => candidate.id === comment.id)!;
        const at = `${where} comment ${comment.id}`;
        const writer = liveUser(data, row.user_id);
        const target = comment.commentable;

        compareValue(out, `${at} body`, comment.body, row.body);
        compareValue(out, `${at} created_at`, comment.created_at, row.created_at);
        compareValue(out, `${at} commentable_type`, comment.commentable_type, row.commentable_type);
        compareValue(
            out,
            `${at} user`,
            comment.user ? { id: comment.user.id, name: comment.user.name } : null,
            writer ? { id: writer.id, name: writer.name } : null
        );

        if (row.commentable_type === "post") {
            const post = data.post(row.commentable_id);
            const author = liveUser(data, post.user_id);

            compareValue(out, `${at} commentable`, target instanceof Post ? { id: target.id, title: target.title } : target, {
                id: post.id,
                title: post.title
            });

            if (target instanceof Post) {
                // the relation morphWith() loaded, read off the target the morph alias named
                const loaded: User | null = target.author;

                compareValue(out, `${at} post author`, loaded ? loaded.id : null, author ? author.id : null);
            }
        } else {
            const video = data.video(row.commentable_id);

            compareValue(out, `${at} commentable`, target instanceof Video ? { id: target.id, title: target.title } : target, {
                id: video.id,
                title: video.title
            });
        }
    }
}

/**
 * The comments sorted by when they were made, and the instant at a share of the way through them.
 */
function commentedAt(share: number): Date {
    const times = data.comments.map((comment) => comment.created_at.getTime()).sort((a, b) => a - b);

    return new Date(times[Math.floor(times.length * share)]!);
}

/** The moderation screen's filter sets, each named as the screen would show it, its values taken from the data. */
const MODERATION_FILTERS: { name: string; filters: () => ModerationFilters }[] = [
    { name: "comments on videos", filters: () => ({ type: { alias: "video", via: "column" } }) },
    { name: "comments on videos, through whereHasMorph", filters: () => ({ type: { alias: "video", via: "whereHasMorph" } }) },
    { name: "a date range", filters: () => ({ between: [commentedAt(0.4), commentedAt(0.47)] }) },
    { name: "a range of days", filters: () => ({ days: [utcDay(commentedAt(0.7)), utcDay(commentedAt(0.76))] }) },
    { name: "comments on published posts", filters: () => ({ postState: "published", between: [commentedAt(0.1), commentedAt(0.3)] }) },
    { name: "comments on posts that aren't published", filters: () => ({ postState: "draft" }) },
    { name: "comments nobody wrote", filters: () => ({ orphaned: "no user" }) },
    { name: "comments whose writer is gone", filters: () => ({ orphaned: "author gone" }) },
    {
        name: "comments on posts in a date range whose writer is gone",
        filters: () => ({ type: { alias: "post", via: "whereHasMorph" }, between: [commentedAt(0.2), commentedAt(0.6)], orphaned: "author gone" })
    }
];

describe(`comment moderation on ${dialect}`, () => {
    for (const set of MODERATION_FILTERS) {
        it(`shows ${set.name}, page by page`, async () => {
            const filters = set.filters();
            const expected = expectedModeration(filters);
            const out: string[] = [];

            expectSelective(`moderation of ${set.name}`, expected.length, data.comments.length);
            await walkLengthAware(out, (page) => moderation(filters).paginate(40, page), idsOf(expected), 40, checkModeratedComments);
            expectNoDifferences(out, `comment moderation of ${set.name}`, () => moderation(filters).toSql());
        });
    }

    it("shows every comment, on its first, second, middle and last pages", async () => {
        const expected = idsOf(expectedModeration({}));
        const pages = lastPage(expected.length, 40);
        const out: string[] = [];

        for (const number of [1, 2, Math.ceil(pages / 2), pages]) {
            const page = await moderation({}).paginate(40, number);

            compareIds(out, `page ${number} items`, idsOf([...page.items()]), expected.slice((number - 1) * 40, number * 40));
            compareValue(out, `page ${number} total`, page.total, expected.length);
            compareValue(out, `page ${number} lastPage`, page.lastPage, pages);
            checkModeratedComments(out, [...page.items()], `page ${number}`);
        }

        expectNoDifferences(out, "comment moderation of every comment", () => moderation({}).toSql());
    });
});

// ------------------------------------------------------------------ the tag pages

/**
 * The tag cloud's query: every tag with its counts of posts, published posts and videos, the most used first.
 */
function tagCloud() {
    return Tag.query()
        .withCount("posts", "videos")
        .withCount({ "posts as published_posts_count": (q: QueryOf<typeof Post>) => q.published() })
        .orderByDesc("posts_count")
        .orderBy("id");
}

/**
 * One tag's page of published posts, latest first, each with its author and its count of comments.
 */
function tagPosts(tag: Tag) {
    return tag.related("posts").published().with("author").withCount("comments").latest("published_at").orderByDesc("id");
}

/** A post as a tag's page shows it. */
type TagPost = ResultOf<ReturnType<typeof tagPosts>>;

/**
 * The posts or videos with a tag.
 */
function tagged(type: "post" | "video", tagId: number): number[] {
    return data.taggables.filter((link) => link.taggable_type === type && link.tag_id === tagId).map((link) => link.taggable_id);
}

/**
 * Check every field a post on a tag's page shows.
 */
function checkTagPosts(out: string[], posts: readonly TagPost[], where: string): void {
    for (const post of posts) {
        const row = data.post(post.id);
        const author = liveUser(data, row.user_id);
        const at = `${where} post ${post.id}`;

        compareValue(out, `${at} title`, post.title, row.title);
        compareInstant(out, `${at} published_at`, post.published_at, row.published_at);
        compareValue(out, `${at} author`, post.author ? post.author.id : null, author ? author.id : null);
        compareValue(out, `${at} comments_count`, post.getAttribute("comments_count"), data.commentsOn("post", row.id).length);
    }
}

/**
 * The tags whose pages the tests open: the most used, the least used and the one in the middle.
 */
function pagedTags(): string[] {
    const byUse = sortRows(
        data.tags,
        [
            { value: (tag) => tagged("post", tag.id).length, direction: "desc" },
            { value: (tag) => tag.id, direction: "asc" }
        ],
        dialect
    );

    return [byUse[0]!.name, byUse[12]!.name, byUse.at(-1)!.name];
}

describe(`the tag pages on ${dialect}`, () => {
    it("lists every tag with its counts, the most used first", async () => {
        const out: string[] = [];
        const tags = [...(await tagCloud().get())];
        const expected = sortRows(
            data.tags,
            [
                { value: (tag) => tagged("post", tag.id).length, direction: "desc" },
                { value: (tag) => tag.id, direction: "asc" }
            ],
            dialect
        );

        compareIds(out, "tags", idsOf(tags), idsOf(expected));

        for (const tag of tags) {
            const posts = tagged("post", tag.id);

            compareValue(out, `tag ${tag.name} name`, tag.name, data.tag(tag.id).name);
            compareValue(out, `tag ${tag.name} posts_count`, tag.getAttribute("posts_count"), posts.length);
            compareValue(
                out,
                `tag ${tag.name} published_posts_count`,
                tag.getAttribute("published_posts_count"),
                posts.filter((id) => data.post(id).published_at !== null).length
            );
            compareValue(out, `tag ${tag.name} videos_count`, tag.getAttribute("videos_count"), tagged("video", tag.id).length);
        }

        expectNoDifferences(out, "tag cloud", () => tagCloud().toSql());
    });

    for (const [n, which] of ["most used", "middle", "least used"].entries()) {
        it(`shows the ${which} tag's page: its counts, its posts page by page and its videos`, async () => {
            const name = pagedTags()[n]!;
            const out: string[] = [];
            const tag = await tagCloud().where("name", name).firstOrFail();
            const tagId = data.tags.find((candidate) => candidate.name === name)!.id;
            const posts = sortRows(
                tagged("post", tagId)
                    .map((id) => data.post(id))
                    .filter((post) => post.published_at !== null),
                [
                    { value: (post) => post.published_at!.getTime(), direction: "desc" },
                    { value: (post) => post.id, direction: "desc" }
                ],
                dialect
            );
            const videos = sortRows(
                tagged("video", tagId).map((id) => data.video(id)),
                [
                    { value: (video) => video.created_at.getTime(), direction: "desc" },
                    { value: (video) => video.id, direction: "desc" }
                ],
                dialect
            );

            compareValue(out, "tag id", tag.id, tagId);
            compareValue(out, "posts_count", tag.getAttribute("posts_count"), tagged("post", tagId).length);
            compareValue(out, "published_posts_count", tag.getAttribute("published_posts_count"), posts.length);
            compareValue(out, "videos_count", tag.getAttribute("videos_count"), videos.length);

            await walkLengthAware(out, (page) => tagPosts(tag).paginate(15, page), idsOf(posts), 15, checkTagPosts);

            const shown = [...(await tag.related("videos").withCount("comments").latest().orderByDesc("id").get())];

            compareIds(out, "videos", idsOf(shown), idsOf(videos));

            for (const video of shown) {
                compareValue(out, `video ${video.id} title`, video.title, data.video(video.id).title);
                compareValue(
                    out,
                    `video ${video.id} comments_count`,
                    video.getAttribute("comments_count"),
                    data.commentsOn("video", video.id).length
                );
            }

            expectNoDifferences(out, `tag page of ${name}`, () => tagPosts(tag).toSql());
        });
    }

    it("answers a tag that doesn't exist with ModelNotFoundException", async () => {
        await expect(tagCloud().where("name", "unknown").firstOrFail()).rejects.toBeInstanceOf(ModelNotFoundException);
    });
});
