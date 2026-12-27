# CEESVEE performance and workflow checks

The comparison starts with the working [desktop audit build](audit.md) from
26 December 2026. Both builds use the same dependency lockfiles. Times are
local medians on synthetic data. Filesystem caches were warm. Disk speed,
file shape, WebView version and available memory can change these results.

## Opening a file on Linux

The median time from process launch to a usable cell fell from **4.06 s to
2.57 s**, a reduction of 37%. Clipboard polling limits timing precision,
so small differences between trials carry little weight.

| Release executable | Run 1 | Run 2 | Run 3 | Run 4 | Run 5 | Median |
| ------------------ | ----: | ----: | ----: | ----: | ----: | -----: |
| Audited (ms)       |  4061 |  4106 |  3999 |  4089 |  4009 |   4061 |
| Updated (ms)       |  2569 |  2341 |  2350 |  2566 |  2574 |   2566 |

The native benchmark starts an unpacked Ubuntu 22.04 x86-64 release build
on Debian 12. The timer stops when the running app copies the expected
first cell to a private clipboard. The CSV contains 200,000 rows and eight
columns with UTF-8, quoted commas, and embedded newlines. Each launch gets
a fresh profile, Xvfb display, and D-Bus session. The script warms up each
binary once and alternates the launch order over five measured rounds.
A second run during a concurrent build also favored the updated app in
all five rounds (medians of 4.38 s and 2.58 s). It is excluded from the table.

Run this with the same tools as the [native smoke test](../CONTRIBUTING.md).
Use the unpacked executables so the measurement excludes packaging overhead.

```bash
dpkg-deb -x before.deb /tmp/ceesvee-before
dpkg-deb -x after.deb /tmp/ceesvee-after
bash scripts/benchmark-linux.sh /tmp/ceesvee-before/usr/bin/ceesvee /tmp/ceesvee-after/usr/bin/ceesvee
```

## Inside the Windows desktop app

These tests ran the optimized Windows executables with the production
frontend embedded. Timings start in an open WebView2 window and include
native command dispatch and the response. They exclude launching the
window and painting the results. Each version had three launches per
fixture, one untimed iteration per launch, and five measured iterations
per launch. The table shows medians of 15 measurements per version. The
second round ran in reverse order.

| Operation                               |  Audited | Updated |
| --------------------------------------- | -------: | ------: |
| Probe and open a 50,000-row CSV         | 663.3 ms | 36.2 ms |
| Detect header types                     |  93.7 ms | 12.1 ms |
| Request the same types again            |  93.1 ms |  2.0 ms |
| Fetch a clean 200-row grid window       |   2.7 ms |  2.2 ms |
| Total four non-adjacent columns         |  14.3 ms |  5.2 ms |
| Find 400,000 matching cells             | 116.2 ms | 38.6 ms |
| Request full column summaries           |  94.2 ms | 36.5 ms |
| Fill 74,994 cells on the second fixture |  81.0 ms | 21.1 ms |

The first fixture contained 3,409,693 bytes, eight columns, quoted commas,
UTF-8, CRLF records and embedded newlines. The previous header badges
requested full summaries. The new badges request just the inferred types.
Checks covered both type requests, window contents, the selected count
and sum, every matching coordinate, and distinct counts. The serialized
search response fell from 8,711,121 to 2,688,912 bytes.

The second fixture had 25,000 rows and four columns. A two-row pattern
repeated down three reordered columns, leaving the fourth untouched.
The earlier path fetched the source and sent a list of edits. The new
path sends a single fill request. Serialized write arguments fell from
1,141,644 bytes to 147 bytes. After each timed operation, the test checked
every value, undid the fill and checked every original value again.

## Isolated Rust measurements

These Windows tests used Rust 1.97.1 in release mode. They measure individual
operations and exclude WebView startup, display and user input. The baseline
and candidate used the same fixtures and the same compiler settings.

For file operations, the harness warmed up once and timed seven runs of
each operation on a 13,580,146-byte UTF-8 CSV with 200,000 data rows and
eight fields. It includes quoted delimiters, escaped quotes, multiline
fields and empty values. The parser starts with the file bytes in memory.
The indexed reads start with a built index.

| Operation                         |    Audited |   Updated |
| --------------------------------- | ---------: | --------: |
| Estimate file size in memory      |  424.85 ms |  11.01 ms |
| Parse CSV                         | 1514.06 ms | 122.27 ms |
| Build the record index            |  139.64 ms |  33.46 ms |
| Read all indexed rows in order    |  134.74 ms |  44.30 ms |
| Read every 32nd indexed row       |  104.93 ms |   4.49 ms |
| Read 1,000 scattered indexed rows |   42.53 ms |   2.09 ms |

The row harness used 100,000 in-memory records, one warm-up and 11 paired
rounds with alternating execution order. It checked the entire result for
equality on each pair. Sort timings cover producing the row order, excluding
file reads and physical row movement. The speedup depends on data shape.
The two-key sort changed only slightly, and the numeric filter was flat.

