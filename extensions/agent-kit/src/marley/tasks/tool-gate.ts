/**
 * Tool names Marley's sessions know. No session runs a hook (no gate decides a call while it runs): a session is limited only by the tools it is
 * listed (`disallowedTools`) and by what the brand VM's runtime and helpers refuse themselves.
 */

/**
 * Claude Code's own ways to run work beside the turn: its subagents (Agent, and Task as older versions name it), the tools that read, stop or message
 * them, a background shell's output and kill tools, and its own monitors, cron jobs, wake-ups and workflows. None of them belongs in a Marley session:
 * a subagent starts from an empty context, a background job outlives nothing (the live process closes when idle, and a worker's run ends with its
 * result), and their output never reaches the person. Delegation is a fork through the Marshal host (`marshal.tool.forkSubagents`), which the server runs as a worker task; a wakeup is
 * `zs.schedule.*`. Set as `disallowedTools` on every session: the model never sees their schemas.
 */
export const NATIVE_DELEGATION_TOOLS = ["Agent", "Task", "TaskOutput", "TaskStop", "BashOutput", "KillShell", "KillBash", "Monitor", "Workflow", "CronCreate", "CronDelete", "CronList", "ScheduleWakeup", "RemoteTrigger", "SendMessage"];


/**
 * A worker's hands in a direct chat whose member is not disabled (pending included, MLY-604) on the run's fresh read, the same writes the chat turn makes there: wakeups and triggers of this
 * conversation, memory saves and forgets under the VM's own validators (PM01-03), and a connector request. Schedules, triggers and requests are intents
 * the server applies after the run, as the task's member, after re-reading the member, the DM's number and the task's claim (tasks/manager.ts); a
 * create also records the task's chain generation and is refused at MAX_CONTINUATIONS (tasks/chain.ts), and a request is filed as Marley's on the
 * member's behalf. Memory is not a VM hand: every session writes the brand's Brain graph through the host's marshal.tool.remember / updateMemory / linkMemory / forget
 * (brain-memory/, Omer R80).
 */
// A brand attribution channel rule (attribution-rules.ts) is a hand too: Marley saves it alone, as an intent the server validates after the run.
// So is the owner's Amazon search term decision (amazon-search-terms.ts), listed only in the owner's own DM, and a campaign scope rule (campaign-scope.ts).
export const WORKER_HANDS = ["zs.schedule.", "zs.events.", "zs.connector.", "zs.attribution.save_rule", "zs.attribution.retire_rule", "zs.amazon_terms.save", "zs.amazon_terms.retire", "zs.campaign_scope.save_rule", "zs.campaign_scope.retire_rule", "zs.rules.save", "zs.rules.edit", "zs.rules.retire", "zs.knowledge.edit", "zs.knowledge.undo"] as const;
