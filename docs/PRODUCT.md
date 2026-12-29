# Product

Who visCreative is for, and how to choose when two goals conflict. Read the [product principle](../AGENTS.md#product-principle) first; this file adds what it does not settle. For look and behavior, see [DESIGN.md](DESIGN.md). RFCs win over this file.

## Who it is for

One author per project, who has taste and wants several Agents to do the labor. When their needs conflict, a solo creator of serialized visual stories comes first, a novelist second and teams third.

- They judge pictures, cuts and prose. Never make them read tool names, IDs or logs to do that.
- Agent sessions, the work board and generation belong to local projects. A cloud project is where people work together: shared editing, comments and reviews. Add no Agent sessions or board to it.
- An outside Agent can act in a cloud project only through a member's grant and in that member's name. It can only add work, fill empty nodes and revise its own.

## What it is not

- **Not a finishing suite.** A short video can be finished here; a bigger cut leaves as a rough cut for a finishing editor. An editable, accurate handoff is worth more than masks, node grading or multicam ([RFC 0058](rfc/0058-timeline-editor-roadmap.md)).
- **Not a publishing platform.** Export and copy, with no posting, scheduling or platform accounts ([RFC 0059](rfc/0059-long-form-writing-roadmap.md)).
- **Not a judge.** Measure loudness, black frames or word counts. Never score a cut or a chapter, or call it good.
- **Not a background assistant.** Organize the canvas, tag media and update copies only when the author asks.
- **Not a service that needs an account.** Local projects need no sign-in, and the app contacts no project cloud until a host is configured.

## When goals conflict

Hard limits come first: secrets, spending, the author's work, and writes outside the workspace. The author's instructions and skills come next, then our guides and defaults. Within that order:

- **Agent ability or another prompt?** This is a local app, so keep the Agent's shell, files and web on. Add a prompt only if it protects a hard limit. If the shell already allows the same thing unasked, the prompt protects nothing. Sessions start in ask mode. Auto mode, the author's choice, can approve commands started in the session or project directory, file writes there and native web reads; it does not confine a command. **Hand over** answers automatically for one task. It refuses requests that need the author or a lasting decision. The author sets how much may be generated through the app and reads plainly what cannot be undone. It ends with the task and is never the default ([RFC 0062](rfc/0062-hand-over.md), [RFC 0048](rfc/0048-agent-native-capabilities.md), [RFC 0015](rfc/0015-session-experience.md)).
- **Fewer clicks or a visible cost?** A paid toolbar operation shows its prompt, model and settings before it runs ([RFC 0040](rfc/0040-confirmed-generation-operations.md)); Regenerate runs at once. An Agent can submit single jobs, but its batches wait for approval, except within the numbers the author set for a hand-over. Daily limits stop Agents and script batches, not the author's single jobs. Use a paid model only when free local processing cannot do it.
- **Direct edit or proposal?** An Agent edits its own work directly. Once the author has made or edited the prose, scene object or timeline, the Agent proposes and the author accepts. An Agent never replaces a picture in a previz panel, and it moves existing canvas nodes only by proposal, whoever placed them. It may add a new version to an image, video or audio node, even over one the author chose: earlier versions stay, and the card says an Agent changed it. Without the author's approval it must not delete or empty a media node the author made or chose a version in, interrupt their work on it, or, for a shot they set, change the linked node or which picture the storyboards offer it ([RFC 0061](rfc/0061-author-media.md)).
- **New version or new node?** Another try at the same thing, such as Regenerate, adds a version to the same node. An operation that makes something different, such as upscale or outpaint, creates a node beside the original for comparison.
- **Up to date or stable?** Copies stay pinned: series settings, skills, chapter sources, timeline clips. When the source changes, show that the copy is behind and let the author update it. Never update it automatically. One exception, by the author's own switch: a skill marked Global follows its latest version in every project that has no skill of that name ([RFC 0033](rfc/0033-author-skill-library.md)).
- **Reassuring or true?** Show an unknown result as unknown and never resubmit it to find out. A silent Agent may still be working. The session watchdog reports silence without stopping it. Only ACP has a separate inactivity timeout ([RFC 0041](rfc/0041-acp-agents.md), [RFC 0062](rfc/0062-hand-over.md)). Cancelling is not a refund. A provider that has not passed a real run is labelled unverified.
- **New workflow or new primitive?** Give Agents small operations that read, check, propose or edit. Ship a workflow such as a beat cut as a skill the author can edit or ignore, not a built-in mode.
- **Configured or inherited?** What the author set in the app wins over the environment. With nothing set, inherit it. The proxy for generation services and media hosting works this way ([RFC 0056](rfc/0056-outbound-http-proxy.md)).
