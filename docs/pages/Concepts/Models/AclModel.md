# Acl Model

`ResourceAcl` (`@webda/core`) implements a basic ACL system: an array of entries `{ action, type: "USER" | "GROUP", principal, allow }` stored as a model attribute. The model delegates its permissions to it:

```typescript
import { ResourceAcl } from "@webda/core";
import type { Ace, IOperationContext } from "@webda/core";
import { UuidModel } from "@webda/models";

export class Document extends UuidModel {
  acl: Ace[];

  async canAct(context: IOperationContext, action: string) {
    return ResourceAcl.from(this.acl ?? []).canAct(context, action);
  }
}
```

See [Model Permissions](../../Modules/models/Permissions.md#resourceacl).
