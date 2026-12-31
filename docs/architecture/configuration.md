# Configuration and workflow inputs

Resolve built-ins → `~/.looper/config.yaml` → `<project>/.looper/config.yaml` → selected named profile → loop definition/overrides → CLI flags. Use the selected runtime home for dev. Higher precedence wins for mutable fields; immutable policy ceilings intersect all layers. Reject attempted relaxation, unknown keys, invalid enums, negative windows and inconsistent combinations. Merge mappings by key, replace arrays explicitly, reject ambiguous duplicate keys. Record per-field origin, schema version and digest. Credentials are references, not YAML secrets. Existing loops retain their snapshots unless explicitly amended. Global administrative hard stops still apply.

`looper config init|edit|validate|show --resolved` and `config explain <path>` should share a schema with editor JSON Schema and preview. `profiles list` lists startup overlays, not worker roles. Model routing must resolve to explicit runtime model IDs; no arbitrary provider choice by the worker.

## Target example (M6)

```yaml
name: refactor
mode: goal
parameters:
  module: {type: string, required: true}
  coverage: {type: number, default: 90}
goal: 'Refactor {{module}} without changing public behavior'
acceptance:
  - 'Coverage for {{module}} is at least {{coverage}} percent'
  - 'Public behavior tests pass'
context: hybrid
execution: {max_parallel_workers: 1}
git: {policy: pr, delivery: {boundary: auto}}
verification:
  goal:
    commands: [{argv: [pnpm, test]}]
    reviewer: required
steps:
  research:
    outputs: [{name: findings, type: markdown, required: true}]
  implement:
    needs: [research]
    inputs: [research.findings]
    adaptive: true
  review:
    needs: [implement]
    required: true
    adaptive: false
```

Run `looper run refactor --var module=src/auth --dry-run` to resolve without execution. `templates list|show|validate|init` and explicit export operate on `~/.looper/loops/` and `.looper/loops/`. Disambiguate duplicate names by scope, display origin, pin imported content. Do not auto-start discovered definitions. Validate parameter types, required values, references and graph before rendering. Substitute only scalar data in allowed fields; no eval, shell interpolation or unbounded recursion. Reject unsafe YAML tags, cycles and excessive expansion. `uses` expands a pinned reusable definition into namespaced nodes.

## Policy boundaries

`mode` is `goal`, `scheduled` or `continuous`; context is `fresh`, `reuse` or `hybrid`. Other policy contracts: [scheduling](scheduling.md), [worker](worker-runtime.md), [delivery](git-lifecycle.md), [retention](persistence.md). Profiles do not waive the user contract or hard global limits. Reject unsupported fields in early milestones rather than accepting options with no effect. Preview lists effective capabilities, commands, provider, costs if known, delivery target, project setup and user-visible restrictions. Project setup code runs only as part of accepted execution, not template discovery.
