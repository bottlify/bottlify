/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { guidBytes } from '../../../system/guid.js';
import { wholeAddress } from '../common/pointers.js';
import { createRichObjects } from './objects.js';
import { RICH_OBJECTS } from './richedit.js';

/**
 * riched32 and riched20 as libraries a program can load.
 *
 * The rich edit classes are registered with the rest of the controls, so a
 * dialog that names one gets it whether or not its library was asked for. But
 * a program asks first: it calls LoadLibrary("RICHED32.DLL") before making a
 * dialog with a RichEdit in it, as the documentation tells it to, and takes a
 * NULL as "no rich edit on this machine" and gives up on the dialog. So the
 * libraries exist, holding the classes, and export what the text-services
 * side of riched20 offers as a documented refusal: windowless text services
 * are not provided, their interfaces' names are.
 */

const E_INVALIDARG = 0x80070057;
const E_NOTIMPL = 0x80004001;

/**
 * @typedef {Object} RichedHost
 * @property {import('../common/guest.js').Guest} guest  the guest's memory at the process's width
 * @property {import('./objects.js').RichObjectsHost} [objects]  What a control's OLE side needs.
 */

/** @param {RichedHost} host */
export function createRichedLibraries(host){
    return {
        'RICHED32.DLL': {},
        'RICHED20.DLL': {
            ...host.objects ? { [RICH_OBJECTS]: createRichObjects(host.objects) } : {},
            IID_ITextServices: { data: ()=>guidBytes('{8D33F740-CF58-11CE-A89D-00AA006CADC5}') },
            IID_ITextHost: { data: ()=>guidBytes('{13E670F4-1A5A-11CF-ABEB-00AA00B65EA1}') },
            IID_ITextHost2: { data: ()=>guidBytes('{13E670F5-1A5A-11CF-ABEB-00AA00B65EA1}') },
            /**
             * The out pointer is cleared, so a caller that checks it rather
             * than the HRESULT sees nothing made.
             */
            CreateTextServices: {
                sig: 'HRESULT CreateTextServices(IUnknown *punkOuter, ITextHost *pITextHost, '
                    + 'IUnknown **ppUnk)',
                /** @param {number[]} args */
                handler: ([, , out])=>{
                    if (wholeAddress(out) === 0)
                    {
                        return E_INVALIDARG;
                    }
                    host.guest.setPtr(out, 0);
                    return E_NOTIMPL;
                },
            },
        },
    };
}
