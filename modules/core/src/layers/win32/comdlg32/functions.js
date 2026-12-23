/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * comdlg32 - the common dialogs.
 *
 * GetOpenFileName and GetSaveFileName show a dialog a person answers
 * (open-file-name.js, file-dialog.js); an unattended run, with nobody to
 * answer, is told it was cancelled, and the journal says so. FALSE with an
 * extended error of zero is a dialog left without choosing, which every
 * program handles; with a code, the dialog itself went wrong.
 *
 * The colour and font pickers are cancelled at once. The print dialogs
 * answer what Windows answers on a machine with no printer installed: there
 * is no default printer (PDERR_NODEFAULTPRN), whether the program asked for
 * the dialog or only for the default's settings. Every one of them checks its
 * structure first, as Windows does, so a program handed CDERR_STRUCTSIZE
 * finds its own mistake rather than a cancel.
 *
 * Find and Replace are modeless: they answer a dialog window at once and talk
 * to their owner through FINDMSGSTRING for as long as the window is up. No
 * such window is made here, and both answer the failure they document for a
 * dialog that could not be created -- after the checks of their structure, so
 * a program's own mistake is still reported as its own.
 */

import { after } from '../common/after.js';
import { createRefusals } from '../common/refusal.js';
import { signed } from '../../../system/signature.js';
import { createFileDialog } from './file-dialog.js';
import { createItemDialogs } from './item-dialog.js';
import { ITEM_DIALOGS } from './itemdialog.js';
import { createOpenFileName } from './open-file-name.js';

/**
 * How far a name a program hands these is read: whole, as Windows reads it, up to
 * the 32 767 characters a path may have. A name cut shorter names another file.
 */
const WHOLE_NAME = 32767;

/** @typedef {Pick<import('./item-dialog.js').ItemHost, 'callMethod' | 'items'>} ShellSide */
/**
 * `isWindow`: whether a handle is a window's, as an owner's has to be; absent, any is taken.
 * `dialogs`: what a dialog is shown with, `items` the shell's side of the item dialogs.
 *
 * @typedef {{ guest: import('../common/guest.js').Guest, isWindow?: (hwnd: number) => boolean,
 *     divergence?: (api: string, detail: string) => void, unattended?: boolean,
 *     dialogs?: import('./file-dialog.js').FileDialogHost, items?: ShellSide }} CommonDialogHost
 */

/** CDERR_STRUCTSIZE: the structure was not a size this understands. */
const CDERR_STRUCTSIZE = 0x0001;
/** CDERR_INITIALIZATION: no structure at all. */
const CDERR_INITIALIZATION = 0x0002;
/** CDERR_NOHINSTANCE: a template named in an instance that was not given. */
const CDERR_NOHINSTANCE = 0x0004;
/** CDERR_DIALOGFAILURE: the dialog window could not be made, or has no owner. */
const CDERR_DIALOGFAILURE = 0xffff;
/** PDERR_NODEFAULTPRN: there is no default printer, there being no printer. */
const PDERR_NODEFAULTPRN = 0x1008;
/** PDERR_RETDEFFAILURE: the default asked for with settings already handed in. */
const PDERR_RETDEFFAILURE = 0x1009;
/** FRERR_BUFFERLENGTHZERO: no buffer to hold what to find, or what to put instead. */
const FRERR_BUFFERLENGTHZERO = 0x4001;

/**
 * The sizes of the other dialogs' structures, the same in either spelling:
 * their strings are pointers. PRINTDLG is packed, hence 66.
 */
const CHOOSECOLOR_SIZE = 36;
const CHOOSEFONT_SIZE = 60;
const PRINTDLG_SIZE = 66;
const PRINTDLGEX_SIZE = 84;
const PAGESETUPDLG_SIZE = 84;
const FINDREPLACE_SIZE = 40;

/** Where PRINTDLG and PAGESETUPDLG keep their flags and the settings handed in. */
const PRINTDLG = Object.freeze({ hwndOwner: 4, hDevMode: 8, hDevNames: 12, Flags: 20 });
const PAGESETUPDLG = Object.freeze({ hwndOwner: 4, hDevMode: 8, hDevNames: 12, Flags: 16 });
const PRINTDLGEX = Object.freeze({ hwndOwner: 4, hDevMode: 8, hDevNames: 12, Flags: 20,
    nPageRanges: 32, nMaxPageRanges: 36, lpPageRanges: 40, nPropertyPages: 68, nStartPage: 76 });
