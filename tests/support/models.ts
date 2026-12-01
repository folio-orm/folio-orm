import { Builder, Collection, Factory, Model, MorphPivot, Pivot, Relation, ulid, type Attributes, type CastsAttributes } from "folio-orm";

/*
 * The test models: the usual blog, roles and deployments examples, over the test schema.
 */

export class UserFactory extends Factory<typeof User> {
    readonly model = User;

    /**
     * A user with a unique email.
     */
    definition() {
        return { name: `User ${this.sequenceNumber}`, email: `user${this.sequenceNumber}@example.com`, votes: 0 };
    }

    /**
     * An inactive user.
     */
    inactive() {
        return this.state({ status: "inactive" });
    }
}

export class PostFactory extends Factory<typeof Post> {
    readonly model = Post;

    /**
     * A draft post.
     */
    definition() {
        return { title: `Post ${this.sequenceNumber}`, votes: this.index };
    }
}

export class RoleFactory extends Factory<typeof Role> {
    readonly model = Role;

    /**
     * A role.
     */
    definition() {
        return { name: `role-${this.sequenceNumber}` };
    }
}

export class Country extends Model.table("countries") {
    static override timestamps = false;
    static override guarded: readonly string[] = [];

    declare users: Collection<User>;
    declare posts: Collection<Post>;

    /**
     * The country's users, and their posts through them.
     */
    relations() {
        return {
            users: this.hasMany(() => User, "country_id"),
            posts: this.hasManyThrough(
                () => Post,
                () => User,
                "country_id",
                "user_id"
            )
        };
    }
}

export class UserQuery extends Builder<typeof User> {
    /**
     * Active users.
     */
    active() {
        return this.where("status", "active");
    }

    /**
     * Users with at least this many votes.
     */
    withVotes(min: number) {
        return this.where("votes", ">=", min);
    }
}

export class User extends Model.table("users") {
    static override builder = UserQuery;
    static override useFactory = UserFactory;
    static override readonly softDeletes = true;
    static override fillable = ["name", "email", "password", "country_id", "settings", "is_admin", "votes", "balance", "status", "born_on"];
    static override hidden = ["password"];
    static override casts = { settings: "json", is_admin: "boolean", balance: "decimal:2", born_on: "date", password: "hashed" } as const;
    static override mutators = { email: (value: string) => value.trim().toLowerCase() };

    /** The pivot row, when the user is loaded through a role's users. */
    declare pivot: Pivot & Attributes<"role_user">;
    declare country: Country | null;
    declare profile: Profile | null;
    declare posts: Collection<Post>;
    declare publishedPosts: Collection<Post>;
    declare latestPost: Post | null;
    declare topPost: Post | null;
    declare roles: Collection<Role>;
    declare orders: Collection<Order>;
    declare latestOrder: Order | null;
    declare comments: Collection<Comment>;
    declare image: Image | null;

    /**
     * The user's relations.
     */
    relations() {
        return {
            country: this.belongsTo(() => Country, "country_id"),
            profile: this.hasOne(() => Profile, "user_id"),
            posts: this.hasMany(() => Post, "user_id"),
            publishedPosts: this.hasMany(() => Post, "user_id").whereNotNull("published_at"),
            latestPost: this.hasOne(() => Post, "user_id").latestOfMany(),
            topPost: this.hasOne(() => Post, "user_id").ofMany("votes", "max"),
            roles: this.belongsToMany(() => Role, "role_user", "user_id", "role_id")
                .using(RoleUser)
                .withPivot("expires_at")
                .withTimestamps(),
            orders: this.hasMany(() => Order, "user_id"),
            latestOrder: this.hasOne(() => Order, "user_id").latestOfMany(),
            comments: this.hasMany(() => Comment, "user_id"),
            image: this.morphOne(() => Image, "imageable")
        };
    }

    /**
     * The name in capitals (an accessor).
     */
    get shout(): string {
        return this.name.toUpperCase();
    }
}

