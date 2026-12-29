# RFC 0062: Hand over

Status: implemented (2026-12-25). Not yet tried with a real Agent; see [Unproven](#unproven). Extends the permission modes of [RFC 0015](0015-session-experience.md), the work items of [RFC 0009](0009-work-items-and-board.md) and [RFC 0010](0010-workspaces-without-canvas-binding.md), and the Keychain rule of [RFC 0041](0041-acp-agents.md).

## Problem

An author who leaves a long task to an Agent comes back to a question that has been waiting since the first minute. Auto-allow covers eligible commands and writes in the workspace or project and native web reads, new children start in Ask, and every batch waits for approval. In a trial with real Agents and mock generation, waiting for results was not a problem: a turn stayed open through long generation. Approvals and failed turns were.

## What it is

The author hands **one task** over. Until it ends, its sessions work without asking and with the author's own reach on the computer. It is a third choice beside Ask and Auto-allow, and it is never the default.

- **Reach.** Commands, files across the computer, the network and, on macOS, the login Keychain, subject to the sandbox exceptions below. That includes saved sign-ins and passwords.
- **Limits.** The author sets how many pictures, clips and audio files it may request, each from 0. All sessions share one count.
- **No end time and no choice of model.** It runs until the work is finished, the author ends it, or it stops after errors.
- **Start.** Only from a top-level session, only by the author. If the session is idle, the author then gives the task as usual, by typing or with a button of the page such as **Break into shots**. The hand-over begins with the turn that this message starts. From Start on, everything that starts in this session belongs to it, and until the task comes nothing else starts there: what older children report waits, and **Continue** has nothing to go on with. A queue the author had paused does not keep the task back. Organizing the memory is never the task: it does not start in a session that is in a hand-over, prepared or running, or on hold after one, and the author is told to choose another session. If it is at work, Start [takes the task over](#taking-over-a-running-task).
- **Children** dispatched during it belong to it. That is recorded once, when they are dispatched. Older ones do not belong, unless they are part of a running task that is taken over: the lead cannot start or message them meanwhile, because they would spend outside the count, and what they report waits until the end. So does the memory organizer.
- **What stays.** The rules for the author's media, manuscripts, scenes and timelines, and the daily limits. Anything that needs the author's confirmation, such as a deletion, is refused at once and listed. Codex forms with required fields are declined without saving their contents. When an ACP Agent offers no one-time approval, the app rejects once or cancels the request. It records a refusal and makes no permanent choice.

### The limit guards against mistakes

It covers generation **through the app**. An Agent can read the provider keys, on macOS as on Windows, and generate with them directly; nothing limits or counts that. Every Agent is told to generate only through the app and never to use a provider key. That is guidance, not protection. Nothing in the app may call the limit hard, safe or guaranteed.

## Rules

**One count.** The count is the number of outputs requested by paid jobs that carry the hand-over's ID. It is read inside the transaction that creates the job, so parallel children, retries, batches and the first frames a batch adds cannot pass it together. Failed and unknown jobs stay counted, because they may have been charged. A job is given back only if it provably was never sent, or was cancelled after the service confirmed that its request had no effect. Rendering on this computer is free and not counted.

**No buying twice.** An identical request returns the first job, unless that one failed or was cancelled. A batch leaves out every shot whose picture or clip was already requested or that another batch is about to request, and it looks again before each request; a second take has to be a single request. Which shot a job was for is stored with it when it is requested, so unlinking its node later changes nothing. For a request from before the upgrade that brought hand-overs, the link at the upgrade is stored. A reworded request is new.

**Batches** start without approval and belong to the Agent that asked. One that does not fit is refused as a whole, with the number left. At a limit it marks the missing shots and finishes the others instead of pausing.

**The author's shots.** A batch leaves out every shot whose picture or clip the author set ([RFC 0061](0061-author-media.md)), also one they set while it runs or while its job still waits to be sent. A storyboard panel never replaces such a picture here, so one panel cannot get the whole batch refused. The batch names these shots in `leftAlone`, and the report lists them as left alone, not as failed or refused. What a batch makes on the way, such as a frame taken from the clip before it, belongs to the Agent.

**A failed turn** of the lead is followed by one new turn, which names the jobs that already exist. It ends the hand-over if that turn also fails without getting anything done, or after five such turns. A tool that failed is nothing done. The new turn comes before anything that waits, so every failure counts. If the failed turn was working on a report, the new turn includes it and nothing else sends it again. If the Agent never got the message, the same message goes out again, with its references and skills.

**Waiting for a slot.** A child the lead assigns is refused when it cannot start at once. Its own lead may hold the last slot, and then neither would ever finish. Work the author sends back while no slot is free does wait, and it keeps the hand-over open as long as somebody who holds a slot in the same project is at work or will be without anybody doing anything. A session on hold, a paused queue and a draft that waits for the author free no slot. When nobody is left, the hand-over ends and the report lists that work as not started.

## Taking over a running task

A session is at work when it has a turn running, when a message waits in it, its own brief included, or when one of its children works or will. Start then hands over the task it already has, and nothing is interrupted, so nothing is lost or done twice.

- **The running turn ends by itself.** The app answers its questions from the moment of Start, those that already wait included, once each. On macOS it keeps its ordinary sandbox, because a sandbox cannot be lifted from a running process. After it the lead gets one more turn, with full access, which says so and names the jobs that exist when it starts. Then come the messages that waited.
- **Open children join,** idle ones too, and get full access with their next turn. Those an earlier hand-over left on hold do not, nor one that belongs to another hand-over that runs. When everything is idle there is no running task: older children stay out, and the author's next message is the task.
- **Cards that wait.** A batch runs if it fits the limits, like one asked for a moment later. Otherwise it is refused as a whole and listed. A deletion stays with the author.
- **Counting starts at Start.** What was requested before does not count. The guard against buying twice knows those jobs if they were still open or unknown then: the author's, and those of the session and its children, also from an earlier hand-over. They are noted at that moment, so a child that leaves later changes nothing. One that had finished is no obstacle.
- **Not possible** while the session or one of its children compacts its context (`/compact`, [RFC 0005](0005-agent-adapters-and-mcp.md)): that is no task. A handed-over session cannot be compacted on request either; after the end it can, which lifts no hold.
- **Not possible** while the memory organizer works in the session or its task waits there. In a child it goes on by itself, outside the hand-over and without automatic answers.

## Ending

The row in `hand_overs` is the only state. Everything that a hand-over relaxes or refuses reads it at that moment. There is one way to end one: a single transaction closes the row, the jobs that have not been sent, the open steps of its batches, its local renders, started ones included, and the app's own waiting messages. Stopping the Agents follows, and a crash before that loses nothing. It touches only what belongs to the hand-over: a batch the author approved in the same session before goes on.

| How | What happens |
|---|---|
| Finished: no turn, message, job, local export or batch is left | The report appears. |
| The author ends it or stops the lead | The app blocks new calls immediately and starts stopping the turns and any running export. |
| The author moves, recalls, reopens, reparents or deletes the lead's work item | The same, in the transaction that does it. |
| Errors | The same. |
| Only work that waits for a slot is left, and none can free up | The report appears and lists that work as not started. |
| The author deletes the project | The same as End, before anything else is stopped. |
| The app restarts | It ends before queued messages and jobs resume. |

When the author does one of these to a child, only that child leaves: its turn stops, what it has not sent is dropped, and whatever it does next is ordinary work, which the report leaves out.

### On hold until the author acts

After the end, however it came, nothing that belonged to the hand-over starts, sends or spends until the author acts on it. The transaction that ends it, or in which a child leaves, puts each of these sessions on hold (`sessions.held`) and takes its work out of the wait for a slot. Every turn starts at one place, and that place refuses a session on hold, whatever woke it: a waiting message, a report, a redelivery, a freed slot, a restart or the memory organizer. A hand-over that never began holds its session only if a task already waits in it. Otherwise what waited there, such as a question of an older child, goes on as an ordinary turn. Behind a pause from before, or once the work was moved on the board, it waits in sight instead, [as in every session](0009-work-items-and-board.md#投递).

- **What lifts it,** for that session only: a message, typed or from a button of the page, Continue, Send now, Retry, starting or reopening its work item, moving it from To do or Done to In progress, sending it back with feedback, or a reply to it. An act that asks for nothing lifts nothing: a rejection without feedback, the same move from In review, Continue when nothing waits. Nor does the same request once more. Where the work is not in progress, a message or a reply waits in sight, and reopening the work lifts the hold.
- **What the author sees:** the queue as they know it from a pause, with the number of messages that wait and Continue.
- **Other Agents** cannot start or message such a child. The refusal says to do the work themselves or to dispatch a new child. A later hand-over does not wait for it.
- **News** about a session on hold goes to the author, not to the session above it. So does what it had written before, when it is moved below another one.
- **Reopen and send** goes on with what waits there, such as a reply or feedback that never got a slot. It needs something that waits. The first brief goes out before a message the author typed to the child, if the child never had it, and not again if it may have had it. This is [settled where every turn starts](0009-work-items-and-board.md#first-brief), so it holds for every way a child gets its first turn, also after a slot wait, an interrupted start or a restart. The [known limits](#known-limits) name the exceptions.

Jobs that were sent finish, are delivered and are charged. Right before every request that can be charged, also when an adapter first had to prepare or repeats one, the runner asks again whether the hand-over is on and whether the session still belongs to it, and for a step of a batch whether the author has set that shot since. A single request is sent as in ordinary work, also when its target has changed: the result then goes to the Library. If the Agent asks for the same again while it still waits, it is delivered to the target as it is now. A local render lives as long as the hand-over, not only as long as the turn that asked for it.

After the end, paid generation from these sessions stays refused. Only a turn that starts with the author's own message lifts that, and only for that session. A turn started by a report from a session that is still restricted is restricted as well, so a late report cannot start new spending.

If Stop arrives during startup, Codex must not receive a task that has yet to be sent. A running Agent is asked to stop. After five seconds the app forces termination if needed. On macOS the app marks the group for cleanup before sending the interrupt. If the Agent exits first, a detached shell still owns the group while the app suspends it and kills it, including attached tools. Ordinary Stop uses the same cleanup. On normal completion the adapter still cleans up a live Agent and its group. If the Agent has already exited, the shell returns its status and leaves background programs alone. On Windows the app uses `taskkill /T` while the Agent is alive. If the Agent exits first, tools may survive. The app never targets an exited Agent’s process ID because it may have been reassigned. Independently launched programs can keep running on either platform with their original access.

The session watchdog reports silence after ten minutes, or thirty with an open tool. It never stops Codex or Claude for silence. The four ACP Agents have a separate inactivity timeout (RFC 0041). After ten minutes of inactivity the ACP runtime fails the turn and stops the process. It pauses the timer while awaiting approval. During a hand-over it allows two hours only while a tool reports `in_progress`, also when the author hands over while that tool is silent. A pending tool gets the ordinary timeout.

## How full reach is given

The app answers tool permission requests automatically during the hand-over. It grants eligible requests once and refuses those that need the author or a lasting decision. The Agent keeps its own permission mode. Each turn starts a new process, so the next ordinary turn uses the session’s previous approval mode and platform restrictions.

**macOS.** The Agent starts in a sandbox that allows everything except direct access to the app's token, settings, databases and backups, and writes to the rest of the app's data directory outside its working, project and runtime directories. Stored media is read-only. App settings and database rules include journals and copies beside the originals. They do not match files of the same name inside a migrated project. This mainly keeps a stray delete command away from the project databases and the author's original media. Programs that change user, such as `ps` and `sudo`, do not run inside any sandbox. The usual environment filters still apply. It is not a wall: a command can start another program with `open`, and macOS runs that one outside the sandbox. Without a sandbox the turn is refused.

**Windows.** There is no sandbox, as in every session (RFC 0022).

**Ordinary sessions** keep their usual platform restrictions, including the narrow Antigravity sign-in exception on macOS, even immediately after a hand-over. The `agy` program and the configuration it trusts with the Keychain stay read-only for every handed-over Agent, because ordinary Antigravity sessions rely on them. If `agy` is installed or updated during or after a hand-over, ordinary sessions trust the new program with the Keychain only after the app was restarted.

What an ordinary session left in its Agent's own configuration, or in the project, can take effect with full reach when that Agent is handed a task later.

The app asks macOS or Windows to stay awake during a hand-over. If the helper fails, the app retries after one, two and four seconds and cancels outstanding retries on release. This is best effort. A closed lid or an empty battery can still put the computer to sleep.

## What the author sees

**Starting** takes three clicks: the permission button, **Hand over…**, **Hand over**. The dialog leads with the two things that can hurt: full access to this computer, saved sign-ins included, and no undo. Below are the three numbers and one sentence about what they do not cover. The rest is behind **Learn more**. The numbers are the author's last ones; the first time they are 10 pictures, 5 clips and 3 audio files, or what is left today if that is less. That is about five shots with a second try at each picture. On a session at work the dialog also says what Start does to the task it has: new turns get full access at once, one that already runs keeps its access until it ends. Start sends whether the dialog said so. It is refused if the session was idle then and has a task now, or the other way round. It compares these two moments, not what happened in between. When it is refused, nothing is handed over, and the dialog says what is different and keeps the numbers. A page from before an update of the app is asked to reload. When a hand-over is not possible, the menu entry stays visible and says why.

**While it runs,** a line above the message box replaces the permission button: the counts and **End**, which asks once. Until the task is sent, the message box asks for it. Refusals are not shown here or as warnings in the conversation; the report lists them.

**The report** is a card where the hand-over ended in the conversation. It answers in this order: how it ended and how long it took, the result, what needs the author.

- **The result leads, by a fact and not by a judgement:** the newest film exported during the hand-over, else the only picture or clip, else all of them as a contact sheet. Pictures are shown whole, in rows that fill the width. Sound gets a row with its length, and without either the card lists what changed on the canvas. Pictures use small previews, and no video or sound is loaded before the author plays it.
- **What needs the author** is a row each, with one button: a suggestion opens where it is decided, a failed or unknown result is located on the canvas. Something that is gone, or that no view can open, has no button. A suggestion leaves the card once it is decided.
- **Details** hold what asks nothing of the author, so they are folded: refused requests with their number in view, shots kept as the author set them, other canvas changes. The card cannot list files changed elsewhere on the computer or generation outside the app, and says so.
- **What never started,** such as shots a batch did not get to before the end, is said apart from what failed. A result whose node was gone in the meantime is offered from the Library.
- **Late results** have a place from the start and fill it without moving anything. The card keeps reading while sent generation is on its way.
- **Coming back:** the first time the report is shown, the conversation opens at its top. It stays where it is when the author reads further up, is typing, or has written since. While the report is the newest entry, the timeline review below the conversation is folded to one line, so the card is what the author sees.

The data behind it follows these rules:

- A change carries the version the hand-over put on the node, read from the event that wrote it. Later work by the author, a deletion included, does not change the report. A node still waiting for its result carries no media, so it does not count as made.
- Free local renders are listed as made, although they do not count against the limit. Their jobs carry the hand-over's ID too.
- Everything that waits for the author is named, with the node to open if there is one. A failure leaves the list when a later result fills the same node or shot. An unknown result stays, because it may have been charged. A result whose node was deleted or changed meanwhile is listed as kept in the library. A shot a batch could not ask for counts as failed, one it did not get to as cancelled.
- A refusal names the node it was about, when the error does.
- Every list is limited. The report says how many items there are in all; when the list of refusals is full, further ones add to the count of an entry with the same reason.

## What cannot be undone

Files changed or deleted anywhere on the computer. Anything sent, posted or pushed, also with the author's saved sign-ins. Money spent.

## Not in this version

- Direct edits to the author's manuscripts, scenes and timelines. They stay proposals.
- A "results are ready" message. No Agent needed one in the trial.
- Extending a running hand-over. The author ends it and starts another.

## Known limits

- The start dialog knows only whether there is a task to take over. It does not notice that one task took the place of another while it was open. That takes another window, or a child that was organizing the memory: when it is done, it goes on with what the author had left in its queue. Start then takes over what runs at that moment, inside the numbers in the dialog.
- After an upgrade, Retry of a message that a button of the page sent before it does not begin a hand-over. The message waits until the author gives the task. Only the developer console offers that Retry.
- A request is recognized by its shot through the link its node had when it was requested, or the link it has now. For a request from before the upgrade, it is the link at the upgrade or the one it has now; what the node was linked to when it was requested is not known. Linking the node of an outstanding or lost request to another shot, or unlinking it, can therefore lead to a second purchase of the same picture, inside the author's limit.
- What a start that was interrupted leaves behind, as [without a hand-over](0009-work-items-and-board.md#first-brief): a report, reply or feedback in it is not sent again until the app restarts, and then by itself. A child that was made top-level before it had its brief does not get it before what the author types. If the app was opened again in between, the brief can wait there and count as a task that Start takes over. A restart does not bring back a copy that a newer one replaced, or, after a start that was stopped, a text that was changed or erased on the card since.
- When a child gets its first brief together with a reply or feedback in one turn, the reply or feedback can stand before it.

## Going back to an older version

End a hand-over before going back, and send or clear what still waits in its sessions. An older version does not know about hand-overs or holds: it would send the jobs and batch steps that still wait, as ordinary ones, and start the messages that wait in sessions on hold. This version ends an open hand-over when it starts, so no job or step is left to send after that.

## Unproven

Tests use fake Agents and a fake paid service. These need an approved run with a real Agent: signing in through the Keychain inside the open sandbox, a Keychain prompt with nobody there to answer, and each Agent working through a task with the app answering, also how well it takes up the extra turn after a take-over. A real Windows PC has to show the launch, stopping a whole process tree, and staying awake. A whole night, context compaction and an Agent's own usage limits are untested. A usage limit looks like a failed turn, so it can end a hand-over.

## Where

`services/studiod/src/hand-over.ts` prepares, watches and ends, `hand-over-report.ts` reads the report. `packages/workbench/core/src/hand-over.ts` says what may start while one waits for its task, begins it and lifts a hold. `packages/generation/src/hand-over.ts` and `submit.ts` count and refuse, `runner.ts` checks before sending. `packages/workbench/core/src/session-service.ts` answers questions and starts no turn in a session on hold, `services/studiod/src/work-service.ts` knows which acts of the author lift one, `sandbox.ts` gives the reach. The contract is `packages/protocol/src/hand-over.ts`.
