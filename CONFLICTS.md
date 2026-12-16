# Independence and conflicts policy

shrincs.review is an independent review (C6). Independence has two sides: from the SHRINCS authors, and from any
funder.

## Funding and independence

shrincs.review is a free, non-commercial public-good resource. Its code and content live in the `shrincsnet` GitHub
organisation, on GitHub Enterprise Cloud. **No funder or host has editorial control, dispatch priority or verdict
privilege.** No funder, sponsor or outside party may change the order in which tasks are dispatched (REQ-547);
priority comes only from policy files changed by maintainer-approved PRs. (Owner decision 2026-12-10, ADR 0015.)

## The conflicts register

[governance/conflicts.yaml](governance/conflicts.yaml) lists the SHRINCS authors and the authors of author-side
artifacts under review. It is curated by maintainers: entries come from the pinned sources or from
conflict-of-interest issue reports a maintainer accepted, each with its source, and change only by a
maintainer-approved PR.

People in the register (REQ-204):

- **may** read everything, submit findings (through a short `unsolicited-finding` lease), answer questions, and post a
  clearly labelled **author response** on any finding;
- **may not** count toward any quorum on SHRINCS findings, and **may not** hold a maintainer or badge role that
  decides SHRINCS findings.

## Implementers

The Implementer role ([GOVERNANCE.md, Implementers](GOVERNANCE.md#implementers), ADR 0025) is a second,
voluntary, maintainer-granted path for people working on SHRINCS and its implementations. Implementers on the roster
([governance/implementers.yaml](governance/implementers.yaml)), or who accepted a reserved invitation, are **treated
as conflicted on every SHRINCS finding** in the same way as the register above: they are excluded from quorum and
from review slots on those findings, in the API and in the checker. They get labelled, add-only voice (context,
"addressed upstream", second-look requests, focus proposals, answers) and never a deciding role. The register itself
is unchanged.

## No self-declarations

Contributors do not declare employers, funders or ties to SHRINCS authors, at sign-in or anywhere else (owner
decision 2026-12-10, ADR 0019). The register above is the only conflicts list, and it is kept by maintainers.

## How independence is enforced

- Nobody reviews, approves, adjudicates (including deciding an appeal on) or votes on their own work (REQ-203). A
  finder or counted reviewer may file one appeal within 14 days disclosing their role; an uninvolved maintainer decides
  it ([GOVERNANCE.md](GOVERNANCE.md#appeals)).
- Review assignment excludes the object's authors, people in the conflicts register, implementers (ADR 0025) and
  people already holding a slot on the object (REQ-593, in part; ADR 0019). The cap on reviews of one author's work
  in 30 days (`policy/quorum.yaml` `independence.reviewed_author_per_30d`) is 0, which turns it off (owner decision
  2026-12-11, ADR 0032).
- Review and refutation points are not paid between linked people, and paid reviews are capped at 3 per
  reviewer-author pair per 30 days (REQ-909; `policy/points.yaml` `pair_cap_per_30d`, ADR 0037).
- A second-look round requested by an implementer takes only new reviewers: nobody who reviewed that finding in any
  earlier round (ADR 0025).
- A review found after merge to break a rule is marked not counted automatically, with a feed entry (REQ-596).

## Reporting a conflict

Use the conflict-of-interest issue form (person, relationship, source). A maintainer records accepted reports in the
register by PR with the reason. Reviewing your own work, or hiding that you authored the subject, is grounds for
suspension (REQ-206).
