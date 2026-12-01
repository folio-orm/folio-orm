import { afterEach, describe, expect, it } from "vitest";
import { column, Collection, Model, Pivot, type BelongsToMany, type PivotQuery } from "folio-orm";
import { dialect, useDatabase } from "#tests/support/db";
import { kysely, names, schema, sleep, useOwnTables } from "#tests/support/helpers";
import { Post, Role, RoleUser, Tag, User } from "#tests/support/models";
import { expectSql, sqlOf } from "#tests/support/sql";

useDatabase();

/*
 * Pivot relations' definition options and the Pivot class: the pivot table and its keys (given, and by the naming
 * convention), the pivot's name (as), filters on pivot columns (wherePivot and its variants, withPivotValue) in reads,
 * eager loads, whereHas, counts and the pivot writes, orderByPivot, withTimestamps with columns of its own, a pivot
 * class of your own (using), allRelatedIds and newPivot; and the Pivot class's fromRawAttributes, forTable,
 * pivotParent and the keys a pivot knows.
 */

/** A football club. */
class Club extends Model.define("clubs", {
    id: column.id(),
    name: column.string().fillable()
}) {
    /** The link's pivot row, loaded with a club through a player's relations. */
    declare pivot: Pivot & Record<string, unknown>;
    /** The same pivot row under the name `as("deal")` gives it. */
    declare deal: Pivot & Record<string, unknown>;
    declare players: Collection<Player>;

    /**
     * The club's players, the pivot table and its keys left to the naming convention.
     */
    relations() {
        return { players: this.belongsToMany(() => Player) };
    }
}

/** One link of club_player as a model of its own: its events fire when a link is attached or detached. */
class Contract extends Pivot.table("club_player" as never) {}

/** One link of club_player whose shirt number is hidden from its JSON. */
class Signing extends Pivot.table("club_player" as never) {
    static override hidden = ["shirt"];
}

/** A footballer, linked to clubs through club_player (player_id, club_id, position, squad, shirt, signed_at, renewed_at). */
class Player extends Model.define("players", {
    id: column.id(),
    name: column.string().fillable()
}) {
    declare clubs: Collection<Club>;
    declare squad: Collection<Club>;
    declare keepers: Collection<Club>;
    declare notKeepers: Collection<Club>;
    declare unassigned: Collection<Club>;
    declare defenders: Collection<Club>;
    declare outfield: Collection<Club>;
    declare nobody: Collection<Club>;
    declare everybody: Collection<Club>;
    declare starters: Collection<Club>;
    declare numbered: Collection<Club>;
    declare unnumbered: Collection<Club>;
    declare firstTeam: Collection<Club>;
    declare deals: Collection<Club>;
    declare contracts: Collection<Club>;
    declare keeperContracts: Collection<Club>;
    declare signings: Collection<Club>;

    /**
     * The player's clubs, through every kind of pivot filter and option.
     */
    relations() {
        return {
            clubs: this.belongsToMany(() => Club),
            squad: this.links().withPivot("position", "shirt"),
            keepers: this.links().wherePivot("position", "keeper"),
            notKeepers: this.links().wherePivot("position", "!=", "keeper"),
            unassigned: this.links().wherePivot("position", null),
            defenders: this.links().wherePivotIn("position", ["back", "keeper"]),
            outfield: this.links().wherePivotNotIn("position", ["keeper"]),
            nobody: this.links().wherePivotIn("position", []),
            everybody: this.links().wherePivotNotIn("position", []),
            starters: this.links().wherePivotBetween("shirt", [1, 11]).orderByPivot("shirt", "desc"),
            numbered: this.links().wherePivotNotNull("shirt"),
            unnumbered: this.links().wherePivotNull("shirt"),
            firstTeam: this.links().withPivotValue("squad", "first").withPivot("shirt"),
            deals: this.links().withTimestamps("signed_at", "renewed_at").as("deal"),
            contracts: this.links().using(Contract).withPivot("position"),
            keeperContracts: this.links().using(Contract).wherePivot("position", "keeper"),
            signings: this.links().using(Signing).withPivot("position", "shirt")
        };
    }

    /**
     * A relation to clubs through club_player, this file's own table.
     */
    protected links() {
        return this.belongsToMany(() => Club, "club_player", "player_id", "club_id");
    }
}

useOwnTables(["clubs", "players", "club_player"], async () => {
    await schema().create("clubs", (t) => {
        t.id();
        t.string("name");
    });
    await schema().create("players", (t) => {
        t.id();
        t.string("name");
    });
    await schema().create("club_player", (t) => {
        t.integer("player_id");
        t.integer("club_id");
        t.string("position", 20).nullable();
        t.string("squad", 20).nullable();
        t.integer("shirt").nullable();
        t.timestamp("signed_at").nullable();
        t.timestamp("renewed_at").nullable();
    });
});

afterEach(() => {
    Contract.flushEventListeners();
});

/**
 * Anna, Bella and Chris, and the clubs Arsenal, Brentford, Chelsea, Derby and Everton.
 */
async function people() {
    const anna = await Player.create({ name: "Anna" });
    const bella = await Player.create({ name: "Bella" });
    const chris = await Player.create({ name: "Chris" });
    const arsenal = await Club.create({ name: "Arsenal" });
    const brentford = await Club.create({ name: "Brentford" });
    const chelsea = await Club.create({ name: "Chelsea" });
    const derby = await Club.create({ name: "Derby" });
    const everton = await Club.create({ name: "Everton" });

    return { anna, bella, chris, arsenal, brentford, chelsea, derby, everton };
}

/**
 * The people, linked: Anna keeps goal at Arsenal (shirt 1), plays at the back for Brentford (5), up front for Chelsea
 * (20), and has no position or shirt at Derby; Bella plays at the back for Chelsea (2) and keeps goal at Arsenal (12).
 * Chris has no clubs.
 */
