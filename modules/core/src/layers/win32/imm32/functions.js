/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */


/**
 * imm32 - the input method, which this build does not have and does not need.
 *
 * A program calls these to turn the input method *off* over its own window,
 * because a game wants raw keystrokes rather than composed text. Answering
 * "there is no input method here" is therefore not a refusal but the state it
 * was asking for, and every one of these succeeds by having nothing to do.
 *
 * The one thing to get right is which of them reports a handle and which
 * reports a boolean. ImmAssociateContext answers with the *previous* context,
 * so zero means "there was none", while ImmAssociateContextEx answers TRUE or
 * FALSE -- a caller that tests the first as a boolean concludes it failed, and
 * one that tests the second as a handle concludes it succeeded and kept
 * something.
 */

/**
 * @typedef {Object} ImmHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {(code: number) => void} [setLastError]  Where a refusal says why.
 *           Without it the answers are the same and the thread's last error is
 *           left as it was.
 * @property {(hwnd: number, message: number, wParam: number, lParam: number)
 *           => number | Promise<number>} [sendMessage]
 *           SendMessage, for ImmIsUIMessage handing an IME message on to the
 *           window it names. Absent, the message is only classified.
 */

import { signed } from '../../../system/signature.js';

/** What a call on an input context answers in the last error when it was handed none. */
const ERROR_INVALID_HANDLE = 6;

/** The virtual key a key an input method processed reads as. */
const VK_PROCESSKEY = 0xe5;

/**
 * The messages an input method's own window handles: the composition's
 * start, progress and end, and the context, notification, overflow and
 * selection messages, with the system one the IME window is sent besides.
 */
const IME_UI_MESSAGES = new Set([
    0x010d, // WM_IME_STARTCOMPOSITION
    0x010e, // WM_IME_ENDCOMPOSITION
    0x010f, // WM_IME_COMPOSITION
    0x0281, // WM_IME_SETCONTEXT
    0x0282, // WM_IME_NOTIFY
    0x0284, // WM_IME_COMPOSITIONFULL
    0x0285, // WM_IME_SELECT
    0x0287, // WM_IME_SYSTEM
]);

/**
 * @param {ImmHost} host
 */
