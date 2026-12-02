# DiskInventoryY FMVision bridge

Build the headless bridge with the original scanner and the same capacity, listing,
scan and cancel implementation as the standalone Tauri app.

```sh
cargo build --locked --offline --release --manifest-path src-tauri/fmvision-bridge/Cargo.toml --target-dir src-tauri/fmvision-bridge/target
src-tauri/fmvision-bridge/target/release/diskinventoryy-fmvision-bridge --fmvision-bridge
```

Stage the original `dist` at the root of the app's isolated browser origin. The
first stdout line is `{"ready":true,"protocol":"diskinventoryy.fmv/1"}`.
Each NDJSON command has a numeric `id`, `command` and `args`. Its terminal
reply has the same `id` and exactly one of `result` or `error`.

| Command | Arguments | Result |
| --- | --- | --- |
| `get_disk_info` | `{path}` | `[total, used, available]` bytes. `/` reports Data-volume capacity at startup. |
| `list_dir` | `{path, includeCloud}` | Original immediate-entry list. |
| `scan_streaming` | `{path, unshared, includeCloud, artifactsOnly, scanId}` | Original scan result and topology tree. |
| `cancel_scan` | `{scanId}` | Boolean indicating whether the matching running scan was cancelled. |
| `reveal_in_finder`, `copy_path` | `{path}` | Original Finder or clipboard action for a file or directory inside the selection. |
| `open_disk_access` | `{}` | Opens the original Full Disk Access settings page. |
| `can_trash_artifact`, `can_delete_chrome_clones` | `{path}` | Original eligibility, restricted to the current selection. |

The desktop host owns `plugin:dialog|open` for a single directory. After the
native picker returns a directory, the host sends `{"id":7,"grant":{"path":"/absolute/folder"}}`
directly to stdin and returns the reply's canonical path to the authored frontend.
The browser command endpoint cannot create grant frames. Cancelled pickers return
`null` to the frontend and leave the existing grant. A successful selection replaces
the previous grant. Scans and listings require the selected directory or canonical
descendants on its device. The folder picker cannot grant a whole volume. For
the original **Scan Disk** action, the host confirms the startup disk in a native
dialog and sends `{"id":8,"grantVolume":true}` on the private channel. This grants
only the macOS Data volume and returns `"/"`, which the scanner maps to its
original startup location. Symlink aliases fall outside the selection.

During a scan the bridge emits independent `{"event":"scan-progress","payload":{...}}`
and `{"event":"dir-scanned","payload":{...}}` frames with the exact authored payloads.
The host delivers only those two events to the owning app. It implements that
webview's Tauri event registration and delivers `{event,id,payload}` using the
listener ID. The host can send `cancel_scan` while a scan reply is outstanding.
EOF requests cancellation and closes the owning provider.

Intercept the original `trash_artifact` and `delete_chrome_clones` invokes in the
native host. Send `{"id":9,"prepareAction":{"action":"trash_artifact","path":"/absolute/item"}}`
or the same frame with `"action":"delete_chrome_clones"`. The provider returns
`{challengeId,title,message,confirmLabel}` with the standalone dialog copy.
Show that copy in a native warning dialog parented to this window, with the
supplied action label and **Cancel**. Send
`{"id":10,"confirmAction":{"challengeId":9,"confirmed":false}}` for cancel, or
use `true` only for the actual native confirmation. The boolean reply is also
the original frontend's invoke result. The challenge expires in 120 seconds,
is consumed by confirm or cancel, and is cleared on folder selection changes.

The provider runs the existing cleanup validation twice and checks inode,
device, active scan state and the absence of any Chrome process when applicable.
Permanent removal is limited to the original user-owned Chrome code-signing
clone directory. Direct browser calls cannot send the startup disk grant,
prepare or confirmation frames.
