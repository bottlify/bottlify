/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A COM table held to its interface's public header: a method one slot early, or one that pops a
 * wrong count, crashes its caller, and no test of the method itself sees it.
 */

import { readFileSync } from 'node:fs';

import { parametersOf, partsOf } from '../../../system/signature.js';

/** What the headers say, by IID (`tools/generators/com-interfaces.mjs` writes it). */
const HEADERS = /** @type {Record<string, { name: string, methods: string[] }>} */ (JSON.parse(
    readFileSync(new URL('./com-interfaces.fixture.json', import.meta.url), 'utf8')));

/** The interfaces none of those headers declares, by IID. */
const NO_HEADER = new Map([
    ['{97F7C4D4-547B-4A5F-8332-536430AD2E4D}', 'IAMFilterData, which quartz alone uses'],
    ['{29840822-5B84-11D0-BD3B-00A0C911CE86}', 'ICreateDevEnum, one method, from its page'],
]);

/** IDispatch's, which no script calls on these. */
const DISPATCH = ['GetTypeInfoCount', 'GetTypeInfo', 'GetIDsOfNames', 'Invoke'];
/** The methods with nothing behind them, which answer E_NOTIMPL and say so, by interface. */
const NOT_ANSWERED = new Map(/** @type {[string, string[]][]} */ ([
    ['IBasicAudio', DISPATCH],
    ['IBasicVideo2', [...DISPATCH,
        'get_BitRate', 'get_BitErrorRate', 'GetVideoPaletteEntries', 'GetCurrentImage']],
    ['IDirectInput8W', ['ConfigureDevices']],
    ['IDirectInputDevice8W', ['RunControlPanel', 'CreateEffect', 'EnumEffects', 'GetEffectInfo',
        'GetForceFeedbackState', 'SendForceFeedbackCommand', 'EnumCreatedEffectObjects', 'Escape',
        'SendDeviceData', 'EnumEffectsInFile', 'WriteEffectToFile', 'GetImageInfo']],
    ['IDirectSoundBuffer', ['Initialize']],
    ['IFilterGraph', ['Reconnect']],
    ['IFilterGraph2', ['Reconnect', 'SetLogFile', 'AddSourceFilterForMoniker', 'ReconnectEx',
        'RenderEx']],
    ['IGraphConfig', ['Reconnect', 'Reconfigure', 'AddFilterToCache', 'EnumCacheFilter',
        'RemoveFilterFromCache', 'GetStartTime', 'PushThroughData', 'SetFilterFlags',
        'GetFilterFlags', 'RemoveFilterEx']],
    ['IImageList', ['Add', 'ReplaceIcon', 'SetOverlayImage', 'Replace', 'AddMasked', 'Draw',
        'Remove', 'GetIcon', 'GetImageInfo', 'Copy', 'Merge', 'Clone', 'GetImageRect',
        'SetIconSize', 'GetImageCount', 'SetImageCount', 'SetBkColor', 'GetBkColor', 'BeginDrag',
        'EndDrag', 'DragEnter', 'DragLeave', 'DragMove', 'SetDragCursorImage', 'DragShowNolock',
        'GetDragImage', 'GetItemFlags', 'GetOverlayImage']],
    ['IMediaControl', DISPATCH],
    ['IMediaEventEx', DISPATCH],
    ['IMediaPosition', DISPATCH],
    ['IMediaSeeking', ['CheckCapabilities', 'GetAvailable']],
    ['IMoniker', ['Load', 'Save', 'GetSizeMax', 'ComposeWith', 'Enum', 'IsRunning',
        'GetTimeOfLastChange', 'Inverse', 'CommonPrefixWith', 'RelativePathTo',
        'ParseDisplayName']],
    ['INetFwMgr', ['IsIcmpTypeAllowed']],
    ['INetFwProfile', ['get_RemoteAdminSettings', 'get_IcmpSettings', 'get_Services']],
    ['IOverlay', ['GetPalette', 'SetPalette', 'GetDefaultColorKey', 'GetColorKey', 'SetColorKey',
        'GetClipList', 'Advise', 'Unadvise']],
    ['IVideoWindow', [...DISPATCH, 'get_Caption']],
]));

/**
 * How a method's arguments are passed, a letter each: an address, a dword, a quadword, a float,
 * a double, a pointer-sized number, a structure by its dwords.
 *
 * @param {string} params  the text between the parentheses
 */
export const passing = params=>parametersOf(params).map(({ kind, words })=>(
    kind === 'ptr' ? 'p' : kind === 'f32' ? 'f' : kind === 'f64' ? 'd'
        : kind === 'iptr' || kind === 'size' || kind === 'handle' ? 'n'
            : kind === 'struct' || words > 2 ? `s${words}` : words === 2 ? 'q' : 'w')).join('');

/**
 * What is wrong with a table against its interface's header, or null: also where no header is known
 * and none is said to be.
 *
 * @param {string} iid @param {{ name: string, sig?: string, invoke?: unknown }[]} table
 *     IUnknown's three first
 */
export function asDeclared(iid, table){
    if (table.length === 0)
    {
        return null;
    }
    const header = HEADERS[iid.toUpperCase()];
    const silent = table.slice(3).filter(({ name, invoke })=>
        !invoke && !NOT_ANSWERED.get(header?.name)?.includes(name)).map(({ name })=>name);
    if (silent.length > 0)
    {
        return `${header?.name ?? iid} answers nothing at ${silent.join(' ')}, and is not listed`;
    }
    if (!header)
    {
        return NO_HEADER.has(iid.toUpperCase()) ? null
            : `no header declares ${iid}: ${table.map(({ name })=>name)}`;
    }
    const mine = table.slice(3).map(({ name, sig })=>
        `${name}:${sig === undefined ? '?' : passing(partsOf(sig).params)}`);
    // A table may go on past its interface: one pointer then serves a derived one too.
    const parted = header.methods.map(methods=>methods.split(' ').filter(method=>method !== ''))
        .map(theirs=>({ theirs, at: theirs.findIndex((method, slot)=>method !== mine[slot]) }));
    const [{ theirs, at }] = parted;
    return parted.some(one=>one.at < 0) ? null
        : `${header.name} is not as its header declares it: slot ${at + 3} is ${mine[at]}, ${
            theirs[at]} there (${mine.length} methods, ${theirs.length} there)`;
}
