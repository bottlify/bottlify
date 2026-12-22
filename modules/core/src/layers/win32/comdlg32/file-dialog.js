/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The file dialog a person answers: one window over the bottle's volume, for whichever call
 * asks. It is a dialog like a program's own - a template, the system's and the common controls,
 * a procedure of this side - reached through user32's calls. What a name typed means is in
 * file-choice.js; this file shows a folder and hears the person.
 */

import { LVCOLUMN, LVITEM, NMLISTVIEW, NMLVDISPINFO, NMLVKEYDOWN, fieldsIn }
    from '../comctl32/structs.js';
import { NMHDR } from '../comctl32/notify.js';
import { TEMPLATE_CLASS, dialogTemplate } from '../common/dialog-template.js';
import { wholeAddress } from '../common/pointers.js';
import { utf16z } from '../common/utf16.js';
import { matching, splitPath, understood } from './file-choice.js';

const WM_GETTEXT = 0x000d;
const WM_GETTEXTLENGTH = 0x000e;
const WM_NOTIFY = 0x004e;
const WM_NCDESTROY = 0x0082;
const WM_INITDIALOG = 0x0110;
const WM_COMMAND = 0x0111;
const EM_SETSEL = 0x00b1;
const EN_CHANGE = 0x0300;
const CB_ADDSTRING = 0x0143;
const CB_GETCURSEL = 0x0147;
const CB_RESETCONTENT = 0x014b;
const CB_SETCURSEL = 0x014e;
const CBN_SELCHANGE = 1;
const BM_GETCHECK = 0x00f0;
const BM_SETCHECK = 0x00f1;
const LVM_GETNEXTITEM = 0x100c;
const LVM_SETITEMSTATE = 0x102b;
const LVM_SETITEMCOUNT = 0x102f;
const LVM_ENSUREVISIBLE = 0x1013;
const LVM_REDRAWITEMS = 0x1015;
const LVM_INSERTCOLUMNW = 0x1061;
const LVN_ITEMCHANGED = -101;
const LVN_COLUMNCLICK = -108;
const LVN_ITEMACTIVATE = -114;
const LVN_ODSTATECHANGED = -115;
const LVN_GETDISPINFOA = -150;
const LVN_KEYDOWN = -155;
const LVN_GETDISPINFOW = -177;
const LVNI_SELECTED = 0x0002;
const LVIF_TEXT = 0x0001;
const LVIS_FOCUSED = 0x0001;
const LVIS_SELECTED = 0x0002;
const VK_BACK = 0x08;
const VK_F5 = 0x74;

const WS_POPUP = 0x80000000;
const WS_VISIBLE = 0x10000000;
const WS_CAPTION = 0x00c00000;
const WS_BORDER = 0x00800000;
const WS_VSCROLL = 0x00200000;
const WS_SYSMENU = 0x00080000;
const WS_TABSTOP = 0x00010000;
const DS_MODALFRAME = 0x0080;
const DS_CENTER = 0x0800;
const ES_AUTOHSCROLL = 0x0080;
const CBS_DROPDOWNLIST = 0x0003;
const BS_DEFPUSHBUTTON = 0x0001;
const BS_AUTOCHECKBOX = 0x0003;
const LVS_REPORT = 0x0001;
const LVS_SINGLESEL = 0x0004;
const LVS_SHOWSELALWAYS = 0x0008;
const LVS_OWNERDATA = 0x1000;
const LVCF_FMT = 0x0001;
const LVCF_WIDTH = 0x0002;
const LVCF_TEXT = 0x0004;
const LVCFMT_RIGHT = 0x0001;

const MB_YESNO = 0x0004;
const MB_ICONWARNING = 0x0030;
const IDYES = 6;

/** The controls, by the ids dlgs.h gives them: a program's hook looks them up by these. */
const ID = Object.freeze({ ok: 1, cancel: 2, readOnly: 0x0410, up: 0x0420, create: 0x0421,
    folderLabel: 0x0443, nameLabel: 0x0442, typeLabel: 0x0441, files: 0x0460, types: 0x0470,
    folder: 0x0471, name: 0x0480 });

