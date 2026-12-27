# Standby sealed recovery progress

An incremental `inf:standby:apply` order may carry optional `sealed: false` when a non-pages file snapshot was refused locally so unrelated pages updates can still cross without advancing the copy's sealed failover sequence and timestamp.
While unsealed, the copy keeps its last sealed `seq` and `at` for peer failover selection (`inf:copy:where`, `readStandbyState`) and tracks its transport cursor separately until a complete apply or full copy seals it again.
The answer to `inf:standby:hello` carries optional `incomplete: true` when the copy's transport cursor is ahead of its sealed sequence, so a home without a matching refusal list sends a full copy rather than resuming past an unknown gap.
A home sends `sealed: false` only to a computer whose hello lists this change; a computer from before never receives an apply past a refused file.
