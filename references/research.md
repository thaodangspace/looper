# Research

1. Restate the problem, intended users, observable success, constraints and non-goals. Use the target's repository instructions and architecture notes first; do not repeat a documented survey. Ask for a missing target or decision that changes the scope.
2. Give a read-only scout the target root, question and relevant paths. Request existing behavior, extension points, tests, prior work and constraints with file references. For supplied links or unfamiliar dependencies, request a separate bounded survey of permitted sources, versions and API constraints. Do not fetch private material, install dependencies or contact providers without authority. Identify inaccessible sources and unverified assumptions.
3. Give a fresh read-only architect the goal and relevant findings. Ask for viable designs, reuse vs. new code, trade-offs, failure cases, security boundaries, unknowns and the smallest useful experiment. No files, Git mutations or implementation. Include the [child brief rule](../SKILL.md#child-brief-rule) in both tasks. Collect results and close settled children.
4. Summarize evidence, recommendation and alternatives. Cover relevant performance, cost, privacy, observability and maintenance constraints. Distinguish facts from assumptions. Resolve decisions with the user; never silently choose a change of scope.

For `research`, stop here. For `spec` or `build`, carry the agreed facts and remaining risks into [specification](specification.md). Research is not an implementation phase and creates no controller run.