async function linked() {
    const seeded = await people();
    const { anna, bella, arsenal, brentford, chelsea, derby } = seeded;

    await anna.related("squad").attach({
        [arsenal.id]: { position: "keeper", shirt: 1 },
        [brentford.id]: { position: "back", shirt: 5 },
        [chelsea.id]: { position: "striker", shirt: 20 },
        [derby.id]: {}
    });
    await bella.related("squad").attach({ [chelsea.id]: { position: "back", shirt: 2 }, [arsenal.id]: { position: "keeper", shirt: 12 } });

    return seeded;
}

/**
 * Every row of club_player, in a fixed order, with the columns a test looks at.
 */
async function pivotRows() {
    const rows = (await kysely()
        .selectFrom("club_player" as never)
        .select(["player_id", "club_id", "position", "squad", "shirt"] as never[])
        .orderBy("player_id" as never)
        .orderBy("club_id" as never)
        .execute()) as { player_id: number; club_id: number; position: string | null; squad: string | null; shirt: number | null }[];

    return rows.map((row) => ({ ...row, player_id: Number(row.player_id), club_id: Number(row.club_id) }));
}

/**
 * The names of a list of models, in the order given.
 */
function inOrder(rows: readonly { name: string }[]): string[] {
    return rows.map((row) => row.name);
}

/**
 * Some keys as numbers, sorted.
 */
function ids(values: readonly (string | number)[]): number[] {
    return values.map(Number).sort((a, b) => a - b);
}

/**
 * Wait long enough for a later timestamp (MySQL's datetime keeps whole seconds).
 */
function tick(): Promise<void> {
    return sleep(dialect === "mysql" ? 1100 : 20);
}

describe("the pivot table and its keys", () => {
    it("follow the naming convention when they are left out, from either side", async () => {
        const fromPlayer = Player.relation("clubs") as BelongsToMany;
        const fromClub = Club.relation("players") as BelongsToMany;

        expect([fromPlayer.table, fromPlayer.foreignPivotKey, fromPlayer.relatedPivotKey]).toEqual(["club_player", "player_id", "club_id"]);
        expect([fromPlayer.parentKey, fromPlayer.relatedKey, fromPlayer.accessorName]).toEqual(["id", "id", "pivot"]);
        expect([fromClub.table, fromClub.foreignPivotKey, fromClub.relatedPivotKey]).toEqual(["club_player", "club_id", "player_id"]);

        const { anna, arsenal } = await people();
        await anna.related("clubs").attach(arsenal.id);

        const clubs = await expectSql(
            () => anna.related("clubs").get(),
            'select "clubs".*, "club_player"."player_id" as "pivot_player_id", "club_player"."club_id" as "pivot_club_id" from "clubs" inner join "club_player" on "club_player"."club_id" = "clubs"."id" where "club_player"."player_id" = ?'
        );
        expect(inOrder(clubs)).toEqual(["Arsenal"]);
        expect(names((await Club.with("players").findOrFail(arsenal.id)).players)).toEqual(["Anna"]);
    });

    it("are the ones given, and as() names the pivot on each model", async () => {
        const roles = User.relation("roles") as BelongsToMany;
        const users = Role.relation("users") as BelongsToMany;

        expect([roles.table, roles.foreignPivotKey, roles.relatedPivotKey, roles.parentKey, roles.relatedKey]).toEqual([
            "role_user",
            "user_id",
            "role_id",
            "id",
            "id"
        ]);
        expect([users.foreignPivotKey, users.relatedPivotKey]).toEqual(["role_id", "user_id"]);
        expect((Player.relation("deals") as BelongsToMany).accessorName).toBe("deal");

        const { anna, arsenal } = await people();
        await anna.related("deals").attach(arsenal.id);

        const [loaded] = (await Player.with("deals").findOrFail(anna.id)).deals;
        expect(loaded!.deal.getAttribute("club_id")).toBe(arsenal.id);
        expect(loaded!.relationLoaded("pivot")).toBe(false);

        const json = loaded!.toArray();
        expect(Object.keys(json).sort()).toEqual(["deal", "id", "name"]);
        expect(json.deal).toMatchObject({ player_id: anna.id, club_id: arsenal.id });
    });
});

