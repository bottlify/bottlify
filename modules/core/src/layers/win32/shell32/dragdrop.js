/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The shell's drag-and-drop helper, CLSID_DragDropHelper: the object a drop
 * target tells of a drag passing over it, and a drag source hands its image
 * to, so the shell draws the image under the cursor. One object answers
 * IDropTargetHelper and both IDragSourceHelper interfaces (Wine's
 * test_dragdrophelper).
 *
 * Nothing here draws a drag image: every notice is taken and answered S_OK,
 * which is what a program sees on Windows when the image is not shown -- the
 * drag itself is OLE's DoDragDrop, not this object's.
 */

import { accepting } from '../common/com-interface.js';

export const CLSID_DRAG_DROP_HELPER = '{4657278A-411B-11D2-839A-00C04FD918D0}';
const IID_IDROP_TARGET_HELPER = '{4657278B-411B-11D2-839A-00C04FD918D0}';
const IID_IDRAG_SOURCE_HELPER = '{DE5BF786-477A-11D2-839D-00C04FD918D0}';
const IID_IDRAG_SOURCE_HELPER2 = '{83E07D0D-0C5F-4163-BF1A-60B274051E40}';

const DROP_TARGET = Object.freeze([
    'HRESULT DragEnter(HWND hwndTarget, IDataObject *pDataObject, POINT *ppt, DWORD dwEffect)',
    'HRESULT DragLeave(void)',
    'HRESULT DragOver(POINT *ppt, DWORD dwEffect)',
    'HRESULT Drop(IDataObject *pDataObject, POINT *ppt, DWORD dwEffect)',
    'HRESULT Show(BOOL fShow)',
]);
const DRAG_SOURCE = Object.freeze([
    'HRESULT InitializeFromBitmap(LPSHDRAGIMAGE pshdi, IDataObject *pDataObject)',
    'HRESULT InitializeFromWindow(HWND hwnd, POINT *ppt, IDataObject *pDataObject)',
]);
const DRAG_SOURCE2 = Object.freeze([...DRAG_SOURCE, 'HRESULT SetFlags(DWORD dwFlags)']);

/**
 * Puts the helper where CoCreateInstance will find it.
 *
 * @param {import('../ole32/objects.js').ComRegistry} registry
 */
export function registerDragDropHelperClass(registry){
    registry.registerClass(CLSID_DRAG_DROP_HELPER, ()=>({
        interfaces: [
            accepting(IID_IDROP_TARGET_HELPER, DROP_TARGET),
            accepting(IID_IDRAG_SOURCE_HELPER, DRAG_SOURCE),
            accepting(IID_IDRAG_SOURCE_HELPER2, DRAG_SOURCE2),
        ],
    }));
}
