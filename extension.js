'use strict';

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import {Spinner} from 'resource:///org/gnome/shell/ui/animation.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';
import * as ModalDialog from 'resource:///org/gnome/shell/ui/modalDialog.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

const TAPEBACK = 'tapeback';
// How often to ask tapeback for its state in the background.
const POLL_SECONDS = 30;
// How long the status text may be reused instead of running tapeback again.
const STATUS_CACHE_MS = 10 * 1000;
// How long to wait before re-reading the state after start/stop.
const ACTION_COOLDOWN_MS = 3000;
// How many recent notes to list in the menu.
const NOTES_LIMIT = 5;
// tapeback's default meetings directory (settings.meetings_dir).
const DEFAULT_MEETINGS_DIR = 'meetings';
// Live transcripts are <session>_live.md and get removed when the real
// note is saved; they should never show up in the recent list.
const LIVE_SUFFIX = '_live';

/**
 * Runs a tapeback command as a child of the shell, without blocking it.
 * The process inherits the shell's stdout/stderr, so its output shows up in
 * the journal (journalctl --user -f).
 *
 * @param {string[]} args arguments passed to tapeback, e.g. ['start']
 * @param {Gio.SubprocessFlags} flags how to connect stdout/stderr
 * @returns {Gio.Subprocess} the spawned process
 */
function spawnTapeback(args, flags = Gio.SubprocessFlags.NONE) {
    const launcher = new Gio.SubprocessLauncher({flags});
    // Run from $HOME so tapeback picks up ~/.config/tapeback/.env and not some
    // stray .env next to whatever the shell's working directory happens to be.
    launcher.set_cwd(GLib.get_home_dir());
    return launcher.spawnv([TAPEBACK, ...args]);
}

/**
 * Reads the recording state out of the human-readable `tapeback status` output:
 *
 *   Recording in progress: 2026-12-03_16-05-00
 *   Started at: 2026-12-03T16:05:00-03:00
 *   ...
 *
 * or "Not recording.". Anything else is reported as unknown so the UI never
 * claims a state it cannot confirm.
 *
 * @param {string} output stdout of `tapeback status`
 * @returns {{recording: boolean|null, startedAt: string|null}}
 */
function parseStatus(output) {
    const lines = output.trim().split('\n').map(line => line.trim());
    const [first = ''] = lines;

    if (first.startsWith('Recording in progress')) {
        const match = lines.find(line => line.startsWith('Started at:'));
        const startedAt = match ? match.slice('Started at:'.length).trim() : null;
        return {recording: true, startedAt};
    }

    if (first === 'Not recording.')
        return {recording: false, startedAt: null};

    return {recording: null, startedAt: null};
}

/**
 * Extracts the note path from the last `Saved: <path>` line that
 * `tapeback stop` prints when the pipeline finishes. Using the CLI's own
 * output keeps the extension independent of the vault layout.
 *
 * @param {string} output stdout/stderr of `tapeback stop`
 * @returns {string|null} absolute path of the saved markdown note
 */
function parseSavedPath(output) {
    let saved = null;

    for (const line of output.split('\n')) {
        const match = line.trim().match(/^Saved:\s*(.+)$/);
        if (match)
            saved = match[1].trim();
    }

    return saved || null;
}

/**
 * Extracts the vault path from the `Vault: <path>` line of `tapeback status`.
 *
 * @param {string} output stdout of `tapeback status`
 * @returns {string|null}
 */
function parseVaultPath(output) {
    for (const line of output.split('\n')) {
        const match = line.trim().match(/^Vault:\s*(.+)$/);
        if (match)
            return match[1].trim();
    }

    return null;
}

