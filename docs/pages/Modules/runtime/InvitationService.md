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
    "url": "/companies",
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
| `authenticationService`      | `Authentication`             | Service that tells when an ident is proven, and gives the user model           |
| `notificationFields`         | `[]`                         | Fields of the `notification` of the request given to the template              |
| `maxInvitations`             | `50`                         | Users and idents in one request                                                |
| `maxNotificationsPerAddress` | `5`                          | Notifications sent to one address during `notificationWindow`, whoever invites |
| `maxNotificationsPerInviter` | `100`                        | Notifications sent for one inviter during `notificationWindow`                 |
| `notificationWindow`         | `86400`                      | Seconds                                                                        |
| `url`                        | `/<plural of the model>`     | Prefix of the routes                                                           |

## Model

```typescript fragment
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

- `pendingAttribute` and `revisionAttribute` must be `@serverOnly`: the pending invitations hold the invited addresses,
  and everybody who reads the object would read them. The service does not start otherwise, and its error shows the
  declaration to write.
- It does not start either when a client can set `attribute`, or `mapAttribute` on the user: annotate them with
  `@readOnly` or `@serverOnly`.
- `attribute` is a map by user uuid, not the list of an ACL.
- `canInvite` is required: it decides whether a user can give a `metadata`. It receives what the client sent, so refuse
  the values that you do not know, and those above the rights of the inviter. It is called when the invitation is sent
  **and again when it is accepted**: an invitation of somebody who left, or lost the rights to give it, is over. With
  `autoAccept`, `current` is what the user already has and would lose.
- `canInvite` is also asked for the metadata of a pending invitation before it is replaced or removed: nobody changes an
  invitation that they could not have made. One that cannot be accepted any more can be changed by everybody allowed to
  `invite` or `uninvite`.
- `multiple: false`, to accept only one invitation, is not supported: the service does not start with it.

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

- The invitation is listed on the user (`mapAttribute`) at once when they already proved the ident. Otherwise it is
  listed the next time they **log in** with the proven ident, or link it, and with `autoAccept` they are added at that
  time. An address verified during a session shows its invitations after the next login only; they can be answered
  before.
- A login handles 100 invitations, and a user has at most 100 pending ones in the list. The others can be answered too,
  and are listed once accepted.
- Accepting gives the `metadata` stored with the invitation. A user who is already in keeps what they have.
- An answer applies to all the invitations of the user on the object, sent to them or to their idents. The accepted one
  is the one whose inviter could have made all the others, or the first.
- An invitation is answered once. Without invitation, after an answer or a removal, or when the object does not exist
  any more, the answer is the same `410`.
- Removing a user also removes the invitations sent to the idents they proved.

The inviter is not told whether an ident has an account: the answer and the list of the pending invitations are the
same. With `autoAccept`, a proven ident is added at once, so the members do tell it, with the
uuid of the account.

## Notifications

The template receives `model` (its `uuid` and the `mapFields`), `metadata` (the `mapFields`), `notification`, `inviter`
(`uuid` and `displayName`), `pending` and `registered`.

The texts written by users are sent on one line, cut to 60 characters, without tags. A space is added after a dot, an
`@` or the colon of a scheme when a character follows, so that no mail client makes a link of a name: `Acme.io` is sent
as `Acme. io`. They are still words chosen by a user: keep the escaped syntax of the template engine (`{{ }}` in
Mustache), and prefer a fixed subject.

The service gives no link: write the public address of the application in the template, never one read from the request.

A notification over the limits, or that cannot be sent, is logged. The invitation is stored in every case.
