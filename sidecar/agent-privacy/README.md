# T3 Code agent privacy

Threads in the thread group **Hidden from agents** stay visible to people and disappear for agents. The T3 Code app stays stock and updates itself as usual.

- **Hide:** right-click a thread → Organize → Add to group… → `Hidden from agents`. **Show:** Remove from group.
- `hook.cjs` runs inside the T3 Code backend and filters `POST /mcp`, the only route agents use. It reads the group from the T3 database, read-only.
- `shim.c` hands the hook to the backend, because packaged Electron strips `NODE_OPTIONS`. Rebuild: `gcc -shared -fPIC -O2 -o shim.so shim.c`.
- The launcher `~/.local/bin/t3code-launch` sets `LD_PRELOAD` and `T3CODE_AGENT_PRIVACY_HOOK`. T3 Code's updater passes both on when it restarts the app.
- On a machine that runs the T3 Code background service, skip the shim and put `NODE_OPTIONS="--require <path>/hook.cjs"` in `~/.t3/service.env`.

Check that it is active: the `pid` in `~/.local/state/t3code-agent-privacy/status.json` matches the one in `~/.t3/userdata/server-runtime.json`. Test the hook: `node hook.test.mjs`.

If a T3 Code update changes the database, thread tools refuse with "the agent-privacy hook needs an update" instead of showing hidden threads. An agent with a shell can still read the database or transcript files itself.
