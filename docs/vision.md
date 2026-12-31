# Vision

Start a task in Vietnamese or English, close Pi, come back days later and ask what changed, why, what it cost, and what remains blocked. The answer should be grounded in commits, checks and events, not a model's recollection.

## Product promises

1. **Bound work, not ambition.** A goal can outlive any session. Starting iteration 10,000 must not require loading 9,999 transcripts. Context overflow inside an iteration is still possible; recover explicitly.
2. **Make progress inspectable.** Distinguish effort, verified work and delivered changes. Never exchange a failing acceptance criterion for an easier one without a user amendment.
3. **Leave control with the user.** A user can pause, stop, redirect, inspect, or decline promotion. No permanent LLM supervisor and no inference while merely waiting for a timer or review.
4. **Survive interruption honestly.** A reboot may leave a successful operation with no recorded acknowledgement. Inspect durable reality before retrying; block when it cannot be established.

## Representative journeys

- A scheduled CI monitor coalesces a night of missed ticks, sees green and creates no PR. A later failure may take several iterations and one reviewed delivery.
- A goal imports a phased plan. One step discovers an unexpected dependency. The planner may add a subtask, never delete a required review. A human changes scope via a new contract version.
- A continuous maintenance backlog yields independent milestones. An open PR does not occupy a model session. Lower-priority work still gets service while budget permits.

## Limits

One user, one local host, trusted code. No team control plane, hosted web dashboard, compulsory container, remote notification channel, arbitrary workflow scripting, Pi fork, guaranteed host uptime or exactly-once external effects. Local-first does not mean offline model inference. Self-hosting means assisted development behind explicit gates, not self-authorization or autonomous deployment of Looper itself.
