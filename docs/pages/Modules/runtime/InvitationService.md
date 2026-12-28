# Invitation Service

The `InvitationService` (from `@webda/runtime`) invites users on an object, by user uuid or by ident: an email address,
or the identifier of an account on another provider. The invited person may not have an account yet.

## Configuration

```json
{
  "Invitations": {
    "type": "Webda/InvitationService",
    "model": "MyApp/Company",
    "invitationStore": "InvitationStore",
    "attribute": "members",
    "mapAttribute": "companies",
    "mapFields": ["name"],
    "notification": "COMPANY_INVITATION"
  }
}
```

| Parameter                    | Default                      | Description                                                                    |
| ---------------------------- | ---------------------------- | ------------------------------------------------------------------------------ |
| `model`                      |                              | Model the users are invited on                                                 |
| `invitationStore`            |                              | Store that finds the invitations of an ident once it is proven, and the limits |
| `attribute`                  |                              | Attribute of the model with what each user received, by user uuid              |
| `pendingAttribute`           | `<attribute>Pending`         | Attribute of the model with the pending invitations                            |
| `revisionAttribute`          | `<pendingAttribute>Revision` | Numeric attribute of the model, incremented by each change                     |
| `mapAttribute`               |                              | Attribute of the user listing their invitations                                |
| `mapFields`                  | `[]`                         | Fields of the model copied in this list and given to the notification          |
| `autoAccept`                 | `false`                      | Add the users without asking them                                              |
| `notification`               |                              | Template to send. Nothing is sent without it                                   |
| `notificationService`        | `Mailer`                     | Service that sends it                                                          |
| `notificationFields`         | `[]`                         | Fields of the `notification` of the request given to the template              |
| `maxInvitations`             | `50`                         | Users and idents in one request                                                |
| `maxNotificationsPerAddress` | `5`                          | Notifications sent to one address during `notificationWindow`, whoever invites |
| `maxNotificationsPerInviter` | `100`                        | Notifications sent for one inviter during `notificationWindow`                 |
| `notificationWindow`         | `86400`                      | Seconds                                                                        |
| `url`                        | `/<plural of the model>`     | Prefix of the routes                                                           |

## Model

```typescript
import type { Invitable } from "@webda/runtime";

export class Company extends UuidModel implements Invitable {
  name: string;
  /** @readOnly */
  members: Record<string, "reader" | "writer" | "admin"> = {};
  /** @serverOnly */
  membersPending: Record<string, any> = {};
  /** @serverOnly */
  membersPendingRevision: number = 0;

  async canAct(context: IOperationContext, action: string) {
    const role = this.members[context.getCurrentUserId()];
    // `invite` also lists the pending invitations, `uninvite` also removes the members
    return action === "get" ? role !== undefined : role === "admin";
  }

  async canInvite(inviter: User, metadata: any, current?: any) {
    return this.members[inviter.getUUID()] === "admin" && ["reader", "writer", "admin"].includes(metadata);
  }
}
```

- The service writes `attribute`, `pendingAttribute` and `revisionAttribute` of the model, and `mapAttribute` of the
  user. It does not start when a client can set one of them: annotate them with `@readOnly` or `@serverOnly`.
- `attribute` is a map by user uuid, not the list of an ACL.
- `canInvite` is required: it decides whether a user can give a `metadata`. It receives what the client sent, so refuse
  the values that you do not know, and those above the rights of the inviter. It is called when the invitation is sent
  **and again when it is accepted**: an invitation of somebody who left, or lost the rights to give it, is over. With
  `autoAccept`, `current` is what the user already has and would lose.

## Routes

| Request                                | Body                                          | Allowed by                                |
| -------------------------------------- | --------------------------------------------- | ----------------------------------------- |
| `GET /companies/{uuid}/invitations`    |                                               | `canAct(..., "invite")`                   |
| `POST /companies/{uuid}/invitations`   | `users`, `idents`, `metadata`, `notification` | `canAct(..., "invite")` and `canInvite`   |
| `PUT /companies/{uuid}/invitations`    | `accept`: `true` or `false`                   | a pending invitation for the current user |
| `DELETE /companies/{uuid}/invitations` | `users`, `idents`                             | `canAct(..., "uninvite")`                 |

An ident is `<providerUid>:<provider>`, for example `jane@example.com:email`. Emails are compared trimmed and in lower
case.

## Who can accept

An invitation to an ident belongs to the user who **proved** it, at the time of the answer. Registering with an address
does not prove it: the address has to be verified. See [Authentication](../../Security/Authentication.md).

- The invitation is listed on the user (`mapAttribute`) when they log in with the proven ident, or link it. With
  `autoAccept`, they are added at that time.
- Accepting gives the `metadata` stored with the invitation. A user who is already in keeps what they have.
- An invitation is answered once. Without invitation, after an answer or a removal, or when the object does not exist
  any more, the answer is the same `410`.
- Removing a user also removes the invitations sent to the idents they proved.

The inviter is not told whether an ident has an account: the answer and the list of the pending invitations are the
same. With `autoAccept`, a proven ident is added at once, so the members do tell it.

## Notifications

The template receives `model`, `metadata` (the `mapFields`), `notification`, `inviter` (`uuid`, `displayName`,
`avatar`), `pending` and `registered`. Texts written by users are cut to 200 characters on one line. They are not
trusted: use the escaped syntax of the template engine (`{{ }}` in Mustache), and expect that a mail client turns an
address found in a name into a link.

The service gives no link: write the public address of the application in the template, never one read from the request.

A notification over the limits, or that cannot be sent, is logged. The invitation is stored in every case.
