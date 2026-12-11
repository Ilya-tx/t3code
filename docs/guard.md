# The guard

The guard decides each tool call an agent makes, in every permission mode: `allow`, `deny` (the agent reads the reason) or `ask` (the call waits for your answer on an approval card). It can also lock a chat to a seat that builds nothing, and give every agent your rules text. No model is involved.

It is off until `guard.json` exists beside the server's `settings.json` (`T3CODE_GUARD_FILE` names another path). Edits apply to the next call. A file that cannot be read makes every call ask. Start from [guard.example.json](guard.example.json).

It stops accidents, not an agent set on getting round it: a pattern cannot see what a script does.

## The file

- `rules`: each has an `id`, a `verdict` (`deny` or `ask`), a `reason`, a `match`, and optionally `unless` and `seats`.
- `match` holds case-insensitive regular expressions, and every field given must hit: `command` (the whole text, and each part between `&&`, `||`, `;`, `|`, `&` and line breaks), `path` (files the call names), `writePath` (files it writes), `mcpTool` (`server/tool`, or the bare name), `tool` (the provider's name for it) and `any` (the whole input as JSON). A command's words are not paths, except the files it redirects into.
- `unless` takes the same fields and cancels the rule. It has to hit everything that made the rule match, so one harmless half of a chained command does not excuse the other.
- `seats`: a thread sits in the first seat whose `tagPrefix` starts one of its tags. Its in-process subagents sit there too. Threads it delegates or launches do not.
- `write: "deny"` refuses file edits, except paths `writeAllow` matches. `commands.allow` lists the only commands, and every part of a chain must be listed; a redirect or substitution never is. `commands.maxPerTurn` caps them.
- `instructions`: files, 24,000 bytes each at most, added to what T3 Code tells every agent (`all`), then to a seat's.

## Order

1. Any `deny` rule that matches.
2. The seat's lock. An approval never carries a call past it.
3. Any `ask` rule that matches. A call through a wrapper that does not name the tool it runs also asks.
4. Allow.

Every refusal, question and answer is a line in `guard.log.jsonl` beside the file.

## What each provider shows

|                   | Sees                                                                                    | Does not see                                                                                                                             |
| ----------------- | --------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Claude            | Every tool call, subagents' too                                                         | What a running command is typed                                                                                                          |
| Codex             | Commands, patches, images, MCP calls, subagents' too                                    | Text typed into a running command, its own web search, and files it changes by running a program. Subagents may not get the instructions |
| Antigravity       | Calls it asks permission for. The reason for a refusal reaches it with the next message | Calls it allows itself, such as starting a subagent                                                                                      |
| T3 Code's servers | Every MCP call a thread makes to T3 Code or a server it connects, whatever the provider | Servers set up in a provider's own config                                                                                                |

Other providers are guarded only at T3 Code's servers, where a call that should ask is refused unless you approved it on a card in the last 10 minutes.

Claude picks up a newly created `guard.json` at its next start, Codex when T3 Code next starts its process. While a guard file exists, Codex needs `curl` and Unix sockets (so not Windows) and refuses to start a conversation it cannot guard.
