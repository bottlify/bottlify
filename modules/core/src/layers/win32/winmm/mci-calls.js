/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * MCI's entry points: a command string of either width, mciSendCommand's
 * messages and parameter blocks turned into one and its answer turned back into
 * the block, device ids by name and error texts.
 */

import { struct } from '../../../system/layout.js';
import { signed } from '../../../system/signature.js';
import { createMci, DEVICE_TYPES, MCI_ALL_DEVICE_ID, MCI_DEVTYPE_FIRST, then } from './mci.js';
import { MCIERR, mciWords } from './mci-words.js';

/**
 * What mciGetErrorString says for each MCI error, MCIERR_BASE (256) up, in
 * this build's own wording; a code with no text here is one MCI does not
 * know, and a driver's own codes, from MCIERR_CUSTOM_DRIVER_BASE, are the
 * driver's to explain.
 */
const MCI_ERROR_TEXT = new Map([
    [257, 'The device identifier is not one an open device has.'],
    [259, 'The command parameter is not one this command takes.'],
    [261, 'The command is not one MCI knows.'],
    [262, 'The device reported a hardware problem.'],
    [263, 'The device name is not a known device or alias.'],
    [264, 'There is not enough memory for this command.'],
    [265, 'The device name is already the alias of an open device.'],
    [266, 'The device driver could not be loaded.'],
    [267, 'No command was given.'],
    [268, 'The answer is longer than the buffer given for it.'],
    [269, 'The command needs a string that was not given.'],
    [270, 'An integer in the command is not valid.'],
    [271, 'The parser met an internal error.'],
    [272, 'The device driver met an internal error.'],
    [273, 'The command needs a parameter that was not given.'],
    [274, 'The device does not support this command.'],
    [275, 'The file was not found.'],
    [276, 'The device is not ready.'],
    [277, 'MCI met an internal error.'],
    [278, 'The device driver reported an error.'],
    [279, 'This command cannot be given to all devices at once.'],
    [280, 'Errors occurred in more than one device.'],
    [281, 'No device type is registered for the file\'s extension.'],
    [282, 'The parameter is out of range for this command.'],
    [284, 'The flags given cannot be used together.'],
    [286, 'The file was not saved.'],
    [287, 'The device type must be given.'],
    [288, 'The device is in use; wait and try again.'],
    [289, 'The alias is already in use by this application.'],
    [290, 'A constant in the command is not valid for it.'],
    [291, 'The device is already in use and must be opened shareable.'],
    [292, 'The command needs a device name or alias.'],
    [293, 'The time format is not valid.'],
    [294, 'A quotation mark in the command is not closed.'],
    [295, 'A flag is given more than once.'],
    [296, 'The file is not in a format the device can use.'],
    [297, 'The command was given a null parameter block.'],
    [298, 'The resource was not named.'],
    [299, 'A new file must be given an alias.'],
    [300, 'A device opened automatically cannot notify.'],
    [301, 'The device does not take a file name.'],
    [302, 'The command is not applicable to this device.'],
    [303, 'A device opened automatically cannot take this command.'],
    [304, 'The command needs a file name.'],
    [305, 'There are characters after the end of the command.'],
    [306, 'The device is not installed.'],
    [307, 'The current directory could not be read.'],
    [308, 'The current directory could not be set.'],
    [309, 'The current drive could not be set.'],
    [310, 'The device or driver name is too long.'],
    [311, 'The device or driver name is too long.'],
    [312, 'The command needs an integer.'],
    [320, 'Every wave output device is in use.'],
    [321, 'The wave output device set is in use.'],
    [322, 'Every wave input device is in use.'],
    [323, 'The wave input device set is in use.'],
    [324, 'No wave output device can play the file.'],
    [325, 'No wave input device can record.'],
    [326, 'No wave output device can play the file\'s format.'],
    [327, 'The wave output device set cannot play the file\'s format.'],
    [328, 'No wave input device can record the format.'],
    [329, 'The wave input device set cannot record the format.'],
    [336, 'The file\'s time division does not suit the sequencer.'],
    [337, 'The MIDI port is in use.'],
    [338, 'The MIDI port does not exist.'],
    [339, 'The MIDI map names a device that is not there.'],
    [340, 'The MIDI port reported an error.'],
    [341, 'The sequencer could not get a timer.'],
    [342, 'No MIDI port is set.'],
    [343, 'There is no MIDI device to play on.'],
    [346, 'There is no window to show the display in.'],
    [347, 'The window could not be made.'],
    [348, 'The file could not be read.'],
    [349, 'The file could not be written.'],
    [350, 'The device identity could not be established.'],
]);


