import { afterEach, describe, expect, it } from "vitest";
import { AbstractPaginator, Cursor, CursorPaginator, LengthAwarePaginator, Paginator } from "folio-orm";
import { useDatabase } from "#tests/support/db";
import { Country } from "#tests/support/models";
import { expectSql } from "#tests/support/sql";

useDatabase();

/*
 * The pages paginate(), simplePaginate() and cursorPaginate() return: the numbers of their first and last items, which
 * page they are, the links to other pages (with a path, query values and a fragment), the numbered links, mapping the
 * items, cursors and their encoded text, and the resolvers that find the current page, path and cursor. The edges: the
 * last page, an empty result, page 0 or below, and a page past the end.
 */

afterEach(() => {
    AbstractPaginator.currentPageResolver(() => undefined);
    AbstractPaginator.currentPathResolver(() => "/");
    AbstractPaginator.currentCursorResolver(() => undefined);
});

/** Twelve countries, in the order they get their ids. */
const COUNTRIES: [string, string][] = [
    ["United Kingdom", "GB"],
    ["Ireland", "IE"],
    ["France", "FR"],
    ["Spain", "ES"],
    ["Portugal", "PT"],
    ["Italy", "IT"],
    ["Germany", "DE"],
    ["Netherlands", "NL"],
    ["Belgium", "BE"],
    ["Denmark", "DK"],
    ["Norway", "NO"],
    ["Sweden", "SE"]
];

/**
 * The twelve countries, saved in order.
 */
async function seed(): Promise<void> {
    for (const [name, code] of COUNTRIES) {
        await Country.create({ name, code });
    }
}

/**
 * The codes of some countries, in order.
 */
function codes(rows: readonly { code: string }[]): string[] {
    return rows.map((row) => row.code);
}

/**
 * The labels of a page's numbered links, without the previous and next links, as one line.
 */
function labels(page: LengthAwarePaginator<unknown>): string {
    return page
        .linkCollection()
        .slice(1, -1)
        .map((link) => link.label)
        .join(" ");
}

