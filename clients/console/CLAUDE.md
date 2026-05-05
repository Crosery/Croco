# clients/console/CLAUDE.md

Debug console for raw RPC inspection. Mounted at `/console/` (not `/`) so it sits alongside the production webui-chat without conflict.

## Purpose

Surface every RPC tab-by-tab (system / project / lock / session / runai / metric) with editable params and raw JSON results, plus a live event log of broadcast notifications. Used for protocol debugging and feature smoke-testing — not for everyday chat.

## File layout

```
clients/console/
├── index.html        tabbed UI shell
└── js/               per-namespace handlers, ws client (shared shape with
                      webui-chat but standalone — they don't import from
                      each other)
```

## Relation to webui-chat

Both are independent clients of the same WS gateway. They don't share JS modules — easier to keep them isolated than risk one breaking the other. If a feature debuts here (e.g. a new RPC), once it's stable promote the integration into webui-chat.

## Adding a new RPC tab

1. Hit the new RPC from the existing freeform tab to confirm shape
2. Add a dedicated form / button in `index.html` mirroring existing tabs
3. Wire it in the namespace's js handler

There's no auto-generated UI — it's intentionally bare-metal.