/** mciSendCommand's messages. */
const MCI_OPEN = 0x0803;
const MCI_CLOSE = 0x0804;
const MCI_PLAY = 0x0806;
const MCI_SEEK = 0x0807;
const MCI_INFO = 0x080a;
const MCI_GETDEVCAPS = 0x080b;
const MCI_SET = 0x080d;
const MCI_SYSINFO = 0x0810;
const MCI_STATUS = 0x0814;
/** The messages that are their verb, their block read for the callback alone. */
const PLAIN_VERBS = new Map([[MCI_CLOSE, 'close'], [0x0808, 'stop'], [0x0809, 'pause'],
    [0x0830, 'cue'], [0x0855, 'resume']]);

/** The flags of every message, then each message's own. */
const MCI_NOTIFY = 0x1;
const MCI_WAIT = 0x2;
const MCI_FROM = 0x4;
const MCI_TO = 0x8;
const MCI_SEEK_TO_START = 0x100;
const MCI_SEEK_TO_END = 0x200;
const MCI_OPEN_SHAREABLE = 0x100;
const MCI_OPEN_ELEMENT = 0x200;
const MCI_OPEN_ALIAS = 0x400;
const MCI_OPEN_TYPE_ID = 0x1000;
const MCI_OPEN_TYPE = 0x2000;
const MCI_INFO_PRODUCT = 0x100;
const MCI_INFO_FILE = 0x200;
const MCI_SYSINFO_QUANTITY = 0x100;
const MCI_SYSINFO_OPEN = 0x200;
const MCI_SYSINFO_NAME = 0x400;
const MCI_SYSINFO_INSTALLNAME = 0x800;
const MCI_SET_TIME_FORMAT = 0x400;
const MCI_SET_AUDIO = 0x800;
/** What MCI_SET changes of a waveaudio device, by flag: the keyword, and the block's field. */
const WAVE_SETTINGS = /** @type {const} */ ([[0x20000, 'channels', 'nChannels'],
    [0x40000, 'samplespersec', 'nSamplesPerSec'], [0x80000, 'bytespersec', 'nAvgBytesPerSec'],
    [0x100000, 'alignment', 'nBlockAlign'], [0x200000, 'bitspersample', 'wBitsPerSample']]);

/** The parameter blocks, byte-packed at either width as mmsystem.h declares them. */
const PACKED = { pack: 1 };
/** @type {(readonly [string, 'ptr'])} */
const CALLBACK = ['dwCallback', 'ptr'];
const openBlock = struct([CALLBACK, ['wDeviceID', 'u32'], ['lpstrDeviceType', 'ptr'],
    ['lpstrElementName', 'ptr'], ['lpstrAlias', 'ptr']], PACKED);
const playBlock = struct([CALLBACK, ['dwFrom', 'u32'], ['dwTo', 'u32']], PACKED);
const seekBlock = struct([CALLBACK, ['dwTo', 'u32']], PACKED);
const statusBlock = struct([CALLBACK, ['dwReturn', 'ptr'], ['dwItem', 'u32'], ['dwTrack', 'u32']],
    PACKED);