const StatusDialog = GObject.registerClass(
class StatusDialog extends ModalDialog.ModalDialog {
    _init() {
        super._init({
            styleClass: 'tapeback-status-dialog',
            destroyOnClose: true,
        });

        this._label = new St.Label({
            text: 'Loading status…',
            style_class: 'tapeback-status-label',
            x_expand: true,
        });
        this._label.clutter_text.line_wrap = true;

        const box = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        box.add_child(this._label);

        const scroll = new St.ScrollView({
            style_class: 'tapeback-status-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            x_expand: true,
            child: box,
        });
        this.contentLayout.add_child(scroll);

        this.setButtons([{
            label: 'Close',
            action: () => this.close(),
            key: Clutter.KEY_Escape,
        }]);
    }

    setStatus(text) {
        this._label.text = text;
    }
});

const TapebackIndicator = GObject.registerClass(
class TapebackIndicator extends PanelMenu.Button {
    _init() {
        super._init(0.0, 'Tapeback');

        this._alive = true;
        this._statusDialog = null;
        this._notificationSource = null;
        // true/false when known, null while unknown.
        this._recording = null;
        this._recordingSince = null;
        this._unavailable = false;
        this._lastOutput = '';
        this._lastFetchTime = 0;
        this._fetchInFlight = false;
        this._busy = false;
        this._processing = false;
        this._processingSince = 0;
        this._stopProcess = null;
        this._vaultPath = null;
        this._savedNoteDir = null;
        this._notesInFlight = false;
        this._timeouts = new Set();

        this._icon = new St.Icon({
            icon_name: 'media-record-symbolic',
            style_class: 'system-status-icon',
        });
        // PanelMenu.Button lays out a single child, so the spinner replaces
        // the icon (and vice versa) instead of living beside it.
        this._spinner = new Spinner(16, {hideOnStop: true});
        this.add_child(this._icon);

        this._statusItem = new PopupMenu.PopupMenuItem('Checking…', {reactive: false});
        this.menu.addMenuItem(this._statusItem);
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        this._toggleItem = new PopupMenu.PopupMenuItem('Start recording');
        this._toggleItem.connect('activate', () => this._toggleRecording());
        this.menu.addMenuItem(this._toggleItem);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        this._addItem('Show status', () => this._showStatus());

        this._notesItem = new PopupMenu.PopupSubMenuMenuItem('Recent notes');
        this._notesItem.visible = false;
        this.menu.addMenuItem(this._notesItem);

        this.menu.connect('open-state-changed', (menu, open) => {
            if (open) {
                this._fetchStatus();
                this._refreshNotes();
            }
        });

        this._pollId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, POLL_SECONDS, () => {
            this._fetchStatus();
            return GLib.SOURCE_CONTINUE;
        });

        this._applyState();
        this._fetchStatus();
    }

    _addItem(label, callback) {
        const item = new PopupMenu.PopupMenuItem(label);
        item.connect('activate', () => callback());
        this.menu.addMenuItem(item);
        return item;
    }

    _addTimeout(ms, callback) {
        let id = 0;
        id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            this._timeouts.delete(id);
            if (this._alive)
                callback();
            return GLib.SOURCE_REMOVE;
        });
        this._timeouts.add(id);
        return id;
    }

    _fetchStatus() {
        if (!this._alive || this._fetchInFlight)
            return;

        let process;
        try {
            process = spawnTapeback(['status'],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_MERGE);
        } catch (e) {
            this._unavailable = true;
            this._recording = null;
            this._recordingSince = null;
            this._applyState();
            return;
        }

        this._fetchInFlight = true;
        process.communicate_utf8_async(null, null, (proc, res) => {
            this._fetchInFlight = false;
            if (!this._alive)
                return;

            let output = '';
            try {
                const [, stdout] = proc.communicate_utf8_finish(res);
                output = (stdout ?? '').trim();
            } catch (e) {
                logError(e, 'Tapeback: failed to read status');
            }

            const state = parseStatus(output);
            this._lastOutput = output;
            this._lastFetchTime = GLib.get_monotonic_time() / 1000;
            this._unavailable = false;
            this._recording = state.recording;
            this._recordingSince = state.startedAt;
            this._vaultPath = parseVaultPath(output) ?? this._vaultPath;
            this._applyState();
            this._refreshNotes();
        });
    }

    _applyState() {
        if (!this._alive)
            return;

        if (this._recording === true)
            this._icon.add_style_class_name('tapeback-recording');
        else
            this._icon.remove_style_class_name('tapeback-recording');

        if (this._processing) {
            if (this._icon.get_parent() === this)
                this.remove_child(this._icon);
            if (this._spinner.get_parent() !== this)
                this.add_child(this._spinner);
            this._spinner.play();
        } else {
            this._spinner.stop();
            if (this._icon.get_parent() !== this)
                this.add_child(this._icon);
            if (this._spinner.get_parent() === this)
                this.remove_child(this._spinner);
        }

        this._statusItem.label.text = this._statusText();

        this._toggleItem.label.text = this._recording === true
            ? 'Stop recording'
            : 'Start recording';
        this._toggleItem.setSensitive(!this._busy && !this._processing);
    }

    _statusText() {
        if (this._processing) {
            const elapsed = this._processingSince
                ? (GLib.get_monotonic_time() / 1000 - this._processingSince) / 1000
                : 0;
            const minutes = Math.floor(elapsed / 60);
            return minutes > 0 ? `Transcribing for ${minutes} min` : 'Transcribing…';
        }

        if (this._recording === true) {
            const since = this._formatTime(this._recordingSince);
            return since ? `Recording since ${since}` : 'Recording';
        }

        if (this._recording === false)
            return 'Not recording';

        if (this._unavailable)
            return 'Tapeback unavailable';
        if (this._lastOutput)
            return 'Unknown status';
        return 'Checking…';
    }

    _formatTime(iso) {
        if (!iso)
            return null;

        const date = GLib.DateTime.new_from_iso8601(iso, null);
        return date ? date.format('%H:%M') : null;
    }

    _toggleRecording() {
        if (!this._alive || this._busy || this._processing)
            return;

        if (this._recording === true)
            this._stopRecording();
        else
            this._startRecording();
    }

    _startRecording() {
        try {
            spawnTapeback(['start']);
        } catch (e) {
            Main.notifyError('Tapeback',
                `Could not start recording: ${e.message}`);
            return;
        }

        Main.notify('Tapeback', 'Recording started.');

        this._busy = true;
        this._applyState();
        this._addTimeout(ACTION_COOLDOWN_MS, () => {
            this._busy = false;
            this._applyState();
            this._fetchStatus();
        });
    }

    _stopRecording() {
        if (this._stopProcess)
            return;

        let process;
        try {
            process = spawnTapeback(['stop'],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_MERGE);
        } catch (e) {
            Main.notifyError('Tapeback',
                `Could not stop recording: ${e.message}`);
            return;
        }

        this._stopProcess = process;
        this._processing = true;
        this._processingSince = GLib.get_monotonic_time() / 1000;
        this._applyState();

        Main.notify('Tapeback',
            'Recording stopped. Transcribing, this may take several minutes…');

        process.communicate_utf8_async(null, null, (proc, res) => {
            let status = -1;
            let output = '';

            try {
                const [, stdout] = proc.communicate_utf8_finish(res);
                output = (stdout ?? '').trim();
                status = proc.get_exit_status();
            } catch (e) {
                logError(e, 'Tapeback: failed to track transcription');
            }

            if (!this._alive)
                return;

            if (this._stopProcess === process)
                this._stopProcess = null;
            this._processing = false;
            this._processingSince = 0;
            this._applyState();
            this._fetchStatus();

            if (status !== 0) {
                const lastLine = output.split('\n')
                    .map(line => line.trim())
                    .filter(line => line)
                    .pop();
                Main.notifyError('Tapeback', lastLine || 'Transcription failed.');
                return;
            }

            const notePath = parseSavedPath(output);
            if (notePath) {
                this._savedNoteDir = GLib.path_get_dirname(notePath);
                this._notifyDone(notePath);
            } else {
                Main.notify('Tapeback', 'Transcription complete.');
            }
        });
    }

    _getNotificationSource() {
        if (!this._notificationSource) {
            this._notificationSource = new MessageTray.Source({
                title: 'Tapeback',
                iconName: 'media-record-symbolic',
            });
            this._notificationSource.connect('destroy', () => {
                this._notificationSource = null;
            });
            Main.messageTray.add(this._notificationSource);
        }

        return this._notificationSource;
    }

    _notifyDone(notePath) {
        const notification = new MessageTray.Notification({
            source: this._getNotificationSource(),
            title: 'Transcription complete',
            body: GLib.path_get_basename(notePath),
            isTransient: false,
        });

        notification.addAction('Open note', () => this._openNote(notePath));
        notification.connect('activated', () => this._openNote(notePath));

        this._getNotificationSource().addNotification(notification);
    }

    _openNote(notePath) {
        try {
            const uri = GLib.filename_to_uri(notePath, null);
            Gio.AppInfo.launch_default_for_uri(uri,
                global.create_app_launch_context(0, -1));
        } catch (e) {
            Main.notifyError('Tapeback',
                `Could not open the note: ${e.message}`);
        }
    }

    /**
     * Where the notes live. Prefers the directory of the last note saved
     * (from the CLI's own `Saved:` line, so custom meetings_dir setups work),
     * falling back to the vault's default meetings folder.
     *
     * @returns {string|null} null while the vault is unknown.
     */
    _notesDir() {
        if (this._savedNoteDir)
            return this._savedNoteDir;

        return this._vaultPath
            ? GLib.build_filenamev([this._vaultPath, DEFAULT_MEETINGS_DIR])
            : null;
    }

    _refreshNotes() {
        if (!this._alive)
            return;

        const dirPath = this._notesDir();
        this._notesItem.visible = dirPath !== null;

        if (!dirPath || this._notesInFlight)
            return;

        const dir = Gio.File.new_for_path(dirPath);
        const attributes = [
            Gio.FILE_ATTRIBUTE_STANDARD_NAME,
            Gio.FILE_ATTRIBUTE_STANDARD_TYPE,
            Gio.FILE_ATTRIBUTE_TIME_MODIFIED,
        ].join(',');

        this._notesInFlight = true;
        dir.enumerate_children_async(attributes, Gio.FileQueryInfoFlags.NONE,
            GLib.PRIORITY_DEFAULT, null, (obj, res) => {
                let enumerator = null;
                try {
                    enumerator = dir.enumerate_children_finish(res);
                } catch (e) {
                    // no meetings directory yet: empty list
                }

                if (!enumerator) {
                    this._notesInFlight = false;
                    this._fillNotes([]);
                    return;
                }

                const notes = [];
                const readBatch = () => {
                    enumerator.next_files_async(50, GLib.PRIORITY_DEFAULT, null,
                        (enumObj, batch) => {
                            let done = false;
                            try {
                                const infos = enumerator.next_files_finish(batch);
                                done = infos.length === 0;

                                if (!done) {
                                    for (const info of infos) {
                                        if (info.get_file_type() !== Gio.FileType.REGULAR)
                                            continue;

                                        const name = info.get_name();
                                        if (!name.endsWith('.md') ||
                                            name.endsWith(`${LIVE_SUFFIX}.md`))
                                            continue;

                                        const date = info.get_modification_date_time();
                                        notes.push({
                                            path: GLib.build_filenamev([dirPath, name]),
                                            label: name.replace(/\.md$/, ''),
                                            mtime: date ? date.to_unix() : 0,
                                        });
                                    }
                                }
                            } catch (e) {
                                logError(e, 'Tapeback: failed to list notes');
                                done = true;
                            }

                            if (done) {
                                try {
                                    enumerator.close(GLib.PRIORITY_DEFAULT, null);
                                } catch (e) {
                                    // already closed
                                }
                                this._notesInFlight = false;
                                this._fillNotes(notes);
                                return;
                            }

                            readBatch();
                        });
                };
                readBatch();
            });
    }

    _fillNotes(notes) {
        if (!this._alive)
            return;

        notes.sort((a, b) => b.mtime - a.mtime);

        const menu = this._notesItem.menu;
        menu.removeAll();

        if (notes.length === 0) {
            menu.addMenuItem(new PopupMenu.PopupMenuItem('No notes yet', {reactive: false}));
        } else {
            for (const note of notes.slice(0, NOTES_LIMIT)) {
                const item = new PopupMenu.PopupMenuItem(note.label);
                item.connect('activate', () => this._openNote(note.path));
                menu.addMenuItem(item);
            }
        }

        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        const openDir = new PopupMenu.PopupMenuItem('Open notes folder');
        openDir.connect('activate', () => this._openNotesDir());
        menu.addMenuItem(openDir);
    }

    _openNotesDir() {
        const notesDir = this._notesDir();
        if (!notesDir) {
            Main.notifyError('Tapeback', 'Notes folder not configured.');
            return;
        }

        // The meetings folder may not exist yet on a fresh vault.
        const target = GLib.file_test(notesDir, GLib.FileTest.EXISTS)
            ? notesDir
            : this._vaultPath;

        try {
            Gio.AppInfo.launch_default_for_uri(GLib.filename_to_uri(target, null),
                global.create_app_launch_context(0, -1));
        } catch (e) {
            Main.notifyError('Tapeback',
                `Could not open the folder: ${e.message}`);
        }
    }

    _isCacheFresh() {
        if (!this._lastFetchTime)
            return false;

        const now = GLib.get_monotonic_time() / 1000;
        return now - this._lastFetchTime < STATUS_CACHE_MS;
    }

    _showStatus() {
        const dialog = new StatusDialog();
        let alive = true;

        dialog.connect('closed', () => {
            alive = false;
            if (this._statusDialog === dialog)
                this._statusDialog = null;
        });
        this._statusDialog = dialog;
        dialog.open();

        if (this._lastOutput && this._isCacheFresh()) {
            dialog.setStatus(this._lastOutput);
            return;
        }

        let process;
        try {
            process = spawnTapeback(['status'],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_MERGE);
        } catch (e) {
            dialog.setStatus(`Could not run tapeback:\n${e.message}`);
            return;
        }

        process.communicate_utf8_async(null, null, (proc, res) => {
            let text;
            try {
                const [, output] = proc.communicate_utf8_finish(res);
                text = (output ?? '').trim();
            } catch (e) {
                text = `Error reading status: ${e.message}`;
            }

            if (!alive)
                return;
            dialog.setStatus(text || 'tapeback returned no output.');
        });
    }

    destroy() {
        this._alive = false;

        if (this._pollId) {
            GLib.source_remove(this._pollId);
            this._pollId = 0;
        }

        for (const id of this._timeouts)
            GLib.source_remove(id);
        this._timeouts.clear();

        // A running `tapeback stop` is intentionally left alone: killing it
        // would abort the transcription. Its callback is discarded by _alive.
        this._stopProcess = null;
        this._processing = false;
        this._processingSince = 0;
        this._spinner.stop();

        this._notificationSource?.destroy();
        this._notificationSource = null;

        this._statusDialog?.close();
        this._statusDialog = null;

        super.destroy();
    }
});

export default class TapebackExtension extends Extension {
    enable() {
        this._indicator = new TapebackIndicator();
        Main.panel.addToStatusArea(this.uuid, this._indicator, 1, 'right');
    }

    disable() {
        this._indicator?.destroy();
        this._indicator = null;
    }
}
