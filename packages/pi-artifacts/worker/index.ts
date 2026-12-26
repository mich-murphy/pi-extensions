import { handle } from "./handler.ts";
import type { Environment } from "./handler.ts";

export default {
  fetch: async (request: Request, environment: Environment): Promise<Response> =>
    handle(request, environment, Date.now()),
};