| Operation                    |    Audited |   Updated |
| ---------------------------- | ---------: | --------: |
| Numeric view sort            |   86.69 ms |  16.21 ms |
| Declared date sort           |  223.47 ms |  28.43 ms |
| Declared decimal sort        | 1003.93 ms |  65.90 ms |
| Status then numeric sort     |  138.19 ms | 132.27 ms |
| Case-insensitive text prefix |   10.40 ms |   4.59 ms |
| Numeric filter               |    3.65 ms |   3.66 ms |

## Startup and grid work

The Windows production JavaScript entry fell from **1,165,143 to 477,957
bytes** (331,227 to 137,371 gzipped). The grid, less frequently used tools,
and import dialogs load when needed. All JavaScript chunks together grew
from 1,184,929 to 1,205,837 bytes. The savings apply to initial loading.

- The grid adapts page size to column count, limits concurrent reads, and
  prioritizes the current viewport. An automated fast-scroll case with
  12 jumps and delayed responses reduced row and highlight requests from
  111 to 10. A clean window of 200 rows by 64 columns dropped from
  192,830 to 115,631 serialized bytes by omitting redundant dirty flags.
- Header badges request only column types. The full summaries panel still
  computes counts, distinct values and numeric summaries when opened.
  Editing invalidates the affected type cache. On indexed data the existing
  sample limit of 100,000 rows still applies.
- View sorting uses a row permutation, retaining stable ties. The parsed
  primary-key cache has a 32 MiB budget. Large streamed sorts still store
  selected key text, offsets and row positions. Memory use grows with the
  number of rows and the size of the sort keys.
- A fill sends the two rectangles and mapped column numbers to Rust.
  The native editor verifies the revision, validates the whole edit, and
  records a single undo step. Oversized expansions fail before copying
  the repeated text.

## Daily workflows

| Action                | Default shortcut or control                   | Behavior                                                                                                                                                                         |
| --------------------- | --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Open multiple files   | `Ctrl+O`                                      | Select several paths. Each document can still request its own import settings or large-file mode.                                                                                |
| Reopen                | `Ctrl+Shift+T`                                | Open the last closed file from disk in this session. An unavailable file stays available for retry. Unsaved tabs and archive members are excluded.                               |
| Forget history        | Open menu → Clear recent files                | Clears recent and recently closed paths. The source files are untouched.                                                                                                         |
| Save all changed tabs | `Ctrl+Alt+S`                                  | Waits for edits and saves in tab order. A cancellation, validation failure or newer edit stops the batch. Completed saves remain on disk. Project settings are saved separately. |
| Copy a statistic      | Click count, sum, average, minimum or maximum | Copies the unrounded numeric result for the displayed selection, excluding hidden columns.                                                                                       |
| Find in selection     | `Ctrl+F` → In selection                       | Highlights one hit while preserving the selected range. Enter and Shift+Enter navigate. Whole-file search includes hidden columns.                                               |

On macOS use Command for Ctrl and Option for Alt. Existing custom shortcut
assignments take priority over new defaults.

## Verification

The Windows 11 and Debian 12 runs used Node.js 24.18.0 and Rust 1.97.1.
Both passed formatting, ESLint, TypeScript, the production frontend build,
rustfmt, Clippy with warnings denied, and native builds with embedded assets.

| Platform                                    | Checks passed                                                                                                                                                                                                     |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Windows 11                                  | 870 frontend tests in 56 files and 1,084 Rust tests                                                                                                                                                               |
| Debian 12                                   | 870 frontend tests in 56 files and 1,089 Rust tests                                                                                                                                                               |
| Windows WebView2                            | Keyboard and pointer selections, inline and multiline edits, summaries, search refresh, hidden columns, replace and undo, immediate save after drag-fill, multi-tab save, reopening, and quit with a record draft |
| Debian 12 and Ubuntu 22.04, 24.04 and 25.10 | Both the installed Debian package and AppImage passed the [X11 smoke test](../scripts/smoke-linux.sh), including byte comparisons after save, undo, drag-fill and Save All                                        |
| Ubuntu 25.10                                | Both packages opened under native Wayland in nested Sway with XWayland disabled. Clipboard, paste, save and undo passed.                                                                                          |
| Debian desktop                              | Both packages passed native multi-select, two-file desktop launch, special characters in paths, copying all five statistics, and saving a hidden draft on exit.                                                   |

On Windows the native checks opened and dismissed 33 commands through the
palette without changing the two test files. In a separate run a second
launch opened 12 files. Each tab got a distinct edit. After Save All,
one undo per tab and another Save All restored every file byte for byte.
Closing and reopening three tabs confirmed that the most recent closed file
comes back first.

Two independent million-row fixtures exercised indexed mode. On Linux
both packages opened the 32-column file via the low-memory dialog. Navigating
from the first cell to the last and back returned the correct values. Editing
and saving left the source unchanged. On Windows a four-column file with
embedded newlines was filtered to 31,250 rows and sorted. The test checked
source record numbers, totals, capped search, stale revisions, and rejection
of reads after an external file change.

The tests used temporary profiles and synthetic files. No native macOS,
physical GPU session or FUSE mount was available. AppImage used
`APPIMAGE_EXTRACT_AND_RUN=1`. Packages are unsigned local builds with the
existing version number. The [audit's dependency warnings](audit.md#dependency-findings)
remain. The performance work introduced no dependency or permission changes.
