# Architecture

Work Louder for Cursor connects Cursor's Agents Window to a Work Louder device through the Work Louder Input app. Each Agent Key shows one chat's status and opens that chat when pressed.

## Processes

Three kinds of process run the same entry point, `src/entry.cjs`:

| Process | Started by | Lives | Code |
|---|---|---|---|
| **Hook** | Cursor, on every event in `hooks/hooks.json` | One event, at most 2.2 s | `src/hooks/` |
| **MCP server** | Cursor, once per window (`mcp.json`) | As long as the window | `src/mcp/` |
| **Helper** | The first hook or MCP server that finds no helper running | Until no window holds a lease and nothing has asked for 90 s | `src/helper/` |

Hooks and MCP servers only report and ask. The helper keeps all state, talks to Input and acts on key presses. There is never more than one helper per user.

```
 Cursor
   │ hook event (stdin JSON)          │ MCP over stdio (/worklouder-setup, /worklouder-status)
   ▼                                  ▼
 ┌──────────────┐  POST /event   ┌──────────────┐  /lease every 10 s, /state, /setup-open
 │ hook process │ ─────────┐     │ MCP server   │ ─────────┐
 └──────────────┘          ▼     └──────────────┘          ▼
                    ┌─────────────────────────────────────────────┐  WebSocket   ┌───────────┐
 ┌──────────────┐   │                   helper                    │ ◄──────────► │ Input app │ ◄─► device
 │ setup page   │ ─►│ sessions · lighting · gestures · layer offer│              └───────────┘
 │ (browser)    │   │ HTTP on 127.0.0.1, random port, token       │ ── cursor:// agent links ──► Cursor
 └──────────────┘   └─────────────────────────────────────────────┘
```

## How a process starts

Users don't need Node.js. `scripts/run-cursor` (macOS) and `scripts/run-cursor.cmd` (Windows) find the Cursor executable and run it with `ELECTRON_RUN_AS_NODE=1`, so Cursor's own runtime runs `src/entry.cjs hook <event>` or `src/entry.cjs mcp`. `WORKLOUDER_CURSOR_EXECUTABLE` overrides the search.

`ensureHelper()` in `src/shared/helper-connection.cjs` reads `runtime.json` and checks `/health`. When no helper answers and no live process holds `owner.lock`, it starts `src/helper/server.cjs` detached, with the same runtime, and waits for it. A lock whose process exited is replaced. So is one that still can't be read after 5 s, which a helper left when it stopped while writing it (`src/shared/lock-files.cjs`).

### Helper upgrades

Several Cursor windows can run different plugin versions after an update. A plugin never downgrades the helper: an older plugin uses a newer helper as it is. A newer plugin sends `/upgrade` to an older helper, which replies and stops, and then starts its own. While the helper is pairing or writing a layer it refuses with 409, and the newer plugin tries again on its next call. A slow or unexpected reply is asked again until the call's deadline.

## Source layout

```
src/
  entry.cjs                 hook <event> | mcp | start

  hooks/handler.cjs         one hook event → strip it to what the helper needs → POST /event
  mcp/server.cjs            the stdio MCP server: worklouder_status, worklouder_setup, the window's lease

  shared/                   used by hooks, MCP servers and the helper
    helper-connection.cjs   request() to the helper, and ensureHelper(): find, start or upgrade it
    private-files.cjs       the data folder, and files only this user can read
    processes.cjs           whether a process is still running
    lock-files.cjs          whether owner.lock or recovery.lock is free, held or stale
    version.cjs             the plugin version (from plugin.json) and version comparison

  helper/
    server.cjs              the helper process: HTTP server, setup page files, startup and idle shutdown
    routes.cjs              the POST requests: event, pair, layer offer and decision, device, settings, lease
    ownership.cjs           owner.lock, so only one helper serves the data folder
    leases.cjs              which Cursor windows are still open
    store.cjs               state.json: settings, chosen device and Input credentials
    controller.cjs          connects sessions, the device, lighting, gestures, settings and the layer offer
    controls.cjs            what each device control does, for worklouder_status
    open-external.cjs       opens cursor:// links and the setup page with the operating system

  domain/                   rules with no I/O of their own
    sessions.cjs            chat states from hook events, and which chat is on each Agent Key
    devices.cjs             the device list and each device's info, ignoring stale replies
    lighting.cjs            sends each Agent Key's color, brightness and pulse when it changes
    gestures.cjs            press/release/click → tap, double tap or hold

  input/client.cjs          the connection to Input through InputKit: pairing, reconnects, revoked permission

  resources/layers/
    cursor-default.json     the bundled Cursor layer (macOS keycodes)
    platform.cjs            that layer for the current platform: Cmd becomes Ctrl on Windows

  ui/                       the setup page served by the helper
```