export class Profile extends Model.table("profiles") {
    static override timestamps = false;
    static override fillable = ["user_id", "bio"];

    declare user: User | null;

    /**
     * The profile's user.
     */
    relations() {
        return { user: this.belongsTo(() => User, "user_id") };
    }
}

export class PostQuery extends Builder<typeof Post> {
    /**
     * Published posts.
     */
    published() {
        return this.whereNotNull("published_at");
    }

    /**
     * Posts with a title like this.
     */
    titled(title: string) {
        return this.where("title", title);
    }
}

export class Post extends Model.table("posts") {
    static override builder = PostQuery;
    static override fillable = ["user_id", "title", "body", "published_at", "votes"];
    static override touches = ["author"];

    declare author: User | null;
    declare comments: Collection<Comment>;
    declare latestComment: Comment | null;
    declare tags: Collection<Tag>;
    declare image: Image | null;

    /**
     * The post's relations.
     */
    relations() {
        return {
            author: this.belongsTo(() => User, "user_id"),
            comments: this.morphMany(() => Comment, "commentable"),
            latestComment: this.morphOne(() => Comment, "commentable").latestOfMany(),
            tags: this.morphToMany(() => Tag, "taggable"),
            image: this.morphOne(() => Image, "imageable")
        };
    }
}

export class Video extends Model.table("videos") {
    static override fillable = ["title"];

    declare comments: Collection<Comment>;
    declare tags: Collection<Tag>;

    /**
     * The video's comments and tags.
     */
    relations() {
        return {
            comments: this.morphMany(() => Comment, "commentable"),
            tags: this.morphToMany(() => Tag, "taggable")
        };
    }
}

export class Comment extends Model.table("comments") {
    static override fillable = ["body", "user_id", "commentable_type", "commentable_id"];

    declare commentable: Post | Video | null;
    declare user: User | null;

    /**
     * What the comment is on, and who wrote it.
     */
    relations() {
        return {
            commentable: this.morphTo<typeof Post | typeof Video>(),
            user: this.belongsTo(() => User, "user_id")
        };
    }
}

export class Image extends Model.table("images") {
    static override timestamps = false;
    static override fillable = ["url", "imageable_type", "imageable_id"];

    declare imageable: Post | User | null;

    /**
     * The model the image belongs to.
     */
    relations() {
        return { imageable: this.morphTo<typeof Post | typeof User>() };
    }
}

export class Tag extends Model.table("tags") {
    static override timestamps = false;
    static override fillable = ["name"];

    /** The pivot row, when the tag is loaded through a post's or a video's tags. */
    declare pivot: MorphPivot & Attributes<"taggables">;
    declare posts: Collection<Post>;
    declare videos: Collection<Video>;

    /**
     * The posts and videos with the tag.
     */
    relations() {
        return {
            posts: this.morphedByMany(() => Post, "taggable"),
            videos: this.morphedByMany(() => Video, "taggable")
        };
    }
}

export class Role extends Model.table("roles") {
    static override fillable = ["name"];

    /** The pivot row, when the role is loaded through a user's roles. */
    declare pivot: RoleUser;
    declare users: Collection<User>;

    /**
     * The users with the role.
     */
    relations() {
        return {
            users: this.belongsToMany(() => User, "role_user", "role_id", "user_id")
                .withPivot("expires_at")
                .withTimestamps()
        };
    }
}

export class RoleUser extends Pivot.table("role_user") {
    static override casts = { expires_at: "datetime" } as const;
}

export class Project extends Model.table("projects") {
    static override timestamps = false;
    static override fillable = ["name"];

    declare environments: Collection<Environment>;
    declare deployments: Collection<Deployment>;

    /**
     * The project's environments and deployments.
     */
    relations() {
        return {
            environments: this.hasMany(() => Environment, "project_id"),
            deployments: this.hasManyThrough(
                () => Deployment,
                () => Environment,
                "project_id",
                "environment_id"
            )
        };
    }
}

