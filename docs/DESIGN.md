# Design

How the app looks and behaves, where the code does not decide. Tokens live in [`theme.css`](../packages/ui-kit/src/theme.css), and [AGENTS.md](../AGENTS.md#code-style) covers copy files, icons and reduced motion. For what to build and for whom, see [PRODUCT.md](PRODUCT.md). RFCs win over this file.

Area specs: [board, inbox and right dock](rfc/0009-ui-spec.md), [timeline](rfc/0024-ui-spec.md), [previz](rfc/0029-ui-spec.md), [color and surfaces](rfc/0019-ui-polish-batch1.md), [command palette and key priority](rfc/0060-command-palette.md).

## Attention

- **The author's work is the loudest thing on screen.** Pictures, the cut and the page get the space and the color; everything around them is gray. A panel gives way before the canvas does: aim to leave it 720 px beside the dock, which floats in small windows.
- **Design for twenty projects, not three.** Keep a toolbar or filter one line high. The rest goes into a More menu or a searchable list, not a second row.
- **Say each thing once.** If the header names the project, the board does not.
- **Keep diagnostics off the surface.** Paths, revision numbers and repeated model IDs go in a tooltip, a menu or the history. Leave out zero counts.
- **A dot on a card has to mean something:** running, needs you, or failed. Idle has no dot.
- **Fold the Agent's process, never its outcome.** Thinking and tool calls go into one foldable block. Results, questions, approvals and replies stay outside it. One exception: the hand-over report keeps refused requests under Details, with their number in view, because they ask nothing of the author ([RFC 0062](rfc/0062-hand-over.md)).

## Color and depth

- **Dark only for now.** A current decision, not a permanent one.
- **Gray plus one accent.** The accent marks the primary action, what is selected or on, keyboard focus, and work in progress. Never use it as decoration. Warning and danger colors report a state or mark a destructive action. Track and frame colors tell items apart.
- **One primary button** per dialog or editor. If two actions seem primary, decide which the author came for.
- **Choose a surface by its role:** canvas, chrome, card, floating, modal. Give only the last two a shadow. Settings is a window with pages of its own, so inside its modal frame it starts again from canvas, chrome and card. If something needs more contrast, move it to the right level instead of adding a border or a new gray.
- **Color is never the only signal.** Pair it with an icon or words. Keep `--vis-sovereign` for memory the author made effective, with a lock or label.

## Acting

- **Work on the thing itself.** Moving, trimming and fading happen on the clip or card; the inspector is for exact values. Give every drag another route: a menu, a key or a field.
- **If it can be undone, just do it.** Ask for no confirmation and no reason: a card moves to any column. If the result is easy to miss, show a short notice with a way back.
- **Confirm a deletion with its real consequences,** such as "2 generation jobs are unfinished; the provider may still charge after cancellation". Start focus on Cancel and name the act on the button: "Stop and delete".
- **Dialog or popover?** A dialog is for a decision or a form and dims the page. A popover is for a quick look or pick and never dims it.
- **Never lose what someone typed.** Keep drafts when a panel closes, a tab changes or a save conflicts. Let the author choose; never overwrite silently. A click outside must not close a dialog with unsaved input.
- **A switch acts at once.** Use one only when the change applies as it moves. A value that waits for Save is a checkbox.
- **Unavailable has two forms.** Leave out what this kind of project never offers. If something is only blocked for now, keep it visible and say why.
- **Suggestions wait quietly.** An Agent's proposal appears as a card or bar near the content. It opens no dialog and takes no focus. Some expire: memory suggestions after 14 days, delete requests after 10 minutes because their consequences can change.
- **Make the target bigger, not the control.** Grow the invisible hit area and keep the drawing small.

## Words

- **Name what the author sees and can do, not how it works.** Leave out method names, error codes and local paths unless the path is the result.
- **An error says what happened and what to do next,** and claims no more than we know.
- **A button says exactly what it will do now.** "Reject" becomes "Reject and send feedback" once there is feedback.

## Motion

- Motion should explain a change, such as a panel opening or clips closing a gap, in 120 to 180 ms. A highlight that points at something new fades out in about 2.4 seconds. Loop only work in progress.
