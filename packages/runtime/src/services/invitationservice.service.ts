import { createHash } from "node:crypto";
import {
  loadModelForAction,
  EventWithContext,
  WebdaError,
  CoreModel,
  getServerOnlyAttributes,
  Ident,
  Inject,
  markWritten,
  parseEmailAddress,
  runAsSystem,
  Service,
  ServiceParameters,
  useModel,
  useModelMetadata,
  useRegistry,
  WebContext
} from "@webda/core";
import type { IAuthenticationService, NotificationService, Store, User } from "@webda/core";

/**
 * Authentication service as used by the invitation service
 */
type InvitationAuthentication = IAuthenticationService & {
  getUserModel(): any;
  getIdentModel(): any;
  isProven(ident: Ident): Promise<boolean>;
  on(event: string, listener: (evt: any) => any): any;
};

/** Writes tried again when another one changed the object in between */
const MAX_ATTEMPTS = 50;

/** Pending invitations listed on a user: anybody can add to this list */
const MAX_LISTED = 100;

/** Longest text of a notification */
const MAX_TEXT = 60;

/**
 * Whether an object has a key of its own: keys come from clients
 * @param object - the object
 * @param key - the key
 * @returns true when it is there
 */
function hasOwn(object: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(object, key);
}

/**
 * Key of an ident
 */
interface IdentKey {
  /**
   * Identifier on the provider
   */
  providerUid: string;
  /**
   * Provider name
   */
  provider: string;
}

/**
 * Invitation answer body interface
 */
interface InvitationAnswerBody {
  /**
   * Whether accept is enabled
   */
  accept: boolean;
}

/**
 * Invitations or rights stored on an attribute of the model
 */
type InvitationMap = Record<string, any>;

/**
 * Pending invitation, stored on the model by `user_<uuid>` or `ident_<providerUid>:<provider>`
 */
interface PendingInvitation {
  /**
   * What the invited user receives
   */
  metadata: any;
  /**
   * Who invited: must still be allowed to give the metadata when the invitation is accepted
   */
  inviter: string;
}

/**
 * Invitation entry stored on the user's map attribute
 */
interface UserInvitation {
  /**
   * Model
   */
  model: string;
  /**
   * Metadata
   */
  metadata: Record<string, unknown>;
  /**
   * Inviter
   */
  inviter: unknown;
  /**
   * Whether pending is enabled
   */
  pending: boolean;
}

/**
 * Authentication event telling that a user used an ident
 */
interface IdentEvent {
  /**
   * The user
   */
  user?: User;
  /**
   * Uuid of the user, when the event has it
   */
  userId?: string;
  /**
   * The ident
   */
  ident?: Ident;
}

/**
 * Who an invitation is for
 */
interface InvitationTarget {
  /**
   * Key of the pending invitation
   */
  key: string;
  /**
   * Key of the invited ident, undefined for an invited user
   */
  ident?: IdentKey;
  /**
   * The invited user, or the one who proved the invited ident
   */
  user?: User;
}

/**
 * What a model must implement to be used with the InvitationService
 */
export interface Invitable {
  /**
   * Whether a user can give this metadata. Called when the invitation is sent, and again when it is accepted: the
   * inviter may have lost their rights in between.
   * @param inviter - the user who invites
   * @param metadata - what the invited user would receive
   * @param current - what the invited user already has, when `autoAccept` would replace it
   * @returns true when allowed, false or a reason otherwise
   */
  canInvite(inviter: User, metadata: any, current?: any): Promise<boolean | string> | boolean | string;
}

/**
 * Body of a request to invite or remove
 */
interface Invitation {
  /**
   * User to invite to target
   */
  users: string[];
  /**
   * Idents to target, as `<providerUid>:<provider>`
   */
  idents: string[];
  /**
   * Any additional data to include with the invite
   */
  metadata: any;
  /**
   * Values for the notification, limited to `notificationFields`
   */
  notification?: any;
}

/**
 * Emitted when an invitation is sent
 */
export interface EventInvitationSent extends EventWithContext {
  /**
   * Invited users
   */
  users: User[];
  /**
   * Invited idents if user is not registered yet
   */
  idents: string[];
  /**
   * Metadata of the invite
   */
  metadata: any;
  /**
   * Object targetted by the invite
   */
  model: CoreModel;
}

/**
 * Emitted when an invitation is removed
 */
export interface EventInvitationRemoved extends EventWithContext {
  /**
   * Invited users id
   */
  users: string[];
  /**
   * Invited idents if user is not registered yet
   */
  idents: string[];
  /**
   * Metadata of the invite
   */
  metadata: any;
  /**
   * Object targetted by the invite
   */
  model: CoreModel;
}

/**
 * Emitted when an invitation is accepted
 */
export interface EventInvitationAnswered extends EventWithContext {
  /**
   * Object targetted by the invite
   */
  model: CoreModel;
  /**
   * Metadata of the invite
   */
  metadata: any;
  /**
   * If the invitation got accepted or not
   */
  accept: boolean;
}

/**
 * Configuration for the InvitationService — model, storage, and behavior settings
 */