const FONT = Object.freeze({ points: 8, face: 'MS Shell Dlg' });

/** The columns: title, width in pixels, and whether they stand to the right. */
const COLUMNS = Object.freeze([['Name', 200, false], ['Size', 70, true], ['Type', 90, false],
    ['Modified', 110, false]]);

const REFUSALS = Object.freeze({
    'bad-name': 'The file name is not valid.',
    'missing-file': 'File not found.\nPlease check the file name and try again.',
    'missing-path': 'Path does not exist.\nPlease check the path and try again.',
    'read-only': 'This file is read-only.\nPlease use a different file name.',
    'write-protected': 'The disc is write-protected.\nPlease choose another place.',
});
const QUESTIONS = Object.freeze({
    create: 'This file does not exist.\nCreate the file?',
    overwrite: 'This file already exists.\nDo you want to replace it?',
});

/** @typedef {import('./file-choice.js').FileRequest} FileRequest */
/** @typedef {import('../kernel32/files.js').DirectoryEntry} DirectoryEntry */

/**
 * How the dialog looks: the read-only box, null for none; a title and words of the program's
 * own, or the dialog's.
 *
 * @typedef {{ title: string, okLabel?: string, nameLabel?: string, showHidden?: boolean,
 *     readOnly?: boolean | null }} Look
 */
/**
 * What it shows first: its owner, or 0; the folder and the name; the filters and which stands,
 * or `patterns` instead; what extension a name without one is given. `thread`: whose call it
 * answers, where something was waited for since.
 *
 * @typedef {Look & { owner: number, folder: string, name: string, filter: number,
 *     filters: { name: string, patterns: string[] }[], patterns?: string[] | null,
 *     extensionOf: (patterns: string[]) => string, told?: Told, thread?: unknown }} Asked
 */

/**
 * What the program hears while the dialog stands, each waited for: `opened`, with the dialog to
 * ask and move; `accept`, whether the files chosen are the answer; the rest, what has moved.
 *
 * @typedef {{ opened?: (dialog: OpenDialog) => void, moved?: () => Promise<unknown>,
 *     picked?: () => Promise<unknown>, typed?: () => Promise<unknown>,
 *     accept?: (chosen: Chosen) => Promise<boolean> }} Told
 */

/**
 * A dialog as it stands. `picked`: the paths chosen in the list.
 *
 * @typedef {{ hwnd: () => number, folder: () => string, filter: () => number,
 *     picked: () => string[], name: () => Promise<string>,
 *     setName: (text: string) => Promise<unknown>, show: (folder: string) => Promise<unknown>,
 *     close: () => Promise<unknown> }} OpenDialog
 */

/**
 * @typedef {{ paths: string[], filter: number | null, patterns: string[],
 *     readOnly: boolean }} Chosen
 *     `filter`: null where the person listed by a pattern of their own, in `patterns`.
 */

/** @typedef {(name: string, handler: (args: number[]) => number | Promise<number>) => number} Made */

/**
 * `drives`: their letters. `user32`: an export called for a thread, which a call made once
 * something was waited for has to name. `procedure`: an address for one of this side.
 *
 * @typedef {{ guest: import('../common/guest.js').Guest,
 *     files: import('../kernel32/files.js').FileSystem, drives: () => string[],
 *     user32: (name: string, args: number[], thread: unknown) => any,
 *     callerThread: () => unknown, allocate: (bytes: number) => number,
 *     release: (address: number) => void, procedure: Made }} FileDialogHost
 */

/** @param {DirectoryEntry} entry @param {number} column  What a column says of it. */
const cellOf = (entry, column)=>{
    const dot = entry.name.lastIndexOf('.');
    switch (column)
    {
        case 0: return entry.name;
        case 1: return entry.isDirectory ? '' : `${Math.ceil(entry.size / 1024)} KB`;
        case 2: return entry.isDirectory ? 'File folder'
            : dot > 0 ? `${entry.name.slice(dot + 1).toUpperCase()} file` : 'File';
        default: return entry.modified === undefined ? ''
            : new Date(entry.modified).toISOString().slice(0, 16).replace('T', ' ');
    }
};

