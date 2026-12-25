/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * ieframe - Internet Explorer's frame library, as a program embedding the
 * WebBrowser control reaches it: the control's two classes registered with
 * COM (`browser.js`) and the exports a program calls by name. Its three window
 * classes (`classes.js`) are there before it is loaded. shdocvw.dll, where the
 * control lived before IE 7, answers the same.
 */

import { createBrowsers } from './browser.js';
import { CLSID_WEB_BROWSER, CLSID_WEB_BROWSER_V1 } from './layout.js';

/** S_FALSE: DllCanUnloadNow's answer while the library is in use. */
const S_FALSE = 1;

/**
 * @typedef {import('./browser.js').BrowserHost & {
 *     registry: { registerClass: (clsid: string, factory: () => any) => void } }} IeframeHost
 */

/**
 * @param {IeframeHost} host
 */
export function createIeframe(host){
    const browsers = createBrowsers(host);
    host.registry.registerClass(CLSID_WEB_BROWSER, ()=>browsers.definition(false));
    host.registry.registerClass(CLSID_WEB_BROWSER_V1, ()=>browsers.definition(true));

    /** @type {Record<string, { argBytes?: number, sig?: string, handler: (args: number[]) => any }>} */
    const functions = {
        // The count of browser sessions IE keeps for the process, one for each
        // control with a site: the shell asks it whether a browser is still
        // open before it lets go of the library.
        SetQueryNetSessionCount: { argBytes: 4,
            handler: ([command])=>browsers.sessionCount(command >>> 0) },
        DllCanUnloadNow: { sig: 'HRESULT DllCanUnloadNow(void)', handler: ()=>S_FALSE },
    };

    return { functions, navigated: browsers.navigated };
}