export class InvitationParameters extends ServiceParameters {
  /**
   * Name of the bean to use for Authentication
   *
   * @default "Authentication"
   */
  authenticationService: string;
  /**
   * Notification service
   *
   * @default "Mailer"
   */
  notificationService?: string;
  /**
   * Model to use
   */
  model: string;
  /**
   * Store used to find the invitations of an address once it is proven, and to count the notifications
   */
  invitationStore: string;
  /**
   * Fields of the model copied on the invited user and in the notification
   */
  mapFields: string[] = [];
  /**
   * Attribute of the user listing their invitations
   */
  mapAttribute: string;
  /**
   * Attribute of the model where the metadata of the accepted invitations are stored, by user uuid
   */
  attribute: string;
  /**
   * Attribute of the model where the pending invitations are stored
   *
   * `<attribute>Pending` when unset
   */
  pendingAttribute?: string;
  /**
   * Numeric attribute of the model incremented by each change of the invitations, so concurrent ones are all kept
   *
   * `<pendingAttribute>Revision` when unset
   */
  revisionAttribute?: string;
  /**
   * Only `true` is supported: a user can accept the invitations of several objects
   *
   * @default true
   */
  multiple: boolean = true;
  /**
   * Do not require a validation by the invitee
   */
  autoAccept?: boolean;
  /**
   * Email template to send to the user
   */
  notification?: string;
  /**
   * Fields of the `notification` sent by the inviter that are passed to the template, as short texts
   *
   * @default []
   */
  notificationFields?: string[];
  /**
   * Maximum number of users and idents in one request
   *
   * @default 50
   */
  maxInvitations?: number;
  /**
   * Maximum number of notifications sent to one address during `notificationWindow`
   *
   * @default 5
   */
  maxNotificationsPerAddress?: number;
  /**
   * Maximum number of notifications sent for one inviter during `notificationWindow`
   *
   * @default 100
   */
  maxNotificationsPerInviter?: number;
  /**
   * Duration in seconds on which the notifications are counted
   *
   * @default 86400
   */
  notificationWindow?: number;
  /**
   * URL
   */
  url?: string;

  /**
   * Apply the defaults and check the parameters
   * @override
   */
  load(params: any = {}): this {
    super.load(params);
    this.authenticationService ??= "Authentication";
    if (typeof this.mapFields === "string") {
      this.mapFields = (<string>this.mapFields).split(",");
    }
    this.pendingAttribute ??= `${this.attribute}Pending`;
    this.revisionAttribute ??= `${this.pendingAttribute}Revision`;
    this.notificationFields ??= [];
    this.maxInvitations ??= 50;
    this.maxNotificationsPerAddress ??= 5;
    this.maxNotificationsPerInviter ??= 100;
    this.notificationWindow ??= 86400;
    if (!this.multiple) {
      throw new Error(
        "multiple=false is not supported by the InvitationService: remove it, and leave the other objects in a listener of Invitation.Accepted"
      );
    }
    return this;
  }
}

/**
 * Invitation service events type definition
 */
export type InvitationServiceEvents = {
  "Invitation.Accepted": EventInvitationAnswered;
  "Invitation.Removed": EventInvitationRemoved;
  "Invitation.Sent": EventInvitationSent;
};
/**
 * Invite users on an object, by uuid or by ident (an email address for example)
 *
 * An invitation to an ident belongs to the user who proved it when the invitation is answered. The model implements
 * {@link Invitable}, checked when an invitation is sent and when it is accepted.
 *
 * @WebdaModda
 */
export class InvitationService<
  T extends InvitationParameters = InvitationParameters,
  E extends InvitationServiceEvents = InvitationServiceEvents
