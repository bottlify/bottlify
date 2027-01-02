/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The render states a program may set and no draw of the core reads, of Direct3D 3 to 9 by their
 * numbers. One with `still` departs from Windows at any other value, which is said once; the others
 * are of what the device says it has not, or change nothing that is seen. The build makes the
 * core's table of it, and a test holds every state to be read or here.
 *
 * @type {readonly { state: number, name: string, still?: number, why: string }[]}
 */
export const UNREAD_STATES = Object.freeze([
    ...Array.from({ length: 16 }, (_, i)=>({ state: i < 8 ? 128 + i : 190 + i, name: `WRAP${i}`,
        still: 0, why: 'coordinates go the straight way between vertices, and not the shorter' })),
    { state: 5, name: 'WRAPU', still: 0, why: 'as WRAP0' },
    { state: 6, name: 'WRAPV', still: 0, why: 'as WRAP0' },
    { state: 16, name: 'LASTPIXEL', still: 1, why: 'a line is drawn with its last pixel' },
    { state: 10, name: 'LINEPATTERN', still: 0, why: 'a line is drawn whole' },
    { state: 12, name: 'ROP2', still: 13, why: 'what is drawn replaces what was there' },
    { state: 13, name: 'PLANEMASK', still: 0xffffffff, why: 'every bit is written' },
    { state: 39, name: 'STIPPLEENABLE', still: 0, why: 'no pattern is laid over a triangle' },
    { state: 11, name: 'MONOENABLE', still: 0, why: 'a colour has its three channels' },
    { state: 162, name: 'MULTISAMPLEMASK', still: 0xffffffff, why: 'every sample is written' },
    { state: 176, name: 'ANTIALIASEDLINEENABLE', still: 0, why: 'a line has hard edges' },
    { state: 144, name: 'COLORKEYBLENDENABLE', still: 0, why: 'a keyed texel is left out whole' },
    ...Array.from({ length: 32 }, (_, i)=>({ state: 64 + i, name: `STIPPLEPATTERN${i}`,
        why: 'STIPPLEENABLE says it' })),
    ...[[1, 'TEXTUREHANDLE'], [3, 'TEXTUREADDRESS'], [17, 'TEXTUREMAG'], [18, 'TEXTUREMIN'],
        [21, 'TEXTUREMAPBLEND'], [43, 'BORDERCOLOR'], [44, 'TEXTUREADDRESSU'],
        [45, 'TEXTUREADDRESSV'], [46, 'MIPMAPLODBIAS'], [49, 'ANISOTROPY']]
        .map(([state, name])=>({ state: Number(state), name: String(name),
            why: 'the older versions\' device makes it a stage\'s state (`d3d7/legacy.js`)' })),
    ...[[161, 'MULTISAMPLEANTIALIAS'], [2, 'ANTIALIAS'], [40, 'EDGEANTIALIAS'],
        [33, 'STIPPLEDALPHA'], [4, 'TEXTUREPERSPECTIVE'], [31, 'SUBPIXEL'], [32, 'SUBPIXELX'],
        [50, 'FLUSHBATCH'], [51, 'TRANSLUCENTSORTINDEPENDENT'], [138, 'EXTENTS'],
        [30, 'ZVISIBLE'], [165, 'DEBUGMONITORTOKEN']]
        .map(([state, name])=>({ state: Number(state), name: String(name),
            why: 'a hint, or what Windows\' drivers of these versions do not read either' })),
    { state: 153, name: 'SOFTWAREVERTEXPROCESSING', why: 'Direct3D 8\'s device switches by it' },
    ...[[163, 'PATCHEDGESTYLE'], [164, 'PATCHSEGMENTS'], [172, 'POSITIONDEGREE'],
        [173, 'NORMALDEGREE'], [178, 'MINTESSELLATIONLEVEL'], [179, 'MAXTESSELLATIONLEVEL'],
        [180, 'ADAPTIVETESS_X'], [181, 'ADAPTIVETESS_Y'], [182, 'ADAPTIVETESS_Z'],
        [183, 'ADAPTIVETESS_W'], [184, 'ENABLEADAPTIVETESSELLATION']]
        .map(([state, name])=>({ state: Number(state), name: String(name),
            why: 'a patch is refused where it is drawn, and no device promises one' })),
]);

/** What is said of one set to what no draw does. @param {number} state */
export function unreadState(state){
    const { name, why } = UNREAD_STATES.find(one=>one.state === state) ?? { name: state, why: '' };
    return `D3DRS_${name} was set, and is kept and read by no draw: ${why}`;
}