/** PD_NOPAGENUMS: no page ranges to hand in. */
const PD_NOPAGENUMS = 0x0008;
/** The general page, rather than one of the program's property pages, opens first. */
const START_PAGE_GENERAL = 0xffffffff;
/** PD_RETURNDEFAULT and PSD_RETURNDEFAULT: the default's settings, no dialog. */
const RETURNDEFAULT = 0x0400;

/** FINDREPLACE, and the flags that name a template in its instance. */
const FINDREPLACE = Object.freeze({ hwndOwner: 4, hInstance: 8, Flags: 12, lpstrFindWhat: 16,
    lpstrReplaceWith: 20, wFindWhatLen: 24 });
const FR_ENABLETEMPLATE = 0x0020;
const FR_ENABLETEMPLATEHANDLE = 0x2000;

/** PrintDlgEx's answers: an HRESULT, the extended error kept for E_FAIL. */
const E_INVALIDARG = 0x80070057;
const E_HANDLE = 0x80070006;
const E_FAIL = 0x80004005;

/**
 * The file's name out of a path, or null for a name that is not a file's --
 * empty, ending in a separator, or a pattern.
 *
 * @param {string} path
 */
const fileTitle = path=>{
    const cut = Math.max(path.lastIndexOf('\\'), path.lastIndexOf('/'), path.lastIndexOf(':'));
    const name = path.slice(cut + 1);
    return name.length === 0 || /[*?]/.test(name) ? null : name;
};

/**
 * @param {CommonDialogHost} host
 */