## One hook event, step by step

1. Cursor runs `run-cursor hook <event>` with the event as JSON on stdin.
2. `hooks/handler.cjs` keeps only the chat id, event name, generation id, status, model and workspace folders. Prompts, tool inputs, thoughts and transcripts are never forwarded.
3. It calls `ensureHelper()` and sends the event to `/event`. Whatever happens, it answers Cursor within 2.2 s, and `beforeSubmitPrompt` always answers `{ continue: true }`, so a missing helper or device never blocks a chat. Remote (`CURSOR_CODE_REMOTE`) sessions are ignored.
4. `Sessions.receive()` updates the chat's state: `beforeSubmitPrompt` and tool use set it to working, `stop` to complete, idle or error, and `sessionEnd` removes it. Events from an earlier turn (an older `generation_id`) are ignored.
5. The lighting is sent again for keys whose color changed. A failed key is retried after 15 s.

## One key press, step by step

1. Input sends `keyTriggered` with the key's identifier, such as `cursor.agent.3`. The controller passes it on only if it came from the selected device.
2. `Gestures` turns presses and releases into a tap, double tap or hold.
3. `Controller.dispatch()` acts on it:
   - **Agent Key:** opens that key's chat through `cursor://anysphere.cursor-deeplink/agent?id=<id>` and selects it.
   - **Dial turn:** opens the next or previous chat on the keys.
   - **`cursor.dial.press`:** opens the setup page. The bundled layer never sends it, because its dial press is Enter; only a key assigned this identifier in Input does.

New Chat, Model Picker, Approve, Decline, Send, the dial press and the microphone are ordinary keyboard actions in the bundled layer, sent by the device firmware. The helper never generates key presses.

## Where state lives

| State | Where | Lost when |
|---|---|---|
| Chats, their states, the selected chat | Helper memory | The helper stops; hook events rebuild it |
| Input credentials, chosen device (by serial number), settings, first-run decisions | `state.json` in the data folder | Never; delete the file to start over |
| Helper pid, port, token and version | `runtime.json` in the data folder | Replaced by each new helper |
| Which process is the helper | `owner.lock` in the data folder | Removed when the helper stops |

The data folder is `~/Library/Application Support/Work Louder/Cursor Plugin` on macOS and `%LOCALAPPDATA%\Work Louder\Cursor Plugin` on Windows, or `WORKLOUDER_STATE_DIR`. The folder and its files must belong to the user and be readable only by them, or the plugin refuses to use them.

## Security of the local helper

- The helper listens only on `127.0.0.1`, on a random port.
- Requests with a `Host` or `Origin` other than the helper's own are refused. This blocks other web pages and DNS rebinding.
- Every request except the setup page's own files needs the 64-character token from `runtime.json`. The setup page receives it in the URL fragment, which is never sent over the network, and keeps it in session storage.
- The setup page is served with a strict Content Security Policy and no caching.

## Assumptions that can break

- **Cursor's hook events and fields.** The plugin relies on `conversation_id`, `generation_id` and the `stop` status. A change in Cursor's hooks breaks chat states.
- **Agent links.** Agent Keys depend on `cursor://anysphere.cursor-deeplink/agent?id=` opening a chat in the Agents Window.
- **`ELECTRON_RUN_AS_NODE`.** The launchers depend on Cursor's executable still running as Node.js with it. On macOS they also look Cursor up by its bundle id.
- **Input's API.** InputKit and `docs/input-mappings.json` describe the Input version the layer was built for. `npm test` checks the layer against the mappings, not against a real device; see the manual testing list in [CONTRIBUTING.md](../CONTRIBUTING.md).
