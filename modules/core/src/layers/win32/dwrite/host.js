/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What DirectWrite is given by the layer that installs it: guest memory, the
 * heap, COM's vtables, the program's own COM objects, files, the font engine.
 * A file of its own so the library's parts name it without importing each
 * other.
 */

/**
 * @typedef {Object} DwriteHost
 * @property {import('../common/guest.js').Guest} guest  the guest's memory at the process's width
 * @property {{ allocate: (bytes: number) => number, free: (address: number) => any }} heap
 * @property {{ publish: (object: any, interfaceId: string) => number,
 *     unpublish?: (object: any, interfaceId: string) => boolean }} vtables
 * @property {(pointer: number) => any} objectAt  the object behind a pointer published here
 * @property {(call: { entry: number, args: number[], thread?: any }) => Promise<number>}
 *     callGuest
 * @property {() => any} currentThread
 * @property {(path: string) => Promise<{ at: number, size: number }
 *     | typeof import('../kernel32/vfs.js').NO_ROOM | null>} readIntoHeap
 *     a font file read into a heap block (`vfs.js` readIntoHeap), kept with its file record
 * @property {(path: string) => bigint | null} [modified]  a file's last write, as a FILETIME;
 *     null where there is no file
 * @property {{ setResult: (value: number) => void } | null} [fpu]  a float answer's register
 * @property {(api: string, detail: string, kind?: 'loss') => void} [divergence]
 * @property {import('./system.js').Measurer} measure
 * @property {(name: string, args: number[]) => number} [gdi]  a gdi32 export, called: what
 *     a bitmap render target's memory context and bitmaps are made with
 */

export {};
