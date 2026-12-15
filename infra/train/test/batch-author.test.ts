import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { describe, expect, it } from "vitest";
import { headAuthor } from "../src/batch.ts";
import { TrainGit } from "../src/git.ts";

/** headAuthor against a fake git whose `log` prints `name\0email`. */
const author = (name: string, email: string) =>
  Effect.runPromise(
    headAuthor("a".repeat(40)).pipe(
      Effect.provide(Layer.succeed(TrainGit.Service, TrainGit.Service.of({ run: () => Effect.succeed({ code: 0, stdout: `${name}\0${email}\n`, stderr: "" }) }))),
    ),
  );

describe("headAuthor", () => {
  it("falls back to the train for names git would strip to nothing", async () => {
    expect(await author(".", "a@b")).toBeUndefined();
    expect(await author(";", "a@b")).toBeUndefined();
    expect(await author(" .; ", "a@b")).toBeUndefined();
    expect(await author("Ada", ".")).toBeUndefined();
  });

  it("falls back for control characters", async () => {
    expect(await author("A\x01da", "a@b")).toBeUndefined();
  });

  it("keeps a normal identity", async () => {
    expect(await author("Ada Lovelace", "ada@example.com")).toEqual({ name: "Ada Lovelace", email: "ada@example.com" });
  });
});
