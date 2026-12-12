import type { Ctx } from "./context.ts";
import { all } from "./db.ts";
import { liveState, MERGED_LEASE_SQL, type TaskRow } from "./tasks.ts";
import { iso } from "./util.ts";

interface PublicBoardTask {
  id: string;
  state: string;
  slots: number;
  active: number;
  fulfilled: number;
  holders: string[];
}

/** Public board occupancy without the full snapshot, per-task queries or lease identifiers. */
export function publicBoard(ctx: Ctx): { schema: "shrincs-board/1"; generated_at: string; tasks: PublicBoardTask[] } {
  const now = iso(ctx.now());
  type Row = Pick<TaskRow, "id" | "base_state" | "slots"> & { active: number; fulfilled: number; merged: number; logins: string };
  const tasks = all<Row>(ctx.db,
    `SELECT t.id, t.base_state, t.slots,
       COUNT(*) FILTER (WHERE l.state = 'active') AS active,
       COUNT(*) FILTER (WHERE l.state = 'fulfilled') AS fulfilled,
       COUNT(*) FILTER (WHERE ${MERGED_LEASE_SQL}) AS merged,
       json_group_array(p.login ORDER BY l.slot) FILTER (WHERE l.state = 'active' AND p.login IS NOT NULL) AS logins
     FROM tasks t LEFT JOIN leases l ON l.task = t.id AND
       (l.state = 'fulfilled' OR (l.state = 'active' AND l.expires_at > ? AND l.hard_deadline > ?))
     LEFT JOIN people p ON p.id = l.holder
     GROUP BY t.id ORDER BY t.id`, now, now);
  return {
    schema: "shrincs-board/1",
    generated_at: now,
    tasks: tasks.map((task) => ({
      id: task.id, state: liveState(ctx, task, task), slots: task.slots,
      active: task.active, fulfilled: task.fulfilled, holders: JSON.parse(task.logins) as string[],
    })),
  };
}