describe("filters on pivot columns", () => {
    it("wherePivot with a value, with an operator, and with null", async () => {
        const { anna } = await linked();

        const keepers = await expectSql(
            () => anna.related("keepers").get(),
            'select "clubs".*, "club_player"."player_id" as "pivot_player_id", "club_player"."club_id" as "pivot_club_id" from "clubs" inner join "club_player" on "club_player"."club_id" = "clubs"."id" where "club_player"."position" = ? and "club_player"."player_id" = ?'
        );
        expect(names(keepers)).toEqual(["Arsenal"]);

        // a null position is neither "keeper" nor anything else, as SQL compares it
        expect(names(await anna.related("notKeepers").get())).toEqual(["Brentford", "Chelsea"]);

        await expectSql(
            () => anna.related("unassigned").get(),
            'select "clubs".*, "club_player"."player_id" as "pivot_player_id", "club_player"."club_id" as "pivot_club_id" from "clubs" inner join "club_player" on "club_player"."club_id" = "clubs"."id" where "club_player"."position" is null and "club_player"."player_id" = ?'
        );
        expect(names(await anna.related("unassigned").get())).toEqual(["Derby"]);
    });

    it("wherePivotIn and wherePivotNotIn, an empty list matching nothing and everything", async () => {
        const { anna } = await linked();

        expect(names(await anna.related("defenders").get())).toEqual(["Arsenal", "Brentford"]);
        expect(names(await anna.related("outfield").get())).toEqual(["Brentford", "Chelsea"]);

        const nobody = await expectSql(
            () => anna.related("nobody").get(),
            'select "clubs".*, "club_player"."player_id" as "pivot_player_id", "club_player"."club_id" as "pivot_club_id" from "clubs" inner join "club_player" on "club_player"."club_id" = "clubs"."id" where 0 = 1 and "club_player"."player_id" = ?'
        );
        expect(nobody).toHaveLength(0);

        const everybody = await expectSql(
            () => anna.related("everybody").get(),
            'select "clubs".*, "club_player"."player_id" as "pivot_player_id", "club_player"."club_id" as "pivot_club_id" from "clubs" inner join "club_player" on "club_player"."club_id" = "clubs"."id" where 1 = 1 and "club_player"."player_id" = ?'
        );
        expect(names(everybody)).toEqual(["Arsenal", "Brentford", "Chelsea", "Derby"]);
    });

    it("wherePivotBetween, wherePivotNull and wherePivotNotNull; orderByPivot sorts every load", async () => {
        const { anna } = await linked();

        const starters = await expectSql(
            () => anna.related("starters").get(),
            'select "clubs".*, "club_player"."player_id" as "pivot_player_id", "club_player"."club_id" as "pivot_club_id" from "clubs" inner join "club_player" on "club_player"."club_id" = "clubs"."id" where "club_player"."shirt" between ? and ? and "club_player"."player_id" = ? order by "club_player"."shirt" desc'
        );
        expect(inOrder(starters)).toEqual(["Brentford", "Arsenal"]);

        expect(names(await anna.related("numbered").get())).toEqual(["Arsenal", "Brentford", "Chelsea"]);
        expect(names(await anna.related("unnumbered").get())).toEqual(["Derby"]);
    });

    it("hold in eager loads of many parents, in whereHas and in counts", async () => {
        await linked();

        const players = await Player.with("keepers", "starters").withCount("keepers", "starters").orderBy("name").get();
        expect(
            players.map((p) => [p.name, inOrder(p.keepers), inOrder(p.starters), p.getAttribute("keepers_count"), p.getAttribute("starters_count")])
        ).toEqual([
            ["Anna", ["Arsenal"], ["Brentford", "Arsenal"], 1, 2],
            ["Bella", ["Arsenal"], ["Chelsea"], 1, 1],
            ["Chris", [], [], 0, 0]
        ]);

        // Bella's link to Arsenal has shirt 12, outside the starters' range
        expect(names(await Player.whereHas("starters", (q) => q.where("clubs.name", "Arsenal")).get())).toEqual(["Anna"]);
        expect(names(await Player.doesntHave("keepers").get())).toEqual(["Chris"]);

        await expectSql(
            () => Player.whereHas("keepers").get(),
            'select "players".* from "players" where exists (select 1 from "clubs" inner join "club_player" on "club_player"."club_id" = "clubs"."id" where "club_player"."position" = ? and "club_player"."player_id" = "players"."id")'
        );
    });

    it("on a relation query: wherePivot, orWherePivot and the others, inside the parent's links", async () => {
        const { anna } = await linked();

        expect(names(await anna.related("squad").wherePivot("shirt", ">", 1).get())).toEqual(["Brentford", "Chelsea"]);
        expect(names(await anna.related("squad").wherePivot("position", null).get())).toEqual(["Derby"]);

        // Bella's back link to Chelsea stays out: the or is grouped after Anna's key
        const either = await expectSql(
            () => anna.related("squad").wherePivot("position", "keeper").orWherePivot("position", "back").get(),
            'select "clubs".*, "club_player"."player_id" as "pivot_player_id", "club_player"."club_id" as "pivot_club_id", "club_player"."position" as "pivot_position", "club_player"."shirt" as "pivot_shirt" from "clubs" inner join "club_player" on "club_player"."club_id" = "clubs"."id" where "club_player"."player_id" = ? and ("club_player"."position" = ? or "club_player"."position" = ?)'
        );
        expect(names(either)).toEqual(["Arsenal", "Brentford"]);

        expect(names(await anna.related("squad").wherePivotIn("position", ["back", "striker"]).get())).toEqual(["Brentford", "Chelsea"]);
        expect(await anna.related("squad").wherePivotIn("position", []).count()).toBe(0);
        expect(names(await anna.related("squad").wherePivotNotIn("position", ["keeper"]).get())).toEqual(["Brentford", "Chelsea"]);
        expect(names(await anna.related("squad").wherePivotNull("shirt").get())).toEqual(["Derby"]);
        expect(names(await anna.related("squad").wherePivotBetween("shirt", [2, 10]).get())).toEqual(["Brentford"]);

        const sorted = await anna.related("squad").wherePivotNotNull("shirt").orderByPivot("shirt", "desc").get();
        expect(sorted.map((club) => [club.name, club.pivot.shirt])).toEqual([
            ["Chelsea", 20],
            ["Brentford", 5],
            ["Arsenal", 1]
        ]);
    });
});

