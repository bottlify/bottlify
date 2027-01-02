/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The devices a file is opened by the name of, for CreateFile and for the C runtime's opens alike:
 * the null device and the console's input and output. The name is a device's in any folder, with
 * any extension, and as `\\.\name`.
 */

import { HANDLE_STDIN, HANDLE_STDOUT } from './console.js';

/** What a name opens: the null device, or the console's standard handle.
 * @typedef {'nul' | typeof HANDLE_STDIN | typeof HANDLE_STDOUT} NamedDevice */

/**
 * @param {string} name  as the program gave it
 * @param {((path: string) => string | null) | undefined} deviceOf  the volume's: the device a path
 *     names, in upper case
 * @param {boolean} writes  whether it is opened to be written, which `CON` goes by
 * @returns {NamedDevice | null}
 */
export function deviceOpenedBy(name, deviceOf, writes){
    // The device itself, which the volume is not asked of.
    const isOwn = name.startsWith('\\\\.\\');
    const device = isOwn ? name.slice(4).toUpperCase() : name === '' ? null
        : deviceOf?.(name) ?? null;
    // The volume's own names have no `$` among them.
    const console = name.endsWith('$') ? /^(?:.*[\\/])?(CONIN|CONOUT)\$$/i.exec(name) : null;
    if (console)
    {
        return console[1].toUpperCase() === 'CONIN' ? HANDLE_STDIN : HANDLE_STDOUT;
    }
    return device === 'NUL' ? 'nul'
        : device === 'CON' ? writes ? HANDLE_STDOUT : HANDLE_STDIN : null;
}
