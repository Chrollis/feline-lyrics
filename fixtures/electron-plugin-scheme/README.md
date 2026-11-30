# Plugin scheme fixture

Manual Electron harness for the `plugin://` scheme, iframe origin, CSP, and the
MessagePort handshake. It is not part of the product build and is not wired into
`npm test`; it is kept as a runnable regression fixture for the plugin UI slice.

Run from the repository root (PowerShell):

```powershell
Remove-Item Env:\ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
node_modules\electron\dist\electron.exe fixtures\electron-plugin-scheme\main.cjs
```

The harness writes `result.json` and `*.log` next to `main.cjs`; those are
generated and ignored. The summary and the known symlink limitation are in
`memories/notes/plugin-ui-contract.md` section 11.1.
