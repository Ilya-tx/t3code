# The TX name

TX is this fork's name. The source keeps saying "T3 Code", because every line changed here is a line
that can conflict when upstream changes it. The build puts our name in instead.

- `brand.ts` is the only place to edit: the name, the app identifier, the lines patched before the
  build, and the text that must keep the upstream name.
- `plugin.ts` applies it to the web client, the server and the desktop app. In code it only changes
  text (strings, templates, regular expressions) and stops the build if anything else would change.
- `rename.ts` has the rules. A plain "T3" in a sentence is this app; T3 Connect, T3 Tools, T3 Chat and the T3 team, account, relay and feedback are the makers' and stay. In a translation the English text decides.
- `check.ts` reads what was built and fails when a person could still see the upstream name. If the
  place it shows is code, a minified variable called T3, add that form to `NOT_CODE_BEFORE` in
  `rename.ts`.

Kept on purpose, because nobody sees them or because something else depends on them: package names,
`T3CODE_*` variables, the `~/.t3` folder, database and protocol names, the `t3-code` tool server,
and instructions sent to agents. The licence and the credits always name the upstream project.

## No contact with the makers of T3 Code

`MAKERS_SERVICES` in `packages/shared/src/makersServices.ts` guards every feature that talks to T3 Tools. It is on in the source, so upstream's tests stay as they are, and `brand.ts` turns it off in every build. Two checks hold it there:

- `node scripts/brand/check.ts apps/server/dist apps/desktop/dist-electron` fails when a build contains one of their addresses.
- `scripts/brand/network-check.sh` (Linux) runs the build with no network, on a machine that was linked to T3 Connect, and fails when it looks up one of their names.

After an update, a new upstream feature that contacts them shows up in the first check. Guard it with the constant.