describe("pivot filters in relation closures", () => {
    it("wherePivot and its variants filter inside whereHas, has, orWhereHas and whereDoesntHave closures", async () => {
        await linked();

        // Anna holds Arsenal's shirt 1, Brentford's 5 and Chelsea's 20; Bella holds Chelsea's 2 and Arsenal's 12
        expect(
            names(
                await Player.query()
                    .whereHas("squad", (q: PivotQuery) => q.wherePivotBetween("shirt", [10, 15]))
                    .get()
            )
        ).toEqual(["Bella"]);
        expect(
            names(
                await Player.query()
                    .whereHas("squad", (q: PivotQuery) => q.wherePivotNull("shirt"))
                    .get()
            )
        ).toEqual(["Anna"]);
        expect(
            names(
                await Player.query()
                    .has("squad", ">=", 2, (q: PivotQuery) => q.wherePivotNotNull("shirt"))
                    .get()
            )
        ).toEqual(["Anna", "Bella"]);
        expect(
            names(
                await Player.query()
                    .has("squad", ">=", 3, (q: PivotQuery) => q.wherePivotNotNull("shirt"))
                    .get()
            )
        ).toEqual(["Anna"]);
        expect(
            names(
                await Player.query()
                    .whereDoesntHave("squad", (q: PivotQuery) => q.wherePivot("position", "keeper"))
                    .get()
            )
        ).toEqual(["Chris"]);
        expect(
            names(
                await Player.where("name", "Chris")
                    .orWhereHas("squad", (q: PivotQuery) => q.wherePivotIn("position", ["striker"]).orWherePivot("shirt", 12))
                    .get()
            )
        ).toEqual(["Anna", "Bella", "Chris"]);
        expect(
            names(
                await Player.query()
                    .whereHas("squad", (q: PivotQuery) => q.wherePivotNotIn("position", ["keeper", "back", "striker"]))
                    .get()
            )
        ).toEqual([]);

        // an orWherePivot first, and a pivot filter in a where group inside the closure, stay inside the parent's links
        expect(
            names(
                await Player.query()
                    .whereHas("squad", (q: PivotQuery) => q.orWherePivot("shirt", 12))
                    .get()
            )
        ).toEqual(["Bella"]);
        expect(
            names(
                await Player.query()
                    .whereHas("squad", (q: PivotQuery) => q.where((g) => g.wherePivot("shirt", 20).orWherePivot("shirt", 12)))
                    .get()
            )
        ).toEqual(["Anna", "Bella"]);
    });

    it("send the SQL of naming the pivot column in full", async () => {
        await linked();

        const sql = (q: { toSql(): string }) => q.toSql();

        expect(sql(Player.query().whereHas("squad", (q: PivotQuery) => q.wherePivotNull("shirt")))).toBe(
            sql(Player.query().whereHas("squad", (q) => q.whereNull("club_player.shirt" as never)))
        );
        expect(sql(Player.query().withCount({ squad: (q: PivotQuery) => q.wherePivot("shirt", ">", 3) }))).toBe(
            sql(Player.query().withCount({ squad: (q) => q.where("club_player.shirt" as never, ">", 3 as never) }))
        );
    });

    it("filter inside withCount, withExists, withSum and eager-load closures, and through a nested path", async () => {
        const { arsenal, brentford, chelsea } = await linked();

        const players = await Player.query()
            .withCount({ squad: (q: PivotQuery) => q.wherePivotNull("shirt").orWherePivot("shirt", ">", 10) })
            .withExists({ squad: (q: PivotQuery) => q.wherePivot("position", "keeper") })
            .withSum({ squad: (q: PivotQuery) => q.wherePivotBetween("shirt", [1, 5]) }, "id")
            .with({ squad: (q: PivotQuery) => q.wherePivotNotNull("shirt").orderByPivot("shirt") })
            .orderBy("name")
            .get();

        expect(players.map((p) => [p.name, p.getAttribute("squad_count"), Boolean(p.getAttribute("squad_exists")), inOrder(p.squad)])).toEqual([
            ["Anna", 2, true, ["Arsenal", "Brentford", "Chelsea"]],
            ["Bella", 1, true, ["Chelsea", "Arsenal"]],
            ["Chris", 0, false, []]
        ]);
        expect(players.map((p) => p.getAttribute("squad_sum_id"))).toEqual([arsenal.id + brentford.id, chelsea.id, null]);

        // the clubs of a player who holds a shirt past 10 somewhere: Anna (20 at Chelsea) and Bella (12 at Arsenal)
        expect(
            names(
                await Club.query()
                    .whereHas("players.clubs", (q: PivotQuery) => q.wherePivot("shirt" as never, ">", 10))
                    .get()
            )
        ).toEqual(["Arsenal", "Brentford", "Chelsea", "Derby"]);
    });
});

describe("pivot writes through a filtered definition", () => {
    it("detach removes only the links inside the filter", async () => {
        const { anna, bella, brentford, chelsea } = await linked();

        expect(await anna.related("keepers").detach()).toBe(1);
        expect(names(await anna.related("clubs").get())).toEqual(["Brentford", "Chelsea", "Derby"]);

        // Chelsea is Anna's striker link, outside the defenders
        expect(await anna.related("defenders").detach([brentford.id, chelsea.id])).toBe(1);
        expect(names(await anna.related("clubs").get())).toEqual(["Chelsea", "Derby"]);

        expect(names(await bella.related("clubs").get())).toEqual(["Arsenal", "Chelsea"]);
    });

    it("sync and toggle see only the links inside the filter, and attach without writing it", async () => {
        const { anna, arsenal, brentford, derby, everton } = await linked();

        const synced = await anna.related("starters").sync([everton.id]);
        expect({ ...synced, detached: ids(synced.detached) }).toEqual({
            attached: [everton.id],
            detached: ids([arsenal.id, brentford.id]),
            updated: []
        });

        // Everton was linked with no shirt, so it isn't a starter; Chelsea and Derby were never touched
        expect(await anna.related("starters").count()).toBe(0);
        expect(names(await anna.related("clubs").get())).toEqual(["Chelsea", "Derby", "Everton"]);

        const toggled = await anna.related("unnumbered").toggle([derby.id, arsenal.id]);
        expect(toggled).toEqual({ attached: [arsenal.id], detached: [derby.id] });
        expect(names(await anna.related("clubs").get())).toEqual(["Arsenal", "Chelsea", "Everton"]);
    });

    it("updateExistingPivot leaves a link outside the filter alone", async () => {
        const { anna, arsenal, brentford } = await linked();

        expect(await anna.related("keepers").updateExistingPivot(brentford.id, { shirt: 99 })).toBe(0);
        expect(await anna.related("keepers").updateExistingPivot(arsenal.id, { shirt: 13 })).toBe(1);

        const shirts = (await pivotRows()).filter((row) => row.player_id === anna.id).map((row) => row.shirt);
        expect(shirts).toEqual([13, 5, 20, null]);
    });

    it("allRelatedIds gives the linked keys inside the filter", async () => {
        const { anna, chris, arsenal, brentford, chelsea, derby } = await linked();

        expect(ids(await anna.related("clubs").allRelatedIds())).toEqual(ids([arsenal.id, brentford.id, chelsea.id, derby.id]));

        const keepers = await expectSql(
            () => anna.related("keepers").allRelatedIds(),
            'select "club_id" from "club_player" where "player_id" = ? and "club_player"."position" = ?'
        );
        expect(ids(keepers)).toEqual([arsenal.id]);

        expect(ids(await anna.related("defenders").allRelatedIds())).toEqual(ids([arsenal.id, brentford.id]));
        expect(await anna.related("nobody").allRelatedIds()).toEqual([]);
        expect(await chris.related("clubs").allRelatedIds()).toEqual([]);
    });
});

