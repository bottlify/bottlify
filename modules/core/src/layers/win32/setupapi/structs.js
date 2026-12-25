/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** setupapi.h's structures, which a callback of the program's is handed and a caller fills. */

import { struct } from '../../../system/layout.js';

const MAX_PATH = 260;

const layouts = {
    INFCONTEXT: struct([['Inf', 'ptr'], ['CurrentInf', 'ptr'], ['Section', 'u32'],
        ['Line', 'u32']]),
    CABINET_INFO: struct([['CabinetPath', 'ptr'], ['CabinetFile', 'ptr'], ['DiskName', 'ptr'],
        ['SetId', 'u16'], ['CabinetNumber', 'u16']]),
    FILEPATHS: struct([['Target', 'ptr'], ['Source', 'ptr'], ['Win32Error', 'u32'],
        ['Flags', 'u32']]),
    SOURCE_MEDIA: struct([['Reserved', 'ptr'], ['Tagfile', 'ptr'], ['Description', 'ptr'],
        ['SourcePath', 'ptr'], ['SourceFile', 'ptr'], ['Flags', 'u32']]),
    COINSTALLER_CONTEXT_DATA: struct([['PostProcessing', 'u32'], ['InstallResult', 'u32'],
        ['PrivateData', 'ptr']]),
    /** SP_DRVINFO_DATA up to its strings, which are of the call's width. */
    DRVINFO: struct([['cbSize', 'u32'], ['DriverType', 'u32'], ['Reserved', 'uptr']]),
    /** SP_DRVINFO_DETAIL_DATA up to its strings. */
    DETAIL: struct([['cbSize', 'u32'], ['InfDate', 'u32', 2], ['CompatIDsOffset', 'u32'],
        ['CompatIDsLength', 'u32'], ['Reserved', 'uptr']]),
    /**
     * A default queue callback's context as Windows lays it out, which a caller may read: the
     * magic "SPQC", the owner, and past fields of its own the progress window and its message.
     */
    DEFAULT_CONTEXT: struct([['magic', 'u32'], ['owner', 'handle'], [null, 'u32', 4],
        [null, 'uptr', 7], ['progress', 'handle'], ['message', 'u32'], [null, 'uptr', 5]]),
};

/** FILE_IN_CABINET_INFO, its target's name in the call's characters. @param {'u8' | 'u16'} unit */
const fileInCabinet = unit=>struct([['NameInCabinet', 'ptr'], ['FileSize', 'u32'],
    ['Win32Error', 'u32'], ['DosDate', 'u16'], ['DosTime', 'u16'], ['DosAttribs', 'u16'],
    ['FullTargetName', unit, MAX_PATH]]);
export const FILE_IN_CABINET_INFO_A = fileInCabinet('u8');
export const FILE_IN_CABINET_INFO_W = fileInCabinet('u16');

/**
 * @param {4 | 8} width
 * @returns {{ [Name in keyof typeof layouts]: import('../../../system/layout.js').Table }}
 */
export const setupStructs = width=>/** @type {any} */ (Object.fromEntries(
    Object.entries(layouts).map(([name, layout])=>[name, layout.at(width)])));
