# Report Cards Branching and Integration Strategy

**Owner-approved integration branch:** `feature/report-cards`  
**Current phase branch:** `feature/report-cards-r2.3`  
**Current phase:** Report Cards R2.3 — Report Desk

## Authoritative branch model

All report-card roadmap work is to be integrated into the dedicated report-card branch. Do not merge report-card phase work directly into `refactor/modules` or `main`.

- `feature/report-cards` is the long-lived report-card integration/master branch.
- It was created from `feature/report-cards-r2.2`, so it carries the completed R2.2 implementation as its starting baseline.
- `feature/report-cards-r2.3` is the active R2.3 work branch. Its eventual integration target is `feature/report-cards`.
- After R2.3 is reviewed and integrated, create the next report-card phase branch (for example, `feature/report-cards-r2.4`) from the updated `feature/report-cards` branch. Repeat this pattern for subsequent report-card roadmap items.
- Each phase must be reviewed and explicitly approved before its PR is opened/merged. A phase PR targets `feature/report-cards`, never `refactor/modules` or `main`.
- Keep the report-card integration branch isolated from the wider module integration branch while the report-card roadmap is being completed.

## Final integration

Only after all planned report-card work is complete, reviewed, and explicitly approved should the owner consider integrating `feature/report-cards` into `main`. Do not merge it into `main` automatically. The final integration requires its own review of the aggregate diff, dependencies, migrations, CI and release gates.

## Current developer instruction

Continue R2.3 work on `feature/report-cards-r2.3`. Prepare the R2.3 changes so they can be proposed against `feature/report-cards`. Do not create a PR, merge, rebase, deploy, or run live tenant migrations without the owner's separate approval.

This strategy supersedes any earlier wording that suggested the R2.3 work should ultimately merge directly into `refactor/modules`.