describe("LengthAwarePaginator", () => {
    it("a middle page: its first and last items count from the first page, with links both ways", async () => {
        await seed();

        const page = await Country.query().orderBy("id").paginate(5, 2);

        expect(codes(page.items())).toEqual(["IT", "DE", "NL", "BE", "DK"]);
        expect([page.firstItem(), page.lastItem()]).toEqual([6, 10]);
        expect([page.onFirstPage(), page.onLastPage(), page.hasPages()]).toEqual([false, false, true]);
        expect([page.previousPageUrl(), page.nextPageUrl()]).toEqual(["/?page=1", "/?page=3"]);
        expect([page.isEmpty(), page.isNotEmpty()]).toEqual([false, true]);
    });

    it("the first page has no previous link, and the last page, part full, no next link", async () => {
        await seed();

        const first = await Country.query().orderBy("id").paginate(5, 1);
        const last = await Country.query().orderBy("id").paginate(5, 3);

        expect([first.onFirstPage(), first.previousPageUrl(), first.firstItem(), first.lastItem()]).toEqual([true, null, 1, 5]);

        expect(codes(last.items())).toEqual(["NO", "SE"]);
        expect([last.firstItem(), last.lastItem()]).toEqual([11, 12]);
        expect([last.onLastPage(), last.onFirstPage(), last.hasMorePages(), last.nextPageUrl()]).toEqual([true, false, false, null]);
        expect(last.previousPageUrl()).toBe("/?page=2");
    });

    it("results that fit on one page have no other pages", async () => {
        await seed();

        const page = await Country.query().orderBy("id").paginate(20, 1);

        expect([page.firstItem(), page.lastItem(), page.lastPage]).toEqual([1, 12, 1]);
        expect([page.hasPages(), page.onFirstPage(), page.onLastPage()]).toEqual([false, true, true]);
        expect([page.previousPageUrl(), page.nextPageUrl()]).toEqual([null, null]);
    });

    it("an empty result: no items and no first or last item, on its one page; only the count is sent", async () => {
        await seed();

        const page = await expectSql(
            () => Country.where("code", "XX").paginate(5, 1),
            'select count(*) as "aggregate" from "countries" where "code" = ?'
        );

        expect([page.isEmpty(), page.isNotEmpty(), page.count()]).toEqual([true, false, 0]);
        expect([page.firstItem(), page.lastItem()]).toEqual([null, null]);
        expect([page.total, page.lastPage, page.hasPages(), page.onFirstPage(), page.onLastPage()]).toEqual([0, 1, false, true, true]);
        expect([page.previousPageUrl(), page.nextPageUrl()]).toEqual([null, null]);
    });

    it("page 0, or a page below it, is the first page", async () => {
        await seed();

        for (const page of [0, -1, -20]) {
            const result = await Country.query().orderBy("id").paginate(5, page);

            expect(result.currentPage).toBe(1);
            expect(codes(result.items())).toEqual(["GB", "IE", "FR", "ES", "PT"]);
            expect(result.firstItem()).toBe(1);
        }

        expect((await Country.query().orderBy("id").paginate({ page: 0, per_page: 5 })).currentPage).toBe(1);
    });

    it("a page past the end: no items, its number kept, and a link back", async () => {
        await seed();

        const page = await expectSql(() => Country.query().orderBy("id").paginate(5, 9), {
            all: ['select count(*) as "aggregate" from "countries"', 'select "countries".* from "countries" order by "id" asc limit ? offset ?'],
            mssql: [
                'select count(*) as "aggregate" from "countries"',
                'select "countries".* from "countries" order by "id" asc offset ? rows fetch next ? rows only'
            ]
        });

        expect([page.currentPage, page.lastPage, page.total]).toEqual([9, 3, 12]);
        expect([page.isEmpty(), page.firstItem(), page.lastItem()]).toEqual([true, null, null]);
        expect([page.onLastPage(), page.nextPageUrl(), page.previousPageUrl()]).toEqual([true, null, "/?page=8"]);
    });

    it("url() links to a page: page 0 and below link to page 1, and a path with a query string gets the page after &", () => {
        const page = new LengthAwarePaginator(["GB"], 30, 10, 2, { path: "/countries" });

        expect(page.url(3)).toBe("/countries?page=3");
        expect(page.url(0)).toBe("/countries?page=1");
        expect(page.url(-4)).toBe("/countries?page=1");
        expect(page.withPath("/countries?region=europe").url(3)).toBe("/countries?region=europe&page=3");
    });

    it("withPath(), appends() and fragment() go into every link, and return the page", () => {
        const page = new LengthAwarePaginator(["GB"], 30, 10, 2, { pageName: "p" });

        expect(page.withPath("/countries")).toBe(page);
        expect(page.appends({ sort: "name" })).toBe(page);
        expect(page.appends("q", "Anna & Bella")).toBe(page);
        expect(page.fragment("list")).toBe(page);

        expect(page.url(3)).toBe("/countries?sort=name&q=Anna+%26+Bella&p=3#list");
        expect(page.nextPageUrl()).toBe("/countries?sort=name&q=Anna+%26+Bella&p=3#list");
        expect(page.previousPageUrl()).toBe("/countries?sort=name&q=Anna+%26+Bella&p=1#list");

        const link = new URL(page.url(3), "https://example.com");

        expect(Object.fromEntries(link.searchParams)).toEqual({ sort: "name", q: "Anna & Bella", p: "3" });
        expect(link.hash).toBe("#list");
    });

    it("a value appended under the page's own name doesn't change the page a link goes to", () => {
        const page = new LengthAwarePaginator(["GB"], 30, 10, 2, { path: "/countries" }).appends("page", 9);

        expect(new URL(page.url(3), "https://example.com").searchParams.getAll("page")).toEqual(["3"]);
        expect(new URL(page.nextPageUrl()!, "https://example.com").searchParams.getAll("page")).toEqual(["3"]);
    });

    it("linkCollection(): previous, every page while they are few, next", () => {
        const page = new LengthAwarePaginator(["GB"], 50, 10, 2, { path: "/countries" });

        expect(page.linkCollection()).toEqual([
            { url: "/countries?page=1", label: "&laquo; Previous", page: 1, active: false },
            { url: "/countries?page=1", label: "1", page: 1, active: false },
            { url: "/countries?page=2", label: "2", page: 2, active: true },
            { url: "/countries?page=3", label: "3", page: 3, active: false },
            { url: "/countries?page=4", label: "4", page: 4, active: false },
            { url: "/countries?page=5", label: "5", page: 5, active: false },
            { url: "/countries?page=3", label: "Next &raquo;", page: 3, active: false }
        ]);
        expect(labels(new LengthAwarePaginator(["GB"], 120, 10, 1))).toBe("1 2 3 4 5 6 7 8 9 10 11 12");
    });

    it("linkCollection(): the first and last pages have no previous or next link", () => {
        const first = new LengthAwarePaginator(["GB"], 30, 10, 1).linkCollection();
        const last = new LengthAwarePaginator(["GB"], 30, 10, 3).linkCollection();

        expect(first[0]).toEqual({ url: null, label: "&laquo; Previous", page: null, active: false });
        expect(last.at(-1)).toEqual({ url: null, label: "Next &raquo;", page: null, active: false });
    });

    it("linkCollection(): many pages show both ends and the pages either side of the current one, with gaps", () => {
        const page = new LengthAwarePaginator(["GB"], 200, 10, 10);

        expect(labels(page)).toBe("1 2 ... 7 8 9 10 11 12 13 ... 19 20");

        const gaps = page.linkCollection().filter((link) => link.label === "...");

        expect(gaps).toEqual([
            { url: null, label: "...", page: null, active: false },
            { url: null, label: "...", page: null, active: false }
        ]);
    });

    it("onEachSide() sets how many pages show either side of the current one, and returns the page", () => {
        const page = new LengthAwarePaginator(["GB"], 200, 10, 10);

        expect(page.onEachSide(1)).toBe(page);
        expect(labels(page)).toBe("1 2 ... 9 10 11 ... 19 20");
        expect(labels(page.onEachSide(2))).toBe("1 2 ... 8 9 10 11 12 ... 19 20");
    });

    it("linkCollection(): every page below twice onEachSide plus eight, then a window at the start, the end or around the page", () => {
        const window = (pages: number, current: number) => labels(new LengthAwarePaginator(["GB"], pages * 10, 10, current));

        expect(window(13, 1)).toBe("1 2 3 4 5 6 7 8 9 10 11 12 13");
        expect(window(13, 13)).toBe("1 2 3 4 5 6 7 8 9 10 11 12 13");

        // near the start: the first ten pages and the last two
        expect(window(14, 1)).toBe("1 2 3 4 5 6 7 8 9 10 ... 13 14");
        expect(window(20, 7)).toBe("1 2 3 4 5 6 7 8 9 10 ... 19 20");

        // near the end: the first two pages and the last ten
        expect(window(14, 14)).toBe("1 2 ... 5 6 7 8 9 10 11 12 13 14");
        expect(window(20, 14)).toBe("1 2 ... 11 12 13 14 15 16 17 18 19 20");

        // in the middle: both ends, and three pages either side of the current one
        expect(window(20, 8)).toBe("1 2 ... 5 6 7 8 9 10 11 ... 19 20");
        expect(window(20, 13)).toBe("1 2 ... 10 11 12 13 14 15 16 ... 19 20");
    });

    it("onEachSide(0): every page below eight, then the current page alone between the ends", () => {
        const window = (pages: number, current: number) => labels(new LengthAwarePaginator(["GB"], pages * 10, 10, current).onEachSide(0));

        expect(window(7, 1)).toBe("1 2 3 4 5 6 7");
        expect(window(7, 4)).toBe("1 2 3 4 5 6 7");
        expect(window(8, 1)).toBe("1 2 3 4 ... 7 8");
        expect(window(10, 5)).toBe("1 2 ... 5 ... 9 10");
        expect(window(10, 10)).toBe("1 2 ... 7 8 9 10");
    });

    it("is made with a page below 1 as page 1, and refuses a page size below 1", () => {
        for (const current of [0, -1, -20]) {
            const page = new LengthAwarePaginator(["GB"], 30, 10, current);

            expect([page.currentPage, page.firstItem(), page.onFirstPage(), page.previousPageUrl()]).toEqual([1, 1, true, null]);
        }

        for (const perPage of [0, -5]) {
            expect(() => new LengthAwarePaginator(["GB"], 30, perPage)).toThrow(
                `LengthAwarePaginator needs a page size (perPage) of 1 or more, as a whole number; it was given ${perPage}.`
            );
        }
    });

    it("hasPages() is true on any page but the first, and on a first page with more after it", () => {
        expect(new LengthAwarePaginator(["GB"], 30, 10, 1).hasPages()).toBe(true);
        expect(new LengthAwarePaginator(["GB"], 30, 10, 3).hasPages()).toBe(true);
        expect(new LengthAwarePaginator(["GB"], 5, 10, 1).hasPages()).toBe(false);

        // a page past the end of results that fit on one page
        expect(new LengthAwarePaginator([], 5, 10, 2).hasPages()).toBe(true);
        expect(new LengthAwarePaginator([], 0, 10, 3).hasPages()).toBe(true);
    });

    it("through() maps each item of the page in place and returns the page, its numbers and links kept", async () => {
        await seed();

        const page = (await Country.query().orderBy("id").paginate(5, 2, { path: "/countries" }))
            .appends("sort", "id")
            .fragment("list")
            .onEachSide(1);
        const items = page.items();
        const seen: number[] = [];
        const mapped = page.through((country, index) => {
            seen.push(index);

            return `${country.code}:${country.name}`;
        });

        expect(mapped).toBe(page);
        expect(page.items()).toBe(items);
        expect(mapped.items()).toEqual(["IT:Italy", "DE:Germany", "NL:Netherlands", "BE:Belgium", "DK:Denmark"]);
        expect(seen).toEqual([0, 1, 2, 3, 4]);
        expect([mapped.total, mapped.perPage, mapped.currentPage, mapped.lastPage]).toEqual([12, 5, 2, 3]);
        expect([mapped.firstItem(), mapped.lastItem()]).toEqual([6, 10]);
        expect(mapped.nextPageUrl()).toBe("/countries?sort=id&page=3#list");
        expect(labels(mapped)).toBe(labels(page));
        expect(mapped.toJSON().data).toEqual(["IT:Italy", "DE:Germany", "NL:Netherlands", "BE:Belgium", "DK:Denmark"]);
    });
});

