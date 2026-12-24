/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The message the control posts its own window to finish a navigation from
 * the message loop, as IE does: in the range Windows leaves to a class.
 */
export const WM_BROWSER_NAVIGATED = 0x8000 + 0x1b0;

/** The window classes, the outer first: each the parent of the next. */
export const BROWSER_CLASSES = Object.freeze(['Shell Embedding', 'Shell DocObject View',
    'Internet Explorer_Server']);

/** COLOR_WINDOW + 1: the classes' background, the white a page is drawn on. */
const WINDOW_BACKGROUND = 6;

/**
 * The WebBrowser control's window classes, registered with user32's own: a plain window,
 * whose outer one finishes the navigations a control (`navigated`) posted it.
 *
 * @param {{ defWindowProc: (record: any, message: any, thread?: unknown)
 *     => number | Promise<number> }} controlHost
 * @param {(hwnd: number, thread: unknown) => Promise<unknown>} navigated
 * @returns {{ name: string, procedure: any, background: number }[]}
 */
export const browserClasses = (controlHost, navigated)=>BROWSER_CLASSES.map(name=>({
    name, background: WINDOW_BACKGROUND,
    /**
     * @param {any} record
     * @param {{ hwnd: number, message: number, wParam: number, lParam: number }} message
     * @param {unknown} [thread]
     */
    procedure: (record, message, thread)=>(message.message === WM_BROWSER_NAVIGATED
        ? navigated(record.hwnd, thread).then(()=>0)
        : controlHost.defWindowProc(record, message, thread)),
}));
