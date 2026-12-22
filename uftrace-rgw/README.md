# RGW Trace Explorer

This is a local vstart tool for the ARM64 VM. Use the normal shell with access to the VM process namespace and port 8000. The runtime uses Python 3.11+, Linux pidfds, ss, readelf, Git, and /usr/bin/uftrace with dynamic patching and DWARF support. No web framework or network service is needed.

## First trace

Start with normal unsupervised vstart client.rgw.8000 already serving the endpoint. Restarting RGW interrupts clients, so use a development cluster. Choose an unused name.

```sh
uftrace-rgw status
uftrace-rgw start --name my-read --profile deep
# Wait for the traced PID and exclusive listener confirmation.
aws s3api get-object --bucket bucket1 --key test1.bin \
  --endpoint-url http://127.0.0.1:8000 "$(mktemp)"
uftrace-rgw stop
uftrace-rgw web --open my-read
```

The launcher preserves the original daemon arguments, environment, working directory and umask. It temporarily sets foreground mode and synchronous Beast to keep requests on a thread. This changes scheduling and affects timings. It checks the original and traced process identities and both listener families with ss. It sends no HTTP probe. Verify the client's endpoint, particularly when using a proxy. A listener check cannot force an independent client to use this process.

## Commands

| Command | Behavior |
| --- | --- |
| `uftrace-rgw`, `help`, `COMMAND --help` | Show a summary, all command options, or help for one command. |
| `start [--name NAME] [--profile default\|deep]` | Replace the verified gateway and begin one recording. The default name uses local date, time and a random suffix. Use 1–80 ASCII letters, digits, dots, underscores or hyphens, starting with a letter or digit. Existing names are reserved. |
| `status` | Show process and listener ownership, active profile, location and elapsed recording time. |
| `stop` | Finalize native data, restore normal RGW and build the index and reports. Retry after an interrupted launch or stop in the original VM namespace. |
| `list [--profile default\|deep]` | Show catalog entries in descending completion or creation order with profile, state, request count, duration, size and operations. |
| `info [--open NAME]` | Show native build, system, command, tasks and exit information. |
| `replay [--open NAME]` | Print native calls with source lines where available. Deep includes selected captured values. |
| `tui [--open NAME]` | Open the native terminal explorer. Use O for source in the current checkout and q to quit. |
| `report [--open NAME]` | Print the native function timing and count report. |
| `graph [--open NAME]` | Print the native call graph. |
| `web [--open NAME] [--no-open] [--host 127.0.0.1\|localhost\|::1] [--port PORT]` | Serve the offline viewer on loopback. Port defaults to 8080 and falls back to an available port. Use 0 for automatic selection. Follow the printed URL. Use --no-open to suppress browser launch and Ctrl-C to stop. |
| `rebuild [--open NAME]` | Regenerate reports and analysis from native data, metadata and the saved source snapshot. Specify a name to retry failed indexing. |
| `import DIRECTORY [--name NAME]` | Copy one trusted legacy run directory from ~/traces/rgw or ~/traces/rgw-src. Supply the directory containing data. Import keeps the original intact. Imported metadata uses the import date and native elapsed duration. |
| `clean [--yes]` | Preview all managed run directories and ask for confirmation. --yes skips the prompt. Deletes their raw data, snapshots, reports and imported copies. Refuses active sessions. Unrecognized directories and top-level symlinks are skipped. |

Without --open, analysis commands use the most recently completed catalog entry, including imports. Use --open to prevent selecting another recording. Native commands with an explicit name can also inspect incomplete data if uftrace can read it. The web viewer disables incomplete entries. Keep the web server running and refresh its catalog after recording.

## Profiles and costs

Both profiles request --srcline and capture function entry/exit, timestamps, threads, recorded nesting and available scheduling data. The default profile patches request processing and authentication, REST selection, handlers, RGWOp, listing, object reads and writes, GetPart symbols when built, selected SAL read and writer methods, and multipart writer selection.

Deep adds selected RADOS reads, writer and multipart processing and more operations. It raises the uftrace buffer to 512 KiB and requests process memory and page-fault samples at process_request. It records selected scalar registers for the local ARM64 ABI, including get_data, read bounds, callback length, writer offsets, accounted bytes and integer return values. Hex values are native formatting. Memory and faults describe the process at a sample time. They cannot establish the allocation cost of one request.

Deep increases overhead and potential data size. On this build even short traces used about 132 MiB each, largely symbols and debug data. Launch and finalization can take tens of seconds. Stop promptly and monitor free space. The CLI checks for 2 GiB free before launch. There is no running quota. Indexing and browser rendering use memory proportional to the trace.

Keep the allowlist narrow on this build. Previous broad AArch64 patching crashed RGW. Both profiles avoid unrestricted library/PLT tracing, messenger and watcher patching, automatic arguments, strings, buffers and arbitrary pointers. Kernel tracing and syscall events were inaccessible under this VM user. Hardware cycles failed in a small standalone probe. No kernel, syscall or hardware counter data is claimed. Recheck the scalar ABI in ~/bin/rgw_store.py after changing Ceph signatures. Missing inlined or unpatched functions cannot be reconstructed as observed calls.

## Evidence and navigation