describe("pivot writes through a relation query's pivot filters", () => {
    it("detach removes only the links the query's wherePivot keeps", async () => {
        const { anna, bella, brentford, chelsea } = await linked();

        const count = await expectSql(
            () => anna.related("squad").wherePivot("position", "keeper").detach(),
            'delete from "club_player" where "player_id" = ? and "club_player"."position" = ?'
        );
        expect(count).toBe(1);
        expect(names(await anna.related("clubs").get())).toEqual(["Brentford", "Chelsea", "Derby"]);

        // Chelsea is Anna's striker link, outside the filter
        expect(await anna.related("squad").wherePivotIn("position", ["back", "keeper"]).detach([brentford.id, chelsea.id])).toBe(1);
        expect(names(await anna.related("clubs").get())).toEqual(["Chelsea", "Derby"]);

        expect(names(await bella.related("clubs").get())).toEqual(["Arsenal", "Chelsea"]);
    });

    it("an orWherePivot stays inside the parent's links, and the definition's filter holds too", async () => {
        const { anna, bella } = await linked();

        // Bella keeps goal at Arsenal and plays at the back for Chelsea: neither link is Anna's
        const count = await expectSql(
            () => anna.related("squad").wherePivot("position", "keeper").orWherePivot("position", "back").detach(),
            'delete from "club_player" where "player_id" = ? and ("club_player"."position" = ? or "club_player"."position" = ?)'
        );
        expect(count).toBe(2);
        expect(names(await anna.related("clubs").get())).toEqual(["Chelsea", "Derby"]);
        expect(names(await bella.related("clubs").get())).toEqual(["Arsenal", "Chelsea"]);

        // the numbered links are Chelsea's, and the definition keeps only the unnumbered: nothing is both
        expect(await anna.related("unnumbered").wherePivotNotNull("shirt").detach()).toBe(0);
        expect(names(await anna.related("clubs").get())).toEqual(["Chelsea", "Derby"]);
    });

    it("sync, toggle and allRelatedIds see only the links the query keeps", async () => {
        const { anna, arsenal, brentford, chelsea, derby, everton } = await linked();

        expect(ids(await anna.related("squad").wherePivotNotNull("shirt").allRelatedIds())).toEqual(ids([arsenal.id, brentford.id, chelsea.id]));

        // Derby has no shirt, so the sync leaves it alone
        const synced = await anna.related("squad").wherePivotNotNull("shirt").sync([chelsea.id]);
        expect({ ...synced, detached: ids(synced.detached) }).toEqual({ attached: [], detached: ids([arsenal.id, brentford.id]), updated: [] });
        expect(names(await anna.related("clubs").get())).toEqual(["Chelsea", "Derby"]);

        // Chelsea is Anna's striker link, so the toggle detaches it; Derby, outside the filter, stays
        const toggled = await anna.related("squad").wherePivot("position", "striker").toggle([chelsea.id, everton.id]);
        expect(toggled).toEqual({ attached: [everton.id], detached: [chelsea.id] });
        expect(ids(await anna.related("clubs").allRelatedIds())).toEqual(ids([derby.id, everton.id]));
    });

    it("updateExistingPivot leaves a link outside the query's filter alone", async () => {
        const { anna, arsenal, brentford } = await linked();

        expect(await anna.related("squad").wherePivot("position", "keeper").updateExistingPivot(brentford.id, { shirt: 99 })).toBe(0);

        await expectSql(
            () => anna.related("squad").wherePivot("position", "keeper").updateExistingPivot(arsenal.id, { shirt: 13 }),
            'update "club_player" set "shirt" = ? where "player_id" = ? and "club_id" = ? and "club_player"."position" = ?'
        );

        const shirts = (await pivotRows()).filter((row) => row.player_id === anna.id).map((row) => row.shirt);
        expect(shirts).toEqual([13, 5, 20, null]);
    });
});

describe("withPivotValue", () => {
    it("filters the reads, and attach writes the value", async () => {
        const { anna, arsenal, brentford } = await people();

        await expectSql(
            () => anna.related("firstTeam").attach(arsenal.id, { shirt: 9 }),
            'insert into "club_player" ("player_id", "club_id", "squad", "shirt") values (?, ?, ?, ?)'
        );
        await anna.related("clubs").attach(brentford.id);

        const clubs = await expectSql(
            () => anna.related("firstTeam").get(),
            'select "clubs".*, "club_player"."player_id" as "pivot_player_id", "club_player"."club_id" as "pivot_club_id", "club_player"."shirt" as "pivot_shirt" from "clubs" inner join "club_player" on "club_player"."club_id" = "clubs"."id" where "club_player"."squad" = ? and "club_player"."player_id" = ?'
        );
        expect(clubs.map((club) => [club.name, club.pivot.shirt])).toEqual([["Arsenal", 9]]);
        expect((await pivotRows()).map((row) => row.squad)).toEqual(["first", null]);
    });

    it("create, sync and toggle write the value too; an attribute given to attach wins", async () => {
        const { anna, arsenal, brentford, chelsea, derby } = await people();
        await anna.related("clubs").attach(brentford.id);

        const fulham = await anna.related("firstTeam").create({ name: "Fulham" }, { shirt: 7 });
        expect(fulham.pivot.getAttributes()).toMatchObject({ squad: "first", shirt: 7 });

        await anna.related("firstTeam").attach(chelsea.id, { squad: "reserve" });

        const synced = await anna.related("firstTeam").sync([arsenal.id, derby.id]);
        expect({ ...synced, attached: ids(synced.attached) }).toEqual({ attached: ids([arsenal.id, derby.id]), detached: [fulham.id], updated: [] });

        const toggled = await anna.related("firstTeam").toggle([arsenal.id]);
        expect(toggled).toEqual({ attached: [], detached: [arsenal.id] });

        // Brentford (no squad) and Chelsea (the reserves) stay outside the first team through every write
        expect((await pivotRows()).map((row) => [row.club_id, row.squad])).toEqual([
            [brentford.id, null],
            [chelsea.id, "reserve"],
            [derby.id, "first"]
        ]);
    });

    it("detach, updateExistingPivot and eager loads keep to the value", async () => {
        const { anna, bella, arsenal, brentford } = await people();
        await anna.related("firstTeam").attach([arsenal.id]);
        await anna.related("clubs").attach(brentford.id);
        await bella.related("firstTeam").attach([arsenal.id, brentford.id]);

        const players = await Player.with("firstTeam").orderBy("name").get();
        expect(players.map((p) => [p.name, names(p.firstTeam)])).toEqual([
            ["Anna", ["Arsenal"]],
            ["Bella", ["Arsenal", "Brentford"]],
            ["Chris", []]
        ]);

        expect(await anna.related("firstTeam").updateExistingPivot(brentford.id, { shirt: 4 })).toBe(0);
        expect(await anna.related("firstTeam").detach()).toBe(1);
        expect(names(await anna.related("clubs").get())).toEqual(["Brentford"]);
        expect(await bella.related("firstTeam").count()).toBe(2);
    });
});

