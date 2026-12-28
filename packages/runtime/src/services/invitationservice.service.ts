import {
  isModelActionAllowed,
  loadModelForAction,
  EventWithContext,
  WebdaError,
  CoreModel,
  Ident,
  Inject,
  parseEmailAddress,
  Service,
  ServiceParameters,
  useModel,
  useModelMetadata,
  WebContext,
  OperationContext
} from "@webda/core";
import type { User } from "@webda/core";
import type { IAuthenticationService, EventAuthenticationRegister } from "@webda/core";

/**
 * Authentication service as used by the invitation service
 *
 * The legacy helpers are kept loosely typed until this package is ported to the new authentication
 */
type InvitationAuthentication = IAuthenticationService & {
  getUserModel(): any;
  getIdentModel(): any;
  on(event: string, listener: (evt: any) => any): any;
};
import type { NotificationService } from "@webda/core";

/**
 * Mark a promise that is awaited after other work as handled: its rejection is then reported by that await only,
 * and not as an unhandled rejection when it fails before
 * @param promise - the promise
 * @returns the same promise
 */
function awaitedLater<T>(promise: Promise<T>): Promise<T> {
  promise.catch(() => {});
  return promise;
}

/**
 * Invitation metadata stored on a model attribute, keyed by user uuid or by `user_`/`ident_` prefixed ids
 */
type InvitationMap = Record<string, unknown>;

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
 * Invitation answer body interface
 */
interface InvitationAnswerBody {
  /**
   * Whether accept is enabled
   */
  accept: boolean;
}

/**
 * Invitation interface
 */
interface Invitation {
  /**
   * User to invite to target
   */
  users: string[];
  /**
   * Ident uuid to target
   */
  idents: string[];
  /**
   * Any additional data to include with the invite
   */
  metadata: any;
  /**
   * Notification info to pass to the notification service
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
   * Used to store pending invitation
   */
  invitationStore: string;
  /**
   * Fields to duplicate
   */
  mapFields: string[];
  /**
   * Attribute to use for the mapping
   */
  mapAttribute: string;
  /**
   * Attribute where to store once the invitation is accepted
   *
   * If attribute is __acls, the multiple will be ignored and the storage
   * will be compatible with AclModel
   *
   * Where to store within the model User
   */
  attribute: string;
  /**
   * Attribute where to store once the invitation is created and pending
   *
   * Where to store within the model Ident and User
   */
  pendingAttribute: string;
  /**
   * Define if several invitation can be accepted or just one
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
   * URL
   */
  url?: string;