export function createImmFunctions(host){
    /**
     * A call that changes an input context, refused for the handle it was
     * given: ImmGetContext hands out none, so a null one is no context and any
     * other is not one of ours, and Windows answers FALSE with
     * ERROR_INVALID_HANDLE for both.
     *
     * @param {number} argBytes
     */
    const noContext = argBytes=>({
        argBytes,
        handler: ()=>{
            host.setLastError?.(ERROR_INVALID_HANDLE);
            return 0;
        },
    });

    /**
     * ImmGetCompositionString for either width: nothing is being composed, so
     * every part of the composition is zero bytes long and the buffer is not
     * touched. A null context leaves the last error as it was; a handle that
     * is not one of ours sets ERROR_INVALID_HANDLE, as Windows does.
     */
    const compositionString = {
        argBytes: 16,
        /** @param {number[]} args */
        handler: ([himc])=>{
            if (himc !== 0)
            {
                host.setLastError?.(ERROR_INVALID_HANDLE);
            }
            return 0;
        },
    };

    const table = {
        /** The previous context, of which there is never one. */
        ImmAssociateContext: {
            sig: 'HIMC ImmAssociateContext(HWND hWnd, HIMC hIMC)',
            handler: ()=>0,
        },

        ImmAssociateContextEx: {
            sig: 'BOOL ImmAssociateContextEx(HWND hWnd, HIMC hIMC, '
                + 'DWORD dwFlags)',
            handler: ()=>1,
        },

        /**
         * Null, which a caller checks before doing anything else with it -- so
         * the rest of this surface is reached only by a program that did not.
         */
        ImmGetContext: { sig: 'HIMC ImmGetContext(HWND hWnd)', handler: ()=>0 },

        /**
         * The key an IME took for itself, or VK_PROCESSKEY when it kept none;
         * no window has an input context (ImmGetContext), so none was taken.
         */
        ...Object.fromEntries(['A', 'W'].map(width=>[`ImmEscape${width}`, {
            sig: `LRESULT ImmEscape${width}(HKL hKL, HIMC hIMC, UINT uEscape, LPVOID lpData)`,
            handler: ()=>0,
        }])),

        ImmGetVirtualKey: { sig: 'UINT ImmGetVirtualKey(HWND hWnd)', handler: ()=>VK_PROCESSKEY },

        ImmReleaseContext: { sig: 'BOOL ImmReleaseContext(HWND hWnd, HIMC hIMC)', handler: ()=>1 },

        /**
         * LPINPUTCONTEXT ImmLockIMC(HIMC hIMC), BOOL ImmUnlockIMC(HIMC hIMC),
         * No input context is ever handed out (ImmGetContext), so none can be
         * locked: NULL, and FALSE for the unlock, as an invalid handle answers.
         */
        ImmLockIMC: { sig: 'LPINPUTCONTEXT ImmLockIMC(HIMC hIMC)', handler: ()=>0 },
        ImmUnlockIMC: { argBytes: 4, handler: ()=>0 },
        ImmLockIMCC: { sig: 'LPVOID ImmLockIMCC(HIMCC hIMCC)', handler: ()=>0 },
        ImmUnlockIMCC: { argBytes: 4, handler: ()=>0 },

        ImmGetCompositionStringA: signed(
            'LONG ImmGetCompositionStringA(HIMC hIMC, '
                + 'DWORD dwIndex, LPVOID lpBuf, DWORD dwBufLen)',
            compositionString),
        ImmGetCompositionStringW: signed(
            'LONG ImmGetCompositionStringW(HIMC, DWORD, '
                + 'LPVOID, DWORD)',
            compositionString),

        /**
         * A program sets the font its composition window would draw in; there
         * is no window to draw, and no context to keep the font in.
         */
        ImmSetCompositionFontA: signed(
            'BOOL ImmSetCompositionFontA(HIMC hIMC, '
                + 'LPLOGFONTA lplf)',
            noContext(8)),
        ImmSetCompositionFontW: signed(
            'BOOL ImmSetCompositionFontW(HIMC hIMC, '
                + 'LPLOGFONTW lplf)',
            noContext(8)),

        /** Where the composition window would stand, refused as the font is. */
        ImmSetCompositionWindow: signed(
            'BOOL ImmSetCompositionWindow(HIMC hIMC, '
                + 'LPCOMPOSITIONFORM lpCompForm)',
            noContext(8)),

        ImmGetCandidateListA: {
            sig: 'DWORD ImmGetCandidateListA(HIMC, DWORD, LPCANDIDATELIST, '
                + 'DWORD)',
            handler: ()=>0,
        },

        /**
         * Both modes are written as zero rather than left alone: a caller reads
         * them whatever the return says, and unwritten they hold its own stack.
         */
        ImmGetConversionStatus: {
            sig: 'BOOL ImmGetConversionStatus(HIMC, LPDWORD lpfdwConversion, '
                + 'LPDWORD lpfdwSentence)',
            /** @param {number[]} args */
            handler: ([, conversion, sentence])=>{
                for (const out of [conversion, sentence])
                {
                    if (out !== 0)
                    {
                        host.guest.set32(out, 0);
                    }
                }
                return 1;
            },
        },

        /**
         * Whether the input method is composing, which it never is: FALSE is
         * the state a program checking this is hoping for, since an open IME is
         * what makes it stop treating keystrokes as its own.
         */
        ImmGetOpenStatus: { sig: 'BOOL ImmGetOpenStatus(HIMC hIMC)', handler: ()=>0 },

        ImmSetConversionStatus: {
            sig: 'BOOL ImmSetConversionStatus(HIMC, DWORD, DWORD)',
            handler: ()=>1,
        },

        ImmNotifyIME: { sig: 'BOOL ImmNotifyIME(HIMC, DWORD, DWORD, DWORD)', handler: ()=>1 },

        /**
         * No input method runs here for any thread, so turning it off for one,
         * for the process (-1) or for the caller (0) is already done.
         */
        ImmDisableIME: { sig: 'BOOL ImmDisableIME(DWORD idThread)', handler: ()=>1 },

        /**
         * Whether a keyboard layout is an input method editor. None is: every
         * layout here is a plain keyboard.
         */
        ImmIsIME: { sig: 'BOOL ImmIsIME(HKL hKL)', handler: ()=>0 },

        /**
         * The bytes the candidate lists take, and through the pointer how many
         * there are: none of either, with nothing composing. The count is written
         * rather than left, as a caller reads it whatever the size says.
         */
        ImmGetCandidateListCountA: {
            sig: 'DWORD ImmGetCandidateListCountA(HIMC hIMC, LPDWORD lpdwListCount)',
            /** @param {number[]} args */
            handler: ([, count])=>{
                if (count !== 0)
                {
                    host.guest.set32(count, 0);
                }
                return 0;
            },
        },

        /**
         * Opening or closing a context's input method. There is no context to
         * open one on -- ImmGetContext is null -- so, as on Windows for a null or
         * foreign handle, it fails.
         */
        ImmSetOpenStatus: signed('BOOL ImmSetOpenStatus(HIMC hIMC, BOOL fOpen)', noContext(8)),

        /** Runs an input method's hot key, of which there are none. */
        ImmSimulateHotKey: {
            sig: 'BOOL ImmSimulateHotKey(HWND hWnd, DWORD dwHotKeyID)',
            handler: ()=>0,
        },

        /**
         * A new input context, which needs an input method to own it. Without
         * one Windows answers NULL, and a program that asked for its own context
         * -- a window driver that wants composition of its own -- goes on without.
         */
        ImmCreateContext: { sig: 'HIMC ImmCreateContext(void)', handler: ()=>0 },

        /** No context was ever handed out, so any handle given is not one. */
        ImmDestroyContext: { sig: 'BOOL ImmDestroyContext(HIMC hIMC)', handler: ()=>0 },

        /**
         * The window an input method draws its composition in. None runs
         * here, so there is none: NULL, as on a Windows with no IME loaded.
         */
        ImmGetDefaultIMEWnd: { sig: 'HWND ImmGetDefaultIMEWnd(HWND hWnd)', handler: ()=>0 },

        /**
         * Where the candidate list would stand: refused for the context, as
         * the composition window's place is.
         */
        ImmSetCandidateWindow: signed(
            'BOOL ImmSetCandidateWindow(HIMC hIMC, '
                + 'LPCANDIDATEFORM lpCandidate)',
            noContext(8)),

        ImmSetCompositionStringA: signed(
            'BOOL ImmSetCompositionStringA(HIMC hIMC, '
                + 'DWORD dwIndex, LPVOID lpComp, DWORD dwCompLen, LPVOID lpRead, DWORD dwReadLen)',
            noContext(24)),
        ImmSetCompositionStringW: signed(
            'BOOL ImmSetCompositionStringW(HIMC hIMC, '
                + 'DWORD dwIndex, LPVOID lpComp, DWORD dwCompLen, LPVOID lpRead, DWORD dwReadLen)',
            noContext(24)),

        /**
         * BOOL ImmGetCompositionFontA(HIMC hIMC, LPLOGFONTA lplf), and the W form
         *
         * The context's font: no context is handed out, so there is none to
         * read, refused as the other calls on a context are.
         */
        ImmGetCompositionFontA: signed(
            'BOOL ImmGetCompositionFontA(HIMC hIMC, '
                + 'LPLOGFONTA lplf)',
            noContext(8)),
        ImmGetCompositionFontW: signed(
            'BOOL ImmGetCompositionFontW(HIMC hIMC, '
                + 'LPLOGFONTA lplf)',
            noContext(8)),

        /**
         * UINT ImmGetIMEFileNameA(HKL hKL, LPSTR lpszFileName, UINT uBufLen), and
         * the W form
         *
         * The input method's file. A layout that is none has no file: zero
         * characters, as for its description.
         */
        ImmGetIMEFileNameA: {
            sig: 'UINT ImmGetIMEFileNameA(HKL hKL, LPSTR lpszFileName, '
                + 'UINT uBufLen)',
            handler: ()=>0,
        },
        ImmGetIMEFileNameW: {
            sig: 'UINT ImmGetIMEFileNameW(HKL hKL, LPSTR lpszFileName, '
                + 'UINT uBufLen)',
            handler: ()=>0,
        },

        /**
         * A request to the input method a layout is. No layout is one, so no
         * escape is supported: zero.
         */
        ImmEscapeA: {
            sig: 'LRESULT ImmEscapeA(HKL hKL, HIMC hIMC, UINT uEscape, LPVOID lpData)',
            handler: ()=>0,
        },

        /** The A form's answer: no lists, and the count written as zero. */
        ImmGetCandidateListCountW: {
            sig: 'DWORD ImmGetCandidateListCountW(HIMC hIMC, LPDWORD lpdwListCount)',
            /** @param {number[]} args */
            handler: ([, count])=>{
                if (count !== 0)
                {
                    host.guest.set32(count, 0);
                }
                return 0;
            },
        },

        ImmGetCandidateListW: {
            sig: 'DWORD ImmGetCandidateListW(HIMC, DWORD, LPCANDIDATELIST, '
                + 'DWORD)',
            handler: ()=>0,
        },

        /**
         * The input method's name. A layout that is none has no name: zero
         * characters, and the buffer untouched.
         */
        ImmGetDescriptionA: {
            sig: 'UINT ImmGetDescriptionA(HKL hKL, LPSTR lpszDescription, '
                + 'UINT uBufLen)',
            handler: ()=>0,
        },
        ImmGetDescriptionW: {
            sig: 'UINT ImmGetDescriptionW(HKL hKL, LPSTR lpszDescription, '
                + 'UINT uBufLen)',
            handler: ()=>0,
        },

        /**
         * The input method's properties, version and capabilities: none of
         * any, for a layout that is a plain keyboard.
         */
        ImmGetProperty: { sig: 'DWORD ImmGetProperty(HKL hKL, DWORD fdwIndex)', handler: ()=>0 },

        /**
         * Whether a message is one an input method's window handles -- and,
         * given such a window, the message sent on to it. TRUE for the IME
         * messages and FALSE for the rest, whether or not a window was given.
         */
        ImmIsUIMessageA: {
            sig: 'BOOL ImmIsUIMessageA(HWND hWndIME, UINT msg, WPARAM wParam, LPARAM lParam)',
            /** @param {number[]} args */
            handler: ([hwnd, message, wParam, lParam])=>{
                if (!IME_UI_MESSAGES.has(message >>> 0))
                {
                    return 0;
                }
                if ((hwnd >>> 0) !== 0 && host.sendMessage)
                {
                    const sent = host.sendMessage(hwnd >>> 0, message >>> 0, wParam >>> 0,
                        lParam >>> 0);
                    return sent instanceof Promise ? sent.then(()=>1) : 1;
                }
                return 1;
            },
        },
    };
    // The IME messages carry no text, so the W form is the same answer.
    return { ...table, ImmIsUIMessageW: table.ImmIsUIMessageA };
}