describe("withTimestamps with columns of its own", () => {
    it("stamps both columns on attach, as dates on the pivot", async () => {
        const { anna, arsenal, brentford } = await people();

        await expectSql(
            () => anna.related("deals").attach([arsenal.id, brentford.id]),
            'insert into "club_player" ("player_id", "club_id", "signed_at", "renewed_at") values (?, ?, ?, ?), (?, ?, ?, ?)'
        );

        const deals = (await anna.related("deals").orderBy("clubs.id").get()).map((club) => club.deal);
        expect(deals.every((deal) => deal.signed_at instanceof Date && deal.renewed_at instanceof Date)).toBe(true);
        expect(deals.map((deal) => (deal.signed_at as Date).getTime() === (deal.renewed_at as Date).getTime())).toEqual([true, true]);

        const loaded = (await Player.with("deals").findOrFail(anna.id)).deals;
        expect(loaded.every((club) => club.deal.signed_at instanceof Date)).toBe(true);
    });

    it("moves only the updated column on updateExistingPivot and sync, and keeps a stamp given to attach", async () => {
        const { anna, arsenal, brentford, chelsea, derby } = await people();
        await anna.related("deals").attach([arsenal.id, brentford.id]);
        await tick();

        await expectSql(
            () => anna.related("deals").updateExistingPivot(arsenal.id, { shirt: 3 }),
            'update "club_player" set "shirt" = ?, "renewed_at" = ? where "player_id" = ? and "club_id" = ?'
        );

        const synced = await anna.related("deals").sync({ [arsenal.id]: { shirt: 4 }, [brentford.id]: {}, [chelsea.id]: {} });
        expect(synced).toEqual({ attached: [chelsea.id], detached: [], updated: [arsenal.id] });

        const signed = new Date("2020-07-01T12:00:00Z");
        await anna.related("deals").attach(derby.id, { signed_at: signed });

        const deals = await anna.related("deals").orderBy("clubs.id").get();
        const moved = deals.map((club) => (club.deal.renewed_at as Date).getTime() > (club.deal.signed_at as Date).getTime());
        expect(moved).toEqual([true, false, false, true]);
        expect((deals[3]!.deal.signed_at as Date).toISOString()).toBe(signed.toISOString());
    });
});

