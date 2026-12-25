/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Which Windows a program runs on: read from its image, and from the registry of the bottle it is
 * in. Shared by the engine as it starts one and by the installer as it makes the bottle.
 */

import { bottleWindows, windowsFor } from './layers/win32/kernel32/versions.js';
import { imageKind, parsePe, readImports } from './layers/loader/internal/pe.js';
import { compatibilityOf } from './process/image-resources.js';

export { savedWindows } from './layers/win32/advapi32/registry.js';

/** @typedef {import('./layers/win32/kernel32/versions.js').WindowsName} WindowsName */
/** @typedef {Uint8Array | import('./layers/loader/internal/pe.js').FileBytes} Image */

/**
 * The Windows a program runs on where the run names none: the bottle's (`bottleWindows`), or,
 * for one with nothing saved yet, the one the program was made for (`windowsFor`), read from its
 * manifest, its imports and its header; an image that is no PE (an MS-DOS or 16-bit program)
 * names none, and runs on the default.
 *
 * @param {Image} executable @param {WindowsName | null} bottle
 * @returns {{ windows: WindowsName, because: string, raised?: WindowsName }}
 */
export function programWindows(executable, bottle){
    const image = imageKind(executable)?.kind === 'pe' ? parsePe(executable, { wide: true })
        : null;
    const program = { bits: image?.bits ?? null, imports: !image ? []
        : readImports(executable, image).map(({ dll, entries })=>({ dll,
            names: entries.map(entry=>entry.name) })) };
    return bottle ? bottleWindows(bottle, program) : windowsFor({ ...program,
        compatibility: image ? compatibilityOf(executable) : {} });
}
