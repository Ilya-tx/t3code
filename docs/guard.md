# The guard

**Create the guard file before you start T3 Code.** A Codex conversation opened before the file existed is not guarded until T3 Code restarts. A Claude one is guarded from its next tool call.

The guard decides each tool call an agent makes, in every permission mode: `allow`, `deny` (the agent reads the reason) or `ask` (the call waits for your answer on an approval card). It can also lock a chat to a seat that builds nothing, and give every agent your rules text. No model is involved.

It is off until `guard.json` exists beside the server's `settings.json` (`T3CODE_GUARD_FILE` names another path). Edits apply to the next call. A broken edit leaves the last good rules in force and is logged once. If no good version was ever loaded, every call asks, and no seat is locked: which thread sits where is in the file that cannot be read. Start from [guard.example.json](guard.example.json).

It stops accidents, not an agent set on getting round it: a pattern cannot see what a script does.

## The file

- `rules`: each has an `id`, a `verdict` (`deny` or `ask`), a `reason`, a `match`, and optionally `unless` and `seats`.
- `match` holds case-insensitive regular expressions, and every field given must hit: `command` (the whole text, and each part between `&&`, `||`, `;`, `|`, `&`, `$(`, backticks and line breaks), `path` (files the call names), `writePath` (files it writes), `mcpTool` (`server/tool`, or the bare name), `tool` (the provider's name for it) and `any` (the whole input as JSON). A command's words are not paths, except the files it redirects into. Paths are tested as written and where they really lead, with links followed.
- `unless` takes the same fields and cancels the rule. It has to hit everything that made the rule match, so one harmless half of a chained command does not excuse the other. For a file, only where it really is counts.
- `seats`: a thread sits in the first seat whose `tagPrefix` starts one of its tags. Its in-process subagents sit there too. Threads it delegates or launches do not.
- `write: "deny"` refuses file edits and command writes, except files whose real location `writeAllow` matches; a path that cannot be resolved matches none. A `>` inside quotes counts for `writePath` rules, and for the seat only when a shell runs the quoted text, as in `bash -c`. `commands.allow` lists the only commands, and every part of a chain must be listed; a redirect or substitution never is. `commands.maxPerTurn` caps them, and each part of a chain counts as one. A command that asks counts once you approve it, and a refused one never does. A `|` or `;` inside quotes counts as a break too.
- `instructions`: files, 24,000 bytes each at most, added to what T3 Code tells every agent (`all`), then to a seat's. In place of one that cannot be read, the agent is told to ask you before any send, spend, deploy or delete.

## Order

1. Any `deny` rule that matches.
2. The seat's lock. An approval never carries a call past it.
3. Any `ask` rule that matches. A call through a wrapper that does not name the tool it runs also asks.
4. Allow.

A call you approve is decided again by the rules of that moment. If they now deny it, it is refused with the reason. If a different rule now asks, the call goes ahead without asking again, and so does one a provider's own card asked about after the guard had allowed it.

Every refusal, question and answer is a line in `guard.log.jsonl` beside the file. For a command it names the programs, never their arguments.

## What each provider shows

|                   | Sees                                                                                                                   | Does not see                                                                                                         |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Claude            | Every tool call, subagents' too                                                                                        | What a running command is typed                                                                                      |
| Codex             | Commands, patches, images, MCP calls, subagents' too. Its own web search is off                                        | Text typed into a running command, and files it changes by running a program. Subagents may not get the instructions |
| Antigravity       | Calls it asks permission for, and files it has T3 Code read. The reason for a refusal reaches it with the next message | Calls it allows itself, such as starting a subagent                                                                  |
| T3 Code's servers | Every MCP call a thread makes to T3 Code or a server it connects, whatever the provider                                | Servers set up in a provider's own config                                                                            |

**When Antigravity does not name the server, a rule written for a server by name (`server/tool`) does not match that call. A rule written for the bare tool name does.** If that rule asks, T3 Code's servers refuse the call even after you approve it.

Other providers are guarded only at T3 Code's servers, where a call that should ask is refused unless you approved it on a card. An approval is good for one call, with the same server, tool, arguments and rule, within 10 minutes. Saving the guard file drops approvals not yet used.

T3 Code's servers look for file names in a call's arguments and one level inside them, and read a relative one from the thread's folder, and also from the call's own `cwd` if it names one.

A link swapped between the check and the moment the tool opens the file is not caught.

While a guard file exists, Codex needs `curl` and Unix sockets (so not Windows) and refuses to start a conversation it cannot guard.
