/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * GetOpenFileName and GetSaveFileName: OPENFILENAME read into what the file
 * dialog is asked for, and the files chosen written back into it.
 */

import { fieldsIn } from '../comctl32/structs.js';
import { wholeAddress } from '../common/pointers.js';
import { extensionFor, filtersOf, splitPath, startOf } from './file-choice.js';
import { OPENFILENAME } from './structs.js';

const OFN_READONLY = 0x0001;
const OFN_OVERWRITEPROMPT = 0x0002;
const OFN_HIDEREADONLY = 0x0004;
const OFN_NOCHANGEDIR = 0x0008;
const OFN_SHOWHELP = 0x0010;
const OFN_ENABLEHOOK = 0x0020;
const OFN_ENABLETEMPLATE = 0x0040;
const OFN_ENABLETEMPLATEHANDLE = 0x0080;
const OFN_NOVALIDATE = 0x0100;
const OFN_ALLOWMULTISELECT = 0x0200;
const OFN_EXTENSIONDIFFERENT = 0x0400;
const OFN_PATHMUSTEXIST = 0x0800;
const OFN_FILEMUSTEXIST = 0x1000;
const OFN_CREATEPROMPT = 0x2000;
const OFN_NOREADONLYRETURN = 0x8000;
const OFN_EXPLORER = 0x80000;
const OFN_FORCESHOWHIDDEN = 0x10000000;

/** CommDlgExtendedError's answers here. */
const CDERR_STRUCTSIZE = 0x0001;
const CDERR_INITIALIZATION = 0x0002;
const CDERR_DIALOGFAILURE = 0xffff;
const FNERR_INVALIDFILENAME = 0x3002;
const FNERR_BUFFERTOOSMALL = 0x3003;

/** The bytes of a string a program hands in that are read at most: a path's 32767 units. */
const LONGEST = 0x10000;

/**
 * @typedef {Object} OpenFileHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {import('../kernel32/files.js').FileSystem} [files]
 * @property {boolean} [unattended]  Nobody is at the screen to choose.
 * @property {(api: string, detail: string) => void} [divergence]
 */

/**
 * @param {OpenFileHost} host
 * @param {ReturnType<typeof import('./file-dialog.js').createFileDialog> | null} dialog
 *     None where there is no window manager to show it with.
 */