describe("Paginator (simplePaginate)", () => {
    it("a middle page: first and last items, links both ways, one extra row asked for", async () => {
        await seed();

        const page = await expectSql(() => Country.query().orderBy("id").simplePaginate(5, 2), {
            all: 'select "countries".* from "countries" order by "id" asc limit ? offset ?',
            mssql: 'select "countries".* from "countries" order by "id" asc offset ? rows fetch next ? rows only'
        });

        expect(codes(page.items())).toEqual(["IT", "DE", "NL", "BE", "DK"]);
        expect([page.firstItem(), page.lastItem()]).toEqual([6, 10]);
        expect([page.onFirstPage(), page.hasMorePages()]).toEqual([false, true]);
        expect([page.previousPageUrl(), page.nextPageUrl()]).toEqual(["/?page=1", "/?page=3"]);
    });

    it("the last page has no next link; the first no previous one", async () => {
        await seed();

        const first = await Country.query().orderBy("id").simplePaginate(5, 1);
        const last = await Country.query().orderBy("id").simplePaginate(5, 3);

        expect([first.onFirstPage(), first.previousPageUrl()]).toEqual([true, null]);
        expect(codes(last.items())).toEqual(["NO", "SE"]);
        expect([last.firstItem(), last.lastItem(), last.hasMorePages(), last.nextPageUrl()]).toEqual([11, 12, false, null]);
    });

    it("an empty result, page 0, and a page past the end", async () => {
        await seed();

        const empty = await Country.where("code", "XX").simplePaginate(5, 1);
        const zero = await Country.query().orderBy("id").simplePaginate(5, 0);
        const past = await Country.query().orderBy("id").simplePaginate(5, 9);

        expect([empty.isEmpty(), empty.isNotEmpty(), empty.firstItem(), empty.lastItem(), empty.nextPageUrl()]).toEqual([
            true,
            false,
            null,
            null,
            null
        ]);
        expect([zero.currentPage, codes(zero.items())]).toEqual([1, ["GB", "IE", "FR", "ES", "PT"]]);
        expect([past.currentPage, past.isEmpty(), past.firstItem(), past.hasMorePages(), past.previousPageUrl()]).toEqual([
            9,
            true,
            null,
            false,
            "/?page=8"
        ]);
    });

    it("made by hand: one item past perPage says there is a next page, and is dropped", () => {
        const more = new Paginator(["GB", "IE", "FR"], 2, 1, { path: "/countries" });
        const done = new Paginator(["GB", "IE"], 2, 1, { path: "/countries" });

        expect([more.items(), more.count(), more.hasMorePages(), more.nextPageUrl()]).toEqual([["GB", "IE"], 2, true, "/countries?page=2"]);
        expect([done.hasMorePages(), done.nextPageUrl()]).toEqual([false, null]);
    });

    it("onLastPage() and hasPages(): a first page with more after it, the last page, a page past the end, and one page in all", async () => {
        await seed();

        const first = await Country.query().orderBy("id").simplePaginate(5, 1);
        const last = await Country.query().orderBy("id").simplePaginate(5, 3);
        const past = await Country.query().orderBy("id").simplePaginate(5, 9);
        const all = await Country.query().orderBy("id").simplePaginate(20, 1);

        expect([first.onLastPage(), first.hasPages()]).toEqual([false, true]);
        expect([last.onLastPage(), last.hasPages()]).toEqual([true, true]);
        expect([past.onLastPage(), past.hasPages()]).toEqual([true, true]);
        expect([all.onLastPage(), all.hasPages()]).toEqual([true, false]);
    });

    it("is made with a page below 1 as page 1, and refuses a page size below 1", () => {
        for (const current of [0, -1, -20]) {
            const page = new Paginator(["GB", "IE"], 2, current);

            expect([page.currentPage, page.firstItem(), page.onFirstPage(), page.previousPageUrl()]).toEqual([1, 1, true, null]);
        }

        for (const perPage of [0, -5]) {
            expect(() => new Paginator(["GB"], perPage)).toThrow(
                `Paginator needs a page size (perPage) of 1 or more, as a whole number; it was given ${perPage}.`
            );
        }
    });

    it("withPath(), appends(), fragment() and url(); through() maps in place and keeps them and the next page", async () => {
        await seed();

        const page = (await Country.query().orderBy("id").simplePaginate(5, 2)).withPath("/countries").appends({ sort: "id" }).fragment("list");
        const mapped = page.through((country, index) => `${index}:${country.code}`);

        expect(mapped).toBe(page);
        expect(page.url(0)).toBe("/countries?sort=id&page=1#list");
        expect(mapped.items()).toEqual(["0:IT", "1:DE", "2:NL", "3:BE", "4:DK"]);
        expect([mapped.hasMorePages(), mapped.currentPage, mapped.firstItem()]).toEqual([true, 2, 6]);
        expect([mapped.previousPageUrl(), mapped.nextPageUrl()]).toEqual(["/countries?sort=id&page=1#list", "/countries?sort=id&page=3#list"]);
    });
});