- The top selector opens a recording. Multiple groups initially show the whole recording. Choose one request or inspect every lane. The timeline is relative to the earliest selected call. Zoom and scroll for short calls. Scheduler strips show paired events. Gaps and self time can include uninstrumented calls, waiting, and tracing overhead.
- A recorded process_request provides the strongest boundary. Legacy grouping uses handler markers on each thread. Operation labels are derived from observed dispatch, constructors or operation methods. A request interval is the span of the observed calls. Background calls or incomplete spans can be unassigned. Cross-thread causality is unavailable.
- HTTP paths and status come from the existing local Beast access log. The indexer requires a unique match in both directions by method and completion time within 25 ms. Clock drift above 10 ms disables matching. Rotation, concurrency or missing records can prevent attribution. Even a unique time match is an inference. Bucket and key splitting assumes path style. Only selected query names and numeric part numbers survive. No upload ID values, authorization headers or request bodies are requested. Object paths and source excerpts can still be sensitive.
- Select a bar or tree name to open details. Use the parent and child controls to navigate observed nesting. Search with Enter, J and K, or filter by source. File filters keep context ancestors. Self time subtracts direct observed child intervals. Summing inclusive times double counts nested calls. Recursion and repeated calls retain separate occurrences.
- Source is a saved checkout excerpt matched conservatively from native DWARF locations. Highlighting marks the debug line. Ranges and signatures come from source parsing, with ambiguous matches left unresolved. This is function-level tracing. The checkout revision, dirty state and hashes cannot establish the exact inputs used to compile the binary. The viewer warns on changed files or revision. Use Copy file and line for your editor. Dashed annotations are optional source-only evidence.
- Call blocks in Explore use stable path-based file colours. A ↳ marker and extra offset identify file changes. Unknown files use a neutral marker. Only recorded parent relationships determine depth.

## Comparing execution trees

Open **Compare recordings**. Select a recording and a request on each side. The view updates automatically. To open a particular pair directly, append `#compare?A=upload-part-deep&B=get-object-test` to the printed viewer URL.

- Grey indicates the same recorded caller path and relative order. Green marks an identity observed only in that selection. Purple marks a matched occurrence with a changed path or relative order, including descendants of changed ancestors. A different instrumentation profile may explain an apparent difference.
- Dashed, unfilled cards are uncertain. A missing counterpart can reflect unequal repetition counts or insufficient evidence to resolve an overload. Source dots retain the Explore file colours. Click a legend entry to highlight that class. Click again to clear. Search for a name or file and use J and K to move through hits.
- Select a function to highlight its pair. **Go to A** or **Go to B** jumps to the corresponding call. **Follow match** scrolls the opposite pane on selection. **Sync branches** mirrors subsequent toggles where possible. **Details** opens the paired inspector below the trees. **Source** expands code in place.
- Matching uses recorded names, available signatures and locations, caller and child context, then sibling occurrence. Insertions alone do not change relative order. Tree order follows the recording. Multiple requests are paired by observed start position. For concurrent or reordered requests choose one request per side. Indistinguishable overloads can still share a name. Repeated identical occurrences are paired positionally when counts agree.
- The sections under the trees contain summary and export, changed paths, function tables and performance, and relative timelines. Expand a function in the tables for locations and call relations. In the JSON export, path IDs are zero-based indexes within each side. The parent field points to the same side and match points to the opposite side. A null match is explained by kind and reason.
- Wide trees page siblings on demand. Search jumps directly to the relevant page. Dense timeline lanes show a representative interval per pixel and depth. The trees still use all calls. Cached recordings are refreshed with **Refresh catalog**.
- Export JSON saves the complete selected comparison with recording IDs, revisions, observations, counts, timing and paths. Filters change the display only. Deltas are B minus A in microseconds. Highlighting uses 20% and 100 µs as review thresholds. It does not establish significance. Compare several similar runs under the same build and instrumentation before drawing performance conclusions.

## Storage and recovery

The private root is ~/uftrace-rgw-traces. Each run contains immutable native data/ including .sym, .dbg and task files where available, metadata.json, sources.json, analysis.json, reports/ and a launcher log for new runs. Keep the native data, metadata and source snapshot together. Lost HTTP associations or an older dirty checkout cannot be recreated solely from native events. Native file checksums are verified before rebuilding and loading. The catalog checks file sizes and the derived index checksum. The original recordings remain in ~/traces.

reports/ contains native info, graph, report, task and timestamped replay output. self-ns.folded is derived from observed stacks using exclusive nanoseconds. The installed uftrace v0.18 native --flame-graph exporter aborted on these symbols. For custom analysis use the original data directory with uftrace dump --chrome -d DIRECTORY. The viewer reads cached indexes and never runs native report generation on selection.

While recording, .active is private recovery state containing the original daemon environment. Do not share it. It is removed after restoration and is never served. Avoid sharing raw recordings, launcher logs or exported paths without review. This tool is for trusted local traces and users.

After an interruption run status and stop. If the gateway has already been restored and analysis failed, inspect the run and use rebuild --open NAME. An empty capture cannot be repaired by rebuilding. A changed boot, namespace, configuration or unexpected gateway can prevent automatic restoration. Inspect the vstart service before proceeding and never signal a PID from stale metadata. No MON, MGR or OSD restarts are part of this workflow.

## Implementation and tests

~/bin/uftrace-rgw owns CLI and process lifecycle. rgw_store.py owns profiles, storage and access evidence. rgw_analysis.py builds indexes and reports. uftrace_rgw_web.py serves uftrace_rgw_web.html, rgw_explorer.js and rgw_compare.js. Add profiles in PROFILES and command(), and native reports in REPORTS. The application uses no runtime packages beyond the standard library and system tools.

Run `python3 ~/uftrace-rgw/test_workflow.py -v` for isolated cleanup, name, log sanitization, ambiguity and hierarchy tests. Cleanup tests use a disposable HOME.
