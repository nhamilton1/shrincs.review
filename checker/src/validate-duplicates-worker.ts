import { parentPort, workerData } from "node:worker_threads";
import { type DuplicateSearch, matchEarlier, matchOpenWork } from "./follow-ups.ts";

const input = workerData as DuplicateSearch | Pick<DuplicateSearch, "proposals" | "policy">;
parentPort!.postMessage("work" in input ? matchOpenWork(input) : matchEarlier(input));
