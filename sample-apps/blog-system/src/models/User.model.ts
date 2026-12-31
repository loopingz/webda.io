import { UuidModel, OneToMany, WEBDA_EVENTS, WEBDA_STORAGE, ModelEvents } from "@webda/models";
import type { ReadOnly } from "@webda/models";
import bcrypt from "bcryptjs";
import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type { Post } from "./Post.model.js";
import type { Comment } from "./Comment.model.js";
import type { UserFollow } from "./UserFollow.model.js";
import { Operation, useContext, WebdaError } from "@webda/core";
import type { IOperationContext, OperationContext } from "@webda/core";
import { bind } from "@webda/ql";

/**
 * Key derivation of the passwords: runs in the libuv thread pool, so hashing never blocks the event loop
 * (bcryptjs is pure JavaScript: a cost 10 hash blocks the process for about 60ms)
 */
const scrypt = promisify(scryptCallback) as (password: string, salt: Buffer, keylen: number) => Promise<Buffer>;
/**
 * Prefix of the scrypt password hashes: `scrypt$<salt>$<key>`, base64
 */
const SCRYPT_PREFIX = "scrypt$";
const SALT_LENGTH = 16;
const KEY_LENGTH = 64;

/**
 * Events emitted by users, on top of the model events
 */
export class UserEvents<T extends User> {
  /**
   * Login
   */
  Login: {
    user: T;
  };
  /**
   * Follow
   */
  Follow: {
    user: T;
    target: ReadOnly<User>;
  };
  /**
   * Unfollow
   */
  Unfollow: {
    user: T;
    target: ReadOnly<User>;
  };
  /**
   * Logout
   */
  Logout: {
    user: T;
  };
}

/**
 * User model representing blog authors and readers
 *
 * Permission model (see `canAct` below):
 * - anyone may read a profile (username, name, bio, website); the email is shown to its owner only;
 * - accounts are created with the `register` operation, which hashes the password; `POST /users` is refused;
 * - a user may update, delete, follow and unfollow with its own account only;
 * - the password hash (`__password`) and the email (`__email`) are `@serverOnly`: never sent to clients, never
 *   accepted from them (a client sending one is answered 400).
 */
export class User extends UuidModel {
  /**
   * [webda events]
   */
  [WEBDA_EVENTS]: ModelEvents<this> & UserEvents<this>;
  /**
   * Unique username
   * @minLength 3
   * @maxLength 30
   * @pattern ^[a-zA-Z0-9_]+$
   */
  username!: string;

  /**
   * Password hash (scrypt, or legacy bcrypt): private, see `register` and `changePassword`
   * @serverOnly
   */
  __password?: string;

  /**
   * Email address: private, used to log in; shown to the owner only (see `toJSON`)
   * @format email
   * @serverOnly
   */
  __email?: string;

  /**
   * Roles, given by server code only: an `admin` reads the whole audit log
   * @serverOnly
   */
  __roles?: string[];

  /**
   * Email address as its owner reads it: derived from `__email` for the current viewer (see `toJSON`), never stored
   * @format email
   * @readOnly
   */
  declare email?: string;

  /**
   * User's full name
   * @minLength 2
   * @maxLength 50
   */
  name!: string;

  /**
   * User biography
   * @maxLength 500
   */
  bio?: string;

  /**
   * User's website
   * @format uri
   */
  website?: string;

  /**
   * Account creation date
   * @readonly
   */
  createdAt!: Date;

  /**
   * Last update date
   * @readonly
   */
  updatedAt!: Date;

  // Relations
  /**
   * Posts
   */
  posts!: OneToMany<Post, User, "author">; // Posts authored by this user
  /**
   * Comments
   */
  comments!: OneToMany<Comment, User, "author">;

  // Self-referential relations (populated via UserFollow)
  /**
   * Followers
   */
  followers!: OneToMany<UserFollow, User, "following">; // Users who follow this user
  /**
   * Following
   */
  following!: OneToMany<UserFollow, User, "follower">; // Users this user follows

  /**
   * The username is chosen in `register`, which checks that it is free: an update cannot take the one of another user
   * @returns the attributes never taken from client input
   */
  static getProtectedAttributes(): string[] {
    return ["username"];
  }