/**
 * What the folder box lists: the drives, and under the folder's own each folder on the way to it.
 *
 * @param {string[]} drives  Their letters. @param {string} folder
 * @returns {{ label: string, path: string }[]}
 */
const placesTo = (drives, folder)=>drives.flatMap(drive=>{
    const root = `${drive.slice(0, 1)}:\\`;
    const under = [{ label: root, path: root }];
    if (folder.toLowerCase().startsWith(root.toLowerCase()))
    {
        for (const part of folder.slice(3).split('\\').filter(name=>name !== ''))
        {
            under.push({ label: `${'   '.repeat(under.length)}${part}`,
                path: joined(under[under.length - 1].path, part) });
        }
    }
    return under;
});

/** @param {string} folder @param {string} name */
const joined = (folder, name)=>(folder.endsWith('\\') ? `${folder}${name}`
    : `${folder}\\${name}`);

/** What a column sorts by. @param {DirectoryEntry} entry @param {number} column */
const orderOf = (entry, column)=>(column === 1 ? entry.size : column === 3 ? entry.modified ?? 0
    : cellOf(entry, column).toLowerCase());

/** @param {FileDialogHost} host */
export function createFileDialog(host){
    const { guest, files } = host;
    const { get, put } = fieldsIn(guest);
    const [COLUMN, ITEM, HEAD, TOLD, DISPLAY, KEY] = [LVCOLUMN, LVITEM, NMHDR, NMLISTVIEW,
        NMLVDISPINFO, NMLVKEYDOWN].map(layout=>layout.at(guest.pointerSize));

    /**
     * One dialog as it stands. `own`: a pattern the person typed, listed by instead of the
     * filter. `picked`: the files chosen in the list, while the name field says what was put
     * there for them. `filling`: the field is being written by this side.
     *
     * @typedef {{ hwnd: number, folder: string, places: { label: string, path: string }[],
     *     shown: DirectoryEntry[], filter: number, own: string[] | null,
     *     order: { column: number, down: boolean }, picked: string[] | null,
     *     filling: boolean, chosen: Chosen | null, marked: string[] }} Standing
     */
    /**
     * What a dialog of this side does: filled once made, then told each message.
     *
     * @typedef {{ begin: (hwnd: number) => Promise<number>,
     *     heard: (hwnd: number, message: number, wParam: number, lParam: number)
     *         => Promise<unknown> | null }} Box
     */
    /** Those being made, by the value WM_INITDIALOG brings, and those made. */
    const pending = /** @type {Map<number, Box>} */ (new Map());
    const standing = /** @type {Map<number, Box>} */ (new Map());
    let nextKey = 1;
    /** The dialog procedure's address, made with the first dialog. */
    let procedure = 0;

    /** @param {number[]} args  The dialog procedure's. @returns {number | Promise<number>} */
    const dialogProc = ([given, message, wParam, lParam])=>{
        const hwnd = given >>> 0;
        if ((message >>> 0) === WM_INITDIALOG)
        {
            const box = pending.get(lParam >>> 0);
            if (!box)
            {
                return 0;
            }
            standing.set(hwnd, box);
            return box.begin(hwnd);
        }
        const done = standing.get(hwnd)?.heard(hwnd, message >>> 0, wParam >>> 0,
            wholeAddress(lParam)) ?? null;
        if ((message >>> 0) === WM_NCDESTROY)
        {
            standing.delete(hwnd);
        }
        return done === null ? 0 : done.then(()=>1);
    };

    /**
     * Shows the dialog and waits for the person.
     *
     * @param {Asked & FileRequest} asked
     * @returns {Promise<Chosen | null | 'not made'>}  null when it was left without choosing
     */
    return async asked=>{
        const thread = asked.thread ?? host.callerThread();
        const title = asked.title || (asked.kind === 'save' ? 'Save As'
            : asked.kind === 'folder' ? 'Select Folder' : 'Open');
        /** @type {Standing} */
        const state = { hwnd: 0, folder: asked.folder, places: [], shown: [],
            filter: asked.filter, own: asked.patterns ?? null, order: { column: 0, down: false },
            picked: null, filling: false, chosen: null, marked: [] };
        /** @param {string} name @param {...number} args @returns {Promise<number>} */
        const call = async(name, ...args)=>await host.user32(name, args, thread);
        /**
         * A message to one of the dialog's controls.
         *
         * @param {number} id @param {number} message @param {number} wParam @param {number} lParam
         */
        const tell = (id, message, wParam, lParam)=>call('SendDlgItemMessageW', state.hwnd, id,
            message, wParam, lParam);

        /**
         * A call with some bytes in guest memory for as long as it takes.
         *
         * @template T
         * @param {Uint8Array | number} bytes  Or how many, zeroed.
         * @param {(at: number) => Promise<T>} use
         */
        const lent = async(bytes, use)=>{
            const size = typeof bytes === 'number' ? bytes : bytes.length;
            const at = host.allocate(size);
            try
            {
                if (typeof bytes === 'number')
                {
                    guest.fill(at, 0, size);
                }
                else
                {
                    guest.setBytes(at, bytes);
                }
                return await use(at);
            }
            finally
            {
                host.release(at);
            }
        };

        /** @param {number} hwnd @param {number} id @param {string} text */
        const setText = (hwnd, id, text)=>lent(utf16z(text),
            at=>call('SetDlgItemTextW', hwnd, id, at));

        /** @param {number} hwnd @param {number} id */
        const textOf = async(hwnd, id)=>{
            const units = await call('SendDlgItemMessageW', hwnd, id, WM_GETTEXTLENGTH, 0, 0) + 1;
            return lent(units * 2, async at=>{
                await call('SendDlgItemMessageW', hwnd, id, WM_GETTEXT, units, at);
                return guest.text(at, true, units * 2);
            });
        };

        /** @param {string} text @param {number} kind */
        const say = (text, kind)=>lent(utf16z(text), at=>lent(utf16z(title),
            caption=>call('MessageBoxW', state.hwnd, at, caption, kind)));

        /** Fills a combo box. @param {number} id @param {string[]} texts */
        const fillBox = async(id, texts)=>{
            await tell(id, CB_RESETCONTENT, 0, 0);
            for (const text of texts)
            {
                await lent(utf16z(text), at=>tell(id, CB_ADDSTRING, 0,
                    at));
            }
        };

        /** The patterns the folder is listed by. */
        const patternsOf = ()=>state.own ?? asked.filters[state.filter]?.patterns ?? ['*.*'];

        /** Puts the entries in the order asked for, folders first. */
        const arrange = ()=>{
            const { column, down } = state.order;
            state.shown.sort((one, other)=>{
                const folders = Number(other.isDirectory) - Number(one.isDirectory);
                const [first, second] = [orderOf(one, column), orderOf(other, column)];
                return folders || (first < second ? -1 : first > second ? 1 : 0) * (down ? -1 : 1);
            });
        };

        /**
         * Shows a folder, by the patterns that stand.
         *
         * @param {string} folder
         */
        const show = async folder=>{
            state.folder = folder;
            state.shown = matching(files.list(folder, '*'), patternsOf(), asked.showHidden)
                .filter(entry=>asked.kind !== 'folder' || entry.isDirectory);
            arrange();
            state.places = placesTo(host.drives(), folder);
            await fillBox(ID.folder, state.places.map(({ label })=>label));
            await tell(ID.folder, CB_SETCURSEL,
                state.places.findIndex(({ path })=>path.toLowerCase() === folder.toLowerCase()), 0);
            await list();
            await asked.told?.moved?.();
        };

        /** Has the list ask for its rows anew, none chosen. */
        const list = async()=>{
            await lent(ITEM.SIZE, async at=>{
                put(at, ITEM, 'stateMask', LVIS_SELECTED | LVIS_FOCUSED);
                await tell(ID.files, LVM_SETITEMSTATE, -1, at);
            });
            await tell(ID.files, LVM_SETITEMCOUNT, state.shown.length, 0);
            await tell(ID.files, LVM_ENSUREVISIBLE, 0, 0);
            await tell(ID.files, LVM_REDRAWITEMS, 0, state.shown.length);
        };

        /** Chooses a row of the list. @param {string} name */
        const pick = async name=>{
            const index = state.shown.findIndex(entry=>
                entry.name.toLowerCase() === name.toLowerCase());
            if (index >= 0)
            {
                await lent(ITEM.SIZE, async at=>{
                    put(at, ITEM, 'state', LVIS_SELECTED | LVIS_FOCUSED);
                    put(at, ITEM, 'stateMask', LVIS_SELECTED | LVIS_FOCUSED);
                    await tell(ID.files, LVM_SETITEMSTATE, index, at);
                });
                await tell(ID.files, LVM_ENSUREVISIBLE, index, 0);
            }
        };

        /** The rows chosen. */
        const selected = async()=>{
        /** @type {DirectoryEntry[]} */
            const found = [];
            for (let index = -1; ;)
            {
                index = await tell(ID.files, LVM_GETNEXTITEM, index,
                    LVNI_SELECTED) | 0;
                if (index < 0 || index >= state.shown.length)
                {
                    return found;
                }
                found.push(state.shown[index]);
            }
        };

        /** Writes the name field. @param {string} text */
        const setName = async text=>{
            state.filling = true;
            await setText(state.hwnd, ID.name, text);
            state.filling = false;
        };

        /** The name field after the choice in the list moved: the files', a folder leaves it. */
        const follow = async()=>{
            const chosen = await selected();
            state.marked = chosen.map(entry=>joined(state.folder, entry.name));
            const names = chosen.filter(entry=>entry.isDirectory === (asked.kind === 'folder'))
                .map(entry=>entry.name);
            if (names.length > 0)
            {
                await setName(names.length === 1 ? names[0]
                    : names.map(name=>`"${name}"`).join(' '));
                state.picked = names;
            }
            await asked.told?.picked?.();
        };

        /** @param {Chosen | null} chosen */
        const end = async chosen=>{
            state.chosen = chosen;
            await call('EndDialog', state.hwnd, chosen === null ? ENDED.cancelled : ENDED.chosen);
        };

        /** Does what the name field asks for. */
        const accept = async()=>{
            const { hwnd, folder } = state;
            // A name out of the list is taken as it is, whatever the field can show of it.
            const text = state.picked?.map(name=>`"${name}"`).join(' ')
            ?? await textOf(hwnd, ID.name);
            const { enter, pattern, refused, name, paths, ask } = understood(files, { ...asked,
                defaultExtension: asked.extensionOf(patternsOf()) }, folder, text);
            if (enter !== undefined || pattern !== undefined)
            {
                state.own = pattern === undefined ? state.own : [pattern];
                state.picked = null;
                await setName(pattern ?? '');
                await show(enter ?? folder);
                return;
            }
            if (refused !== undefined)
            {
                await say(`${name}\n${REFUSALS[refused]}`, MB_ICONWARNING);
            }
            else if (paths !== undefined && (ask === undefined
            || await say(`${paths[0]}\n${QUESTIONS[ask]}`, MB_YESNO | MB_ICONWARNING)
                === IDYES))
            {
                const answer = { paths, filter: state.own === null ? state.filter : null,
                    patterns: patternsOf(), readOnly: asked.readOnly === null ? false
                        : await tell(ID.readOnly, BM_GETCHECK, 0, 0)
                        === 1 };
                if (asked.told?.accept && !await asked.told.accept(answer))
                {
                    return;
                }
                await end(answer);
                return;
            }
            await call('SetFocus', await call('GetDlgItem', hwnd, ID.name));
            await tell(ID.name, EM_SETSEL, 0, -1);
        };

        /** Enters the folder above. */
        const up = async()=>{
            const [parent, left] = splitPath(state.folder);
            if (left !== '')
            {
                await show(parent);
                await pick(left);
            }
        };

        /** Makes a folder under a name the person gives. */
        const create = async()=>{
            const taken = new Set(files.list(state.folder, '*')
                .map(entry=>entry.name.toLowerCase()));
            let [name, count] = ['New folder', 1];
            while (taken.has(name.toLowerCase()))
            {
                count++;
                name = `New folder (${count})`;
            }
            const asking = { name };
            if (await run(nameTemplate(), state.hwnd, nameBox(asking)) !== ENDED.chosen)
            {
                return;
            }
            const { paths, refused } = understood(files, { kind: 'save' }, state.folder,
                `"${asking.name}"`);
            if (!paths || refused || !files.mkdir(paths[0]))
            {
                await say(`${asking.name}\nThe folder cannot be made.`, MB_ICONWARNING);
                return;
            }
            await show(state.folder);
            await pick(splitPath(paths[0])[1]);
        };

        /**
         * What a control tells: a promise once done, or null for what is not of interest.
         *
         * @param {number} id @param {number} code
         */
        const command = (id, code)=>{
            if (id === ID.name && code === EN_CHANGE && !state.filling)
            {
                state.picked = null;
                return null;
            }
            if (id === ID.folder && code === CBN_SELCHANGE)
            {
                return tell(id, CB_GETCURSEL, 0, 0)
                    .then(index=>show(state.places[index]?.path ?? state.folder));
            }
            if (id === ID.types && code === CBN_SELCHANGE)
            {
                return tell(id, CB_GETCURSEL, 0, 0).then(index=>{
                    state.filter = index;
                    state.own = null;
                    return show(state.folder).then(()=>asked.told?.typed?.());
                });
            }
            if (code !== 0)
            {
                return null;
            }
            switch (id)
            {
                case ID.ok: return pressed();
                case ID.cancel: return end(null);
                case ID.up: return up();
                case ID.create: return create();
                default: return null;
            }
        };

        /** The default button: a folder chosen in the list the person is in is entered. */
        const pressed = async()=>{
            const inList = await call('GetFocus')
                === await call('GetDlgItem', state.hwnd, ID.files);
            const [first, ...rest] = inList ? await selected() : [];
            await (first?.isDirectory && rest.length === 0 && asked.kind !== 'folder'
                ? show(joined(state.folder, first.name)) : accept());
        };

        /** What the list tells or asks. @param {number} at  Its structure. */
        const notified = at=>{
            const code = get(at, HEAD, 'code');
            if (get(at, HEAD, 'idFrom') !== ID.files)
            {
                return null;
            }
            switch (code)
            {
                case LVN_GETDISPINFOA:
                case LVN_GETDISPINFOW: {
                    const item = at + DISPLAY.item;
                    const entry = state.shown[get(item, ITEM, 'iItem')];
                    if (entry && (get(item, ITEM, 'mask') & LVIF_TEXT) !== 0)
                    {
                        guest.setText(get(item, ITEM, 'pszText'), cellOf(entry,
                            get(item, ITEM, 'iSubItem')), code === LVN_GETDISPINFOW,
                        get(item, ITEM, 'cchTextMax'));
                    }
                    return null;
                }
                case LVN_ITEMCHANGED:
                case LVN_ODSTATECHANGED:
                    return follow();
                case LVN_ITEMACTIVATE: {
                    const entry = state.shown[get(at, TOLD, 'iItem')];
                    return entry ? entry.isDirectory ? show(joined(state.folder, entry.name))
                        : accept() : null;
                }
                case LVN_COLUMNCLICK: {
                    const column = get(at, TOLD, 'iSubItem');
                    state.order = { column,
                        down: state.order.column === column && !state.order.down };
                    arrange();
                    return list();
                }
                case LVN_KEYDOWN: {
                    const key = get(at, KEY, 'wVKey');
                    return key === VK_BACK ? up() : key === VK_F5 ? show(state.folder) : null;
                }
                default:
                    return null;
            }
        };

        /** Fills the dialog just made. */
        const begin = async()=>{
            const { hwnd } = state;
            asked.told?.opened?.({ hwnd: ()=>state.hwnd, folder: ()=>state.folder,
                filter: ()=>state.filter, picked: ()=>state.marked,
                name: ()=>textOf(state.hwnd, ID.name), show, close: ()=>end(null),
                setName: text=>{
                    state.picked = null;
                    return setName(text);
                } });
            for (const [index, [heading, width, right]] of COLUMNS.entries())
            {
                await lent(utf16z(/** @type {string} */ (heading)), text=>lent(COLUMN.SIZE,
                    async at=>{
                        put(at, COLUMN, 'mask', LVCF_FMT | LVCF_WIDTH | LVCF_TEXT);
                        put(at, COLUMN, 'fmt', right ? LVCFMT_RIGHT : 0);
                        put(at, COLUMN, 'cx', /** @type {number} */ (width));
                        put(at, COLUMN, 'pszText', text);
                        await tell(ID.files, LVM_INSERTCOLUMNW, index, at);
                    }));
            }
            await fillBox(ID.types, asked.filters.map(({ name })=>name));
            await tell(ID.types, CB_SETCURSEL,
                state.own === null ? state.filter : -1, 0);
            if (asked.readOnly)
            {
                await tell(ID.readOnly, BM_SETCHECK, 1, 0);
            }
            await setName(asked.name);
            await show(asked.folder);
            await tell(ID.name, EM_SETSEL, 0, -1);
            await call('SetFocus', await call('GetDlgItem', hwnd, ID.name));
            // The focus is placed already.
            return 0;
        };

        /**
         * The box that asks a new folder's name.
         *
         * @param {{ name: string }} asking @returns {Box}
         */
        const nameBox = asking=>({
            begin: async hwnd=>{
                await setText(hwnd, ID.name, asking.name);
                await call('SendDlgItemMessageW', hwnd, ID.name, EM_SETSEL, 0, -1);
                return 1;
            },
            heard: (hwnd, message, wParam)=>{
                const id = wParam & 0xffff;
                return message !== WM_COMMAND || (id !== ID.ok && id !== ID.cancel) ? null
                    : textOf(hwnd, ID.name).then(text=>{
                        asking.name = text.trim();
                        return call('EndDialog', hwnd, id === ID.ok && asking.name !== ''
                            ? ENDED.chosen : ENDED.cancelled);
                    });
            },
        });

        /**
         * Shows a dialog of this side's and waits for it to end.
         *
         * @param {Uint8Array} template @param {number} owner @param {Box} box
         */
        const run = async(template, owner, box)=>{
            const key = nextKey++;
            pending.set(key, box);
            try
            {
                return await lent(template, at=>call('DialogBoxIndirectParamW', 0, at, owner,
                    procedure, key));
            }
            finally
            {
                pending.delete(key);
            }
        };

        procedure ||= host.procedure('FileDialogProc', dialogProc);
        const ended = await run(mainTemplate(asked, title), asked.owner, {
            begin: hwnd=>{
                state.hwnd = hwnd;
                return begin();
            },
            heard: (_hwnd, message, wParam, lParam)=>(message === WM_COMMAND
                ? command(wParam & 0xffff, wParam >>> 16)
                : message === WM_NOTIFY ? notified(lParam) : null),
        });
        return ended === ENDED.chosen || ended === ENDED.cancelled ? state.chosen : 'not made';
    };
}

