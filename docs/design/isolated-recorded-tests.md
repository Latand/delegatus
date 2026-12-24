# Recorded tests in a private Linux export

Use a fresh, physical, mode 0700 parent with simple visible path components.
Keep the parent and mount namespace exclusive to the launcher throughout the run.
Mount the reviewed tree as `source` on its own read-only filesystem, with no
submounts. Include the repository gate sources, the pinned native Bun with
`process.execve` at `.gate/bin/bun`, and the complete dependency tree. Remove
Git metadata and dotenv files. The only Bun configuration is the reviewed
root `bunfig.toml`. Relative dependency links must stay inside `node_modules`.
The launcher supplies the verified decimal device and inode pair in `PIN`.
Create empty, owner-only directories named `home`, `config`, `cache`, `data`,
`state` and `tmp` beside `source`.

From the physical `source` directory in a clean non-login shell, run one form
per export. For an ordinary recording use

```sh
env -i /bin/bash "$PWD/scripts/gate-slot.sh" --record-isolated "$PIN" \
  "${PWD%/*}/tmp/run.log" bun test ./selected.test.ts
```

For recorded-check custody, use `buildManifest` and `writeEnvelope` from
`src/lib/recordedChecks/wire.ts` before launch. Register the source and log
directories as evidence roots, bind the working directory to the export,
and place the private manifest **beside** `source`. Keep `tmp` empty.

```sh
env -i /bin/bash "$PWD/scripts/gate-slot.sh" --record-isolated "$PIN" \
  "${PWD%/*}/tmp/run.log" --manifest "${PWD%/*}/manifest.json" -- \
  bun test ./selected.test.ts --timeout=5000
```

With a separate pinned gate root, put both the log and manifest directly in
that root and pass the three gate root bindings from the launcher. Hosts
requiring CPU placement also need the verified user runtime directory and
session bus address passed explicitly through `env -i`. The usual gate
placement and slot requirements still apply.

The first admitted test preload requests one in-place runner restart before
fixture setup. The final Bun retains the same PID, supervisor, admission,
and execution deadline. Both portable guardians acknowledge readiness before
their dependent work. A refusal stops the run. A missing service report
leaves cleanup unconfirmed. Guard diagnostics contain only phase and outcome.