export class Environment extends Model.table("environments") {
    static override timestamps = false;
    static override fillable = ["project_id", "name"];
}

export class Deployment extends Model.table("deployments") {
    static override timestamps = false;
    static override fillable = ["environment_id", "commit_hash"];
}

export class Mechanic extends Model.table("mechanics") {
    static override timestamps = false;
    static override fillable = ["name"];

    declare car: Car | null;
    declare carOwner: Owner | null;

    /**
     * The mechanic's car and the car's owner.
     */
    relations() {
        return {
            car: this.hasOne(() => Car, "mechanic_id"),
            carOwner: this.hasOneThrough(
                () => Owner,
                () => Car,
                "mechanic_id",
                "car_id"
            )
        };
    }
}

export class Car extends Model.table("cars") {
    static override timestamps = false;
    static override fillable = ["mechanic_id", "model"];
}

export class Owner extends Model.table("owners") {
    static override timestamps = false;
    static override fillable = ["car_id", "name"];
}

export class Order extends Model.table("orders") {
    static override fillable = ["user_id", "total", "created_at"];
    static override casts = { total: "decimal:2" } as const;
}

export class Item extends Model.table("items") {
    static override fillable = ["name"];
    static override uniqueIds = ["id"];

    declare shipments: Collection<Shipment>;

    /**
     * The item's shipments (a string key).
     */
    relations() {
        return { shipments: this.hasMany(() => Shipment, "item_id") };
    }
}

export class Address {
    readonly line: string;
    readonly city: string;

    /**
     * An address: a street line and a city.
     */
    constructor(line: string, city: string) {
        this.line = line;
        this.city = city;
    }
}

/** An Address stored in two columns, address_line and address_city. */
export const AddressCast: CastsAttributes<Address | null, Address | null> = {
    multiple: true,
    get: (_model, _key, _value, attributes) =>
        attributes.address_line === null || attributes.address_line === undefined
            ? null
            : new Address(attributes.address_line as string, attributes.address_city as string),
    set: (_model, _key, value) => ({ address_line: value?.line ?? null, address_city: value?.city ?? null }),
    serialize: (_model, _key, value) => (value ? `${value.line}, ${value.city}` : null)
};

export class Shipment extends Model.table("shipments") {
    static override fillable = ["item_id", "address"];
    static override uniqueIds = ["id"];
    static override casts = { address: AddressCast };
    declare address: Address | null;

    /**
     * Shipments are keyed by ULIDs.
     */
    override newUniqueId(): string {
        return ulid();
    }

    declare item: Item | null;

    /**
     * The shipped item.
     */
    relations() {
        return { item: this.belongsTo(() => Item, "item_id") };
    }
}

export class Employee extends Model.table("employees") {
    static override timestamps = false;
    static override fillable = ["name", "manager_id"];

    declare manager: Employee | null;
    declare reports: Collection<Employee>;

    /**
     * The employee's manager and reports: the same table on both sides.
     */
    relations() {
        return {
            manager: this.belongsTo(() => Employee, "manager_id"),
            reports: this.hasMany(() => Employee, "manager_id")
        };
    }
}

export class Vault extends Model.table("vaults") {
    static override timestamps = false;
    static override guarded: readonly string[] = [];
    static override casts = { secret: "encrypted", payload: "encrypted:json", pin: "hashed" } as const;
}

export class Log extends Model.table("logs") {
    static override UPDATED_AT = null;
    static override fillable = ["message", "created_at"];
    static pruned: string[] = [];

    /**
     * Logs older than 30 days are stale.
     */
    prunable() {
        return Log.where("created_at", "<", new Date(Date.now() - 30 * 86_400_000));
    }

    /**
     * Runs before each log is pruned.
     */
    pruning() {
        Log.pruned.push(this.message);
    }
}

Relation.morphMap({ post: Post, video: Video, user: User });
