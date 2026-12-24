import { Service, WebdaError } from "@webda/core";

export class MyService extends Service {
  async get(id: string, status: number) {
    if (!id) throw new WebdaError.BadRequest("Bad Request");
    if (id === "none") {
      throw new WebdaError.NotFound("Not Found");
    }
    if (id === "teapot") throw new WebdaError.HttpError("I'm a Teapot", 418);
    if (id === "broken") throw new WebdaError.HttpError("Internal Server Error", 500);
    // Not errors
    if (id === "empty") throw 204;
    if (id === "moved") throw 302;
    // Only known when it runs
    if (status) throw status;
    throw new Error("Unknown");
  }

  async safe(id: string) {
    try {
      return await this.get(id, 0);
    } catch (err) {
      if (err === 404) return undefined;
      if (typeof err === "number") return null;
      throw err;
    }
  }
}