describe("CursorPaginator", () => {
    it("pages forwards to the last page, and back with the previous cursor", async () => {
        await seed();

        const first = await Country.query().orderBy("id").cursorPaginate(5);

        expect(codes(first.items())).toEqual(["GB", "IE", "FR", "ES", "PT"]);
        expect([first.onFirstPage(), first.hasMorePages(), first.previousPageUrl()]).toEqual([true, true, null]);
        expect(first.nextPageUrl()).toBe(`/?cursor=${first.nextCursor()!.encode()}`);

        const second = await Country.query().orderBy("id").cursorPaginate(5, first.nextCursor());
        const last = await Country.query().orderBy("id").cursorPaginate(5, second.nextCursor());

        expect(codes(second.items())).toEqual(["IT", "DE", "NL", "BE", "DK"]);
        expect(second.onFirstPage()).toBe(false);
        expect(codes(last.items())).toEqual(["NO", "SE"]);
        expect([last.hasMorePages(), last.nextCursor(), last.nextPageUrl()]).toEqual([false, null, null]);

        // back from the last page: the cursor points at the items before it
        const previous = last.previousCursor()!;

        expect(previous.pointsToPreviousItems()).toBe(true);

        const back = await expectSql(() => Country.query().orderBy("id").cursorPaginate(5, previous), {
            all: 'select "countries".* from "countries" where "id" < ? order by "id" desc limit ?',
            mssql: 'select top(6) "countries".* from "countries" where "id" < ? order by "id" desc'
        });

        expect(codes(back.items())).toEqual(["IT", "DE", "NL", "BE", "DK"]);
        expect([back.onFirstPage(), back.hasMorePages()]).toEqual([false, true]);
    });

    it("an empty result has no cursors and no links", async () => {
        await seed();

        const page = await Country.where("code", "XX").cursorPaginate(5);

        expect([page.isEmpty(), page.isNotEmpty(), page.onFirstPage(), page.hasMorePages()]).toEqual([true, false, true, false]);
        expect([page.nextCursor(), page.previousCursor(), page.nextPageUrl(), page.previousPageUrl()]).toEqual([null, null, null, null]);
    });

    it("its links carry the cursor name, path, query values and fragment; url(null) is no link", async () => {
        await seed();

        const page = (await Country.query().orderBy("id").cursorPaginate(5, null, { cursorName: "after", path: "/countries" }))
            .appends("sort", "id")
            .fragment("list");
        const next = page.nextCursor()!;

        expect(page.nextPageUrl()).toBe(`/countries?sort=id&after=${next.encode()}#list`);
        expect(page.url(next)).toBe(page.nextPageUrl());
        expect(page.url(null)).toBeNull();
        expect(page.withPath("/places").nextPageUrl()).toBe(`/places?sort=id&after=${next.encode()}#list`);
    });

    it("onLastPage() and hasPages(): the first page with more after it, the last page, and one page in all", async () => {
        await seed();

        const first = await Country.query().orderBy("id").cursorPaginate(5);
        const second = await Country.query().orderBy("id").cursorPaginate(5, first.nextCursor());
        const last = await Country.query().orderBy("id").cursorPaginate(5, second.nextCursor());
        const all = await Country.query().orderBy("id").cursorPaginate(20);
        const none = await Country.where("code", "XX").cursorPaginate(5);

        expect([first.onLastPage(), first.hasPages()]).toEqual([false, true]);
        expect([second.onLastPage(), second.hasPages()]).toEqual([false, true]);
        expect([last.onLastPage(), last.hasPages()]).toEqual([true, true]);
        expect([all.onLastPage(), all.hasPages()]).toEqual([true, false]);
        expect([none.onLastPage(), none.hasPages()]).toEqual([true, false]);
    });

    it("refuses a page size below 1", () => {
        for (const perPage of [0, -5]) {
            expect(() => new CursorPaginator(["GB"], perPage, null, { next: null, previous: null, hasMore: false })).toThrow(
                `CursorPaginator needs a page size (perPage) of 1 or more, as a whole number; it was given ${perPage}.`
            );
        }
    });

    it("through() maps each item of the page in place and returns the page, its cursors and links kept", async () => {
        await seed();

        const first = await Country.query().orderBy("id").cursorPaginate(5);
        const second = (await Country.query().orderBy("id").cursorPaginate(5, first.nextCursor())).fragment("list");
        const mapped = second.through((country, index) => `${index}:${country.code}`);

        expect(mapped).toBe(second);
        expect(mapped.items()).toEqual(["0:IT", "1:DE", "2:NL", "3:BE", "4:DK"]);
        expect([mapped.nextPageUrl(), mapped.previousPageUrl()]).toEqual([second.nextPageUrl(), second.previousPageUrl()]);
        expect(mapped.nextPageUrl()).toMatch(/#list$/);
        expect(mapped.onFirstPage()).toBe(false);
    });
});

describe("Cursor", () => {
    it("parameter() gives an order column's value, and names the one it doesn't have", () => {
        const cursor = new Cursor({ id: 7, name: "Germany", deleted_at: null });

        expect(cursor.parameter("id")).toBe(7);
        expect(cursor.parameter("deleted_at")).toBeNull();
        expect(() => cursor.parameter("code")).toThrow("Unable to find parameter [code] in pagination item.");
    });

    it("pointsToPreviousItems() is true for a cursor that pages backwards", () => {
        expect(new Cursor({ id: 7 }).pointsToPreviousItems()).toBe(false);
        expect(new Cursor({ id: 7 }, true).pointsToPreviousItems()).toBe(false);
        expect(new Cursor({ id: 7 }, false).pointsToPreviousItems()).toBe(true);
    });

    it("fromEncoded() reads back what encode() wrote: values, a date and the direction", () => {
        const at = new Date("2026-11-28T09:30:15.250Z");
        const cursor = new Cursor({ id: 7, name: "Anna & Bella", deleted_at: null, created_at: at }, false);

        const back = Cursor.fromEncoded(cursor.encode())!;

        expect(cursor.encode()).toMatch(/^[A-Za-z0-9_-]+$/);
        expect([back.parameter("id"), back.parameter("name"), back.parameter("deleted_at")]).toEqual([7, "Anna & Bella", null]);
        expect(back.parameter("created_at")).toBeInstanceOf(Date);
        expect((back.parameter("created_at") as Date).getTime()).toBe(at.getTime());
        expect(back.pointsToPreviousItems()).toBe(true);
    });

    it("fromEncoded() gives null for no text and for text that isn't an encoded cursor", () => {
        expect(Cursor.fromEncoded(null)).toBeNull();
        expect(Cursor.fromEncoded(undefined)).toBeNull();
        expect(Cursor.fromEncoded("")).toBeNull();
        expect(Cursor.fromEncoded("not a cursor")).toBeNull();
        expect(Cursor.fromEncoded(Buffer.from("{broken").toString("base64url"))).toBeNull();
        expect(Cursor.fromEncoded(Buffer.from("null").toString("base64url"))).toBeNull();
    });

    it("fromEncoded() gives null for JSON that isn't an object with a true or false _pointsToNextItems", () => {
        const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

        for (const value of [123, "GB", true, [1, 2], { id: 5 }, { id: 5, _pointsToNextItems: "yes" }, { _pointsToNextItems: null }]) {
            expect(Cursor.fromEncoded(encode(value))).toBeNull();
        }

        expect(Cursor.fromEncoded(encode({ id: 5, _pointsToNextItems: true }))?.parameter("id")).toBe(5);
        expect(Cursor.fromEncoded(encode({ _pointsToNextItems: false }))?.pointsToPreviousItems()).toBe(true);
    });

    it("cursorPaginate() reads a cursor that isn't one as no cursor: the first page", async () => {
        await seed();

        const page = await Country.query().orderBy("id").cursorPaginate(5, "not a cursor");

        expect(page.cursor).toBeNull();
        expect(codes(page.items())).toEqual(["GB", "IE", "FR", "ES", "PT"]);

        for (const text of [Buffer.from("123").toString("base64url"), Buffer.from('{"name":"Anna"}').toString("base64url")]) {
            const other = await Country.query().orderBy("id").cursorPaginate(5, text);

            expect(other.cursor).toBeNull();
            expect(codes(other.items())).toEqual(["GB", "IE", "FR", "ES", "PT"]);
        }
    });
});

describe("resolvers", () => {
    it("resolveCurrentPage() is 1 without a resolver, and for anything a resolver gives that isn't a page", () => {
        expect(AbstractPaginator.resolveCurrentPage()).toBe(1);

        for (const value of [0, -1, 2.5, Number.NaN, "abc", "", undefined]) {
            AbstractPaginator.currentPageResolver(() => value as number);

            expect(AbstractPaginator.resolveCurrentPage()).toBe(1);
        }

        AbstractPaginator.currentPageResolver(() => "3" as unknown as number);

        expect(AbstractPaginator.resolveCurrentPage()).toBe(3);
    });

    it("currentPageResolver(): paginate() without a page asks it, with the page's name", async () => {
        await seed();
        const asked: string[] = [];
        AbstractPaginator.currentPageResolver((name) => {
            asked.push(name);

            return name === "p" ? 3 : 2;
        });

        const page = await Country.query().orderBy("id").paginate(5);
        const named = await Country.query().orderBy("id").simplePaginate(5, undefined, { pageName: "p" });
        const given = await Country.query().orderBy("id").paginate(5, 1);

        expect([page.currentPage, codes(page.items())[0]]).toEqual([2, "IT"]);
        expect([named.currentPage, codes(named.items())]).toEqual([3, ["NO", "SE"]]);
        expect(named.nextPageUrl()).toBeNull();
        expect(named.previousPageUrl()).toBe("/?p=2");
        expect(given.currentPage).toBe(1);
        expect(asked).toEqual(["page", "p"]);
    });

    it("currentPathResolver(): the path of every page made after it, unless the page is given one", async () => {
        await seed();
        AbstractPaginator.currentPathResolver(() => "https://example.com/countries");

        const page = await Country.query().orderBy("id").paginate(5, 1);
        const cursor = await Country.query().orderBy("id").cursorPaginate(5);
        const own = await Country.query().orderBy("id").paginate(5, 1, { path: "/mine" });

        expect(page.path).toBe("https://example.com/countries");
        expect(page.nextPageUrl()).toBe("https://example.com/countries?page=2");
        expect(cursor.nextPageUrl()).toMatch(/^https:\/\/example\.com\/countries\?cursor=/);
        expect(own.nextPageUrl()).toBe("/mine?page=2");
    });

    it("currentCursorResolver(): cursorPaginate() without a cursor asks it, with the cursor's name", async () => {
        await seed();
        const after = new Cursor({ id: 5 }).encode();
        const asked: string[] = [];
        AbstractPaginator.currentCursorResolver((name) => {
            asked.push(name);

            return name === "after" ? after : null;
        });

        expect(AbstractPaginator.resolveCurrentCursor("after")).toBe(after);
        expect(AbstractPaginator.resolveCurrentCursor()).toBeNull();

        const page = await Country.query().orderBy("id").cursorPaginate(5, undefined, { cursorName: "after" });
        const plain = await Country.query().orderBy("id").cursorPaginate(5);

        expect(codes(page.items())).toEqual(["IT", "DE", "NL", "BE", "DK"]);
        expect(page.cursor?.parameter("id")).toBe(5);
        expect(codes(plain.items())).toEqual(["GB", "IE", "FR", "ES", "PT"]);
        expect(asked).toEqual(["after", "cursor", "after", "cursor"]);
    });

    it("resolveCurrentCursor() is null without a resolver", () => {
        expect(AbstractPaginator.resolveCurrentCursor()).toBeNull();
        expect(AbstractPaginator.resolveCurrentCursor("after")).toBeNull();
    });
});
