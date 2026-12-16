import type { ActivityItem } from "./data.ts";
import { hrefFor, snapshotTime } from "./data.ts";
import { config } from "./config.ts";
import { activityAtomFeed } from "./activity-atom.ts";

/** Atom 1.0 feed for this site. All values are escaped as text; no contributor HTML is embedded. */
export function atomFeed(title: string, selfPath: string, items: ActivityItem[]): Response {
  return activityAtomFeed(config.siteOrigin, title, selfPath, items, hrefFor, snapshotTime);
}
