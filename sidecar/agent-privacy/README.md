# T3 Code agent privacy

Threads in the thread group **Hidden from agents** stay visible to people and disappear for agents. The T3 Code app stays stock and updates itself as usual.

- **Hide:** right-click a thread → Organize → Add to group… → `Hidden from agents`. **Show:** Remove from group.
- `hook.cjs` runs inside the T3 Code backend and filters `POST /mcp`, the route agents use. It reads the group from the T3 database, read-only. A hidden thread's subagents and scheduled tasks are hidden with it.
- `shim.c` hands the hook to the backend, because packaged Electron strips `NODE_OPTIONS`. Rebuild: `gcc -shared -fPIC -O2 -o shim.so shim.c`.
- The launcher `~/.local/bin/t3code-launch` sets `LD_PRELOAD` and `T3CODE_AGENT_PRIVACY_HOOK`. T3 Code's updater passes both on when it restarts the app.
- `t3code-agent-privacy.path` runs `check.sh` each time a backend starts and shows a desktop warning if the hook did not load. Run `check.sh` by hand to see the state now. Test the hook: `node hook.test.mjs`.

If a T3 Code update changes the database, thread tools refuse with "the agent-privacy hook needs an update" instead of showing hidden threads.

Limits:

- An agent with a shell can still read the database, transcripts and git branches itself.
- This covers the desktop app on this machine. A linked machine needs its own copy to hide its threads, and the T3 Code background service (`t3 serve`) is untested.
- The app on a linked machine shows hidden threads to the person using it.
- `t3_thread_list` can return a short page when it leaves threads out.
- An outside app that subscribed to webhooks before a thread was hidden still gets that thread's events.