export function createCommonDialogFunctions(host){
    const { guest } = host;
    /** What the last dialog went wrong with, or zero for "nothing was chosen". */
    let extendedError = 0;
    const refuse = createRefusals(host);


    /**
     * The checks every dialog makes of its structure before anything else:
     * one is there, and it is the size this version has. Answers the
     * extended error they leave, zero when both pass.
     *
     * @param {number} address @param {number} size
     */
    const checked = (address, size)=>{
        if ((address >>> 0) === 0)
        {
            return CDERR_INITIALIZATION;
        }
        return guest.u32(address) === size ? 0 : CDERR_STRUCTSIZE;
    };

    /**
     * A modal picker dismissed by nobody: cancelled, after its checks.
     *
     * @param {number} size
     */
    const picker = size=>({
        argBytes: 4,
        /** @param {number[]} args */
        handler: (/** @type {number[]} */ [address])=>{
            extendedError = checked(address, size);
            return 0;
        },
    });

    /**
     * PrintDlg and PageSetupDlg on a machine with no printer: no default to
     * return or to set up. The default asked for by a caller that also
     * handed in settings is refused for that first, as Windows refuses it.
     *
     * @param {string} name @param {number} size
     * @param {{ hDevMode: number, hDevNames: number, Flags: number }} at
     */
    const noPrinter = (name, size, at)=>{
        const refused = refuse(name, { argBytes: 4, why: 'no printer is installed' });
        return {
            argBytes: 4,
            /** @param {number[]} args */
            handler: (/** @type {number[]} */ [address])=>{
                extendedError = checked(address, size);
                if (extendedError !== 0)
                {
                    return 0;
                }
                extendedError = defaultFailure(address, at);
                return refused.handler();
            },
        };
    };

    /**
     * Why there is no default printer to answer with: settings handed in
     * beside a request for the default's own, or no printer at all.
     *
     * @param {number} address @param {{ hDevMode: number, hDevNames: number, Flags: number }} at
     */
    const defaultFailure = (address, at)=>((guest.u32(address + at.Flags) & RETURNDEFAULT) !== 0
        && (guest.u32(address + at.hDevMode) !== 0 || guest.u32(address + at.hDevNames) !== 0)
        ? PDERR_RETDEFFAILURE : PDERR_NODEFAULTPRN);

    /** @param {number} hwnd */
    const isOwner = hwnd=>(hwnd >>> 0) !== 0 && (host.isWindow?.(hwnd >>> 0) ?? true);

    /**
     * FindText and ReplaceText: the structure checked as Windows checks it,
     * then the window refused (the module comment says why).
     *
     * @param {string} name @param {boolean} replace
     */
    const findDialog = (name, replace)=>{
        const refused = refuse(name, {
            argBytes: 4,
            answer: ()=>{
                extendedError = CDERR_DIALOGFAILURE;
                return 0;
            },
            why: 'no modeless Find or Replace window is made',
        });
        return {
            argBytes: 4,
            /** @param {number[]} args */
            handler: (/** @type {number[]} */ [address])=>{
                extendedError = checked(address, FINDREPLACE_SIZE);
                if (extendedError !== 0)
                {
                    return 0;
                }
                const flags = guest.u32(address + FINDREPLACE.Flags);
                const findLength = guest.u32(address + FINDREPLACE.wFindWhatLen) & 0xffff;
                if (!isOwner(guest.u32(address + FINDREPLACE.hwndOwner)))
                {
                    extendedError = CDERR_DIALOGFAILURE;
                }
                else if (findLength < 1 || guest.u32(address + FINDREPLACE.lpstrFindWhat) === 0
                    || (replace && guest.u32(address + FINDREPLACE.lpstrReplaceWith) === 0))
                {
                    extendedError = FRERR_BUFFERLENGTHZERO;
                }
                else if ((flags & (FR_ENABLETEMPLATE | FR_ENABLETEMPLATEHANDLE)) !== 0
                    && guest.u32(address + FINDREPLACE.hInstance) === 0)
                {
                    extendedError = CDERR_NOHINSTANCE;
                }
                return extendedError !== 0 ? 0 : refused.handler();
            },
        };
    };

    /**
     * PrintDlgEx, whose answer is an HRESULT: a bad argument or owner is
     * said so at once - the structure's size, its owner, the page it opens
     * on, its page ranges - and no printer is E_FAIL with the extended error.
     *
     * @param {string} name
     */
    const printDlgEx = name=>{
        const refused = refuse(name,
            { argBytes: 4, answer: E_FAIL, why: 'no printer is installed' });
        return {
            argBytes: 4,
            /** @param {number[]} args */
            handler: (/** @type {number[]} */ [address])=>{
                if ((address >>> 0) === 0 || guest.u32(address) !== PRINTDLGEX_SIZE)
                {
                    return E_INVALIDARG;
                }
                if (!isOwner(guest.u32(address + PRINTDLGEX.hwndOwner)))
                {
                    return E_HANDLE;
                }
                // The page to open first is the general one or one of the
                // program's; ranges are handed in with room for them unless
                // PD_NOPAGENUMS says there are none, and never more than room.
                const start = guest.u32(address + PRINTDLGEX.nStartPage);
                if (start !== START_PAGE_GENERAL
                    && start >= guest.u32(address + PRINTDLGEX.nPropertyPages))
                {
                    return E_INVALIDARG;
                }
                if (!(guest.u32(address + PRINTDLGEX.Flags) & PD_NOPAGENUMS)
                    && (guest.u32(address + PRINTDLGEX.nMaxPageRanges) === 0
                        || guest.u32(address + PRINTDLGEX.lpPageRanges) === 0
                        || guest.u32(address + PRINTDLGEX.nPageRanges)
                            > guest.u32(address + PRINTDLGEX.nMaxPageRanges)))
                {
                    return E_INVALIDARG;
                }
                extendedError = defaultFailure(address, PRINTDLGEX);
                return refused.handler();
            },
        };
    };

    /**
     * GetFileTitle in either spelling: zero on success, the room needed
     * (terminator included) when the buffer is too small, and negative for
     * a name that is not a file's.
     *
     * @param {string | null} path @param {number} title @param {number} size
     * @param {boolean} wide
     */
    const getFileTitle = (path, title, size, wide)=>{
        const name = path === null ? null : fileTitle(path);
        if (name === null)
        {
            return -1;
        }
        const room = size & 0xffff;
        if ((title >>> 0) === 0 || room < name.length + 1)
        {
            return name.length + 1;
        }
        guest.setText(title, name, wide);
        return 0;
    };

    const { dialogs, items, unattended, divergence } = host;
    const dialog = dialogs ? createFileDialog(dialogs) : null;
    const ask = createOpenFileName({ guest, files: dialogs?.files, unattended, divergence },
        dialog);
    const itemDialogs = dialogs && items ? createItemDialogs({ guest, ...items, unattended,
        divergence, dialog, files: dialogs.files, allocate: dialogs.allocate,
        free: dialogs.release }) : null;

    /**
     * A file dialog: TRUE for a file chosen, else FALSE and why.
     *
     * @param {'open' | 'save'} kind @param {boolean} wide
     */
    const fileDialog = (kind, wide)=>({
        argBytes: 4,
        /** @param {number[]} args */
        handler: (/** @type {number[]} */ [openFileName])=>after(ask(kind, openFileName, wide),
            error=>{
                extendedError = Math.max(error, 0);
                return error === 0 ? 1 : 0;
            }),
    });

    return {
        ...itemDialogs ? { [ITEM_DIALOGS]: itemDialogs } : {},

        /**
         * The file's name out of its path. Zero on success, the room needed
         * (terminator included) when the buffer is too small, and negative
         * for a name that is not a file's -- empty, or ending in a separator.
         */
        GetFileTitleA: {
            sig: 'short GetFileTitleA(LPCSTR lpszFile, LPSTR lpszTitle, WORD cbBuf)',
            /** @param {number[]} args */
            handler: ([file, title, size])=>getFileTitle(
                guest.optionalText(file, false, WHOLE_NAME), title, size, false),
        },

        /** The same, wide. */
        GetFileTitleW: {
            sig: 'short GetFileTitleW(LPCWSTR lpszFile, LPWSTR lpszTitle, WORD cchSize)',
            /** @param {number[]} args */
            handler: ([file, title, size])=>getFileTitle(
                guest.optionalText(file, true, WHOLE_NAME * 2), title, size, true),
        },

        /**
         * Cancelled: FALSE, an extended error of zero, the colour and the
         * font the program had left as they were.
         */
        ChooseColorA: signed('BOOL ChooseColorA(LPCHOOSECOLORA)', picker(CHOOSECOLOR_SIZE)),
        ChooseColorW: signed('BOOL ChooseColorW(LPCHOOSECOLORA)', picker(CHOOSECOLOR_SIZE)),
        ChooseFontA: signed('BOOL ChooseFontA(LPCHOOSEFONTA)', picker(CHOOSEFONT_SIZE)),
        ChooseFontW: signed('BOOL ChooseFontW(LPCHOOSEFONTA)', picker(CHOOSEFONT_SIZE)),

        PrintDlgA: signed(
            'BOOL PrintDlgA(LPPRINTDLGA)',
            noPrinter('PrintDlgA', PRINTDLG_SIZE, PRINTDLG)),
        PrintDlgW: signed(
            'BOOL PrintDlgW(LPPRINTDLGA)',
            noPrinter('PrintDlgW', PRINTDLG_SIZE, PRINTDLG)),
        PageSetupDlgA: signed(
            'BOOL PageSetupDlgA(LPPAGESETUPDLGA)',
            noPrinter('PageSetupDlgA', PAGESETUPDLG_SIZE, PAGESETUPDLG)),
        PageSetupDlgW: signed(
            'BOOL PageSetupDlgW(LPPAGESETUPDLGA)',
            noPrinter('PageSetupDlgW', PAGESETUPDLG_SIZE, PAGESETUPDLG)),

        PrintDlgExA: signed('HRESULT PrintDlgExA(LPPRINTDLGEXA)', printDlgEx('PrintDlgExA')),
        PrintDlgExW: signed('HRESULT PrintDlgExW(LPPRINTDLGEXA)', printDlgEx('PrintDlgExW')),

        FindTextA: signed('HWND FindTextA(LPFINDREPLACEA)', findDialog('FindTextA', false)),
        FindTextW: signed('HWND FindTextW(LPFINDREPLACEA)', findDialog('FindTextW', false)),
        ReplaceTextA: signed('HWND ReplaceTextA(LPFINDREPLACEA)', findDialog('ReplaceTextA', true)),
        ReplaceTextW: signed('HWND ReplaceTextW(LPFINDREPLACEA)', findDialog('ReplaceTextW', true)),

        GetOpenFileNameA: signed('BOOL GetOpenFileNameA(LPOPENFILENAMEA)',
            fileDialog('open', false)),
        GetOpenFileNameW: signed('BOOL GetOpenFileNameW(LPOPENFILENAMEA)',
            fileDialog('open', true)),
        GetSaveFileNameA: signed('BOOL GetSaveFileNameA(LPOPENFILENAMEA)',
            fileDialog('save', false)),
        GetSaveFileNameW: signed('BOOL GetSaveFileNameW(LPOPENFILENAMEA)',
            fileDialog('save', true)),

        /**
         * Zero after a cancelled dialog, which is what tells the caller apart
         * from a dialog that could not be shown at all.
         */
        CommDlgExtendedError: {
            sig: 'DWORD CommDlgExtendedError(void)',
            handler: ()=>extendedError,
        },
    };
}
