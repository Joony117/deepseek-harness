# Cordis composition reference

Reference material for bundle patches and preset plugin lists. Procedures live in `references/plugin-development.md` and `references/compositions.md`.

## Loader patch dialect

A profile starts with an empty entry list. It applies one layer per loaded bundle in manifest order, then the profile's `cordis.patch.yml`, then `$DSH_HOME/cordis.patch.yml`, then each `--patch` in command-line order. Each patch is a mapping.

- `insert: [rows]` appends rows at the root. With an `id`, it appends to the named group's `config` list. A missing group or a target without `group: true` causes a warning and skips the insert.
- A non-insert patch requires an existing `id` and never creates a row. The Loader skips the patch and warns if the id is empty, the target is absent (`patch: entry "<id>" not found`), or a truthy `name` differs from the target's plugin name.
- The last successful override of each field wins. Setting only `disabled` preserves the previous `config`. Supplying `config` replaces the entire value, so include every setting the plugin needs. Replacing a group's entry list removes the old children from the index and lets later patches target the new children.

A row has `id`, `name` (the plugin package specifier; inserted relative paths are anchored beside their patch file), optional `config`, and optional `disabled`, `inject`, `intercept`, and `isolate`.

- `group: true` with `name: cordis:group` makes `config` a nested entry list and allows patches to insert into it by id. `cordis:include` loads a literal YAML or JSON entry list from `config.path`.
- `disabled` accepts a boolean, null, or a `!!js` expression evaluated against the Loader context at every mount decision. A disabled row omits required `config` unless `group: true` forces activation.
- `!!js` scalars are Loader expressions, never `!js`. Inside `config` they are evaluated after the row's declared injections activate, against that plugin's context (`ctx.<service>`), so `!!js dshHomePath('sessions')` and `!!js "!ctx.get('profileContext')"` are valid. Other row metadata stays literal.
- `isolate` maps service names to `true` or a realm label; a preset plugin that provides a service isolates the provider and all consumers together. Scope controls contributions and event visibility; `isolate` controls service instances.

`plugin_manager` `list_plugins`, or **Plugins** without it, reports each row's `enabled` flag and `fiberPhase`; `set_plugin` and `set_bundle` answer `overridden` when a higher-priority layer wins.

Use `dsh --profile <name> --dump-config --explain` to inspect composition before app arguments are evaluated or plugins activate. YAML comments show layer order, overlay insertions, changes to top-level rows, counts of unchanged base and bundle rows, and skipped-patch warnings. Each chain starts with the row's origin and lists layers that changed its serialized value. A child change appears on its parent group. Identical restatements and changes undone within one layer add no step.

## Installable plugin packages

`references/packages.md` lists every workspace package that exports a Cordis plugin, one table per package group, with whether its row takes `config`. Read it in parts with the file-read tool's offset and limit rather than whole. Plugins outside this list come from installed bundles; `plugin_manager` `list_bundles` names them.