const capsBlock = struct([CALLBACK, ['dwReturn', 'u32'], ['dwItem', 'u32']], PACKED);
const infoBlock = struct([CALLBACK, ['lpstrReturn', 'ptr'], ['dwRetSize', 'u32']], PACKED);
const sysinfoBlock = struct([CALLBACK, ['lpstrReturn', 'ptr'], ['dwRetSize', 'u32'],
    ['dwNumber', 'u32'], ['wDeviceType', 'u32']], PACKED);
const setBlock = struct([CALLBACK, ['dwTimeFormat', 'u32'], ['dwAudio', 'u32'], ['wInput', 'u32'],
    ['wOutput', 'u32'], ['wFormatTag', 'u16'], [null, 'u16'], ['nChannels', 'u16'], [null, 'u16'],
    ['nSamplesPerSec', 'u32'], ['nAvgBytesPerSec', 'u32'], ['nBlockAlign', 'u16'], [null, 'u16'],
    ['wBitsPerSample', 'u16'], [null, 'u16']], PACKED);

/** What a block says as a number and a string says as a word. */
const NUMBERS = new Map([['not ready', 524], ['stopped', 525], ['playing', 526],
    ['recording', 527], ['seeking', 528], ['paused', 529], ['open', 530], ['milliseconds', 0],
    ['bytes', 8], ['samples', 9], ['true', 1], ['false', 0],
    ...DEVICE_TYPES.map((type, at)=>/** @type {[string, number]} */ (
        [type, MCI_DEVTYPE_FIRST + at]))]);
/** MCI_STATUS's and MCI_GETDEVCAPS's items, by dwItem: from 1, a wave device's from 0x4001. */
const STATUS_ITEMS = [['length', 'position', 'number of tracks', 'mode', 'media present',
    'time format', 'ready', 'current track'], ['input', 'output', 'format tag', 'channels',
    'samplespersec', 'bytespersec', 'alignment', 'bitspersample', 'level']];
const CAPABILITY_ITEMS = [['can record', 'has audio', 'has video', 'device type', 'uses files',
    'compound device', 'can eject', 'can play', 'can save'], ['inputs', 'outputs']];

/** The characters of a command string, of a file's name and of a device's that are read. */
const COMMAND = 1024;
const FILE_NAME = 260;
const DEVICE_NAME = 128;

/**
 * @typedef {Object} MciCallsHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {Parameters<typeof createMci>[0]['drivers']} drivers
 * @property {Parameters<typeof createMci>[0]['post']} [post]
 * @property {(address: number, room: number, text: string, wide: boolean) => void} writeText
 *           A string into a caller's buffer of that many characters, cut to fit.
 * @property {(api: string, detail: string) => void} [divergence]
 */