describe("a pivot class of its own (using)", () => {
    it("leaves the pivot class's hidden columns out of a model's JSON and of a plain row's pivot", async () => {
        const { anna, arsenal } = await people();
        await anna.related("squad").attach(arsenal.id, { position: "keeper", shirt: 1 });

        const model = await Player.with("signings").findOrFail(anna.id);
        expect(model.signings[0]!.pivot.getAttribute("shirt")).toBe(1);
        expect((model.toJSON() as { signings: { pivot: object }[] }).signings[0]!.pivot).not.toHaveProperty("shirt");

        const row = await Player.query().with("signings").whereKey(anna.id).plain().first();
        expect(row!.signings[0]!.pivot).toMatchObject({ position: "keeper" });
        expect(row!.signings[0]!.pivot).not.toHaveProperty("shirt");

        const kept = await Player.query().with("signings").whereKey(anna.id).plain({ hidden: true }).first();
        expect(kept!.signings[0]!.pivot).toMatchObject({ position: "keeper", shirt: 1 });
    });

    /**
     * Record every event of Contract, as `event:club_id`.
     */
    function listen(): string[] {
        const seen: string[] = [];

        for (const event of ["saving", "creating", "created", "updating", "updated", "saved", "deleting", "deleted"] as const) {
            Contract[event]((pivot) => void seen.push(`${event}:${String(pivot.getAttribute("club_id"))}`));
        }

        return seen;
    }

    it("attach and detach go through it, one link at a time, so its events fire", async () => {
        const { anna, arsenal, brentford } = await people();
        const seen = listen();

        await expectSql(
            () => anna.related("contracts").attach([arsenal.id, brentford.id], { position: "keeper" }),
            [
                'insert into "club_player" ("player_id", "club_id", "position") values (?, ?, ?)',
                'insert into "club_player" ("player_id", "club_id", "position") values (?, ?, ?)'
            ]
        );
        expect(seen).toEqual([
            `saving:${arsenal.id}`,
            `creating:${arsenal.id}`,
            `created:${arsenal.id}`,
            `saved:${arsenal.id}`,
            `saving:${brentford.id}`,
            `creating:${brentford.id}`,
            `created:${brentford.id}`,
            `saved:${brentford.id}`
        ]);
        seen.length = 0;

        // with a delete listener, the links are read first, so each one's delete events fire
        await expectSql(
            () => anna.related("contracts").detach(arsenal.id),
            [
                'select * from "club_player" where "player_id" = ? and "club_id" = ?',
                'delete from "club_player" where "player_id" = ? and "club_id" = ?'
            ]
        );
        expect(seen).toEqual([`deleting:${arsenal.id}`, `deleted:${arsenal.id}`]);
        seen.length = 0;

        await expectSql(
            () => anna.related("contracts").detach(),
            ['select * from "club_player" where "player_id" = ?', 'delete from "club_player" where "player_id" = ? and "club_id" = ?']
        );
        expect(seen).toEqual([`deleting:${brentford.id}`, `deleted:${brentford.id}`]);
        expect(await pivotRows()).toEqual([]);
    });

    it("detach through a filtered definition deletes only the links the filter keeps, each read whole first", async () => {
        const { anna, bella, arsenal, brentford } = await linked();
        const seen = listen();
        const positions: unknown[] = [];
        Contract.deleting((pivot) => void positions.push(pivot.getAttribute("position")));

        // Brentford is Anna's back link, outside the keepers
        const count = await expectSql(
            () => anna.related("keeperContracts").detach([arsenal.id, brentford.id]),
            [
                'select * from "club_player" where "player_id" = ? and "club_player"."position" = ? and "club_id" in (?, ?)',
                'delete from "club_player" where "player_id" = ? and "club_id" = ?'
            ]
        );
        expect(count).toBe(1);
        expect(seen).toEqual([`deleting:${arsenal.id}`, `deleted:${arsenal.id}`]);
        expect(positions).toEqual(["keeper"]);

        expect(names(await anna.related("clubs").get())).toEqual(["Brentford", "Chelsea", "Derby"]);
        expect(names(await bella.related("clubs").get())).toEqual(["Arsenal", "Chelsea"]);
    });

    it("with no delete listener, detaching some links through a filtered definition is one delete", async () => {
        const { anna, bella, arsenal, brentford } = await linked();

        const count = await expectSql(
            () => anna.related("keeperContracts").detach([arsenal.id, brentford.id]),
            'delete from "club_player" where "player_id" = ? and "club_player"."position" = ? and "club_id" in (?, ?)'
        );
        expect(count).toBe(1);
        expect(names(await anna.related("clubs").get())).toEqual(["Brentford", "Chelsea", "Derby"]);
        expect(names(await bella.related("clubs").get())).toEqual(["Arsenal", "Chelsea"]);
    });

    it("updateExistingPivot saves the link through it, so its update events fire, and a change of nothing saves nothing", async () => {
        const { anna, arsenal, brentford } = await linked();
        const seen = listen();

        const count = await expectSql(
            () => anna.related("contracts").updateExistingPivot(arsenal.id, { shirt: 13 }),
            [
                'select * from "club_player" where "player_id" = ? and "club_id" = ?',
                'update "club_player" set "shirt" = ? where "player_id" = ? and "club_id" = ?'
            ]
        );
        expect(count).toBe(1);
        expect(seen).toEqual([`saving:${arsenal.id}`, `updating:${arsenal.id}`, `updated:${arsenal.id}`, `saved:${arsenal.id}`]);
        seen.length = 0;

        expect(await anna.related("contracts").updateExistingPivot(arsenal.id, { shirt: 13 })).toBe(0);
        expect(seen).toEqual([]);

        // Brentford is Anna's back link, outside the keepers
        expect(await anna.related("keeperContracts").updateExistingPivot(brentford.id, { shirt: 99 })).toBe(0);
        expect(seen).toEqual([]);

        const shirts = (await pivotRows()).filter((row) => row.player_id === anna.id).map((row) => row.shirt);
        expect(shirts).toEqual([13, 5, 20, null]);
    });

    it("with no delete listener, detaching every link is one delete", async () => {
        const { anna, arsenal, brentford } = await people();
        await anna.related("contracts").attach([arsenal.id, brentford.id]);

        const count = await expectSql(() => anna.related("contracts").detach(), 'delete from "club_player" where "player_id" = ?');
        expect(count).toBe(2);
    });

    it("loads each link as an instance of it, which knows its parent and keys", async () => {
        const { anna, arsenal } = await people();
        await anna.related("contracts").attach(arsenal.id, { position: "back" });

        const [club] = await anna.related("contracts").get();
        expect(club!.pivot).toBeInstanceOf(Contract);
        expect(club!.pivot.exists).toBe(true);
        expect(club!.pivot.pivotParent).toBe(anna);
        expect([club!.pivot.getForeignKeyName(), club!.pivot.getRelatedKeyName()]).toEqual(["player_id", "club_id"]);
        expect(club!.pivot.getAttributes()).toEqual({ player_id: anna.id, club_id: arsenal.id, position: "back" });

        // a link saved through the pivot model is found again by its two keys
        club!.pivot.setAttribute("position", "keeper");
        await club!.pivot.save();
        expect((await pivotRows()).map((row) => row.position)).toEqual(["keeper"]);
    });
});

describe("newPivot", () => {
    it("makes a pivot of the relation's class with its keys, new or existing", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        const admin = await Role.create({ name: "admin" });
        const roles = User.relation("roles") as BelongsToMany;

        const fresh = roles.newPivot(anna, { user_id: anna.id, role_id: admin.id }, false);
        expect(fresh).toBeInstanceOf(RoleUser);
        expect([fresh.exists, fresh.pivotParent === anna, fresh.getForeignKeyName(), fresh.getRelatedKeyName()]).toEqual([
            false,
            true,
            "user_id",
            "role_id"
        ]);

        await fresh.save();
        expect(await anna.related("roles").count()).toBe(1);

        const stored = roles.newPivot(null, { user_id: anna.id, role_id: admin.id }, true);
        expect([stored.exists, stored.isDirty(), stored.pivotParent]).toEqual([true, false, null]);

        expect(await stored.delete()).toBe(true);
        expect(await anna.related("roles").count()).toBe(0);
    });

    it("gives a plain Pivot on the relation's table without a class of its own, and a morph pivot for a morph relation", async () => {
        const { anna } = await people();
        const pivot = (Player.relation("clubs") as BelongsToMany).newPivot(anna, { player_id: anna.id, club_id: 1 }, false);

        expect(pivot).toBeInstanceOf(Pivot);
        expect(pivot).not.toBeInstanceOf(Contract);
        expect(pivot.getTable()).toBe("club_player");

        const tags = (Post.relation("tags") as BelongsToMany).newPivot(null, {}, false);
        expect(tags.constructor.name).toBe("MorphPivot");
        expect([tags.getTable(), tags.getForeignKeyName(), tags.getRelatedKeyName()]).toEqual(["taggables", "taggable_id", "tag_id"]);
    });
});

