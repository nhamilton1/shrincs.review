# 5033 — Reaper: grace periods, Spot re-run, orphan and cap enforcement

Status: PROPOSED
Date: 2026-12-10
Spec references: 03 §2.3 B (Lifetime & Spot recovery, Concurrency and cost caps), §3.2 (reaper row), T-10; owner decision: the reaper calls the result-collector, never a broker

## Context
03 says the reaper reacts to Spot warnings, state changes and a schedule, re-enqueues Spot interruptions once
on-demand, marks timeouts/crashes, and re-checks the cap. It does not say how long to wait for a result that is
uploaded just before shutdown, what to do with tagged VMs that have no job row, or which VMs to cut when over cap.

## Decision
- EventBridge events only **mark** the row (`spot_interrupted_at`, `terminated_at`); the scheduled pass acts,
  so a late result upload (S3 notification lag) still wins. Result grace after termination: 300 s.
- Instance gone + no result after the grace: a first-attempt Spot job with `spot_interrupted_at` becomes
  `FAILED` + `requeued` (conditional on `RUNNING` and no `collected_at`, which also blocks a later result) and
  one `{type: "requeue", job_id, market: "on-demand"}` message goes to the jobs queue. The row is written first:
  the dispatcher only re-runs a `requeued` parent, so the message must not arrive before the write. After the send
  the reaper sets `requeue_sent_at`. For 6 h after `finished_at`, every sweep re-sends the message for a
  `requeued` attempt-1 row without it (outcome `requeue-resent`). The re-run's job ID is derived from the parent,
  so a duplicate message only finds `exists`. A failed re-send is logged (`reaper: requeue resend failed`,
  outcome `requeue-resend-failed`); the sweep still enforces the cap and publishes the metric, then fails. The re-run reuses the
  check run (ADR 5030). Anything else → collector `{outcome: "failure", reason: spot-interrupted |
  terminated-without-result}`.
- Past `deadline_at` (container timeout + 10 min boot/staging allowance): set `timeout_terminated_at`,
  TerminateInstances, then collector `{outcome: "timed_out", reason: "timeout"}`. If that collector call fails,
  the instance is later found gone with no result; because `timeout_terminated_at` is set, the reaper reports
  `timed_out`/`timeout` then, not `failure`. A VM that died by itself (no `timeout_terminated_at`) is still
  reported as `failure`, even when it is first noticed after its deadline.
- A RUNNING row without `check_run_id` after 120 s: re-send `job-started` to the collector.
- Cap re-check from EC2 itself (`DescribeInstances`, tag `shrincs:role=job`): alive instances not backing a
  RUNNING row and older than 600 s are orphans and are terminated; if tracked alive instances still exceed
  `MAX_RUNNING_VMS`, the newest are terminated and marked `failure` / `cap-exceeded`.
- Publishes `Shrincs/Runners` metric `RunningVMs` (alive tagged instances) on every scheduled pass — the name the
  observability module already alarms on.

## Consequences
- The reaper role needs no GitHub access. It needs `lambda:InvokeFunction` on `result-collector`,
  `sqs:SendMessage` on the jobs queue, `cloudwatch:PutMetricData` (all present in `runner-fleet`), and
  `dynamodb:PutItem` is not needed.
- Schedule `rate(5 minutes)` (runner-fleet default) gives a worst-case 10 min from termination to a closed check.
