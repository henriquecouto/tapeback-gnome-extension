# Tapeback Integration for GNOME Shell

A GNOME Shell extension that controls [tapeback](https://github.com/yastcher/tapeback)
— a local meeting recorder for Obsidian — straight from the top panel.

It adds a panel indicator with a menu to start/stop recordings, follow the
recording and transcription state, show the full `tapeback status` output,
and browse the notes saved in your vault.

## Features

- **Panel indicator** — turns red while a recording is in progress and is
  replaced by a spinner while the transcription pipeline runs.
- **Start / Stop recording** — a single menu item that switches between
  `Start recording` and `Stop recording` according to the real tapeback state
  (disabled while a transcription is running, so a stray click can never fire
  `tapeback start` mid-pipeline).
- **Live status line** — `Recording since 15:32`, `Not recording`,
  `Transcribing…` / `Transcribing for N min`, `Checking…`, `Unknown status`,
  `Tapeback unavailable`.
- **Show status** — a dialog with the full, unmodified `tapeback status`
  output (backend, model, device, audio sources) in a monospace, scrollable
  view.
- **Recent notes** — the 5 most recent notes from your vault's meetings
  folder, newest first. Click one to open it with your default Markdown app;
  `Open notes folder` opens the folder itself in your file manager.
- **Transcription notifications** — when the pipeline finishes, you get a
  _Transcription complete_ notification with an **Open note** action that
  jumps straight to the saved file. Failures surface as error notifications
  with the CLI's own last output line.

## Requirements

- GNOME Shell **50–51**.
- The [`tapeback`](https://github.com/yastcher/tapeback) CLI installed and
  reachable in `PATH` (tested with tapeback **0.11.0**). Everything else —
  PipeWire/PulseAudio capture, Whisper, your vault — is tapeback's own
  dependency chain; see its repository for setup.
- A default application for `text/markdown` (used by _Open note_).

The extension reads **only tapeback's public CLI output** — the
`Recording in progress:` / `Not recording.` and `Vault:` lines of
`tapeback status`, and the `Saved: <path>` line of `tapeback stop` — and
never touches its internal state files, so your `TAPEBACK_*` configuration
(including a custom vault path or meetings directory) keeps working exactly
as you set it up.

## Installation

The extension UUID is `tapeback-gnome-extension@henriquecouto.github.com`.

From a checkout of this repository:

```bash
mkdir -p ~/.local/share/gnome-shell/extensions/tapeback-gnome-extension@henriquecouto.github.com
cp extension.js metadata.json stylesheet.css \
   ~/.local/share/gnome-shell/extensions/tapeback-gnome-extension@henriquecouto.github.com/
```

Or pack and install it with the built-in tooling:

```bash
zip -j tapeback-gnome-extension@henriquecouto.github.com.shell-extension.zip \
    metadata.json extension.js stylesheet.css
gnome-extensions install --force tapeback-gnome-extension@henriquecouto.github.com.shell-extension.zip
```

Then **log out and back in** (GNOME Shell reads extension code at login) and
enable it:

```bash
gnome-extensions enable tapeback-gnome-extension@henriquecouto.github.com
gnome-extensions info tapeback-gnome-extension@henriquecouto.github.com   # State: ACTIVE
```

## Usage

Click the record icon in the top panel:

| Menu                   | Meaning                                                                                         |
| ---------------------- | ----------------------------------------------------------------------------------------------- |
| Recording since HH:MM  | A recording is running (panel icon is red)                                                      |
| Start recording        | Idle — spawns `tapeback start`                                                                  |
| Stop recording         | A recording is running — spawns `tapeback stop`                                                 |
| Transcribing for N min | The pipeline is running (panel shows a spinner, Start is disabled)                              |
| Checking…              | First status read is still in flight                                                            |
| Unknown status         | tapeback's output didn't match the expected contract — actions stay enabled, nothing is guessed |
| Tapeback unavailable   | The `tapeback` binary could not be executed                                                     |

Stopping from the menu runs the full pipeline (transcription, diarization,
summary) as a background child process, which can take several minutes on
CPU. When it finishes, the extension re-reads the state, refreshes the
recent notes list and posts the notification described above.

## How it works

- Every interaction goes through the `tapeback` CLI (`start`, `stop`,
  `status`) via `Gio.Subprocess`, always asynchronously — the Shell never
  blocks.
- State is refreshed when the menu opens, right after each action, and by a
  background poll every 30 seconds; concurrent reads are deduplicated.
- The notes list is built by asynchronously enumerating the meetings folder
  (resolved from the vault reported by `tapeback status`, refined by the
  directory of the last `Saved:` note) and ignoring `*_live.md` live
  transcripts.
- `tapeback stop` is never killed on extension disable or Shell restart —
  aborting it mid-run would ruin the transcription; the extension only
  discards its own callback.

## Limitations

- Only recordings **started and stopped through this extension** are fully
  tracked. Stopping from a terminal or from `tapeback tray` finishes
  normally, but the extension doesn't know about it, so there is no spinner,
  no _Transcription complete_ notification and no automatic note refresh for
  those runs.
- If GNOME Shell restarts while the pipeline runs, the orphaned `tapeback
stop` process keeps working and still saves the note — but the freshly
  loaded extension has no way to know about it.

## Troubleshooting

- Check the extension state:
  `gnome-extensions info tapeback-gnome-extension@henriquecouto.github.com`.
- Extension logs and tapeback output end up in the session journal:
  `journalctl --user -b -o cat | grep -i -e tapeback -e JS`.
- `Tapeback unavailable` usually means the CLI is not in the Shell's `PATH`.
