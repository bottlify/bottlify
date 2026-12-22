/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The taskbar's list of buttons, CLSID_TaskbarList: the object a program asks
 * to add its window to the taskbar, take it off, or mark it as the one in
 * front. The shell here is Windows XP's (`DllGetVersion`), whose object answers
 * ITaskbarList and ITaskbarList2; ITaskbarList3 and 4 (progress, thumbnail
 * buttons, overlay icons) came with Windows 7's taskbar, and a query for them
 * is answered E_NOINTERFACE, as XP answers it.
 *
 * There is no taskbar: every call is taken and answered S_OK, which is what a
 * program sees on Windows -- none of the calls reports whether a button was
 * drawn. HrInit is the one a program must make first, and it succeeds.
 */

import { accepting } from '../common/com-interface.js';

export const CLSID_TASKBAR_LIST = '{56FDF344-FD6D-11D0-958A-006097C9A090}';
const IID_ITASKBAR_LIST = '{56FDF342-FD6D-11D0-958A-006097C9A090}';
const IID_ITASKBAR_LIST2 = '{602D4995-B13A-429B-A66E-1935E44F4317}';

const TASKBAR_LIST = Object.freeze([
    'HRESULT HrInit(void)',
    'HRESULT AddTab(HWND hwnd)',
    'HRESULT DeleteTab(HWND hwnd)',
    'HRESULT ActivateTab(HWND hwnd)',
    'HRESULT SetActiveAlt(HWND hwnd)',
]);
const TASKBAR_LIST2 = Object.freeze([...TASKBAR_LIST,
    'HRESULT MarkFullscreenWindow(HWND hwnd, BOOL fFullscreen)']);

/**
 * Puts the taskbar list where CoCreateInstance will find it.
 *
 * @param {import('../ole32/objects.js').ComRegistry} registry
 */
export function registerTaskbarListClass(registry){
    registry.registerClass(CLSID_TASKBAR_LIST, ()=>({
        interfaces: [
            accepting(IID_ITASKBAR_LIST, TASKBAR_LIST),
            accepting(IID_ITASKBAR_LIST2, TASKBAR_LIST2),
        ],
    }));
}
