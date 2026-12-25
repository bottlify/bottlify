/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * An item's label edited in place, for any control that has it: an Edit child
 * over the label, which the control's parent hears of before it is shown (and
 * may refuse) and again as it ends, while it still lives. Enter and the focus
 * leaving it keep the text, Escape drops it.
 */

import { wholeAddress } from '../common/pointers.js';
import { WM_GETDLGCODE, WM_KEYDOWN, WM_SETTEXT } from '../user32/controls.js';
import { afterWait } from '../after-wait.js';

/** The most a label is, in characters: MAX_PATH with its terminator. */
const LABEL_ROOM = 260;

const WM_NCDESTROY = 0x0082;
const EM_SETSEL = 0x00b1;
const EM_LIMITTEXT = 0x00c5;
const EN_KILLFOCUS = 0x0200;
const VK_RETURN = 0x0d;
const VK_ESCAPE = 0x1b;
const DLGC_WANTARROWS = 0x0001;
const DLGC_WANTALLKEYS = 0x0004;
const SW_SHOW = 5;
const WS_CHILD = 0x40000000;
const WS_BORDER = 0x00800000;
const ES_AUTOHSCROLL = 0x0080;

/** The id the edit's subclass is installed under. */
const LABEL_SUBCLASS = 0x4c45;

/**
 * An edit to open: over `rect` of the control's client area. `begin` tells the
 * parent, nonzero refusing it; `end` tells it the text typed, null for one
 * dropped, and does what follows.
 *
 * @typedef {{ text: string, rect: { x: number, y: number, width: number, height: number },
 *     begin: () => number | Promise<number>,
 *     end: (text: string | null) => number | Promise<number> }} LabelEdit
 */

/**
 * @param {import('../user32/controls.js').ControlHost} host
 * @param {any} tk  The drawing helpers: a control's state lives in them.
 * @param {import('./updown.js').Subclassing} [subclassing]  Absent, Enter and
 *     Escape are the edit's own and only the focus leaving it ends it.
 */
export function createLabelEditing(host, tk, subclassing){
    const after = afterWait(host);
    const { guest } = host;
    /**
     * The edit a control has open.
     *
     * @param {any} record
     * @returns {{ hwnd: number, end: LabelEdit['end'], ending: boolean } | null}
     */
    const openIn = record=>tk.stateOf(record).labelEdit ?? null;
    /** The edits' subclass procedure, made the first time one is hooked. */
    let labelProc = 0;

    /** @param {any} record @param {number} edit */
    const discard = (record, edit)=>{
        tk.stateOf(record).labelEdit = null;
        return after(host.destroy?.(edit) ?? 0, ()=>0);
    };

    /**
     * Ends the edit a control has open, keeping its text or not; the focus it
     * holds goes back to the control.
     *
     * @param {any} record @param {boolean} keep @param {unknown} [thread]
     * @returns {number | Promise<number>}
     */
    const finish = (record, keep, thread)=>{
        const edit = openIn(record);
        if (!edit || edit.ending)
        {
            return 0;
        }
        edit.ending = true;
        const text = String(host.live(edit.hwnd)?.title ?? '').slice(0, LABEL_ROOM - 1);
        return after(edit.end(keep ? text : null), ()=>
            after(host.focus() === edit.hwnd ? host.setFocus(record.hwnd, thread) : 0,
                ()=>discard(record, edit.hwnd)));
    };

    /** @param {number[]} args  The SUBCLASSPROC's: hwnd, message, wParam, lParam, id, data. */
    const labelMessage = ([hwnd, message, wParam, lParam, id, data])=>{
        const { call, callerThread } = /** @type {import('./updown.js').Subclassing} */ (
            subclassing);
        const key = wholeAddress(wParam);
        const control = host.live(data);
        switch (message >>> 0)
        {
            case WM_KEYDOWN:
                if (control && (key === VK_RETURN || key === VK_ESCAPE))
                {
                    return finish(control, key === VK_RETURN, callerThread?.());
                }
                break;
            case WM_GETDLGCODE:
                // Every key, so a dialog does not take Enter and Escape for itself.
                return DLGC_WANTARROWS | DLGC_WANTALLKEYS;
            case WM_NCDESTROY:
                call('RemoveWindowSubclass', [hwnd, labelProc, id]);
                break;
            default:
                break;
        }
        return call('DefSubclassProc', [hwnd, message, wParam, lParam]);
    };

    /** Hands the edit its first text, as a program would. @param {number} edit
     * @param {string} text @param {unknown} thread */
    const setText = (edit, text, thread)=>{
        const at = host.allocate?.(LABEL_ROOM) ?? 0;
        if (at === 0)
        {
            host.divergence?.('label edit', 'no memory to hand the edit the label\'s text');
            return 0;
        }
        guest.setText(at, text, false, LABEL_ROOM);
        return after(host.send(edit, WM_SETTEXT, 0, at, thread), ()=>{
            host.release?.(at);
            return 0;
        });
    };

    /**
     * Opens an edit over a label, ending one already open first.
     *
     * @param {any} record @param {LabelEdit} start @param {unknown} [thread]
     * @returns {number | Promise<number>} the edit, 0 when refused
     */
    const begin = (record, start, thread)=>after(finish(record, true, thread), ()=>after(
        host.popup?.('Edit', start.rect, record.hwnd, 0, WS_CHILD | WS_BORDER | ES_AUTOHSCROLL,
            thread) ?? 0, hwnd=>{
            const edit = hwnd >>> 0;
            if (edit === 0)
            {
                return 0;
            }
            tk.stateOf(record).labelEdit = { hwnd: edit, end: start.end, ending: false };
            if (subclassing)
            {
                labelProc ||= subclassing.procedure('label edit', labelMessage);
                subclassing.call('SetWindowSubclass', [edit, labelProc, LABEL_SUBCLASS,
                    record.hwnd]);
            }
            /** @param {number} message @param {number} wParam @param {number} lParam */
            const send = (message, wParam, lParam)=>host.send(edit, message, wParam, lParam,
                thread);
            return after(setText(edit, start.text, thread), ()=>
                after(send(EM_LIMITTEXT, LABEL_ROOM - 1, 0), ()=>
                    after(start.begin(), refused=>(refused !== 0 ? discard(record, edit)
                        : after(host.show?.(edit, SW_SHOW) ?? 0, ()=>
                            after(host.setFocus(edit, thread), ()=>
                                after(send(EM_SETSEL, 0, -1), ()=>edit)))))));
        }));

    return {
        begin,
        finish,
        /** The edit a control has open, or 0. @param {any} record */
        editOf: record=>openIn(record)?.hwnd ?? 0,
        /**
         * Whether a WM_COMMAND the control was sent is its edit losing the focus,
         * which ends the edit with the text kept.
         *
         * @param {any} record @param {import('../user32/controls.js').ControlMessage} message
         */
        losesFocus: (record, message)=>openIn(record)?.hwnd === message.lParam >>> 0
            && message.wParam >>> 16 === EN_KILLFOCUS,
    };
}