/** @param {MciCallsHost} host */
export function createMciCalls({ guest, drivers, post, writeText, divergence }){
    const mci = createMci({ drivers, ...post ? { post } : {} });
    const width = guest.pointerSize;

    /** @param {number} address @param {boolean} wide @param {number} limit  characters */
    const textAt = (address, wide, limit)=>(address === 0 ? ''
        : guest.text(address, wide, wide ? limit * 2 : limit));

    /**
     * An answer's text into the caller's buffer; an error empties it. Of an answer
     * that must fit, one that does not leaves the buffer alone.
     *
     * @param {import('./mci.js').Answer} answer
     * @param {number} buffer @param {number} room @param {boolean} wide
     */
    const reply = ({ error, text = '', mustFit = false }, buffer, room, wide)=>{
        if (error === 0 && mustFit && (buffer === 0 || room <= text.length))
        {
            return MCIERR.PARAM_OVERFLOW;
        }
        writeText(buffer, room, error === 0 ? text : '', wide);
        return error;
    };

    /**
     * mciSendString. A command a driver answers later - an open reads the file, a
     * `play ... wait` lasts the sound or the film - keeps the calling thread
     * waiting for it, as on Windows.
     *
     * @param {boolean} wide
     */
    const sendString = wide=>({
        argBytes: 16,
        /** @param {number[]} args */
        handler: ([command, buffer, room, callback])=>then(
            mci.send(mciWords(textAt(command, wide, COMMAND)), callback),
            answer=>reply(answer, buffer, room >>> 0, wide)),
    });

    /**
     * MCI_OPEN: the type by name or id, the element, the alias.
     *
     * @param {number} at @param {number} flags @param {boolean} wide @param {string[]} tail
     */
    const open = (at, flags, wide, tail)=>{
        const block = openBlock.at(width);
        const typeAt = guest.ptr(at + block.lpstrDeviceType);
        const type = (flags & MCI_OPEN_TYPE) === 0 ? null : (flags & MCI_OPEN_TYPE_ID) === 0
            ? textAt(typeAt, wide, DEVICE_NAME)
            : DEVICE_TYPES[typeAt % 0x10000 - MCI_DEVTYPE_FIRST] ?? '';
        const element = (flags & MCI_OPEN_ELEMENT) === 0 ? null
            : textAt(guest.ptr(at + block.lpstrElementName), wide, FILE_NAME) || 'new';
        const name = element ?? type;
        if (name === null || type === '')
        {
            return name === null ? MCIERR.MISSING_DEVICE_NAME : MCIERR.INVALID_DEVICE_NAME;
        }
        return then(mci.send(['open', name, ...type !== null && element !== null ? ['type', type]
            : [], ...(flags & MCI_OPEN_ALIAS) === 0 ? []
            : ['alias', textAt(guest.ptr(at + block.lpstrAlias), wide, DEVICE_NAME)],
        ...(flags & MCI_OPEN_SHAREABLE) === 0 ? [] : ['shareable'], ...tail],
        guest.u32(at)), ({ error, text })=>{
            if (error === 0)
            {
                guest.set32(at + block.wDeviceID, Number(text));
            }
            return error;
        });
    };

    /**
     * MCI_SYSINFO: a quantity into the DWORD lpstrReturn points at, a name into the
     * characters there.
     *
     * @param {string} device  the name of the one asked of, `all` or an alias
     * @param {number} at @param {number} flags @param {boolean} wide @param {string[]} tail
     */
    const sysinfo = (device, at, flags, wide, tail)=>{
        const block = sysinfoBlock.at(width);
        const quantity = (flags & MCI_SYSINFO_QUANTITY) !== 0;
        const item = quantity ? ['quantity'] : (flags & MCI_SYSINFO_NAME) !== 0
            ? ['name', String(guest.u32(at + block.dwNumber))]
            : (flags & MCI_SYSINFO_INSTALLNAME) !== 0 ? ['installname'] : [];
        const subject = device === 'all' || item[0] === 'installname' ? device
            : DEVICE_TYPES[guest.u32(at + block.wDeviceType) - MCI_DEVTYPE_FIRST] ?? '';
        const buffer = guest.ptr(at + block.lpstrReturn);
        const room = guest.u32(at + block.dwRetSize);
        return then(mci.send(['sysinfo', subject, ...item,
            ...(flags & MCI_SYSINFO_OPEN) !== 0 ? ['open'] : [], ...tail], guest.u32(at)), answer=>{
            if (!quantity || answer.error !== 0)
            {
                return reply(answer, answer.error === 0 ? buffer : 0, room, wide);
            }
            if (buffer === 0 || room < 4)
            {
                return MCIERR.PARAM_OVERFLOW;
            }
            guest.set32(buffer, Number(answer.text));
            return 0;
        });
    };

    /**
     * What MCI_SET changes, as `set` names it.
     *
     * @param {number} at @param {number} flags
     */
    const settings = (at, flags)=>{
        const block = setBlock.at(width);
        /** @type {string[]} */
        const words = [];
        if ((flags & MCI_SET_TIME_FORMAT) !== 0)
        {
            words.push('time', 'format', String(guest.u32(at + block.dwTimeFormat)));
        }
        if ((flags & MCI_SET_AUDIO) !== 0)
        {
            words.push('audio');
        }
        for (const [flag, keyword, field] of WAVE_SETTINGS)
        {
            if ((flags & flag) !== 0)
            {
                const wide = field === 'nSamplesPerSec' || field === 'nAvgBytesPerSec';
                words.push(keyword, String((wide ? guest.u32 : guest.u16)(at + block[field])));
            }
        }
        return words;
    };

    /**
     * A message to a device, its words after the device's name; null for one with
     * no command here.
     *
     * @param {number} message @param {number} at @param {number} flags
     * @returns {string[] | null}  the verb first
     */
    const wordsOf = (message, at, flags)=>{
        const plain = PLAIN_VERBS.get(message);
        if (plain)
        {
            return [plain];
        }
        switch (message)
        {
            case MCI_PLAY: {
                const block = playBlock.at(width);
                const bound = (/** @type {number} */ flag, /** @type {string} */ keyword,
                    /** @type {number} */ offset)=>
                    ((flags & flag) !== 0 ? [keyword, String(guest.u32(at + offset))] : []);
                return ['play', ...bound(MCI_FROM, 'from', block.dwFrom),
                    ...bound(MCI_TO, 'to', block.dwTo)];
            }
            case MCI_SEEK:
                return ['seek', 'to', (flags & MCI_SEEK_TO_START) !== 0 ? 'start'
                    : (flags & MCI_SEEK_TO_END) !== 0 ? 'end'
                        : (flags & MCI_TO) !== 0
                            ? String(guest.u32(at + seekBlock.at(width).dwTo)) : ''];
            case MCI_SET:
                return ['set', ...settings(at, flags)];
            default:
                return null;
        }
    };

    /**
     * mciSendCommand in either width: `dwRetSize` counts characters.
     *
     * @param {boolean} wide
     */
    const sendCommand = wide=>({
        /** @param {number[]} args */
        handler: ([id, message, flags, at])=>{
            const what = message >>> 0;
            const tail = [...(flags & MCI_NOTIFY) !== 0 ? ['notify'] : [],
                ...(flags & MCI_WAIT) !== 0 ? ['wait'] : []];
            const all = id >>> 0 === MCI_ALL_DEVICE_ID;
            const device = all ? 'all' : mci.device(id >>> 0)?.alias;
            if (device === undefined && what !== MCI_OPEN && what !== MCI_SYSINFO)
            {
                return MCIERR.INVALID_DEVICE_ID;
            }
            // Only a verb with nothing to say but whom to notify goes without its block.
            const bare = PLAIN_VERBS.has(what) || ((what === MCI_PLAY || what === MCI_SEEK)
                && (flags & (MCI_FROM | MCI_TO)) === 0);
            if (at === 0 && !bare)
            {
                return MCIERR.NULL_PARAMETER_BLOCK;
            }
            const callback = at === 0 ? 0 : guest.u32(at);
            const name = device ?? '';
            /** @param {string[]} words */
            const send = words=>mci.send([words[0], name, ...words.slice(1), ...tail], callback);
            switch (what)
            {
                case MCI_OPEN:
                    return open(at, flags, wide, tail);
                case MCI_SYSINFO:
                    return sysinfo(name, at, flags, wide, tail);
                case MCI_STATUS:
                case MCI_GETDEVCAPS: {
                    const status = what === MCI_STATUS;
                    const block = (status ? statusBlock : capsBlock).at(width);
                    const item = guest.u32(at + block.dwItem);
                    const items = status ? STATUS_ITEMS : CAPABILITY_ITEMS;
                    const words = items[item >>> 14]?.[(item & 0x3fff) - 1];
                    return words === undefined ? MCIERR.UNSUPPORTED_FUNCTION : then(
                        send([status ? 'status' : 'capability', ...words.split(' ')]),
                        ({ error, text = '' })=>{
                            const value = NUMBERS.get(text) ?? (Number.parseInt(text, 10) || 0);
                            if (error === 0 && status)
                            {
                                guest.setPtr(at + block.dwReturn, value);
                            }
                            else if (error === 0)
                            {
                                guest.set32(at + block.dwReturn, value);
                            }
                            return error;
                        });
                }
                case MCI_INFO: {
                    const block = infoBlock.at(width);
                    const item = (flags & MCI_INFO_PRODUCT) !== 0 ? 'product'
                        : (flags & MCI_INFO_FILE) !== 0 ? 'file' : '';
                    return item === '' ? MCIERR.UNRECOGNIZED_KEYWORD : then(send(['info', item]),
                        answer=>reply(answer, answer.error === 0
                            ? guest.ptr(at + block.lpstrReturn) : 0,
                        guest.u32(at + block.dwRetSize), wide));
                }
                default: {
                    const words = wordsOf(what, at, flags);
                    if (words === null)
                    {
                        divergence?.('mciSendCommand', `message 0x${what.toString(16)} is refused`);
                        return MCIERR.UNSUPPORTED_FUNCTION;
                    }
                    return then(send(words), ({ error })=>error);
                }
            }
        },
    });

    /** @param {string} sig @param {boolean} wide */
    const deviceId = (sig, wide)=>({
        sig,
        /** @param {number[]} args */
        handler: ([name])=>mci.deviceId(textAt(name, wide, DEVICE_NAME)),
    });

    /** An element id belongs to a device that opened it by one, and none does. @param {string} sig */
    const elementId = sig=>({ sig, handler: ()=>0 });

    /**
     * TRUE with the text of an MCI error, cut to the buffer; FALSE, and the
     * buffer left alone, for a code MCI has no text for.
     *
     * @param {boolean} wide
     */
    const errorString = wide=>({
        argBytes: 12,
        /** @param {number[]} args */
        handler: ([error, buffer, room])=>{
            const text = MCI_ERROR_TEXT.get(error >>> 0);
            if (text === undefined || !buffer)
            {
                return 0;
            }
            writeText(buffer, room, text, wide);
            return 1;
        },
    });

    return {
        mciSendCommandA: signed('MCIERROR mciSendCommandA(MCIDEVICEID IDDevice, UINT uMsg, '
            + 'DWORD_PTR fdwCommand, DWORD_PTR dwParam)', sendCommand(false)),
        mciSendCommandW: signed('MCIERROR mciSendCommandW(MCIDEVICEID IDDevice, UINT uMsg, '
            + 'DWORD_PTR fdwCommand, DWORD_PTR dwParam)', sendCommand(true)),
        mciSendStringA: signed('MCIERROR mciSendStringA(LPCSTR lpszCommand, '
            + 'LPSTR lpszReturnString, UINT cchReturn, HWND hwndCallback)', sendString(false)),
        mciSendStringW: signed('MCIERROR mciSendStringW(LPCWSTR lpszCommand, '
            + 'LPWSTR lpszReturnString, UINT cchReturn, HWND hwndCallback)', sendString(true)),
        mciGetDeviceIDA: deviceId('MCIDEVICEID mciGetDeviceIDA(LPCSTR pszDevice)', false),
        mciGetDeviceIDW: deviceId('MCIDEVICEID mciGetDeviceIDW(LPCWSTR pszDevice)', true),
        mciGetDeviceIDFromElementIDA: elementId(
            'MCIDEVICEID mciGetDeviceIDFromElementIDA(DWORD dwElementID, LPCSTR lpstrType)'),
        mciGetDeviceIDFromElementIDW: elementId(
            'MCIDEVICEID mciGetDeviceIDFromElementIDW(DWORD dwElementID, LPCWSTR lpstrType)'),
        mciGetErrorStringA: signed('BOOL mciGetErrorStringA(MCIERROR mcierr, LPSTR pszText, '
            + 'UINT cchText)', errorString(false)),
        mciGetErrorStringW: signed('BOOL mciGetErrorStringW(MCIERROR mcierr, LPWSTR pszText, '
            + 'UINT cchText)', errorString(true)),
    };
}
