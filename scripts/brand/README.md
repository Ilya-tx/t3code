# The TX name

TX is this fork's name. The source keeps saying "T3 Code", because every line changed here is a line
that can conflict when upstream changes it. The build puts our name in instead.

- `brand.ts` is the only place to edit: the name, the app identifier, the lines patched before the
  build, and the text that must keep the upstream name.
- `plugin.ts` applies it to the web client, the server and the desktop app.
- `check.ts` reads what was built and fails when a person could still see the upstream name.

Kept on purpose, because nobody sees them or because something else depends on them: package names,
`T3CODE_*` variables, the `~/.t3` folder, database and protocol names, the `t3-code` tool server,
and instructions sent to agents. The licence and the credits always name the upstream project.
