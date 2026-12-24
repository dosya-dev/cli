# dosya cli

dosya.dev is cloud storage for photographers, video editors and small teams who work with large files, with no download fees.

The official command-line interface for [dosya.dev](https://dosya.dev) - manage your files from the terminal.

## Install

Download the latest binary for your platform from the [releases page](https://github.com/dosya-dev/cli/releases), or build from source:

```bash
bun run build
```

### Platform-specific builds

```bash
bun run build:darwin-arm64   # macOS Apple Silicon
bun run build:darwin-x64     # macOS Intel
bun run build:linux-x64      # Linux x64
bun run build:windows-x64    # Windows x64
```

## Authentication

```bash
# Login interactively - the prompt does not echo (get a key at app.dosya.dev/profile/api)
dosya auth login

# Non-interactive: pipe the key in, or put it in the environment
echo "$MY_KEY" | dosya auth login --key -
export DOSYA_API_KEY=dos_xxxxx

# Verify authentication
dosya whoami

# Log out, and destroy the key server-side while you are at it
dosya auth logout --revoke
```

Passing the key as an argument (`--key dos_xxxxx`) works, and the CLI warns when
you do: the value is written verbatim to your shell history and is visible to
anyone who can list processes on the machine. Prefer `DOSYA_API_KEY` or `--key -`
for anything scripted.

Credentials are stored in `~/.dosya/config.json` (mode `0600`), or under
`$XDG_CONFIG_HOME/dosya/` when that variable is set to an absolute path (a
relative value is ignored, as the XDG spec says). A config directory inside the
folder you run `dosya` from, or anywhere in the project around that folder, is
refused, so a project you cloned cannot ship a config of its own or receive your
key. Running from your own home folder is fine, and so is keeping your own
`~/.dosya` or `~/.config` in git or as a link. Which folder is your home is
checked against the system's account record, because a project's environment file
can change `HOME`. The file holds the key in plain text - the same design `gh`,
`aws` and `npm` use - so the CLI warns if its permissions ever loosen to let
other users on the machine read it.

The API base URL defaults to `https://api.dosya.dev` and can be overridden with
`DOSYA_API_BASE` or `dosya config set api_base <url>`. `dosya auth login` names
any host other than the default before asking for the key and asks you to
confirm it; in a script (no terminal, or `--key`) another host has to be named
with `--api <url>`, and a host set by `DOSYA_API_BASE` alone is refused, since
that variable can come from a `.env` file in a folder you did not write. The key
is saved together with the host it was checked against and is only ever sent
back there.

## Commands

### Addressing files and folders

Most commands accept either an **id** (`file_…`, `fld_…`) or a **path**:

```bash
dosya info reports/q3.pdf                 # path, relative to the default workspace
dosya info ws_abc123:reports/q3.pdf       # explicit workspace prefix
dosya info file_abc123                    # raw id (always works, no lookup)
```

Set a default workspace so you can drop the `ws_…:` prefix:

```bash
dosya workspace use ws_abc123
```

Bulk commands (`rm`, `mv`, `star`/`unstar`, `download --zip`, `share bundle`)
accept `*` / `?` globs in the final path segment:

```bash
dosya rm reports/*.log
dosya download --zip photos/*.jpg -o photos.zip
```

A path that names more than one thing is refused: the command lists the ids and
does nothing, and you use the id instead. A command that only takes files uses
the file when a folder has the same name.

`dosya mv report.pdf archive` moves the file into the folder `archive` when there
is one at the top of the workspace, and renames it to `archive` when there is not.
`mv` and `cp` work inside one workspace: to take a file to another one, download
it and upload it there.

### File Operations

```bash
dosya upload <file|dir>          # Upload files or directories
dosya download <file>            # Download a file (id or path); --zip for many
dosya download -r <folder>       # Download a whole folder tree to disk
dosya ls [workspace_id]          # List files (--query to filter)
dosya search <query>             # Search files, folders and shares
dosya info <file>                # Show metadata without downloading (alias: stat)
dosya tree [path]                # Print the folder tree
dosya usage                      # Storage used / free / quota / plan (alias: df)
dosya rm <target...>             # Delete files or folders (bulk)
dosya mv <target...> <dest>      # Move or rename files or folders (bulk)
dosya cp <file> <folder>         # Copy a file into a folder
dosya mkdir <path>               # Create a folder (nested paths ok)
dosya share <file>               # Create a share link (see Sharing)
```

### Organizing

```bash
dosya star <target...>           # Add files/folders to favourites
dosya unstar <target...>         # Remove from favourites
dosya starred                    # List favourites

dosya trash list                 # List soft-deleted files
dosya trash restore <id|name>    # Restore from the trash
dosya trash empty --force        # Permanently empty the trash

dosya versions <file>            # List a file's versions
dosya versions restore <file> 2  # Restore version 2 as a new version
dosya upload new.pdf --version-of report.pdf   # Upload a new version
```

What somebody restores while `trash empty` runs is left alone, or it is moved to
the trash once more and put back; share links made in the meantime then have to
be made again. This can fail when the trash is emptied twice at the same moment,
by a second run or in the app: a restored item can then still be deleted for
good. When the connection drops just then, a restored item may be left in the
trash. The command then exits with an error and tells you how to restore the
item; do that before you empty the trash again.

`trash empty --json` counts restored items in `kept`, and in `put_back` those of
them that were put back. `remaining` is what is still in the trash, or `null`
when we could not read it once more. `locked_items_hidden: true`, also in
`trash list --json`, says that there is more in the trash: items that were
deleted from a locked folder are neither shown nor deleted until you unlock that
folder in the web app.

### Sharing

```bash
dosya share <file> --expires 7d --password <secret> # Create a link
dosya share list                                    # List the workspace's links
dosya share revoke <link_id>                        # Revoke a link
dosya share email <file> --email a@b.com            # Create a link and email it
dosya share bundle a.pdf b.pdf --expires 14d        # Share several files as one link
dosya download --zip a.pdf b.pdf -o bundle.zip      # Download several files as a zip
```

`--password` (at least 8 characters), `--expires`, `--lock`, `--strip-metadata`
and `--message` work with `share`, `share email` and `share bundle`. A flag that
is empty, or that the command does not use, is refused with exit code `2` before
a link is made. Only `--message` may be empty: the link then has no note.

If the email to one of several addresses cannot be sent, `share email` names that
address and exits with `1`. The link works all the same, so you can send it
yourself. Do not run the command again: that makes a second link and emails
everybody once more.

If no answer comes back, the link may exist all the same, and with `share email`
the emails may be sent. Check `dosya share list` before you run the command again.

If no email can be sent at all, it prints the server's message and exits with
`1`. When that message says that the link was left in place, `--json` has its
`link_id` and `share_url`.

### Download Options

```bash
dosya download <id> -o ./out/               # Output path (file or directory)
dosya download <id> -c 16                   # Parallel connections (default 8, max 16)
dosya download <id> --force                 # Overwrite an existing file
dosya download <id> --no-verify             # Skip the content-integrity check
dosya download <id> -o - | tar xz           # Stream to stdout for pipelines
```

Interrupted downloads resume automatically - re-run the same command.

A download is written to `<file>.dosya-part` and only moved into place once it
is complete and verified, so a failed or corrupt transfer never touches a file
that is already there (even with `--force`). A transfer fails only when no data
arrives for a minute; a slow connection that keeps delivering is never cut off.

With `-o -` the program behind the pipe may take as long as it needs. A file or a
zip that did not arrive whole ends with exit code 1, also when a part of it has
already been written, so check it in a script (`set -o pipefail` in bash).

`dosya download -r` exits 0 only when everything in the folder is here. What it could not bring is
named: a folder that is locked on dosya, a name no disk can store, and a second file whose name is
the same as another one's on this disk (`Report.txt` and `report.txt` on a Mac), which never
replaces the first, `--force` or not.

Downloaded content is verified against the origin's ETag (MD5, or the S3
composite form for multipart objects), so silent corruption is caught rather
than written out as a good file. Formats that can't be checked are skipped
rather than guessed at, so this never produces a false alarm.

### Upload Options

```bash
dosya upload ./photos -r                    # Recursive directory upload
dosya upload ./data --parallel 8            # Parallel uploads (default: 3)
dosya upload ./file.txt -w <workspace_id>   # Target workspace
dosya upload ./file.txt --folder <id>       # Target folder
dosya upload ./archive -r --skip-existing   # Re-run a backup: send only new
                                            # and changed files
```

`--skip-existing` (with `-r`) compares each file with the one at the same path
on dosya by size and SHA-256 and leaves out the ones that are already there.
Changed files upload as a new version. A same-size file dosya has no hash for
is uploaded again; one dosya is still hashing (it landed moments ago, usually
from the previous run) is skipped. It needs a key that can list files; if the
listing cannot be read, nothing is uploaded.

Files over 50 MB use a resumable multipart upload: parts are transferred
concurrently, retried individually, and an interrupted upload picks up where it
stopped when you re-run the same command. Progress is tracked in a
`<file>.dosya-upload` sidecar, which is removed on success and ignored if the
file changes underneath it or the command names a different destination
(workspace, folder or file). A sidecar that cannot be continued (the file
changed, or an older CLI version wrote it) is removed and its server session
is cancelled. A change that touches only file metadata during the upload (a
Finder tag, an indexer) does not stop it: the file is read again and the upload
completes if its bytes are unchanged. Sidecars are never uploaded by `upload -r`.

Smaller files are sent in one piece, and again from the start after an error on
the server. Up to 8 MB that covers a lost connection too, and dosya recognises
the repeat, so the file is not stored twice. `upload -r` sends small files many at
a time; when the answer to such a group is lost, it looks at what dosya already
holds and sends only the rest.

### Sync

Keep a local folder and a workspace folder in sync, in either or both directions.

```bash
dosya sync add ~/Documents ws_abc123:Docs        # Create a two-way sync pair
dosya sync add ./photos ws_abc123:Photos \
  --mode push-safe --exclude '*.tmp'             # Upload-only, ignoring *.tmp
dosya sync list                                  # List configured pairs
dosya sync run --dry-run                         # Show what would change
dosya sync run                                   # Sync once
dosya sync watch                                 # Sync continuously (Ctrl+C to stop)
dosya sync watch --daemon                        # …or run it in the background
dosya sync stop                                  # Stop the background watcher
dosya sync status                                # Tracked files, last sync, daemon state
dosya sync remove <pair-id>                      # Stop syncing (files left in place)
```

**When the background sync ends:** with `dosya sync stop`, `dosya auth logout` and
`dosya uninstall`. One started with a key of its own (`--key` or `DOSYA_API_KEY`) goes on after a
logout, which says so. A pair that is removed, or changed by removing and adding it again, is
picked up by a running watch within about 15 seconds; there is no need to restart it. When the
system cannot say whether the noted process is the sync, `dosya sync stop` names it and leaves it alone.

**Deletion safety:** when a run would delete more than half of the tracked
files, or a folder could not be read, the deletions are held back and reported.
They stay pending (nothing is copied back) until you confirm them with
`dosya sync run <pair-id> --allow-deletes` or restore the files. A watch that runs while files
still change deletes only what the run before it found missing too, so a long deletion is
weighed as a whole.

**A file that is written all the time** does not hold up a watch: it waits for a quiet moment,
but 5 seconds at most, and longer each time (up to a minute) while the folder stays busy.

**Modes:** `two-way` (default, mirror) · `push` (upload + mirror local deletions) ·
`push-safe` (upload only, never delete on the cloud) · `pull` (download + mirror
cloud deletions) · `pull-safe` (download only, never delete locally).

**Conflicts:** `--conflict last-write-wins` (default) keeps the newer side;
`--conflict keep-both` preserves the local version as `<name> (conflicted copy).<ext>`
and pulls the remote to the original name - both sides are kept, nothing is lost.
A `pull` or `pull-safe` pair never uploads: an edit made here stays, every run names it
(`local_changed_not_uploaded` in the JSON output, exit code 0), and when the file changes on
dosya too, that version replaces yours; with `keep-both` yours is kept next to it. A file that was
in the folder before the first pull and differs is always kept as a conflicted copy.
When a file was deleted on dosya and another one uploaded under its name, an edit here
that is not the newer side is kept as such a copy too, whatever the setting. A file that
only got a new time (restored from a backup, copied) does not count as edited.
Protected places (below) are the exception: their server version is not written here.
A safety valve suppresses deletions when the local scan is incomplete or a
suspicious mass-delete is detected.
When somebody saves a newer version on dosya while a `two-way` run is uploading yours,
nothing is replaced: the run says so (exit code 6), and the next one compares the two.

**Protected places:** sync does not write files from the server that can run code or
grant access on this computer (`.ssh/`, `.vscode/`, `.env`, the plugins of a notes
vault): it names them, keeps the file that is here, and uploads your edit only when it
is newer than the server's version. `dosya sync allow-sensitive <pair-id>` lets them
through; with `last-write-wins` the server's newer version then replaces an edit here
that was not uploaded.

**Permission refusals:** an upload or delete the server refuses with a 403 is
reported once. `sync watch` tries it again after 6 hours or when the file changes
locally; `dosya sync run` retries everything. A file whose deletion is refused stays
on dosya and is not downloaded again.

**Locked folders:** a folder that is locked on dosya is left alone on both sides until
the lock is gone, and every run names it (`locked_folders` in the JSON output). Changes
you make in it here wait until then, and the run ends with exit code 6.

**Ignore rules:** pass `--exclude '<glob>'` (repeatable) when adding a pair, or drop
a `.dosyaignore` file at the sync root (one glob per line, `#` comments allowed).
A glob without a slash is a name at any depth (`node_modules`, `*.log`). One with a
slash in front or in the middle is a path from the root (`/build`, `projects/archive`),
and a slash at the end means folders only (`build/`). `**/` stands for any number of folders,
none included (`src/**/test`). `!keep.log` makes an exception from
the patterns above it; as in a `.gitignore`, nothing comes back from inside a folder that
is ignored itself. `--exclude` counts after the file. Everything below a folder that
matches is ignored too, on both sides (the CLI's own settings folder always is: it holds
your API key); what was synced there before stays where it is,
and the run that finds it ignored names it once. A pair whose ignore file can't be read
does not run.

**Block-level delta (opt-in):** by default an edited file re-uploads whole. Enable
`dosya config set sync_delta true` and edits to files ≤ 64 MB upload only the
changed blocks (content-defined chunks), reusing everything already stored. New
files and larger files still upload whole. Trade-off: chunks are kept alongside
the assembled file, so delta-synced files use extra storage for the dedup pool.

Transfers are resumable; state lives in `~/.dosya/sync/`.

**For scripts:** `dosya sync run --json` prints one object per pair with a
`status` (`ok`, `partial`, `failed`), the counts, every failure with the
server's reason, and `files`: each planned action with its own outcome. The
exit code is `0` when everything was done, `6` when some files failed or
deletions are held back, and `1` when nothing could be done.

### Verify

Check that a local folder is safely on dosya. Each local file is compared with
the file at the same path by size and SHA-256; nothing is changed.

```bash
dosya verify ~/Pictures ws_abc123:Backups/Pictures   # Compare a folder
dosya verify --pair <pair-id>                        # Compare a sync pair
dosya verify ./archive ws_abc123:archive --json      # Full lists for scripts
dosya verify ./archive ws_abc123:archive --size-only # Fast, no hashing
dosya verify ./archive ws_abc123:archive --hash-wait 0 # Do not wait for hashes
```

Results: identical, still hashing (dosya computes a file's hash shortly after
it lands), same size only (dosya has no hash for that file), different, missing
on dosya, and only on dosya. When files are still being hashed, verify waits
for them up to `--hash-wait` seconds (default 120) before it reports; `--json`
lists them under `hash_pending`. A folder that is locked on dosya
is listed as not checked; files here that lie in it, or `--strict`, make that a failure.
Exit code `6` when a file is missing,
different, only matched by size, or could not be checked (unreadable, over
100 GB, nested too deep); with `--strict`, also for files that exist only on
dosya and for symlinks and special files, which verify never follows.

What was not checked is listed with the reason (`skipped` in `--json`), and so
are the names an ignore rule left out, such as `.git` (`ignored`). Look at both
before you delete the local folder.

### Workspace Management

```bash
dosya workspace list             # List workspaces
dosya workspace use <id>         # Set the default workspace
dosya workspace create           # Create workspace
```

Deleting a workspace takes a code that we send by email, so it is done in the web
app: switch to the workspace there, then open
<https://app.dosya.dev/settings#section-danger>.

### Team

```bash
dosya member list                # List workspace members
dosya member roles               # List the workspace's roles (custom ones included)
dosya member invite              # Invite a member
```

### Configuration

```bash
dosya config get [key]           # Show config
dosya config set <key> <value>   # Set config value
dosya config path                # Show config file location
```

### Utilities

```bash
dosya completion <shell>         # Generate shell completions (bash, zsh, fish)
dosya upgrade                    # Self-update to latest version
dosya uninstall                  # Remove CLI and config
```

## Recipes

Worked examples that combine several commands.

### First-run setup

```bash
dosya auth login
dosya workspace list                         # copy the workspace id you want
dosya config set default_workspace ws_abc123 # now you can drop -w / ws_…: everywhere
dosya whoami
```

### Upload a project, then share it

```bash
dosya mkdir releases/2026
dosya upload ./dist --recursive --folder <folder_id>
dosya share dist/app.zip --expires 7d --password "correct-horse"
# or bundle several files into one link:
dosya share bundle dist/app.zip dist/notes.md --expires 14d
```

### Find something and download it

```bash
dosya search "invoice"                        # locate it
dosya info reports/2026/invoice.pdf           # inspect before pulling
dosya download reports/2026/invoice.pdf -o ~/Downloads/
# grab several at once as a zip:
dosya download --zip reports/a.pdf reports/b.pdf -o bundle.zip
```

### Keep a folder in sync

```bash
# Two-way mirror of a local folder and a workspace folder:
dosya sync add ~/Documents ws_abc123:Docs
dosya sync run --dry-run                       # preview the plan first
dosya sync run                                 # do it once
dosya sync watch                               # …or keep it live

# Back up a folder without ever letting the cloud delete your local files:
dosya sync add ~/Pictures ws_abc123:Photos --mode push-safe --exclude '*.tmp'
```

### Back up a folder every night

```bash
# One-time: an upload-only sync pair. push-safe never deletes on dosya.
dosya sync add ~/Archive ws_abc123:Backups/Archive --mode push-safe

# Nightly (cron, launchd, Task Scheduler):
dosya sync run --json > /var/log/dosya-backup.json
case $? in
  0) ;;                                        # everything uploaded
  6) echo "backup incomplete, see the log" ;;  # some files failed: run again
  *) echo "backup failed" ;;
esac

# Weekly: prove it. Exit 6 lists what is missing, different or could not be checked.
dosya verify --pair <pair-id>
```

Deleted and overwritten files stay recoverable: deletions go to the trash
(`dosya trash list`), and every upload over an existing file keeps the old one
as a version (`dosya versions <file>`).

### Clean up and recover

```bash
dosya rm old/*.log draft.txt                   # bulk delete (goes to trash)
dosya rm ws_abc123:scratch --force             # delete a whole folder
dosya trash list                               # changed your mind?
dosya trash restore draft.txt                  # bring it back
dosya trash empty --force                      # or purge everything permanently
```

### Versioning

```bash
dosya upload report-final.pdf --version-of report.pdf   # push a new version
dosya versions report.pdf                               # see the history
dosya versions restore report.pdf 2                     # roll back to v2
```

### Scripting with JSON

```bash
# Every command supports --json; combine with jq and meaningful exit codes.
ID=$(dosya upload build.tar.gz --json | jq -r '.file.id')
dosya share "$ID" --json | jq -r '.link.url'
dosya usage --json | jq '.stats | {used: .total_bytes, cap: .storage_cap_bytes, free: .storage_free_bytes}'
```

An argument a command does not take, or an empty one where it changes something
(`dosya rm "$OLD"` with `OLD` not set), stops it with exit code `2` before
anything is done.

## Global Flags

| Flag | Short | Description |
|------|-------|-------------|
| `--json` | `-j` | Machine-readable JSON output |
| `--quiet` | `-q` | Suppress non-essential output |
| `--key <key>` | `-k` | API key override |
| `--workspace <id>` | `-w` | Workspace ID override |
| `--debug` | | Verbose output |
| `--no-color` | | Disable colors |
| `--timeout <sec>` | | Request timeout in seconds |

`NO_COLOR` is honoured as an alias for `--no-color`.

## Exit Codes

| Code | Meaning |
|------|---------|
| `0` | Success |
| `1` | Runtime error (request failed, partial upload, incomplete download) |
| `2` | Usage error (bad flag, missing, empty or extra argument) |
| `3` | Authentication failure (the key is invalid or expired) |
| `4` | Network failure |
| `5` | Forbidden (the key is valid, but your role may not do this) |
| `6` | Partial: `sync run` left work undone (some files failed, deletions held back), or `verify` found files missing, different or impossible to check |
| `75` | Paused for maintenance; nothing was changed, run it again later |

A recursive upload exits non-zero if any file failed, was refused by the
workspace's upload rules, or sits in a folder that could not be read, so scripts
can detect partial success. What was left out is reported on stderr.

Commands that work target by target (`rm`, `mv`, `star`/`unstar`,
`trash restore`, `trash empty`, `download -r`, `upload -r`) exit `75` when any
target was refused because dosya is paused for maintenance, even if others went
through; run them again later. With `--json` their output carries the standard
`ok`, `error`, `exit_code` and `code` fields next to the per-target `failures`.

An upload whose local file changes while it is being sent fails instead of
reporting success: every file carries the SHA-256 of the bytes sent, and the
file is checked again once the server has answered.

## Features

- **Resumable uploads and downloads** - Both survive Ctrl+C and network loss;
  re-running the same command continues from where it stopped
- **Verified downloads** - Content checked against the origin ETag, not just size
- **Parallel operations** - Configurable concurrency for uploads and downloads
- **Retry logic** - Exponential backoff, `Retry-After` aware, and applied only
  to requests that are safe to replay
- **Verified self-update** - `dosya upgrade` checks a published SHA-256 before
  replacing the binary
- **Cross-platform** - macOS, Linux, Windows binaries
- **Scripting-friendly** - `--json` output mode and meaningful exit codes

## Development

```bash
bun install
bun run dev -- whoami   # run from source
bun run typecheck
bun test                # integration tests skip unless an API is reachable
```

Integration tests need `DOSYA_TEST_API_KEY` and (optionally)
`DOSYA_TEST_API_BASE`; without a reachable API they are skipped, not failed.

## Transparency

Every dosya.dev client is source-available. Your files are yours - this repository lets
you verify exactly what the app sends to and receives from our servers: what gets
uploaded, what metadata travels with it, and what comes back. If a claim we make about
privacy or sync behavior can't be verified in this code, open an issue and call it out.

## License

Source-available under the [Dosya Source Available License 1.0](LICENSE):

- **You can** read and audit the code, build and run it with the official
  [dosya.dev](https://dosya.dev) service, and contribute improvements.
- **You can't** redistribute it, use it with any backend other than dosya.dev, or offer
  it as a service.

See [LICENSE](LICENSE) for the exact terms. Versions of this code previously published
under the MIT license remain MIT for those who obtained them then.

## Contributing

Issues and pull requests are welcome. By submitting a contribution you license it to
dosya.dev under the contribution terms in [LICENSE](LICENSE).

## Security

Found a vulnerability? Please report it privately via
[GitHub private vulnerability reporting](../../security/advisories/new) rather than a
public issue.

## The dosya.dev client family

| Repository | What it is | License |
|---|---|---|
| [desktop](https://github.com/dosya-dev/desktop) | Desktop client - sync, upload, manage | Source-available |
| [cli](https://github.com/dosya-dev/cli) | Command-line interface | Source-available |
| [app.dosya.dev](https://github.com/dosya-dev/app.dosya.dev) | Web application | Source-available |
| [shared](https://github.com/dosya-dev/shared) | Shared TypeScript types & utilities | Source-available |
| [wordpress](https://github.com/dosya-dev/wordpress) | WordPress plugin - backup, restore, migrate | GPL-2.0-or-later |
| [help.dosya.dev](https://github.com/dosya-dev/help.dosya.dev) | Help center - guides and site | Source-available |
| [browser-extensions](https://github.com/dosya-dev/browser-extensions) | Browser extension - Save to dosya for Chrome, Edge, Firefox | Source-available |
| [dosya-js](https://github.com/dosya-dev/dosya-js) | Official JavaScript SDK | MIT |
| [dosya-java](https://github.com/dosya-dev/dosya-java) | Official Java SDK | MIT |

