# Pad

Pad gives each top-level agent a board beside its chat, drawn with Generative UI, so you read one place instead of scrolling its replies.
It is meant for an agent that coordinates other agents while you are away.

The agent writes the pad with one tool, `pad`.
Each call replaces one named section with a ```ui spec and says what kind of section it is:
**action** for what waits on you to decide or do, **status** for where work stands, **explain** for a diagram or walkthrough to read.
Action and status sections make up the board, with action sections on top;
explain sections sit in their own column beside it on a wide panel, and behind an **Explain** tab when the pad is narrow or in the popover.
With no explain section, the pad shows the board alone.

The spec is checked before it is saved, counting only what you see without opening anything:
diagram sources, code, button actions and closed Details cost nothing.
A spec that does not compile, a table wider than three columns, an explain section with no diagram or other picture,
a Diagram the pad cannot draw, or a section half again over its length limit is refused, and the pad keeps the previous version.
Section names may not contain "·" or a dot like it, since the pad shows each section as "name · age".
Smaller problems, such as one long line or too many status sections, are saved and returned to the agent as warnings to fix.
An explain section may also be raw HTML/SVG; that one runs only on desktop and web (mobile shows its source) and cannot send anything back to the agent.
Agents started by another agent do not get the tool,
except a handoff: an agent titled `[Handoff] …`, as Paseo's handoff skill names it, takes over the router's job and gets it.

The **Pad** pill in the agent's composer shows its pad as a popover.
The `/pad` command, the Command Center and the workspace's panel list open a panel with the pad of every agent in that workspace.
Buttons in the pad send their text to that agent, prefixed with `[pad: <section>]`.
Tap a section's binding chip to edit its workspace, external reference, or display label.
Your correction survives later agent writes to that section.
The comment button beside a section opens a box; what you type is sent to the agent prefixed with `[pad: <section>]`, so you never copy the heading.
**↻** beside a section asks the agent to refresh that section.
Pad remembers your last button, comment or refresh that sent the agent a message from a section (a link or copy button does not count), marks it *answered*,
and names it in every tool reply until the agent rewrites or deletes that section.
**✕** beside a section deletes that section; **Clear** deletes the whole pad.
Either deletion is also sent to the agent, so it knows not to write the section back unprompted.
That message wakes an archived agent, so on an archived agent's pad Pad first asks whether to delete quietly or wake the agent.

When an agent's board goes an hour without a write, Pad sends the agent one `[pad]` reminder,
and no other until the agent writes the board again; explain sections neither trigger nor reset it.
An explain section instead lasts 48 hours, or as long as the agent asked for;
then the agent gets one low-priority note, sent only while it is not in the middle of a turn, to keep it or delete it. Nothing is deleted for it.
The agent can ask to be reminded again after a number of minutes, or dismiss reminders until its next write;
the pad header shows when it did.
Archived agents get no reminder.
The reminder starts once a Paseo client has opened or an agent session has started after the daemon starts.

Pads are stored as JSON under `plugin-data/pad/` in the Paseo home on the daemon machine and survive restarts.
The panel and the pills refresh every few seconds rather than instantly.
Section ages also refresh when you come back to the pad: window focus, switching back to its tab, or moving the pointer over it.
On Unix, time trackers, analytics, and automation can subscribe to a local socket under the Paseo home for section bindings, views, and button presses.

The pad carries its own copy of the Generative UI renderer, so it works with or without the Generative UI plugin installed.
Needs Paseo 0.15 or later.
