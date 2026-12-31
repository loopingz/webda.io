# Role Model

`RoleModel` (`@webda/core`) implements a role-based permission system: each action requires one role, and the action is allowed when the current user has that role.

Roles come from the current user (`user.getRoles()`): the session holds a copy that follows the user, see [Roles of a session](../../Modules/models/Permissions.md#roles-of-a-session).

## Define the roles map

`getRolesMap()` maps an action to the role it requires. `isPermissive()` decides for actions without a mapping (refused by default).

```typescript
import { RoleModel } from "@webda/core";
import { WEBDA_PRIMARY_KEY } from "@webda/models";

export class MyModel extends RoleModel {
  [WEBDA_PRIMARY_KEY] = ["uuid"] as const;
  uuid: string;

  getRolesMap() {
    return {
      get: "viewer",
      update: "editor",
      delete: "owner"
    };
  }
}
```

See [Model Permissions](../../Modules/models/Permissions.md#rolemodel).