  /**
   * The one permission entry point: the framework asks the static form for every client request
   *
   * - `object` is undefined for a static operation (`register`, `login`, `logout`): open to everyone;
   * - otherwise the instance rule below decides for that user.
   * @param context - the caller context
   * @param action - the action
   * @param object - the user, undefined for a static operation
   * @returns true or the refusal reason
   */
  static canAct(
    context: IOperationContext,
    action: string,
    object?: User
  ): Promise<boolean | string> | boolean | string {
    if (object === undefined) {
      return ["register", "login", "logout"].includes(action) ? true : "Unknown operation";
    }
    return super.canAct(context, action, object);
  }

  /**
   * Instance rule: profiles are public, everything else is the account owner's
   * @param context - the caller context
   * @param action - the action
   * @returns true or the refusal reason
   */
  async canAct(context: IOperationContext, action: string): Promise<boolean | string> {
    if (action === "get") {
      return true;
    }
    if (action === "create") {
      return "Use the register operation";
    }
    // update, delete, follow, unfollow, changePassword
    return context.getCurrentUserId() === this.getUUID() ? true : "Only the account owner";
  }

  /**
   * JSON form of the user, written by the stores and sent in the responses
   *
   * The stores serialize models through `toJSON`: it must keep every field, server-only ones included, or they are
   * not persisted (the password hash, the email, the dates). The responses send `toDTO()`, which removes the
   * `@serverOnly` attributes from it, so they never leave the server. The owner also gets its email as `email`: derived for
   * the current viewer, never taken from a stored copy.
   *
   * The first signature says what clients see, and may query: every attribute of the user, except the `@serverOnly` ones
   * that `toDTO()` removes. The second one is the signature of the base class, which TypeScript asks for.
   * @returns the user fields
   */
  toJSON(): User;
  toJSON(): any;
  toJSON(): any {
    // Same fields as the toJSON the content mapper generates for the other models: the own fields and the values held
    // in WEBDA_STORAGE by the generated accessors (dates)
    const json: any = {};
    for (const key of Object.keys(this)) {
      json[key] = (this as any)[key];
    }
    Object.assign(json, (this as any)[WEBDA_STORAGE]);
    delete json.email;
    let viewer: string | undefined;
    try {
      viewer = useContext()?.getCurrentUserId();
    } catch {
      // Outside a request: no viewer
    }
    if (viewer && viewer === this.getUUID() && this.__email) {
      json.email = this.__email;
    }
    return json;
  }

  /**
   * Roles of the user, copied in its session: `permission` and `readPermission` queries read them there
   * @returns the roles
   */
  getRoles(): string[] {
    return this.__roles ?? [];
  }

  /**
   * Hash and set the password (scrypt, in the thread pool)
   * @param password - the clear password
   */
  async setPassword(password: string): Promise<void> {
    const salt = randomBytes(SALT_LENGTH);
    const key = await scrypt(password, salt, KEY_LENGTH);
    this.__password = `${SCRYPT_PREFIX}${salt.toString("base64")}$${key.toString("base64")}`;
  }

  /**
   * Check a password against the stored hash, in constant time
   *
   * Hashes written by previous versions (bcrypt) are still accepted.
   * @param password - the clear password
   * @returns true when it matches the stored hash
   */
  async verifyPassword(password: string): Promise<boolean> {
    if (typeof this.__password !== "string" || !this.__password) {
      return false;
    }
    if (!this.__password.startsWith(SCRYPT_PREFIX)) {
      return bcrypt.compare(password, this.__password);
    }
    const parts = this.__password.substring(SCRYPT_PREFIX.length).split("$");
    if (parts.length !== 2) {
      return false;
    }
    const salt = Buffer.from(parts[0], "base64");
    const expected = Buffer.from(parts[1], "base64");
    if (
      salt.length !== SALT_LENGTH ||
      expected.length !== KEY_LENGTH ||
      salt.toString("base64") !== parts[0] ||
      expected.toString("base64") !== parts[1]
    ) {
      return false;
    }
    const key = await scrypt(password, salt, KEY_LENGTH);
    return timingSafeEqual(key, expected);
  }

  /**
   * Find a user by email (server-side query: private fields can be queried here, not by clients)
   * @param email - the email
   * @returns the user, if any
   */
  static async findByEmail(email: string): Promise<ReadOnly<User> | undefined> {
    // bind() escapes the value: it can never change the query structure
    return (await User.query(bind("__email = ?", [email]))).results.pop();
  }

