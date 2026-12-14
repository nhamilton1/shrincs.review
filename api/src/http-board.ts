import { HttpApi, HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { readErrors } from "./http-read-errors.ts";
import { PublicBoard } from "./board.ts";

/** The public board exposes logins, never lease or holder IDs. */
export const BoardApi = HttpApi.make("BoardApi").add(
  HttpApiGroup.make("board").add(HttpApiEndpoint.get("read", "/api/v1/board", { success: PublicBoard, error: readErrors })),
);
