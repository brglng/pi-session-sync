# @brglng/pi-session-sync

[中文说明](README.zh-CN.md)

`@brglng/pi-session-sync` is a manual, bidirectional synchronization extension for the [omp coding agent](https://github.com/can1357/oh-my-pi), ported from the [Pi coding agent](https://github.com/earendil-works/pi-mono) extension. It synchronizes omp session, mission, and session-artifact files between the effective local roots and one portable target directory.

## Install

This port targets omp 19.9.1 and is installed from a local checkout:

```bash
cd /path/to/pi-session-sync-omp
npm install --omit=dev
omp plugin link /path/to/pi-session-sync-omp
```

`omp plugin link` creates a symlink under `~/.omp/plugins/node_modules` and records the plugin in `omp-plugins.lock.json`. The `yaml` package is the only runtime dependency; it must be present in the checkout's `node_modules`.

After installation, confirm the extension loads:

```bash
omp plugin doctor --load-extensions
```

## Configure

Create the global configuration file:

`~/.omp/agent/extensions/pi-session-sync/config.json`

```json
{
  "targetDir": "~/sync/pi-session-sync"
}
```

Important points:

- Only the global extension configuration is supported.
- `targetDir` is required and must be an existing real directory that is not a symlink. Its `sessions` and `missions` children are managed by the extension.
- `homeLabel` defaults to `HOME`; `rootLabel` defaults to `ROOT`; `extraPrefixes` defaults to `{}`.
- Portable names use the longest matching absolute prefix among HOME, ROOT, and all `extraPrefixes`, matching whole path segments. An explicit extra prefix wins when it equals a built-in prefix.
- The local session root is taken from omp’s effective `SessionManager` (`~/.omp/agent/sessions` by default). `--session-dir` and `PI_CODING_AGENT_SESSION_DIR` are flat roots; omp has no `sessionDir` setting in `config.yml`.
- Legacy Pi `settings.json` and project `.pi/settings.json` `sessionDir` values are ignored.

## Run

Start omp and run:

```text
/session-sync
```

Synchronization is manual. There is no background watcher.

In omp’s interactive terminal, the sync widget renders above the editor with a terminal-height-aware row limit so it does not push or squeeze the editor downward, showing up to the latest 10 info entries followed by errors (warnings are omitted from the widget to keep output concise). Run `/session-sync log` to open an overlay with all warnings and errors from the latest run, including lines shortened or omitted in the widget. Use ↑/↓ (or j/k), Page Up/Page Down, and Home/End to scroll, and Esc or q to close. The next accepted sync clears the previous log. Non-interactive hosts receive live notifications instead.

## What is synchronized

- Session files: `.json`, `.jsonl`, and `.md`.
- Session artifacts: every file under a session's `local/` and `blobs/` directories (`local/<n>.log` tool-output spills and `blobs/<id>` compressed change snapshots). These are synchronized byte-for-byte as opaque content in both directions without parsing or path rewriting.
- Mission files: `.json`, `.jsonl`, and `.md`, preserving their relative tree.
- Absolute paths under the sessions or missions roots are converted to `pi-session-sync://` URIs in the target and restored on reverse sync. Known Pi conversation and tool-content subtrees, such as `message` content and tool arguments/results, are preserved as content and are not inspected for paths.
- `cwd` uses a rootless URI such as `pi-session-sync://HOME%2Fproject`. Generic absolute paths outside the synced trees also use rootless URIs when a configured prefix can encode them.
- Session and mission references use the namespaced `sessions` or `missions` URI format; `parentSession` uses a sessions file URI. JSON, JSONL, and Markdown frontmatter apply the same conversion.
- Supported existing URIs decode to the current machine’s absolute path and re-encode with its longest matching prefix, including canonical hashes and session portable names. Original labels are not retained, and paths from another machine are never relocated to the current HOME by inference.
- Supported rootless URIs in generic fields use the same encoding as equivalent absolute paths: managed missions and mapped sessions references become namespaced URIs. Without a current session mapping, generic references use the current longest-prefix rootless URI instead of inventing a session name; `cwd` and `parentSession` retain their dedicated semantics.
- Referenced paths need not exist. Their local existence and file type are not checked, including for `parentSession`; URI structure, containment, and safe path segments are still validated.
- Non-hidden empty descendant directories are synchronized and deletion is propagated. A session root that contains no synchronizable session file is not synchronized as a root.
- Deleted files and directories are tracked with tombstones so deletion can propagate without immediately resurrecting unchanged content.

## State file

The target root contains `pi-session-sync-state.json`.

The state stores synchronization data such as file baselines, hashes, mtimes, tombstones, empty-directory baselines, and per-machine snapshots. It does **not** store local-directory-to-portable-name mappings, generic mapping evidence, `cwd` evidence, or mission session mappings. Those mappings are derived from the current machine’s configuration and current scan evidence.

This means that mapping continuity across machines is not guaranteed. The extension does not compare or validate whether two machines’ naming configurations produce the same local mapping. This is an intentional limitation.

## Important limitations

- Synchronization is not a full cross-process transaction. A failure during the final commit may leave already-written local, target, or state changes in place.
- omp does not expose a cancellable public hook around every direct session metadata write; synthetic host records may still be possible.
- Local session bucket names follow omp’s cwd encoding (`-<relative>` under HOME, `-tmp-<relative>` under the temp root, `--<absolute>--` elsewhere). On POSIX these local names may contain `*`, `?`, or trailing dots; target portable names still encode them safely.
- Only files under a session’s `local/` and `blobs/` directories are synchronized as opaque artifacts; other unsupported session files are still ignored with a warning.
- The `/session-sync log` overlay uses omp’s `{ overlay: true }`; the old Pi overlay positioning options are not available.
- A missing or unreadable local source root freezes that tree for the current run while the other source tree may continue.
- Windows is not actively supported by this project.
- The extension does not automatically migrate old target layouts or old state formats.

## Safety behavior

The extension validates actual source/destination roots and file types, structured content, portable URI syntax, containment, and symlink boundaries before writing staged results. Active-session refresh still requires a valid session header and decodable string `cwd` for omp’s public `switchSession` API. Parse, validation, preflight, or staging errors stop the sync before destination writes begin.