  /**
   * Create an account: the only way to set a password. Open to everyone (static `canAct`)
   * @param username - the username
   * @param email - the email, must be unused
   * @param name - the full name
   * @param password - the clear password
   * @returns the new user, logged in
   */
  @Operation()
  static async register(username: string, email: string, name: string, password: string): Promise<User> {
    if (!email || !password || password.length < 8) {
      throw new WebdaError.BadRequest("Email and a password of at least 8 characters are required");
    }
    // Both are unique: the email identifies the account, the username is shown on posts
    if (await User.findByEmail(email)) {
      throw new WebdaError.Conflict("Email already registered");
    }
    if ((await User.query(bind("username = ?", [username]))).results.length) {
      throw new WebdaError.Conflict("Username already taken");
    }
    const user = new User();
    user.username = username;
    user.name = name;
    user.__email = email;
    await user.setPassword(password);
    user.createdAt = new Date();
    user.updatedAt = user.createdAt;
    await user.save();
    // The new account is logged in
    useContext().getSession()?.login(user.getUUID(), "email");
    return user;
  }

  /**
   * Log in: verify the password and open the session
   * @param email - the email
   * @param password - the clear password
   * @returns true
   */
  @Operation()
  static async login(email: string, password: string): Promise<boolean> {
    const user = await User.findByEmail(email);
    if (!user || !(await user.verifyPassword(password))) {
      throw new WebdaError.Forbidden("Invalid email or password");
    }
    const session = useContext().getSession();
    session?.login(user.getUUID(), "email");
    if (session) {
      session.roles = user.getRoles();
    }
    await User.getRepository().emit("Login", { user: user.forUpdate() });
    return true;
  }

  /**
   * Log out: close the session
   */
  @Operation()
  static async logout(): Promise<void> {
    const context = useContext();
    if (!context.getCurrentUserId()) {
      throw new WebdaError.Unauthorized("Not authenticated");
    }
    await User.getRepository().emit("Logout", { user: await context.getCurrentUser() });
    context.getSession()?.logout();
  }

  /**
   * Change the password: the account owner only (instance rule), with the current password
   *
   * Instance operations receive their input through the context: `PUT /users/{uuid}/changePassword {current, next}`
   */
  @Operation()
  async changePassword(): Promise<void> {
    const { current, next } = await useContext<OperationContext<{ current: string; next: string }>>().getInput();
    if (!(await this.verifyPassword(current))) {
      throw new WebdaError.Forbidden("Invalid password");
    }
    if (!next || next.length < 8) {
      throw new WebdaError.BadRequest("A password of at least 8 characters is required");
    }
    await this.setPassword(next);
    await this.save();
  }

  /**
   * The user named by the operation input `{target}`
   * @returns the target user
   */
  private async targetUser(): Promise<ReadOnly<User>> {
    const { target } = await useContext<OperationContext<{ target: string }>>().getInput();
    try {
      return await User.ref(target).get();
    } catch {
      throw new WebdaError.NotFound("Unknown user");
    }
  }

  /**
   * Follow a user: the account owner only (instance rule). `PUT /users/{uuid}/follow {target}`
   * @returns true
   */
  @Operation()
  async follow(): Promise<true> {
    const target = await this.targetUser();
    if (target.getUUID() === this.getUUID()) {
      throw new WebdaError.BadRequest("Cannot follow yourself");
    }
    const existing = (await this.following.query(bind("following = ?", [target.getUUID()]))).results.pop();
    if (existing) {
      throw new WebdaError.BadRequest("Already following this user");
    }
    this.emit("Follow", {
      user: this,
      target
    });
    return true;
  }

  /**
   * Unfollow a user: the account owner only (instance rule). `PUT /users/{uuid}/unfollow {target}`
   */
  @Operation()
  async unfollow(): Promise<void> {
    const target = await this.targetUser();
    const existing = (await this.following.query(bind("following = ?", [target.getUUID()]))).results.pop();
    if (!existing) {
      throw new WebdaError.BadRequest("Not following this user");
    }
    await existing.delete();
    this.emit("Unfollow", {
      user: this,
      target
    });
  }
}