export function createOpenFileName(host, dialog){
    const { guest } = host;
    const { get, put } = fieldsIn(guest);
    const OFN = OPENFILENAME.at(guest.pointerSize);
    /** The folder a file was last chosen in. */
    let last = '';

    /** @param {number} at @param {boolean} wide */
    const text = (at, wide)=>(at === 0 ? '' : guest.text(at, wide, LONGEST));

    /**
     * Strings one after another, an empty one after the last.
     *
     * @param {number} at @param {boolean} wide @param {number} [most]
     */
    const strings = (at, wide, most = Infinity)=>{
        /** @type {string[]} */
        const found = [];
        while (at !== 0 && found.length < most)
        {
            const bytes = guest.stringByteLength(at, wide, LONGEST);
            if (bytes === 0)
            {
                break;
            }
            found.push(guest.text(at, wide, LONGEST));
            at += bytes + (wide ? 2 : 1);
        }
        return found;
    };

    /**
     * The files chosen, as lpstrFile takes them, and where in it the name and its extension
     * are: a path; or, of several, their folder and then each name, terminated each for an
     * Explorer dialog and with spaces between for an older one.
     *
     * @param {string[]} paths @param {number} flags
     */
    const answerOf = (paths, flags)=>{
        const [folder, name] = splitPath(paths[0]);
        if (paths.length === 1)
        {
            const offset = paths[0].length - name.length;
            const dot = name.lastIndexOf('.');
            return { written: (flags & OFN_ALLOWMULTISELECT) !== 0 ? `${paths[0]}\0` : paths[0],
                offset, extension: dot < 0 ? 0 : offset + dot + 1, title: name };
        }
        const between = (flags & OFN_EXPLORER) !== 0 ? '\0' : ' ';
        return { written: [folder, ...paths.map(path=>splitPath(path)[1])].join(between)
            + (between === '\0' ? '\0' : ''), offset: folder.length + 1, extension: 0, title: '' };
    };

    /**
     * @param {'open' | 'save'} kind @param {number} given @param {boolean} wide
     * @returns {number | Promise<number>} zero for a file chosen, CANCELLED, or an extended error
     */
    const ask = (kind, given, wide)=>{
        const at = wholeAddress(given);
        const api = `${kind === 'open' ? 'GetOpenFileName' : 'GetSaveFileName'}`;
        if (at === 0)
        {
            return CDERR_INITIALIZATION;
        }
        if (![OFN.pvReserved, OFN.SIZE].includes(get(at, OFN, 'lStructSize')))
        {
            return CDERR_STRUCTSIZE;
        }
        const flags = get(at, OFN, 'Flags');
        const buffer = get(at, OFN, 'lpstrFile');
        const name = text(buffer, wide);
        if ((flags & OFN_NOVALIDATE) === 0 && /[<>|"]/.test(name))
        {
            return FNERR_INVALIDFILENAME;
        }
        if (host.unattended)
        {
            host.divergence?.(api, `nobody to choose a file, the run is unattended: cancelled ("${
                text(get(at, OFN, 'lpstrTitle'), wide)}", "${name}")`);
            return CANCELLED;
        }
        const { files } = host;
        if (!dialog || !files)
        {
            host.divergence?.(api, 'no window manager or no files to choose from: cancelled');
            return CANCELLED;
        }
        if ((flags & (OFN_ENABLEHOOK | OFN_ENABLETEMPLATE | OFN_ENABLETEMPLATEHANDLE
            | OFN_SHOWHELP)) !== 0)
        {
            host.divergence?.(api, 'the program\'s hook, template and Help button are left out: '
                + 'the dialog is shown without them');
        }
        const custom = strings(get(at, OFN, 'lpstrCustomFilter'), wide, 2);
        const filters = filtersOf(strings(get(at, OFN, 'lpstrFilter'), wide));
        const index = get(at, OFN, 'nFilterIndex');
        const own = index === 0 && custom.length === 2 ? filtersOf(custom)[0].patterns : null;
        const current = files.currentDirectory();
        const ownExtension = text(get(at, OFN, 'lpstrDefExt'), wide).replace(/^\./, '');
        return dialog({
            kind,
            owner: get(at, OFN, 'hwndOwner'),
            title: text(get(at, OFN, 'lpstrTitle'), wide),
            ...startOf(files, { name, directory: text(get(at, OFN, 'lpstrInitialDir'), wide),
                last }),
            filters,
            filter: Math.max(0, Math.min(index, filters.length) - 1),
            patterns: own,
            extensionOf: patterns=>extensionFor(ownExtension, patterns),
            multiple: (flags & OFN_ALLOWMULTISELECT) !== 0,
            pathMustExist: (flags & OFN_PATHMUSTEXIST) !== 0,
            fileMustExist: (flags & OFN_FILEMUSTEXIST) !== 0,
            createPrompt: (flags & OFN_CREATEPROMPT) !== 0,
            overwritePrompt: (flags & OFN_OVERWRITEPROMPT) !== 0,
            writable: (flags & OFN_NOREADONLYRETURN) !== 0,
            anyName: (flags & OFN_NOVALIDATE) !== 0,
            showHidden: (flags & OFN_FORCESHOWHIDDEN) !== 0,
            readOnly: (flags & OFN_HIDEREADONLY) !== 0 ? null : (flags & OFN_READONLY) !== 0,
        }).then(chosen=>{
            if (chosen === null)
            {
                return CANCELLED;
            }
            if (chosen === 'not made')
            {
                return CDERR_DIALOGFAILURE;
            }
            [last] = splitPath(chosen.paths[0]);
            // The current directory follows the file, unless the program keeps its own.
            files.setCurrentDirectory((flags & OFN_NOCHANGEDIR) !== 0 ? current : last);
            const { written, offset, extension, title } = answerOf(chosen.paths, flags);
            const room = get(at, OFN, 'nMaxFile');
            if (buffer === 0 || written.length + 1 > room)
            {
                if (buffer !== 0 && room * (wide ? 2 : 1) >= 2)
                {
                    guest.set16(buffer, Math.min(written.length + 1, 0xffff));
                }
                return FNERR_BUFFERTOOSMALL;
            }
            guest.setText(buffer, written, wide, room);
            put(at, OFN, 'nFileOffset', offset);
            put(at, OFN, 'nFileExtension', extension);
            const [titleAt, titleRoom] = [get(at, OFN, 'lpstrFileTitle'),
                get(at, OFN, 'nMaxFileTitle')];
            if (titleAt !== 0 && titleRoom !== 0)
            {
                guest.setText(titleAt, title, wide, titleRoom);
            }
            put(at, OFN, 'nFilterIndex', chosen.filter === null ? 0 : chosen.filter + 1);
            const customAt = get(at, OFN, 'lpstrCustomFilter');
            const shown = `${custom[0] ?? ''}\0${chosen.patterns.join(';')}\0`;
            if (customAt !== 0 && shown.length + 1 <= get(at, OFN, 'nMaxCustFilter'))
            {
                guest.setText(customAt, shown, wide);
            }
            const other = ownExtension !== ''
                && title.slice(title.lastIndexOf('.') + 1).toLowerCase()
                !== ownExtension.toLowerCase();
            put(at, OFN, 'Flags', (flags & ~(OFN_READONLY | OFN_EXTENSIONDIFFERENT)
                | (chosen.readOnly ? OFN_READONLY : 0)
                | (other ? OFN_EXTENSIONDIFFERENT : 0)) >>> 0);
            return 0;
        });
    };
    return ask;
}

/** What `ask` answers for a dialog left without choosing: no error, and no file. */
export const CANCELLED = -1;
