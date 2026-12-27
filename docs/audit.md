# CEESVEE desktop audit

Reviewed on 26 December 2026 against v0.5.0 at `80e5437`. The Linux builds
retain that version number for local testing. No release was published.

## Blank window on launch

[Issue 51](https://github.com/soldforaloss/ceesvee/issues/51) and
[issue 52](https://github.com/soldforaloss/ceesvee/issues/52) describe a
window without a usable interface. The original Linux application opened a
blank window. In separate Chromium and WebKit tests, the original production
frontend returned an empty page and React error 185. The tests used a simulated
Tauri bridge to isolate startup from file access and the graphics stack.

The tag picker and quit dialog subscribed to fresh arrays on every read,
including when both dialogs were closed. React kept requesting updates until
it hit its render limit. The selectors now return stable results. Both browser
engines reached **Open file** and **New file** without errors after the fix.
The native checks below also exercised the actual Tauri bridge.

Two Linux-specific problems became visible once the window rendered.

- AppImage changed the working directory before resolving file names. Initial
  and forwarded launches now use the caller's directory. WebKit still starts
  in the bundle directory so it can locate its helpers. The desktop entry
  accepts multiple file paths, including spaces.
- WebKitGTK clipboard access failed in the grid. The focused Linux grid uses
  the existing native clipboard permission. Text fields retain their normal
  keyboard behavior. A failed copy leaves the source cells intact.

## Other fixes and regression coverage

| Area                   | Behavior checked                                                                                                                                                                                                                          |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Editing and quitting   | Save includes inline edits and record drafts. Save All includes hidden tabs. Pending validation, a cancelled quit, and a second launch cannot silently close an open editor.                                                              |
| Grid and undo          | Paste, cut, and delete respect filtered rows and displayed columns. Invalid batches leave cells unchanged. Reverting after undo and a new edit can restore the saved branch, including headers.                                           |
| Saving and recovery    | Staged writes detect changed files, protect Unix file modes, and keep a single rolling backup when enabled. Recovery preserves column identities after undo. Non-regular destinations, including symlinks, require a regular output path. |
| Import and large files | Checks cover UTF-8 boundaries, multi-member gzip, malformed Arrow input, stale indexes, row growth, and incomplete records in follow mode.                                                                                                |
| Data tools and export  | Tests cover delayed previews, cross-tab updates, joins and duplicate keys, typed values, replacement text, export scope, cancellation, database rollback, and split-file write failures.                                                  |

## Review scope

The baseline contained 179 files and 51,288 lines under `src/`, plus 65
files and 71,593 lines under `src-tauri/src/`. The review covered these
244 files, including tests, along with the build script, updater manifest
generator, application configuration, permissions, and CI and release workflows.
Dependency checks used the lockfiles and advisory databases. The scope excludes
third-party source, generated build trees, and binary assets.

## Verification

Both operating systems passed Prettier, ESLint, TypeScript, the production
frontend build, rustfmt, Clippy with warnings denied, and a native build with
the frontend embedded. Tests used Node.js 24.18.0 and Rust 1.97.1.

| Environment                                     | Checks passed                                                                                                                                                                               |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Debian 12                                       | 809 frontend tests across 54 files, 1,053 Rust tests                                                                                                                                        |
| Windows 11                                      | 809 frontend tests across 54 files, 1,048 Rust tests                                                                                                                                        |
| WebView2 on Windows 11                          | Empty start, file forwarding, inline and F2 editing, undo, keeping a live editor during a second launch and window close, record drafts, Cancel and Save All                                |
| X11 on Ubuntu 22.04, 24.04, 25.10 and Debian 12 | Both the installed `.deb` and AppImage passed startup, file forwarding, copy, paste, cut, delete, inline editing, save and undo on all four distributions                                   |
| Wayland on Ubuntu 25.10                         | Both packages used native Wayland under nested Sway with XWayland disabled. Clipboard, block paste, save and undo passed.                                                                   |
| Debian desktop integration                      | Both packages opened two files via GIO, including spaces, accents, `%` and `#`. Closing and reopening confirmed the saved value. F2, hidden record drafts, Cancel and Save All also passed. |

The two unsigned x86-64 packages were built on Ubuntu 22.04. Their SHA-256
checksums match the files exercised in these tests. The frontend and Rust
source files were identical across the Windows and Linux builds.

See [CONTRIBUTING.md](../CONTRIBUTING.md) for the commands. The native
[Linux smoke test](../scripts/smoke-linux.sh) is included in CI, uses a private
display and temporary profile, checks clipboard contents and saved bytes, and
opens a second file from another working directory. The package, Wayland,
and Windows desktop checks were run locally.

## Dependency findings

The initial npm audit listed 30 findings, including four critical and nine
high. The initial Rust audit listed 48 matches across 28 advisory IDs. The
updated lockfiles produced zero npm findings and zero entries in the Rust
vulnerability list on 26 December. Rust still reported seven warnings.

- Six packages were marked unmaintained — `chrono`, `chrono-tz`,
  `proc-macro-error`, `zbus_names`, `zvariant`, and `zvariant_derive`.
- [RUSTSEC-2024-0429](https://rustsec.org/advisories/RUSTSEC-2024-0429.html)
  flags the string iterator in `glib 0.18.5`. The fix starts at 0.20. The
  Linux GTK 3 and WebKit bindings still depend on the 0.18 series. Recheck
  this dependency when upgrading Tauri's Linux runtime.

The 27 December release check for v0.6.0 found one new Linux advisory,
[RUSTSEC-2026-0724](https://github.com/RustSec/advisory-db/blob/main/crates/zbus/RUSTSEC-2026-0724.md).
A local D-Bus peer can interrupt communication with the application.
The lockfile contains `zbus` 5.16.0. Both the single-instance and opener
plugins require `zbus` 5.x. The fix starts at 6.9.0. The seven warnings
above remain and npm reported zero vulnerabilities.

## Remaining limits

- No native macOS, Kubuntu Plasma, Pop!\_OS COSMIC, or physical GPU session was
  available. Testing WebKit independently does not establish macOS compatibility.
- The containers lacked a FUSE device. AppImage used
  `APPIMAGE_EXTRACT_AND_RUN=1`. Normal FUSE mounting, signed updates, and
  installer upgrades still need release testing.
- Tauri warns that the existing identifier `com.ceesvee.app` ends in the macOS
  bundle extension. It was retained to preserve app identity. Vite also
  warns about the main bundle size and removes an invalid optimization
  annotation in the grid dependency.
- Split exports can roll back a reported error. A machine crash between two
  file renames can still leave a partial set. Older recovery journals without
  column identity metadata cannot always restore the original column order.
