Independently verify Phase <N: title> in <absolute repository root>, branch <branch>, base <SHA>, candidate tree <tree>, changed files <candidate.files, or `none` for an evidence phase on the unchanged HEAD tree>, allowed scope <paths, including any extend additions with their recorded reasons from status, or `none`>.

- Read <repository rules>, <spec requirements, if any> and <absolute plan path: phase line range and cross-cutting rules>. Verify <objective, exact contracts and expected behavior> against the actual candidate, not the writer's account.
- Inspect the diff including additions/deletions, scope exclusions, tests and negative controls. Check that the tests exercise the intended rules. Run <approved checks in order, expected results and environment>.
- Final phase only: <full offline suite and integrated review from the initial base through the candidate, including untracked additions>. Sensitive changes: <specific boundaries and failure cases to inspect>.
- No file edits, fixes, staging, Git mutations, installation or publication. Report gaps; do not bypass them.
- Adaptive report (only when this brief is adaptive): return one version 1 JSON object `{"v":1,"verdict":...,"checks":[{"id":...,"result":"pass|fail|missing","evidence":...}],"objectives":[{"id":...,"result":"met|not-met|unproven","evidence":...}],"summary":...}` covering exactly every manifest check and objective ID once, assessed against candidate tree <tree>. You must differ from every writer of this phase. A green suite does not override an unproven objective.
- <Insert the shared child brief rule verbatim.>

Return a bounded report mapping each criterion to evidence, exact commands and results (pass, fail or missing), relevant failures with paths, coverage gaps and a verdict. Skips are not passes. No secrets, raw logs or private reasoning.