  /**
   * Apply defaults and validate attribute naming constraints
   */
  default() {
    this.authenticationService ??= "Authentication";
    if (typeof this.mapFields === "string") {
      this.mapFields = (<string>this.mapFields).split(",");
    }
    this.mapFields ??= [];
    this.multiple ??= true;
    this.pendingAttribute ??= `${this.attribute}Pending`;
    if (this.autoAccept && !this.multiple) {
      throw new Error(`You cannot have multiple=false with autoAccept=true`);
    }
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
 * Allow to use invitation on AclModel
 *
 * Once you add a new ACE with a user, it will invite
 * and act as Mapper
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
  invitationStore: any;
  /**
   * CoreModel to manage invitation on
   */
  model: any;

  /**
   * Register invitation routes and event listeners on the authentication service
   * @returns this instance for chaining
   */
  resolve(): this {
    super.resolve();
    // Register
    this.authenticationService.on("Authentication.Register", (evt: EventAuthenticationRegister) =>
      this.registrationListener(evt)
    );
    this.model = useModel(this.parameters.model);
    const Metadata = useModelMetadata(this.model as any);
    // The invitations are written by this service only: a client must not be able to send them
    for (const attribute of [this.parameters.attribute, this.parameters.pendingAttribute]) {
      if (Object.keys(Metadata.Schemas?.Input?.properties ?? {}).includes(attribute)) {
        throw new Error(
          `Attribute '${attribute}' of ${this.parameters.model} can be set by a client: make it @readOnly or @serverOnly`
        );
      }
    }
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
        summary: "Remove invitation",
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
   * Accept or refuse an invitation on behalf of the current user
   * @param ctx - web context containing the accept/refuse body
   * @param model - target model the invitation is for (may be undefined if deleted)
   */
  async answerInvitation(ctx: WebContext<InvitationAnswerBody>, model: CoreModel) {
    const body = await ctx.getInput();
    // Invitation on the model is gone
    if (model === undefined) {
      await this.removeInvitationFromUser(ctx.getCurrentUserId(), ctx.getParameters().uuid);
      throw new WebdaError.Gone("Invitation is gone");
    }
    const user = await ctx.getCurrentUser<User>();
    const pendings = this.getInvitationMap(model, this.parameters.pendingAttribute);
    let metadata: unknown = undefined;
    ((user as any).getIdents?.() || []).forEach((i: any) => {
      if (pendings[`ident_${i.uuid}`]) {
        metadata = pendings[`ident_${i.uuid}`];
        delete pendings[`ident_${i.uuid}`];
      }
    });
    if (pendings[`user_${user.getUUID()}`]) {
      metadata = pendings[`user_${user.getUUID()}`];
      delete pendings[`user_${user.getUUID()}`];
    }
    if (metadata && body.accept) {
      this.getInvitationMap(model, this.parameters.attribute)[user.getUUID()] = metadata;
    }
    await this.updateModel(model);
    this.emit("Invitation.Accepted", <EventInvitationAnswered>{
      metadata,
      model,
      context: ctx,
      accept: body.accept
    });
  }

  /**
   * Persist the model's invitation and pending-invitation attributes
   *
   * @param model - the model instance to patch
   */
  protected async updateModel(model: CoreModel) {
    const attributes = model as unknown as Record<string, InvitationMap | undefined>;
    await model.patch({
      [this.parameters.attribute]: attributes[this.parameters.attribute],
      [this.parameters.pendingAttribute]: attributes[this.parameters.pendingAttribute]
    });
  }

  /**
   * Get an invitation map attribute of the model, initializing it if missing
   *
   * @param model - the model holding the invitations
   * @param attribute - name of the attribute (accepted or pending invitations)
   * @returns the invitation map stored on the model
   */
  protected getInvitationMap(model: CoreModel, attribute: string): InvitationMap {
    const attributes = model as unknown as Record<string, InvitationMap | undefined>;
    return (attributes[attribute] ??= {});
  }

  /**
   * Remove existing invitations for specified users and idents
   * @param ctx - operation context containing the uninvite payload
   * @param model - target model to remove invitations from
   */
  async uninvite(ctx: OperationContext<Invitation>, model: CoreModel) {
    const body: Invitation = await ctx.getInput();
    body.users ??= [];
    body.idents ??= [];
    const promises = [];
    const invitedIdents: string[] = [];
    const invitedUsers: string[] = [];
    const pendings = this.getInvitationMap(model, this.parameters.pendingAttribute);
    const accepted = this.getInvitationMap(model, this.parameters.attribute);
    for (const ident of body.idents) {
      if (pendings[`ident_${ident}`]) {
        // Remove from pending on the object
        delete pendings[`ident_${ident}`];
        // Remove from pending from the invitation store
        promises.push(
          this.invitationStore.removeAttribute(
            `${ident}_${this.getName()}`,
            <any>this.getInvitationAttribute(model.getUUID())
          )
        );
        invitedIdents.push(ident);
      } else {
        // Remove user
        promises.push(
          (async () => {
            const id: any = await this.authenticationService.getIdentModel().get(ident);
            if (id && id.getUser()) {
              delete accepted[id.getUser()];
              await this.removeInvitationFromUser(id.getUser().toString(), model.getUUID());
              invitedUsers.push(id.getUser().toString());
            }
          })()
        );
      }
    }
    for (const user of body.users) {
      if (pendings[`user_${user}`]) {
        delete pendings[`user_${user}`];
      } else if (accepted[user]) {
        delete accepted[user];
      }
      promises.push(this.removeInvitationFromUser(user, model.getUUID()));
      invitedUsers.push(user);
    }
    await Promise.all(promises);
    //
    await this.updateModel(model);
    this.emit("Invitation.Removed", <EventInvitationRemoved>{
      metadata: body.metadata,
      users: invitedUsers,
      idents: invitedIdents,
      model,
      context: ctx
    });
  }

  /**
   * Remove a model invitation from a user's invitation list
   * @param user - UUID of the user to remove the invitation from
   * @param model - UUID of the model whose invitation should be removed
   */
  protected async removeInvitationFromUser(user: string, model: string): Promise<void> {
    const userModel = await this.authenticationService.getUserModel().get(user);
    let index = 0;
    for (const invit of userModel[this.parameters.mapAttribute] || []) {
      if (invit.model === model) {
        await this.authenticationService
          .getUserModel()
          .ref(user)
          // @ts-ignore
          .deleteItemFromCollection(this.parameters.mapAttribute, index, "model", model);
        return;
      }
      index++;
    }
  }

  /**
   * Whether the current user (or one of its idents) has a pending invitation on the model
   * @param ctx - the caller context
   * @param model - the model
   * @returns true when invited
   */
  protected async hasPendingInvitation(ctx: WebContext, model: any): Promise<boolean> {
    const pendings = model?.[this.parameters.pendingAttribute] ?? {};
    const user: any = await ctx.getCurrentUser<User>();
    if (!user) {
      return false;
    }
    return (
      pendings[`user_${user.getUUID()}`] !== undefined ||
      (user.getIdents?.() || []).some((i: any) => pendings[`ident_${i.uuid}`] !== undefined)
    );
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
      // The invited user may not read the model yet: a model that is missing, or that the caller can neither read
      // nor has a pending invitation on, answers the same "gone" invitation
      let target: any;
      try {
        target = await this.model.ref(ctx.getParameters().uuid).get();
      } catch {
        // Repositories throw when the object does not exist
      }
      if (
        target &&
        !(await this.hasPendingInvitation(ctx, target)) &&
        !(await isModelActionAllowed(target, ctx, "get", this.model))
      ) {
        target = undefined;
      }
      return this.answerInvitation(ctx, target);
    }
    // A missing model and a model the caller cannot read answer the same NotFound
    const model = <any>(
      await loadModelForAction(this.model, ctx.getParameters().uuid, ctx, method === "DELETE" ? "uninvite" : "invite")
    );
    const inviter = await ctx.getCurrentUser<User>();
    model[this.parameters.attribute] ??= {};
    model[this.parameters.pendingAttribute] ??= {};
    if (method === "DELETE") {
      return this.uninvite(ctx, model);
    }
    // Retrieve invitation useful when invitation are hidden with a __
    if (ctx.getHttpContext().getMethod() === "GET") {
      ctx.write(model[this.parameters.pendingAttribute] || {});
      return;
    }
    const body: Invitation = await ctx.getRequestBody();
    // An invitation by email is mailed: its target must be exactly one address
    for (const ident of body.idents || []) {
      if (`${ident}`.endsWith("_email") && !parseEmailAddress(`${ident}`.slice(0, -"_email".length))) {
        throw new WebdaError.BadRequest("An email invitation must target exactly one email address");
      }
    }
    // For each ident
    const identsStore = this.authenticationService.getIdentModel();
    // Load all idents with orignal
    const invitations: { invitation: string; ident: any }[] = await Promise.all(
      (body.idents || []).map(async i => ({
        ident: await identsStore.get(i),
        invitation: i
      }))
    );

    const invitedIdents: string[] = [];
    const invitedUsers: any[] = [];
    const promises = [];
    const metadata: Record<string, unknown> = {};
    this.parameters.mapFields.forEach(f => (metadata[f] = model[f]));

    for (const invitation of invitations) {
      // User is known
      if (invitation.ident) {
        if (this.parameters.autoAccept) {
          model[this.parameters.attribute][invitation.ident.getUser().toString()] = body.metadata;
        } else if (!model[this.parameters.attribute][invitation.ident.getUser().toString()]) {
          // Add to the user
          model[this.parameters.pendingAttribute][`user_${invitation.ident.getUser().toString()}`] = body.metadata;
        }
        promises.push(
          awaitedLater(
            (async () => {
              const user = await this.authenticationService.getUserModel().get(invitation.ident.getUser().toString());
              invitedUsers.push(user);
              await this.addInvitationToUser(model, user, inviter, metadata, body.notification);
            })()
          )
        );
        continue;
      }
      // User is unknown to the platform
      invitedIdents.push(invitation.invitation);
      const invitUuid = `${invitation.invitation}_${this.getName()}`;
      model[this.parameters.pendingAttribute] ??= {};
      model[this.parameters.pendingAttribute][`ident_${invitation.invitation}`] = body.metadata;
      const invitInfo = {
        inviter: inviter.toPublicEntry(),
        metadata: body.metadata
      };
      if (await this.invitationStore.exists(invitUuid)) {
        promises.push(
          awaitedLater(
            this.invitationStore.setAttribute(invitUuid, <any>this.getInvitationAttribute(model.getUUID()), invitInfo)
          )
        );
      } else {
        promises.push(
          awaitedLater(
            this.invitationStore.create(invitUuid, {
              uuid: invitUuid,
              [this.getInvitationAttribute(model.getUUID())]: invitInfo
            })
          )
        );
      }
      // Notify ident
      const ident = invitation.invitation.split("_");
      await this.sendNotification(
        new Ident({
          provider: ident.pop(),
          providerUid: ident.join("_"),
          email: parseEmailAddress(ident.join("_"))?.address
        } as any),
        {
          model,
          metadata,
          notification: body.notification,
          inviter: inviter.toPublicEntry(),
          pending: !this.parameters.autoAccept,
          registered: true
        }
      );
    }
    // Check user direct invite
    body.users ??= [];
    promises.push(
      ...body.users.map(async u => {
        const user = await this.authenticationService.getUserModel().get(u);
        if (!user) {
          return;
        }
        if (this.parameters.autoAccept) {
          model[this.parameters.attribute][u] = body.metadata;
        } else if (!model[this.parameters.attribute][u]) {
          model[this.parameters.pendingAttribute][`user_${u}`] = body.metadata;
        }
        invitedUsers.push(user);
        await this.addInvitationToUser(model, user, inviter, metadata, body.notification);
      })
    );

    await Promise.all(promises);
    // Update model now
    await this.updateModel(model);
    this.emit("Invitation.Sent", <EventInvitationSent>{
      metadata: body.metadata,
      notification: body.notification,
      users: invitedUsers,
      idents: invitedIdents,
      model,
      context: ctx
    });
  }

  /**
   * Record an invitation on the user's profile and send a notification
   * @param model - target model the user is being invited to
   * @param user - the user receiving the invitation
   * @param inviter - the user who sent the invitation
   * @param metadata - mapped fields copied from the model
   * @param notification - notification payload to pass to the notification service
   */
  async addInvitationToUser(model: CoreModel, user: any, inviter: any, metadata: any, notification: any = {}) {
    if ((user[this.parameters.mapAttribute] || []).filter((p: UserInvitation) => p.model === model.getUUID()).length) {
      return;
    }
    await (this.authenticationService.getUserModel().ref(user.getUUID()) as any).upsertItemToCollection(
      this.parameters.mapAttribute,
      {
        model: model.getUUID(),
        metadata,
        inviter: inviter.toPublicEntry(),
        pending: !this.parameters.autoAccept
      }
    );
    // Notify user
    await this.sendNotification(user, {
      model,
      metadata,
      notification,
      inviter: inviter.toPublicEntry(),
      pending: !this.parameters.autoAccept,
      registered: true
    });
  }

  /**
   * Send a notification to a user or ident if a notification template is configured
   * @param user - the user or ident to notify
   * @param replacements - template variables for the notification
   */
  async sendNotification(user: User | Ident, replacements: any) {
    if (!this.parameters.notification) {
      return;
    }
    await this.notificationService.sendNotification(user, this.parameters.notification, replacements);
  }

  /**
   * Return which attribute would be used to store the invitation on ident invitation object
   * @param uuid - model UUID the invitation targets
   * @returns attribute key prefixed with "invit_"
   */
  getInvitationAttribute(uuid: string) {
    return `invit_${uuid}`;
  }

  /**
   * When a user registers with an invited ident, resolve all pending invitations for that ident
   *
   * @param evt - authentication registration event containing the new user and ident
   */
  async registrationListener(evt: EventAuthenticationRegister) {
    const uuid = `${evt.identId}_${this.getName()}`;
    const invitations = await this.invitationStore.get(uuid);
    if (!invitations) {
      return;
    }
    this.log("DEBUG", `Resolving invitation for ident ${evt.identId}`);
    // Load all models invited too
    const infos = await Promise.all(
      Object.keys(invitations)
        .filter(k => k.startsWith("invit_"))
        .map(async k => ({
          ...invitations[k],
          model: await this.model.ref(k.substring(6)).get()
        }))
    );

    // autoAccept is on so move to __acls
    const promises = [];

    // If autoAccept is false, just copy the pending invitation in the user
    const userAttributes = evt.user as unknown as Record<string, UserInvitation[] | undefined>;
    (userAttributes[this.parameters.mapAttribute] ??= []).push(
      ...infos
        .filter(m => m.model !== undefined)
        .map((m): UserInvitation => {
          const metadata: Record<string, unknown> = {};
          this.parameters.mapFields.forEach(f => (metadata[f] = m.model[f]));
          return {
            model: m.model.getUUID(),
            metadata,
            inviter: m.inviter,
            pending: !this.parameters.autoAccept
          };
        })
    );
    if (this.parameters.autoAccept) {
      for (const info of infos) {
        if (!info.model) {
          continue;
        }
        // Set the metadata
        info.model[this.parameters.attribute][evt.user.getUUID()] = info.metadata;
        // Remove pending
        delete info.model[this.parameters.pendingAttribute][`ident_${evt.identId}`];
        promises.push(this.updateModel(info.model));
      }
    }

    promises.push(invitations.delete());
    await Promise.all(promises);
  }
}