describe("newPivot with withPivotValue", () => {
    it("gives the pivot the relation's withPivotValue values, an attribute given winning", async () => {
        const { anna, arsenal } = await people();
        const firstTeam = Player.relation("firstTeam") as BelongsToMany;

        const fresh = firstTeam.newPivot(anna, { player_id: anna.id, club_id: arsenal.id }, false);
        expect(fresh.getAttributes()).toEqual({ player_id: anna.id, club_id: arsenal.id, squad: "first" });

        const reserve = firstTeam.newPivot(anna, { player_id: anna.id, club_id: arsenal.id, squad: "reserve" }, false);
        expect(reserve.getAttribute("squad")).toBe("reserve");

        // saved, the pivot is a link the relation reads
        await fresh.save();
        expect(names(await anna.related("firstTeam").get())).toEqual(["Arsenal"]);
    });
});

describe("the Pivot class", () => {
    it("fromRawAttributes makes an existing pivot as read, or a new one to write", async () => {
        const { anna, arsenal } = await people();
        const options = {
            foreignKey: "player_id",
            relatedKey: "club_id",
            timestamps: { created: "signed_at", updated: null },
            morphType: null,
            morphClass: null
        };

        const read = Pivot.fromRawAttributes(
            anna,
            { player_id: anna.id, club_id: arsenal.id, signed_at: "2026-01-01T00:00:00Z" },
            "club_player",
            true,
            options
        );
        expect([read.getTable(), read.exists, read.isDirty(), read.pivotParent === anna]).toEqual(["club_player", true, false, true]);
        expect(read.getAttribute("signed_at")).toEqual(new Date("2026-01-01T00:00:00Z"));
        expect([read.getForeignKeyName(), read.getRelatedKeyName()]).toEqual(["player_id", "club_id"]);

        const made = Pivot.fromRawAttributes(null, { player_id: anna.id, club_id: arsenal.id }, "club_player", false, {
            ...options,
            timestamps: null
        });
        expect([made.exists, made.getDirty(), made.pivotParent]).toEqual([false, { player_id: anna.id, club_id: arsenal.id }, null]);

        await made.save();
        expect(names(await anna.related("clubs").get())).toEqual(["Arsenal"]);
    });

    it("forTable gives one class per table and timestamp columns, and a pivot class with a table of its own itself", () => {
        const plain = Pivot.forTable("club_player", null);
        const stamped = Pivot.forTable("club_player", { created: "signed_at", updated: "renewed_at" });

        expect(Pivot.forTable("club_player", null)).toBe(plain);
        expect(stamped).not.toBe(plain);
        expect([plain.table, plain.name, plain.timestamps]).toEqual(["club_player", "Pivot", false]);
        expect([stamped.timestamps, stamped.CREATED_AT, stamped.UPDATED_AT]).toEqual([true, "signed_at", "renewed_at"]);
        expect(new plain()).toBeInstanceOf(Pivot);

        expect(RoleUser.forTable("anything", null)).toBe(RoleUser);
        expect(Contract.forTable("club_player", null)).toBe(Contract);
    });

    it("Pivot.table() gives a class with the Pivot statics, whose instances know their parent and keys", () => {
        const contract = new Contract({ player_id: 1, club_id: 2 });

        expect(contract).toBeInstanceOf(Pivot);
        expect([contract.pivotParent, contract.getForeignKeyName(), contract.getRelatedKeyName()]).toEqual([null, "", ""]);
        expect(
            Contract.fromRawAttributes(null, { player_id: 1, club_id: 2 }, "club_player", true, {
                foreignKey: "player_id",
                relatedKey: "club_id",
                timestamps: null,
                morphType: null,
                morphClass: null
            })
        ).toBeInstanceOf(Contract);
    });

    it("a pivot read by a plain query doesn't know its keys, and can't be saved", async () => {
        const { anna, arsenal } = await people();
        await anna.related("clubs").attach(arsenal.id);

        const row = (await Pivot.forTable("club_player", null).query().first()) as Pivot;
        expect([row.exists, row.pivotParent]).toEqual([true, null]);

        row.setAttribute("shirt", 9);
        await expect(row.save()).rejects.toThrow("A pivot needs its relation's keys to be saved.");
    });

    it("pivotParent and the keys, through eager loads from either side and through a morph pivot", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        const bella = await User.create({ name: "Bella", email: "bella@example.com" });
        const admin = await Role.create({ name: "admin" });
        await anna.related("roles").attach(admin.id);
        await bella.related("roles").attach(admin.id);

        const users = await User.with("roles").orderBy("name").get();
        expect(users.map((user) => user.roles[0]!.pivot.pivotParent === user)).toEqual([true, true]);

        const [role] = await Role.with("users").get();
        const pivot = role!.users[0]!.pivot;
        expect([pivot.pivotParent === role, pivot.getForeignKeyName(), pivot.getRelatedKeyName()]).toEqual([true, "role_id", "user_id"]);

        const post = await Post.create({ user_id: anna.id, title: "Hello" });
        const news = await Tag.create({ name: "news" });
        await post.related("tags").attach(news.id);

        const [tag] = await post.related("tags").get();
        expect([tag!.pivot.pivotParent === post, tag!.pivot.getForeignKeyName(), tag!.pivot.getRelatedKeyName()]).toEqual([
            true,
            "taggable_id",
            "tag_id"
        ]);
        expect(tag!.pivot.getAttribute("taggable_type")).toBe("post");

        const { statements } = await sqlOf(() => tag!.pivot.delete());
        expect(statements).toEqual(['delete from "taggables" where "taggable_id" = ? and "tag_id" = ? and "taggable_type" = ?']);
        expect(await post.related("tags").count()).toBe(0);
    });
});