/** What the dialogs end with; anything else is one that could not be made. */
const ENDED = Object.freeze({ chosen: 1, cancelled: 2 });

const BUTTON = WS_VISIBLE | WS_TABSTOP;
const DIALOG = WS_POPUP | WS_CAPTION | WS_SYSMENU | WS_VISIBLE | DS_MODALFRAME;

/** @param {Asked & FileRequest} asked @param {string} title */
const mainTemplate = (asked, title)=>dialogTemplate({ style: DIALOG | DS_CENTER, title, font: FONT,
    box: [0, 0, 320, asked.readOnly === null ? 180 : 194],
    items: [
        { id: ID.folderLabel, type: TEMPLATE_CLASS.static, text: 'Look &in:', style: WS_VISIBLE,
            box: [7, 8, 46, 9] },
        { id: ID.folder, type: TEMPLATE_CLASS.comboBox, box: [55, 6, 170, 110],
            style: BUTTON | WS_VSCROLL | CBS_DROPDOWNLIST },
        { id: ID.up, type: TEMPLATE_CLASS.button, text: '&Up', style: BUTTON,
            box: [230, 5, 28, 14] },
        { id: ID.create, type: TEMPLATE_CLASS.button, text: 'New &folder', style: BUTTON,
            box: [262, 5, 51, 14] },
        { id: ID.files, type: 'SysListView32', box: [7, 24, 306, 112],
            style: BUTTON | WS_BORDER | LVS_REPORT | LVS_OWNERDATA | LVS_SHOWSELALWAYS
                | (asked.multiple ? 0 : LVS_SINGLESEL) },
        { id: ID.nameLabel, type: TEMPLATE_CLASS.static,
            text: asked.nameLabel || (asked.kind === 'folder'
                ? '&Folder:' : 'File &name:'), style: WS_VISIBLE,
            box: [7, 144, 46, 9] },
        { id: ID.name, type: TEMPLATE_CLASS.edit, box: [55, 142, 196, 13],
            style: BUTTON | WS_BORDER | ES_AUTOHSCROLL },
        { id: ID.ok, type: TEMPLATE_CLASS.button, text: asked.okLabel
            || (asked.kind === 'save' ? '&Save' : asked.kind === 'folder' ? '&Select' : '&Open'),
        style: BUTTON | BS_DEFPUSHBUTTON, box: [259, 141, 54, 14] },
        { id: ID.typeLabel, type: TEMPLATE_CLASS.static, text: 'Files of &type:',
            style: WS_VISIBLE, box: [7, 162, 46, 9] },
        { id: ID.types, type: TEMPLATE_CLASS.comboBox, box: [55, 160, 196, 90],
            style: BUTTON | WS_VSCROLL | CBS_DROPDOWNLIST },
        { id: ID.cancel, type: TEMPLATE_CLASS.button, text: 'Cancel', style: BUTTON,
            box: [259, 159, 54, 14] },
        ...asked.readOnly === null ? [] : [{ id: ID.readOnly, type: TEMPLATE_CLASS.button,
            text: 'Open as &read-only', style: BUTTON | BS_AUTOCHECKBOX, box: [55, 178, 120, 10] }],
    ] });

const nameTemplate = ()=>dialogTemplate({ style: DIALOG | DS_CENTER, title: 'New folder',
    font: FONT, box: [0, 0, 190, 48],
    items: [
        { id: ID.nameLabel, type: TEMPLATE_CLASS.static, text: '&Name:', style: WS_VISIBLE,
            box: [7, 9, 30, 9] },
        { id: ID.name, type: TEMPLATE_CLASS.edit, box: [40, 7, 143, 13],
            style: BUTTON | WS_BORDER | ES_AUTOHSCROLL },
        { id: ID.ok, type: TEMPLATE_CLASS.button, text: 'OK', style: BUTTON | BS_DEFPUSHBUTTON,
            box: [77, 28, 50, 14] },
        { id: ID.cancel, type: TEMPLATE_CLASS.button, text: 'Cancel', style: BUTTON,
            box: [133, 28, 50, 14] },
    ] });