> extends Service<T, E> {
  /**
   * Authentication service
   */
  @Inject("params:authenticationService")
  authenticationService: InvitationAuthentication;

  // Optional service
  /**
   * Notification service
   */
  // @ts-ignore - Optional inject
  @Inject("params:notificationService", undefined, true)
  notificationService: NotificationService;

  /**
   * Invitation store
   */
  @Inject("params:invitationStore")
  invitationStore: Store;
  /**
   * CoreModel to manage invitation on
   */
  model: any;

  /**
   * @override
   */
  getLiveParameters(): string[] {
    return [
      ...super.getLiveParameters(),
      "autoAccept",
      "mapFields",
      "maxInvitations",
      "maxNotificationsPerAddress",
      "maxNotificationsPerInviter",
      "notificationWindow"
    ];
  }

  /**
   * Register invitation routes and event listeners on the authentication service
   * @returns this instance for chaining
   */
  resolve(): this {
    super.resolve();
    for (const event of ["Authentication.Login", "Authentication.Linked"]) {
      this.authenticationService.on(event, evt => this.identListener(evt));
    }
    this.model = useModel(this.parameters.model);
    const Metadata = useModelMetadata(this.model as any);
    if (typeof this.model.prototype.canInvite !== "function") {
      throw new Error(
        `${this.parameters.model} must implement canInvite(inviter, metadata) to be used with invitations`
      );
    }
    const { attribute, pendingAttribute, revisionAttribute, mapAttribute } = this.parameters;
    // Who reads the object would read the invited addresses
    const hidden = getServerOnlyAttributes(this.model);
    for (const [name, type] of [
      [pendingAttribute!, "Record<string, any> = {}"],
      [revisionAttribute!, "number = 0"]
    ]) {
      if (!hidden.includes(name)) {
        throw new Error(
          `Attribute '${name}' of ${this.parameters.model} must be hidden from clients. Declare it in the model:\n/** @serverOnly */\n${name}: ${type};`
        );
      }
    }
    // The invitations are written by this service only: a client must not be able to send them
    const userModel = this.authenticationService.getUserModel();
    for (const [name, metadata, attributes] of [
      [this.parameters.model, Metadata, [attribute, pendingAttribute, revisionAttribute]],
      ["the user model", useModelMetadata(userModel), [mapAttribute]]
    ] as [string, any, string[]][]) {
      const writable = Object.keys(metadata?.Schemas?.Input?.properties ?? {});
      for (const written of attributes.filter(a => writable.includes(a))) {
        throw new Error(`Attribute '${written}' of ${name} can be set by a client: make it @readOnly or @serverOnly`);
      }
    }
    // The save of an object that was read before does not bring back an invitation or a right removed since
    const protect = (model: any, attributes: string[]) => {
      model.WriteProtectedAttributes = [...new Set([...(model.WriteProtectedAttributes ?? []), ...attributes])];
      // One with its own list copied the one of its parent before
      useModelMetadata(model)?.Subclasses?.forEach(subclass => protect(subclass, attributes));
    };
    protect(this.model, [attribute, pendingAttribute!, revisionAttribute!]);
    protect(userModel, [mapAttribute]);
    const url = this.getParameters().url || `/${Metadata.Plural}`;
    // Register routes
    this.addRoute(`${url}/{uuid}/invitations`, ["GET", "POST", "PUT", "DELETE"], this.invite, {
      tags: [Metadata.Plural],
      summary: "Invite users to this object",
      get: {
        summary: "Retrieve all pending invitations",
        responses: {
          "200": {
            description: "List of pending invitations",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  additionalProperties: {
                    type: "object"
                  }
                }
              }
            }
          },
          "403": {
            description: "Forbidden"
          }
        }
      },
      put: {
        summary: "Accept/Refuse an invitation",
        requestBody: {
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  accept: {
                    type: "boolean"
                  }
                }
              }
            }
          }
        },
        responses: {
          "204": {
            description: "Operation successful"
          },
          "410": {
            description: "Invitation is gone"
          }
        }
      },
      delete: {
        summary: "Remove invitations and the users who accepted them",
        requestBody: {
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  users: {
                    type: "array",
                    items: {
                      type: "string"
                    }
                  },
                  idents: {
                    type: "array",
                    items: {
                      type: "string"
                    }
                  },
                  metadata: {
                    type: "object"
                  },
                  notification: {
                    type: "object"
                  }
                }
              }
            }
          }
        },
        responses: {
          "204": {
            description: "Operation successful"
          },
          "403": {
            description: "Forbidden"
          }
        }
      },
      post: {
        summary: "Invite users",
        requestBody: {
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  users: {
                    type: "array",
                    items: {
                      type: "string"
                    }
                  },
                  idents: {
                    type: "array",
                    items: {
                      type: "string"
                    }
                  },
                  metadata: {
                    type: "object"
                  },
                  notification: {
                    type: "object"
                  }
                }
              }
            }
          }
        },
        responses: {
          "204": {
            description: "Operation successful"
          },
          "403": {
            description: "Forbidden"
          }
        }
      }
    });
    return this;
  }

  /**
   * Validate the notification template exists if configured
   * @returns this instance for chaining
   */
  async init(): Promise<this> {
    await super.init();
    if (
      this.parameters.notification &&
      !(await this.notificationService.hasNotification(this.parameters.notification))
    ) {
      throw new Error(`Email template should exist`);
    }
    return this;
  }

  /**
   * Digest an identifier
   * @param value - any identifier
   * @returns a digest usable as key and attribute name in every store
   */
  protected digest(value: string): string {
    return createHash("sha256").update(value).digest("hex");
  }

  /**
   * Read an ident as sent by a client
   * @param ident - `<providerUid>:<provider>`
   * @returns the key of the ident, with a normalised email
   * @throws WebdaError.BadRequest when it is not an ident
   */
  protected parseIdent(ident: string): IdentKey {
    const parts = ident.split(":");
    if (parts.length !== 2 || !parts[0] || !parts[1] || ident.length > 320) {
      throw new WebdaError.BadRequest("An ident is '<providerUid>:<provider>'");
    }
    const [providerUid, provider] = parts;
    if (provider.toLowerCase() !== "email") {
      return Ident.key(providerUid, provider);
    }
    // An invitation is mailed: its target must be exactly one address
    const address = parseEmailAddress(providerUid)?.address;
    if (!address) {
      throw new WebdaError.BadRequest("Invalid email");
    }
    return Ident.key(address, "email");
  }

  /**
   * Key of the pending invitation of an ident
   * @param ident - key of an ident
   * @returns the key of its pending invitation
   */
  protected identKey(ident: IdentKey): string {
    return `ident_${ident.providerUid}:${ident.provider}`;
  }

  /**
   * Whether the owner of an ident proved it. Registering with an address does not prove it, the other providers only
   * create the ident once the user logged in with them.
   *
   * An address counts as proven like for the login: once verified, or when another provider of the same account that is
   * trusted for it vouched for it. Every check of this service goes through this method.
   * @param ident - the stored ident
   * @returns true when proven
   */
  protected async isProven(ident: Ident): Promise<boolean> {
    return ident.provider !== "email" || runAsSystem(() => this.authenticationService.isProven(ident));
  }

  /**
   * Find who proved an ident
   * @param key - key of an ident
   * @returns the user who proved this ident, undefined when nobody did
   */
  protected async getProvenOwner(key: IdentKey): Promise<User | undefined> {
    const ident = await runAsSystem<Promise<Ident>>(() =>
      this.authenticationService.getIdentModel().ref(key).getOrNull()
    );
    if (!ident?.getUser() || !(await this.isProven(ident))) {
      return undefined;
    }
    return this.getUser(ident.getUser().toString());
  }

  /**
   * Load a user
   * @param uuid - uuid of a user
   * @returns the user, undefined when missing
   */
  protected async getUser(uuid: string): Promise<User | undefined> {
    return (
      (await runAsSystem<Promise<User>>(() => this.authenticationService.getUserModel().ref(uuid).getOrNull())) ??
      undefined
    );
  }

  /**
   * Keys of the pending invitations a user can answer now: theirs, and the ones of the idents they proved
   * @param userId - the user
   * @returns the keys
   */
  protected async getInvitationKeys(userId: string): Promise<string[]> {
    const idents: Ident[] = (
      await runAsSystem<Promise<any>>(() => this.authenticationService.getIdentModel().query("_user = ?", [userId]))
    ).results;
    const keys = [`user_${userId}`];
    for (const ident of idents) {
      if (ident.provider && (await this.isProven(ident))) keys.push(this.identKey(ident));
    }
    return keys;
  }

  /**
   * Load the model of an invitation
   * @param uuid - uuid of the model
   * @returns the model, undefined when it does not exist
   */
  protected async getTarget(uuid: string): Promise<any> {
    const target = await this.model.ref(uuid).getOrNull();
    return target && !target.isDeleted?.() ? target : undefined;
  }

  /**
   * Whether an inviter can give a metadata now
   * @param model - the model
   * @param inviter - uuid of the inviter
   * @param metadata - what the invited user would receive
   * @param current - what the invited user already has
   * @returns true when the inviter can give this metadata now
   */
  protected async isAllowed(model: Invitable, inviter: string, metadata: any, current?: any): Promise<boolean> {
    const user = await this.getUser(inviter);
    return !!user && (await model.canInvite(user, metadata, current)) === true;
  }

  /**
   * Read a pending invitation
   * @param pendings - the pending invitations of a model
   * @param key - the key of the invitation
   * @returns the invitation, undefined when there is none or when it does not tell who invited
   */
  protected getPending(pendings: InvitationMap, key: string): PendingInvitation | undefined {
    const pending = hasOwn(pendings, key) ? pendings[key] : undefined;
    return typeof pending?.inviter === "string" && pending.metadata !== undefined ? pending : undefined;
  }

  /**
   * Check that a user can replace or remove a pending invitation: only one they could have made, unless nobody can
   * accept it any more
   * @param model - the model
   * @param pendings - its pending invitations
   * @param key - the key of the invitation
   * @param userId - who changes it
   * @throws WebdaError.Forbidden otherwise
   */
  protected async checkReplace(model: Invitable, pendings: InvitationMap, key: string, userId: string): Promise<void> {
    const pending = this.getPending(pendings, key);
    if (
      pending &&
      !(await this.isAllowed(model, userId, pending.metadata)) &&
      (await this.isAllowed(model, pending.inviter, pending.metadata))
    ) {
      throw new WebdaError.Forbidden("You cannot replace or remove this invitation");
    }
  }

  /**
   * Choose between the invitations of a user, sent to them and to their idents: the one whose inviter could have made
   * all the others, or the first
   * @param model - the model
   * @param invitations - the invitations that can be accepted
   * @returns the invitation, undefined when there is none
   */
  protected async chooseInvitation(
    model: Invitable,
    invitations: PendingInvitation[]
  ): Promise<PendingInvitation | undefined> {
    for (const candidate of invitations) {
      const allowed = await Promise.all(invitations.map(i => this.isAllowed(model, candidate.inviter, i.metadata)));
      if (allowed.every(Boolean)) {
        return candidate;
      }
    }
    return invitations[0];
  }

  /**
   * Change the invitations of a model: the change is computed again when another one was written in between, so an
   * answer, an invitation and a removal running together are all kept
   * @param load - load the model, and check that it can be changed. Nothing is done when it returns undefined
   * @param update - change the copies of the accepted and pending invitations, return undefined to write nothing
   * @returns what `update` returned
   */
  protected async change<R>(
    load: () => Promise<any>,
    update: (model: any, accepted: InvitationMap, pendings: InvitationMap) => Promise<R>
  ): Promise<R | undefined> {
    const { attribute } = this.parameters;
    const [pendingAttribute, revisionAttribute] = [
      this.parameters.pendingAttribute!,
      this.parameters.revisionAttribute!
    ];
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const model = await load();
      if (!model) {
        return undefined;
      }
      const repository = model.getRepository();
      const key = model.getPrimaryKey();
      const revision = model[revisionAttribute];
      if (typeof revision !== "number") {
        await repository.incrementAttribute(key, revisionAttribute);
        continue;
      }
      if (Array.isArray(model[attribute])) {
        throw new Error(`Attribute '${attribute}' of ${this.parameters.model} must be a map by user uuid`);
      }
      const accepted = { ...model[attribute] };
      const pendings = { ...model[pendingAttribute] };
      const result = await update(model, accepted, pendings);
      if (result === undefined) {
        return undefined;
      }
      const values = { [attribute]: accepted, [pendingAttribute]: pendings, [revisionAttribute]: revision + 1 };
      try {
        await repository.patch(key, values, revisionAttribute, revision);
        model.load(values);
        markWritten(model, Object.keys(values));
        return result;
      } catch (err) {
        // Only a concurrent change is tried again
        const current = await this.getTarget(model.getUUID());
        if (current && current[revisionAttribute] === revision) {
          throw err;
        }
      }
    }
    throw new WebdaError.Conflict("The invitations are being changed, try again");
  }

  /**
   * Route handler dispatching GET/POST/PUT/DELETE invitation requests
   *
   * @param ctx - incoming web context
   * @returns promise resolving when the request is handled
   */
  async invite(ctx: WebContext) {
    const method = ctx.getHttpContext().getMethod();
    if (method === "PUT") {
      return this.answerInvitation(ctx);
    }
    const load = () =>
      loadModelForAction(this.model, ctx.getParameters().uuid, ctx, method === "DELETE" ? "uninvite" : "invite");
    // A missing model and a model the caller cannot read answer the same NotFound, before anything else is checked
    const model: any = await load();
    if (method === "GET") {
      const pendings = model[this.parameters.pendingAttribute!] ?? {};
      ctx.write(
        Object.fromEntries(
          Object.keys(pendings).map(key => [key, this.getPending(pendings, key)?.metadata ?? pendings[key]])
        )
      );
      return;
    }
    const userId = ctx.getCurrentUserId();
    const inviter = userId ? await this.getUser(userId) : undefined;
    if (!inviter) {
      throw new WebdaError.Unauthorized("Login required");
    }
    const body = this.checkInvitation(await ctx.getRequestBody());
    return method === "DELETE" ? this.uninvite(ctx, body, load) : this.sendInvitations(ctx, body, load, inviter);
  }

  /**
   * Check the body of a request
   * @param body - as sent by the client
   * @returns the body, with its lists
   * @throws WebdaError.BadRequest when a list is not one of strings, or when there are too many invitations
   */
  protected checkInvitation(body: any): Invitation {
    const lists = [body?.users ?? [], body?.idents ?? []];
    if (!lists.every(list => Array.isArray(list) && list.every(i => typeof i === "string" && i.length > 0))) {
      throw new WebdaError.BadRequest("users and idents must be lists of strings");
    }
    if (lists[0].length + lists[1].length > this.parameters.maxInvitations!) {
      throw new WebdaError.BadRequest(`No more than ${this.parameters.maxInvitations} invitations at once`);
    }
    const [users, idents] = lists.map(list => [...new Set<string>(list)]);
    return { ...body, users, idents };
  }

  /**
   * Accept or refuse an invitation on behalf of the current user
   *
   * A missing model, a model without invitation for this user and one already answered are all "gone"
   * @param ctx - web context containing the accept/refuse body
   */
  async answerInvitation(ctx: WebContext<InvitationAnswerBody>) {
    const userId = ctx.getCurrentUserId();
    if (!userId) {
      throw new WebdaError.Unauthorized("Login required");
    }
    const accept = (await ctx.getInput())?.accept;
    if (typeof accept !== "boolean") {
      throw new WebdaError.BadRequest("accept must be true or false");
    }
    const uuid: string = ctx.getParameters().uuid;
    const load = async () => {
      const target = await this.getTarget(uuid);
      if (!target) {
        await this.removeInvitationFromUser(userId, uuid);
        throw new WebdaError.Gone("Invitation is gone");
      }
      return target;
    };
    const answer = await this.change(load, async (model, accepted, pendings) => {
      const keys = (await this.getInvitationKeys(userId)).filter(key => this.getPending(pendings, key));
      if (!keys.length) {
        return undefined;
      }
      const invitations: PendingInvitation[] = [];
      for (const key of keys) {
        const pending = this.getPending(pendings, key)!;
        delete pendings[key];
        if (!accept || (await this.isAllowed(model, pending.inviter, pending.metadata))) {
          invitations.push(pending);
        }
      }
      const granted = accept ? await this.chooseInvitation(model, invitations) : invitations[0];
      // Somebody who is already in keeps what they have
      if (accept && granted && !hasOwn(accepted, userId)) {
        accepted[userId] = granted.metadata;
      }
      return { model, keys, granted };
    });
    if (answer) {
      await this.forgetIdents(answer.keys, uuid);
    }
    if (accept && answer?.granted) {
      const inviter = await this.getUser(answer.granted.inviter);
      await this.addInvitationToUser(
        userId,
        uuid,
        this.getMapFields(answer.model),
        inviter && this.getPublicInviter(inviter),
        false
      );
    } else {
      await this.removeInvitationFromUser(userId, uuid, true);
    }
    if (!answer?.granted) {
      throw new WebdaError.Gone("Invitation is gone");
    }
    await this.emit("Invitation.Accepted", <EventInvitationAnswered>{
      metadata: answer.granted.metadata,
      model: answer.model,
      context: ctx,
      accept
    });
  }

  /**
   * Remove users and idents from a model: their invitations, and what they received when they accepted one
   * @param ctx - the caller context
   * @param body - who to remove
   * @param load - load the model with the rights of the caller
   */
  protected async uninvite(ctx: WebContext, body: Invitation, load: () => Promise<any>) {
    const keys = new Set<string>();
    const users = new Set<string>(body.users);
    for (const ident of body.idents) {
      // As listed by GET, for an invitation stored before idents were checked
      keys.add(`ident_${ident}`);
      if (ident.includes(":")) {
        const key = this.parseIdent(ident);
        keys.add(this.identKey(key));
        const owner = await this.getProvenOwner(key);
        if (owner) {
          users.add(owner.getUUID());
        }
      }
    }
    // Somebody who is removed must not come back with an invitation sent to one of their addresses
    for (const user of users) {
      (await this.getInvitationKeys(user)).forEach(key => keys.add(key));
    }
    const { model, idents } = (await this.change(load, async (model, accepted, pendings) => {
      const removed = [...keys].filter(key => hasOwn(pendings, key));
      for (const key of removed) {
        await this.checkReplace(model, pendings, key, ctx.getCurrentUserId()!);
        delete pendings[key];
      }
      users.forEach(user => delete accepted[user]);
      return { model, idents: removed.filter(key => key.startsWith("ident_")) };
    }))!;
    await this.forgetIdents(idents, model.getUUID());
    await Promise.all([...users].map(user => this.removeInvitationFromUser(user, model.getUUID())));
    await this.emit("Invitation.Removed", <EventInvitationRemoved>{
      metadata: body.metadata,
      users: [...users],
      idents: idents.map(key => key.substring(6)),
      model,
      context: ctx
    });
  }

  /**
   * Invite users and idents
   *
   * Every ident gets the same pending invitation, whether it has an account or not
   * @param ctx - the caller context
   * @param body - who to invite, and what they receive
   * @param load - load the model with the rights of the caller
   * @param inviter - the caller
   */
  protected async sendInvitations(ctx: WebContext, body: Invitation, load: () => Promise<any>, inviter: User) {
    if (body.metadata === undefined || body.metadata === null) {
      throw new WebdaError.BadRequest("metadata is required");
    }
    const { autoAccept } = this.parameters;
    const targets = new Map<string, InvitationTarget>();
    for (const ident of body.idents.map(i => this.parseIdent(i))) {
      const key = this.identKey(ident);
      targets.set(key, { key, ident, user: await this.getProvenOwner(ident) });
    }
    for (const uuid of body.users) {
      const user = await this.getUser(uuid);
      if (user) {
        targets.set(`user_${uuid}`, { key: `user_${uuid}`, user });
      }
    }
    const model = await this.change(load, async (model, accepted, pendings) => {
      if (!(await this.isAllowed(model, inviter.getUUID(), body.metadata))) {
        throw new WebdaError.Forbidden("You cannot give this metadata");
      }
      for (const { key, ident, user } of targets.values()) {
        await this.checkReplace(model, pendings, key, inviter.getUUID());
        const uuid = user?.getUUID();
        const current = uuid && hasOwn(accepted, uuid) ? accepted[uuid] : undefined;
        if (autoAccept && uuid) {
          if (current !== undefined && !(await this.isAllowed(model, inviter.getUUID(), body.metadata, current))) {
            throw new WebdaError.Forbidden("You cannot replace what a user already has");
          }
          accepted[uuid] = body.metadata;
          delete pendings[key];
        } else if (ident || current === undefined) {
          pendings[key] = { metadata: body.metadata, inviter: inviter.getUUID() } satisfies PendingInvitation;
        }
      }
      return model;
    });
    const metadata = this.getMapFields(model);
    const texts = this.getTexts(metadata, this.parameters.mapFields);
    const publicInviter = this.getPublicInviter(inviter);
    for (const { ident, user } of targets.values()) {
      if (user) {
        await this.addInvitationToUser(user.getUUID(), model.getUUID(), metadata, publicInviter, !autoAccept);
      }
      if (ident && !(autoAccept && user)) {
        // Also when somebody holds the address: another one may prove it before the answer
        await this.rememberIdent(this.identKey(ident), model.getUUID());
      }
      await this.notify(user, ident, inviter, {
        model: { uuid: model.getUUID(), ...texts },
        metadata: texts,
        notification: this.getTexts(body.notification, this.parameters.notificationFields!),
        inviter: { uuid: publicInviter.uuid, ...this.getTexts(publicInviter, ["displayName"]) },
        pending: !autoAccept || !user,
        registered: !!user
      });
    }
    await this.emit("Invitation.Sent", <EventInvitationSent>{
      metadata: body.metadata,
      notification: body.notification,
      users: [...targets.values()].filter(t => t.user).map(t => t.user),
      idents: [...targets.values()].filter(t => !t.user).map(t => t.key.substring(6)),
      model,
      context: ctx
    });
  }

  /**
   * Read the mapped fields of a model
   * @param model - the model
   * @returns its fields shown to the invited users
   */
  protected getMapFields(model: any): Record<string, unknown> {
    return Object.fromEntries(this.parameters.mapFields.map(field => [field, model[field]]));
  }

  /**
   * What the invited users see of the inviter: not their email
   * @param inviter - the inviter
   * @returns the public entry
   */
  protected getPublicInviter(inviter: User): any {
    const { uuid, displayName, avatar } = inviter.toPublicEntry();
    return { uuid, displayName, avatar };
  }

  /**
   * Prepare a text written by a user for a notification: short, on one line, without tag, and without anything that a
   * mail client turns into a link. Clients link `evil.example` alone, so a space separates what could be an address.
   * @param value - the text
   * @returns the text to send
   */
  protected getText(value: string): string {
    const text = value
      .replace(/[\p{Cc}\p{Cf}\p{Z}<>]+/gu, " ")
      // Every form of the slash, a single one is left
      .replace(/[/\\\u2044\u2215\uFF0F\uFF3C]+/g, "/")
      // A dot, an at sign (with the forms that domain names accept) or an ampersand before anything
      .replace(/[.\u2024\u3002\uFE52\uFF0E\uFF61@\uFE6B\uFF20&](?=\S)/g, "$& ")
      // A scheme, not an hour
      .replace(/(?<!\d)[:\uFE13\uFE55\uFF1A](?=\S)/g, "$& ")
      .trim();
    return Array.from(text).slice(0, MAX_TEXT).join("");
  }

  /**
   * Prepare fields for a notification
   * @param source - an object
   * @param fields - the fields to keep
   * @returns the fields that are texts, numbers or booleans
   */
  protected getTexts(source: any, fields: string[]): Record<string, unknown> {
    return Object.fromEntries(
      fields
        .filter(f => source && hasOwn(source, f) && ["string", "number", "boolean"].includes(typeof source[f]))
        .map(f => [f, typeof source[f] === "string" ? this.getText(source[f]) : source[f]])
    );
  }

  /**
   * Add an invitation to the list of a user
   * @param userId - the invited user
   * @param uuid - uuid of the model
   * @param metadata - mapped fields copied from the model
   * @param inviter - public entry of the inviter
   * @param pending - whether the user has to answer
   * @returns when it is listed
   */
  protected async addInvitationToUser(userId: string, uuid: string, metadata: any, inviter: any, pending: boolean) {
    const invitations = await this.getUserInvitations(userId);
    if (invitations.some(i => i.model === uuid)) {
      return pending ? undefined : this.setAccepted(userId, uuid);
    }
    if (pending && invitations.filter(i => i.pending).length >= MAX_LISTED) {
      this.log("WARN", `User ${userId} has too many pending invitations: not listed`);
      return;
    }
    await this.authenticationService
      .getUserModel()
      .getRepository()
      .upsertItemToCollection(userId, this.parameters.mapAttribute, {
        model: uuid,
        metadata,
        inviter,
        pending
      });
  }

  /**
   * Load the list of a user
   * @param userId - the user
   * @returns their invitations
   */
  protected async getUserInvitations(userId: string): Promise<UserInvitation[]> {
    return ((await this.getUser(userId)) as any)?.[this.parameters.mapAttribute] ?? [];
  }

  /**
   * Find an invitation in the list of a user
   * @param userId - the user
   * @param uuid - uuid of the model
   * @returns the entry and its index, undefined when it is not listed
   */
  protected async findUserInvitation(userId: string, uuid: string) {
    const invitations = await this.getUserInvitations(userId);
    const index = invitations.findIndex(i => i.model === uuid);
    return index < 0 ? undefined : { index, entry: invitations[index] };
  }

  /**
   * Mark an invitation as accepted in the list of a user
   * @param userId - the user
   * @param uuid - uuid of the model
   */
  protected async setAccepted(userId: string, uuid: string): Promise<void> {
    const found = await this.findUserInvitation(userId, uuid);
    if (found?.entry.pending) {
      await this.authenticationService
        .getUserModel()
        .getRepository()
        .upsertItemToCollection(
          userId,
          this.parameters.mapAttribute,
          { ...found.entry, pending: false },
          found.index,
          "model",
          uuid
        );
    }
  }

  /**
   * Remove a model invitation from a user's invitation list
   * @param userId - UUID of the user to remove the invitation from
   * @param uuid - UUID of the model whose invitation should be removed
   * @param pendingOnly - keep an accepted invitation
   */
  protected async removeInvitationFromUser(userId: string, uuid: string, pendingOnly: boolean = false): Promise<void> {
    const found = await this.findUserInvitation(userId, uuid);
    if (found && (!pendingOnly || found.entry.pending)) {
      await this.authenticationService
        .getUserModel()
        .getRepository()
        .deleteItemFromCollection(userId, this.parameters.mapAttribute, found.index, "model", uuid);
    }
  }

  /**
   * Load an entry of the invitation store
   * @param kind - what the entry is about
   * @param id - its identifier, stored as a digest only
   * @param defaults - attributes of a new entry, undefined to only read
   * @returns the reference and the content of the entry, undefined when it does not exist
   */
  protected async getEntry(kind: string, id: string, defaults?: any) {
    const repository: any = this.invitationStore.getRepository(useRegistry() as any);
    const uuid = `invitation-${this.getName()}-${kind}-${this.digest(id)}`;
    if (!(await repository.exists(uuid))) {
      if (!defaults) {
        return { repository, uuid, entry: undefined };
      }
      try {
        await repository.create({ uuid, ...defaults });
      } catch (err) {
        if (!(await repository.exists(uuid))) throw err;
      }
    }
    return { repository, uuid, entry: await repository.get(uuid) };
  }

  /**
   * Remember that an ident is invited, to tell who proves it
   * @param key - key of the pending invitation
   * @param model - uuid of the model
   */
  protected async rememberIdent(key: string, model: string): Promise<void> {
    const { repository, uuid } = await this.getEntry("ident", key, {});
    await repository.setAttribute(uuid, `model_${this.digest(model)}`, model);
  }

  /**
   * Forget the invitations of idents to a model
   * @param keys - keys of the pending invitations
   * @param model - uuid of the model
   */
  protected async forgetIdents(keys: string[], model: string): Promise<void> {
    const attribute = `model_${this.digest(model)}`;
    for (const key of keys.filter(k => k.startsWith("ident_"))) {
      const { repository, uuid, entry } = await this.getEntry("ident", key);
      if (entry?.[attribute]) {
        await repository.removeAttribute(uuid, attribute);
      }
    }
  }

  /**
   * Count a notification
   * @param kind - what is limited
   * @param id - its identifier
   * @param limit - notifications allowed in the window
   * @returns false when the limit is reached
   */
  protected async countNotification(kind: string, id: string, limit: number): Promise<boolean> {
    const now = Date.now();
    const { repository, uuid, entry } = await this.getEntry(kind, id, { count: 0, windowAt: now });
    if (entry.windowAt + this.parameters.notificationWindow! * 1000 <= now) {
      try {
        await repository.patch(uuid, { count: 0, windowAt: now }, "windowAt", entry.windowAt);
      } catch {
        // Another request opened the new window
      }
    }
    await repository.incrementAttribute(uuid, "count");
    return (await repository.get(uuid)).count <= limit;
  }

  /**
   * Notify an invited user or address, if a notification template is configured
   *
   * What prevents a notification is logged and not told to the inviter, who would learn about the address
   * @param user - the invited user, when known
   * @param ident - the invited ident
   * @param inviter - who invited
   * @param replacements - template variables for the notification
   */
  protected async notify(user: User | undefined, ident: InvitationTarget["ident"], inviter: User, replacements: any) {
    const stored = ident?.provider === "email" ? ident.providerUid : user?.getEmail();
    // What is stored may not be exactly one address: it is then not mailed
    const email = parseEmailAddress(stored)?.address;
    if (stored && !email) {
      this.log("WARN", `The email of ${user?.getUUID() ?? "an ident"} is not exactly one address: not notified`);
      return;
    }
    if (!this.parameters.notification || (!user && !email)) {
      return;
    }
    const address = email ?? `user_${user!.getUUID()}`;
    const { maxNotificationsPerAddress, maxNotificationsPerInviter } = this.parameters;
    try {
      if (
        !(await this.countNotification("inviter", inviter.getUUID(), maxNotificationsPerInviter!)) ||
        !(await this.countNotification("address", address, maxNotificationsPerAddress!))
      ) {
        this.log("WARN", `Too many invitations by ${inviter.getUUID()} or to the same address: not notified`);
        return;
      }
      await this.notificationService.sendNotification(
        user ?? new Ident({ ...ident, email } as any),
        this.parameters.notification,
        replacements
      );
    } catch (err) {
      this.log("ERROR", "Cannot notify an invitation", err);
    }
  }

  /**
   * When a user logs in or links an ident, give them the invitations sent to it before they proved it
   *
   * @param evt - authentication event
   */
  protected async identListener(evt: IdentEvent): Promise<void> {
    const userId = evt.userId ?? evt.user?.getUUID();
    if (!evt.ident?.provider || !userId) {
      return;
    }
    const { providerUid, provider, email } = evt.ident;
    try {
      const idents = [{ providerUid, provider }];
      const address = provider === "email" ? undefined : parseEmailAddress(email)?.address;
      if (address) {
        idents.push({ providerUid: address, provider: "email" });
      }
      for (const ident of idents) {
        await this.claimInvitations(userId, ident);
      }
    } catch (err) {
      // An invitation must not prevent a login
      this.log("ERROR", "Cannot give the invitations of an ident", err);
    }
  }

  /**
   * Give to a user the invitations sent to an ident, if they proved it
   * @param userId - the user
   * @param ident - key of the ident
   */
  protected async claimInvitations(userId: string, ident: IdentKey): Promise<void> {
    const key = this.identKey(ident);
    const { entry } = await this.getEntry("ident", key);
    let uuids: string[] = Object.keys(entry ?? {})
      .filter(k => k.startsWith("model_"))
      .map(k => entry[k]);
    if (!uuids.length || (await this.getProvenOwner(ident))?.getUUID() !== userId) {
      return;
    }
    // A login does a limited work: the next one continues
    let room = MAX_LISTED;
    if (!this.parameters.autoAccept) {
      const listed = await this.getUserInvitations(userId);
      uuids = uuids.filter(uuid => !listed.some(i => i.model === uuid));
      room -= listed.filter(i => i.pending).length;
    }
    for (const uuid of uuids.slice(0, Math.max(room, 0))) {
      const pending = this.parameters.autoAccept
        ? await this.change(
            () => this.getTarget(uuid),
            async (model, accepted, pendings) => {
              const invitation = this.getPending(pendings, key);
              if (!invitation || !(await this.isAllowed(model, invitation.inviter, invitation.metadata))) {
                return undefined;
              }
              delete pendings[key];
              if (!hasOwn(accepted, userId)) {
                accepted[userId] = invitation.metadata;
              }
              return invitation;
            }
          )
        : this.getPending((await this.getTarget(uuid))?.[this.parameters.pendingAttribute!] ?? {}, key);
      const inviter = pending && (await this.getUser(pending.inviter));
      const target = pending && (await this.getTarget(uuid));
      if (inviter && target) {
        await this.addInvitationToUser(
          userId,
          uuid,
          this.getMapFields(target),
          this.getPublicInviter(inviter),
          !this.parameters.autoAccept
        );
      }
      // Kept until the answer otherwise: somebody else may prove the address
      if (this.parameters.autoAccept || !inviter || !target) {
        await this.forgetIdents([key], uuid);
      }
    }
  }
}
