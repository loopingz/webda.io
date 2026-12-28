import { suite, test } from "@webda/test";
import * as assert from "assert";
import { getParameterChanges } from "@webda/core/lib/test";
import { FileBinary } from "./filebinary.service.js";
import { FileQueue } from "./filequeue.service.js";
import { FileStore } from "./filestore.service.js";
import SocketPubSubService from "./socketpubsub.service.js";

@suite
class FsParameterChangesTest {
  /**
   * What keeps its value until the next start, and what is applied with a warning. The others follow a change of the
   * configuration: a new parameter goes there, or in getLiveParameters() once a test shows that it does
   */
  @test
  whatDoesNotFollowAChange() {
    const services: [string, any, string[], string[]][] = [
      ["Webda/FileBinary", FileBinary, ["folder"], ["contentStorage", "maxSize", "models", "prefix", "url"]],
      ["Webda/FileQueue", FileQueue, ["folder"], ["maxConsumers"]],
      [
        "Webda/FileStore",
        FileStore,
        ["models", "strict", "folder"],
        ["aggregationFallback", "beautify", "maxGroups", "noCache"]
      ],
      ["Webda/SocketPubSub", SocketPubSubService, [], ["path", "reconnectDelay"]]
    ];
    for (const [type, clazz, restart, warned] of services) {
      assert.deepStrictEqual(getParameterChanges(type, clazz), { restart, warned }, type);
    }
  }
}
