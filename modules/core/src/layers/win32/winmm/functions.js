/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * winmm - the multimedia surface: a millisecond clock, wave audio, and the
 * device families this build does not have.
 *
 * Two things here carry weight and the rest is honest refusal.
 *
 * The clock is the first. `timeGetTime` is what a frame loop reads to decide
 * how much the world moved, and it has to be the same clock everything else in
 * this engine reads. Answering from the host's clock would let a program time
 * an interval with one clock and read it with another, and then disagree with
 * itself about how long its own frame took.
 *
 * The second is the wave-out queue. A program hands the system PCM in buffers
 * and learns that one is spent by watching a flag in a structure it owns; it
 * refills on that signal and on nothing else. So the flags are the contract,
 * not the sound: a buffer that never comes back stalls the program, and one
 * that comes back the instant it was written makes it spin. They are driven
 * here by a play cursor, and where that cursor comes from is the difference
 * between sound and the appearance of it. Given a real output the cursor is
 * what the device has consumed, so the flags a program watches and the sound a
 * person hears are the same fact. Given none it advances against the guest's
 * clock at the format's own byte rate -- which is what a device would do, keeps
 * a program running at the right speed, and produces silence.
 *
 * Everything else reports what is true: there are no midi, mixer, aux, joystick
 * or recording devices, and opening one fails the way it fails on a machine
 * that has none. A program handles that. Inventing a device it can write to and
 * hear nothing from would not be handled at all.
 */

import { keepWave } from './wave.js';
import { MAX_PERIOD } from './timers.js';
import { SOUND_ADAPTER_NAME, SOUND_DEVICE_INTERFACE } from '../devices.js';
import { createMciVideo } from './mci-video.js';
import { lowDword, wholeAddress } from '../common/pointers.js';
import { bufferPort, guestFields, verifyGuestRange, writeMade } from '../../../system/port.js';
import { namesOf, partsOf, signed } from '../../../system/signature.js';
import { withGuestBytes } from '../common/guest.js';
import { struct } from '../../../system/layout.js';

/** Success, and the errors a caller distinguishes. */
const MMSYSERR_NOERROR = 0;
const MMSYSERR_ERROR = 1;
const MMSYSERR_BADDEVICEID = 2;
const MMSYSERR_INVALHANDLE = 5;
const MMSYSERR_NODRIVER = 6;
const MMSYSERR_NOTSUPPORTED = 8;
const MMSYSERR_BADERRNUM = 9;
const MMSYSERR_INVALPARAM = 11;
const WAVERR_STILLPLAYING = 33;
const WAVERR_UNPREPARED = 34;
const TIMERR_NOCANDO = 97;

/**
 * What the error-text calls say for the codes every device family shares. The
 * wording is this build's own; a program shows it to a person and compares
 * nothing against it.
 */
const SHARED_ERROR_TEXT = new Map([
    [0, 'The specified command was carried out.'],
    [1, 'An unspecified error occurred.'],
    [2, 'The device identifier is out of range for this system.'],
    [3, 'The driver could not be enabled.'],
    [4, 'The device is already in use.'],
    [5, 'The device handle is not valid.'],
    [6, 'No driver is installed for this device.'],
    [7, 'There is not enough memory for this operation.'],
    [8, 'The driver does not support this function.'],
    [9, 'The error number is not one this system knows.'],
    [10, 'A flag passed to the function is not valid.'],
    [11, 'A parameter passed to the function is not valid.'],
    [12, 'The handle is in use by another thread.'],
    [13, 'The alias is not one this system knows.'],
    [14, 'The registry database is damaged.'],
    [15, 'The registry key was not found.'],
    [16, 'The registry could not be read.'],
    [17, 'The registry could not be written.'],
    [18, 'The registry entry could not be deleted.'],
    [19, 'The registry value was not found.'],
    [20, 'The driver does not call back.'],
    [21, 'There is more data to return.'],
]);

/** The wave calls' codes: the shared ones and WAVERR_BASE's. */
const WAVE_ERROR_TEXT = new Map([
    ...SHARED_ERROR_TEXT,
    [32, 'The device does not support this wave format.'],
    [33, 'The device is still playing its buffers.'],
    [34, 'The wave header has not been prepared.'],
    [35, 'The device is synchronous and was not opened to allow that.'],
]);

/** The MIDI calls' codes: the shared ones and MIDIERR_BASE's. */
const MIDI_ERROR_TEXT = new Map([
    ...SHARED_ERROR_TEXT,
    [64, 'The MIDI header has not been prepared.'],
    [65, 'The MIDI device is still playing its buffers.'],
    [66, 'There is no MIDI map to use.'],
    [67, 'The MIDI port is still sending data to the device.'],
    [68, 'The MIDI device the setup names is not present.'],
    [69, 'The MIDI setup is not valid.'],
    [70, 'The operation is not possible in the mode the device was opened in.'],
    [71, 'The MIDI message is not to be passed on.'],
]);

/** MCI's error space begins above the shared one. */
const MCIERR_INVALID_DEVICE_ID = 257;
const MCIERR_UNRECOGNIZED_COMMAND = 261;
const MCIERR_INVALID_DEVICE_NAME = 263;
const MCIERR_CANNOT_LOAD_DRIVER = 266;
const MCIERR_MISSING_COMMAND_STRING = 267;
const MCIERR_CANNOT_USE_ALL = 279;
const MCIERR_EXTENSION_NOT_FOUND = 281;
const MCIERR_OUTOFRANGE = 282;
const MCIERR_MISSING_DEVICE_NAME = 292;
const MCIERR_NULL_PARAMETER_BLOCK = 297;

/** The id `all` names: every open device at once. */
const MCI_ALL_DEVICE_ID = 0xffffffff;

/**
 * mciGetDeviceID's answer for a name no device of the video driver
 * (`mci-video.js`) has: only `all` names one.
 *
 * @param {string} name
 */
const deviceIdOf = name=>(name.trim().toLowerCase() === 'all' ? MCI_ALL_DEVICE_ID : 0);

/**
 * The MCI device types Windows registers a driver for. Naming one opens that
 * driver, and there being no hardware behind it here is what makes it fail
 * to load -- the answer a machine with no CD drive gives for `cdaudio`.
 */
const MCI_DEVICE_TYPES = new Set([
    'animation', 'avivideo', 'cdaudio', 'dat', 'digitalvideo', 'mpegvideo', 'other',
    'overlay', 'scanner', 'sequencer', 'vcr', 'videodisc', 'waveaudio',
]);

/** The file extensions a registered MCI driver would open by itself. */
const MCI_EXTENSIONS = new Set([
    'aif', 'aifc', 'aiff', 'asf', 'au', 'avi', 'cda', 'm1v', 'mid', 'midi', 'mp2', 'mp3',
    'mpa', 'mpe', 'mpeg', 'mpg', 'rmi', 'snd', 'wav', 'wma', 'wmv',
]);

/** The command verbs MCI's parser knows, for any device. */
const MCI_COMMANDS = new Set([
    'break', 'capability', 'capture', 'close', 'configure', 'copy', 'cue', 'cut', 'delete',
    'escape', 'freeze', 'info', 'list', 'load', 'monitor', 'open', 'paste', 'pause', 'play',
    'put', 'quality', 'realize', 'record', 'reserve', 'restore', 'resume', 'save', 'seek',
    'set', 'setaudio', 'setvideo', 'signal', 'sound', 'spin', 'status', 'step', 'stop',
    'sysinfo', 'undo', 'unfreeze', 'update', 'where', 'window',
]);

/** mmsystem.h packs it to a byte, which at 64 bits shows. */
const MCI_OPEN_PARMS = struct([['dwCallback', 'uptr'], ['wDeviceID', 'u32'],
    ['lpstrDeviceType', 'ptr'], ['lpstrElementName', 'ptr'], ['lpstrAlias', 'ptr']], { pack: 1 });
/** MCI_OPEN, its flags, and the device-type ids MCI_OPEN_TYPE_ID names. */
const MCI_OPEN = 0x0803;
const MCI_OPEN_ELEMENT = 0x0200;
const MCI_OPEN_TYPE_ID = 0x1000;
const MCI_OPEN_TYPE = 0x2000;
const MCI_DEVTYPE_FIRST = 0x0201;
const MCI_DEVTYPE_LAST = 0x020b;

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

/**
 * What opening an MCI device or file answers on a machine that has none: a
 * type a driver is registered for, or a file of an extension one opens, fails
 * to load its driver; anything else names no device at all. A `type!element`
 * name is its type.
 *
 * @param {string} name
 */
const openFailure = name=>{
    const lower = name.toLowerCase();
    const type = lower.includes('!') ? lower.slice(0, lower.indexOf('!')) : lower;
    if (MCI_DEVICE_TYPES.has(type))
    {
        return MCIERR_CANNOT_LOAD_DRIVER;
    }
    const dot = lower.lastIndexOf('.');
    if (dot > Math.max(lower.lastIndexOf('\\'), lower.lastIndexOf('/')))
    {
        return MCI_EXTENSIONS.has(lower.slice(dot + 1))
            ? MCIERR_CANNOT_LOAD_DRIVER : MCIERR_EXTENSION_NOT_FOUND;
    }
    return MCIERR_INVALID_DEVICE_NAME;
};

/**
 * A command string's words, quotes taken off.
 *
 * @param {string} command
 */
const mciWords = command=>(command.trim().match(/"[^"]*"|\S+/g) ?? [])
    .map(word=>word.replace(/^"(.*)"$/, '$1'));

/**
 * mciSendString's answer and the text it returns, for a command no device of
 * the video driver (`mci-video.js`) takes: there is no other driver here, so
 * every command that needs a device opens one first, as the string interface
 * does for a device named by type or file -- and that open is where it fails.
 * Closing everything and counting devices are the two things that succeed.
 *
 * @param {string} command
 * @returns {{ error: number, text: string }}
 */
const mciString = command=>{
    const words = mciWords(command);
    if (words.length === 0)
    {
        return { error: MCIERR_MISSING_COMMAND_STRING, text: '' };
    }
    const verb = words[0].toLowerCase();
    const device = words[1];
    const rest = words.slice(2).map(word=>word.toLowerCase());
    if (!MCI_COMMANDS.has(verb))
    {
        return { error: MCIERR_UNRECOGNIZED_COMMAND, text: '' };
    }
    if (device === undefined)
    {
        return { error: MCIERR_MISSING_DEVICE_NAME, text: '' };
    }
    const all = device.toLowerCase() === 'all';
    if (verb === 'sysinfo')
    {
        return rest.includes('quantity')
            ? { error: 0, text: '0' }
            : { error: MCIERR_OUTOFRANGE, text: '' };
    }
    if (verb === 'close')
    {
        return { error: all ? 0 : MCIERR_INVALID_DEVICE_NAME, text: '' };
    }
    if (all)
    {
        return { error: MCIERR_CANNOT_USE_ALL, text: '' };
    }
    const type = verb === 'open' ? rest.indexOf('type') : -1;
    return {
        error: openFailure(type >= 0 && words[type + 3] !== undefined ? words[type + 3] : device),
        text: '',
    };
};

/** joyGetDevCaps/joyGetPosEx on an id no device answers to. */
const JOYERR_PARMS = 165;
const JOYERR_NOERROR = 0;

/**
 * WAVEHDR, the structure the caller owns and this reads and writes in place.
 *
 * `dwFlags` is the whole conversation: the caller sets nothing in it, and reads
 * WHDR_DONE to learn a buffer is spent.
 */
const WAVEHDR = Object.freeze({
    lpData: 0,
    dwBufferLength: 4,
    dwBytesRecorded: 8,
    dwUser: 12,
    dwFlags: 16,
    dwLoops: 20,
    lpNext: 24,
    reserved: 28,
    size: 32,
});

const WHDR_DONE = 0x00000001;
const WHDR_PREPARED = 0x00000002;
const WHDR_INQUEUE = 0x00000010;

/** WAVEFORMATEX. Only the byte rate matters here, but it is read where it is. */
const WAVEFORMATEX = Object.freeze({
    wFormatTag: 0,
    nChannels: 2,
    nSamplesPerSec: 4,
    nAvgBytesPerSec: 8,
    nBlockAlign: 12,
    wBitsPerSample: 14,
    cbSize: 16,
    size: 18,
});

/**
 * WAVEOUTCAPSA. MMVERSION is a UINT in Win32, not the WORD it was in 16-bit
 * Windows: the version takes four bytes and the name starts at 8, and a name
 * at 6 reads back to a caller two characters short.
 */
const WAVEOUTCAPS = Object.freeze({
    wMid: 0,
    wPid: 2,
    vDriverVersion: 4,
    szPname: 8,
    szPnameLength: 32,
    dwFormats: 40,
    wChannels: 44,
    wReserved1: 46,
    dwSupport: 48,
    size: 52,
});

/** WAVEOUTCAPSW: the name is 32 WCHARs, which moves everything after it. */
const WAVEOUTCAPSW = Object.freeze({
    szPname: 8,
    dwFormats: 72,
    wChannels: 76,
    dwSupport: 80,
    size: 84,
});

/**
 * Below this nothing is ever mapped, so a structure pointer there is one the
 * caller got wrong: the capability calls refuse it, as winmm's wave tests
 * expect of NULL and of 1, rather than write into it.
 */
const NEVER_MAPPED = 0x10000;

/** What the one wave-out device calls itself. */
const WAVE_OUT_NAME = SOUND_ADAPTER_NAME;

/** The driver messages a program sends through waveOutMessage and waveInMessage. */
/** WAVE_MAPPER as a UINT: the device the mapper chooses. */
const WAVE_MAPPER = 0xffffffff;
const DRV_QUERYMAPPABLE = 0x0805;
const DRV_QUERYDEVICEINTERFACE = 0x080c;
const DRV_QUERYDEVICEINTERFACESIZE = 0x080d;
const DRVM_MAPPER_PREFERRED_GET = 0x2015;
const DRVM_MAPPER_CONSOLEVOICECOM_GET = 0x2017;

/** The formats claimed: 44.1 kHz and 22.05 kHz, mono and stereo, 8 and 16 bit. */
const WAVE_FORMATS = 0x00000f00 | 0x000000f0;

/**
 * WAVECAPS_VOLUME | WAVECAPS_SAMPLEACCURATE. One level for both channels, not
 * WAVECAPS_LRVOLUME: a track has a single gain, and a device without separate
 * left and right control is documented to take the low word of a volume.
 */
const WAVE_SUPPORT = 0x0004 | 0x0020;

/** How the caller asked to be told. The low word of the flags is unrelated. */
const CALLBACK_TYPEMASK = 0x00070000;

/**
 * The one form that is not host-side bookkeeping: it runs guest code, so it can
 * only be delivered from somewhere a guest thread is stopped. Named here rather
 * than left to `notify` because deferring it is this file's decision -- see
 * `tick`.
 */
const CALLBACK_FUNCTION = 0x00030000;

/**
 * What a wave-out device says about itself. A window form is posted one of
 * these, a callback form is called with it, an event form ignores it and is
 * signalled.
 */
const MM_WOM_OPEN = 0x03bb;
const MM_WOM_CLOSE = 0x03bc;
const MM_WOM_DONE = 0x03bd;

const WAVERR_BADFORMAT = 32;
const WAVE_FORMAT_PCM = 1;
const WAVE_FORMAT_IEEE_FLOAT = 3;
const WAVE_FORMAT_ALAW = 6;
const WAVE_FORMAT_MULAW = 7;
/** waveOutOpen's flags: only asked whether it would open; no conversion through the mapper. */
const WAVE_FORMAT_QUERY = 0x0001;
const WAVE_FORMAT_DIRECT = 0x0008;
const WAVE_FORMAT_EXTENSIBLE = 0xfffe;
/** The tail every KSDATAFORMAT_SUBTYPE GUID for a plain tag ends in, after its tag word. */
const SUBTYPE_TAIL = [0x00, 0x00, 0x10, 0x00, 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71];

/**
 * A wave format as waveOutOpen judges it, by the rules Windows applies: a
 * plain tag is PCM, float, A-law or mu-law with at most two channels; an
 * extensible one names its sub-format and holds the whole extension. Then
 * the header's arithmetic, then the sample widths a device takes -- 8, 16,
 * 24 and 32-bit PCM (24 valid in 32 too) and 32-bit float. A-law and mu-law
 * are the mapper's to convert, so a stream asked to go straight to the
 * device (WAVE_FORMAT_DIRECT) cannot have them, and a width no device has is
 * there MMSYSERR_INVALPARAM where the mapper says WAVERR_BADFORMAT.
 *
 * @param {Uint8Array | import('../../../system/port.js').GuestFields} header
 * @param {boolean} direct
 * @returns {{ result: number, tag: number, bits: number, valid: number }}
 */
export function judgeWaveFormat(header, direct){
    const view = header instanceof Uint8Array
        ? new DataView(header.buffer, header.byteOffset, header.byteLength) : header;
    const fieldWord = (/** @type {number} */ at)=>at + 2 <= view.byteLength
        ? view.getUint16(at, true) : 0;
    const fieldDword = (/** @type {number} */ at)=>at + 4 <= view.byteLength
        ? view.getUint32(at, true) : 0;
    const plain = fieldWord(0);
    const channels = fieldWord(2);
    const rate = fieldDword(4);
    const average = fieldDword(8);
    const block = fieldWord(12);
    const bits = fieldWord(14);
    const extensible = plain === WAVE_FORMAT_EXTENSIBLE;
    const bad = (/** @type {number} */ result)=>({ result, tag: plain, bits, valid: bits });
    let tag = plain;
    let valid = bits;
    if (extensible)
    {
        if (fieldWord(16) < 22)
        {
            return bad(WAVERR_BADFORMAT);
        }
        valid = fieldWord(18);
        const sub = fieldDword(24);
        tag = view.byteLength >= 28 + SUBTYPE_TAIL.length && sub <= 0xffff
            && SUBTYPE_TAIL.every((byte, index)=>view.getUint8(28 + index) === byte)
            ? sub : -1;
    }
    else if (![WAVE_FORMAT_PCM, WAVE_FORMAT_IEEE_FLOAT, WAVE_FORMAT_ALAW, WAVE_FORMAT_MULAW]
        .includes(plain) || channels > 2)
    {
        return bad(WAVERR_BADFORMAT);
    }
    /** @param {number} result */
    const answer = result=>({ result, tag, bits, valid });
    if (channels === 0 || rate === 0 || block !== Math.floor(channels * bits / 8))
    {
        return answer(WAVERR_BADFORMAT);
    }
    if (extensible && average !== block * rate)
    {
        return answer(direct ? MMSYSERR_INVALPARAM : WAVERR_BADFORMAT);
    }
    if (tag === WAVE_FORMAT_PCM)
    {
        if (bits % 8 !== 0 || bits === 0 || (bits === 32 && (valid === 0 || valid > bits)))
        {
            return answer(WAVERR_BADFORMAT);
        }
        if (![8, 16, 24, 32].includes(bits))
        {
            return answer(direct ? MMSYSERR_INVALPARAM : WAVERR_BADFORMAT);
        }
        return answer(bits === 32 && valid === 24 ? MMSYSERR_NOERROR
            : valid !== bits ? WAVERR_BADFORMAT : MMSYSERR_NOERROR);
    }
    if (tag === WAVE_FORMAT_IEEE_FLOAT)
    {
        if (bits % 8 !== 0 || bits === 0 || valid === 0 || valid > bits)
        {
            return answer(WAVERR_BADFORMAT);
        }
        if (bits !== 32 && bits !== 64)
        {
            return answer(direct ? MMSYSERR_INVALPARAM : WAVERR_BADFORMAT);
        }
        return answer(bits !== 32 || valid !== bits ? WAVERR_BADFORMAT : MMSYSERR_NOERROR);
    }
    if (tag === WAVE_FORMAT_ALAW || tag === WAVE_FORMAT_MULAW)
    {
        return answer(direct || extensible || bits !== 8 || valid !== bits
            ? WAVERR_BADFORMAT : MMSYSERR_NOERROR);
    }
    return answer(WAVERR_BADFORMAT);
}

/**
 * One G.711 byte as the 16-bit sample it stands for: A-law's or mu-law's
 * eight-bit logarithmic code expanded (ITU-T G.711), which the mapper does
 * for a stream of either before the device sees it.
 *
 * @param {number} byte @param {boolean} alaw
 */
export function expandG711(byte, alaw){
    if (alaw)
    {
        const code = byte ^ 0x55;
        const exponent = (code >> 4) & 7;
        const mantissa = code & 0x0f;
        const magnitude = exponent === 0 ? (mantissa << 4) + 8
            : ((mantissa << 4) + 0x108) << (exponent - 1);
        return (code & 0x80) !== 0 ? magnitude : -magnitude;
    }
    const code = ~byte & 0xff;
    const exponent = (code >> 4) & 7;
    const magnitude = ((((code & 0x0f) << 3) + 0x84) << exponent) - 0x84;
    return (code & 0x80) !== 0 ? -magnitude : magnitude;
}

/** PlaySound's flags: where the sound is, and whether the call waits for it. */
const SND_ASYNC = 0x0001;
const SND_MEMORY = 0x0004;
const SND_LOOP = 0x0008;
const SND_FILENAME = 0x00020000;
const SND_RESOURCE = 0x00040004;

/** MMTIME's wType values. Milliseconds is 1, not 0 -- zero is no unit at all. */
const TIME_MS = 0x0001;
const TIME_SAMPLES = 0x0002;
const TIME_BYTES = 0x0004;
/** MMTIME: its unit, then a union whose largest member, the SMPTE time, is eight bytes. */
const MMTIME_SIZE = 12;

/**
 * @typedef {Object} WinmmHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {() => number} now
 *           Guest milliseconds since boot -- the same clock the rest of the
 *           engine reads, never the host's.
 * @property {(() => any) | undefined} [currentThread]
 *           Whose call is being answered. Read before anything is awaited: a
 *           notice delivered after one would otherwise go to whoever is on the
 *           processor then, and a callback built on a stranger's stack is a
 *           crash with no author.
 * @property {(notice: import('./notify.js').WaveNotice, thread?: any) =>
 *               void | Promise<any>} [notify]
 *           Tells the caller a buffer came back, through whichever of the
 *           window, thread, callback or event forms it asked for. Answering
 *           with a promise means guest code is running and the notice is not
 *           delivered until it settles. Absent in a build that cannot reach
 *           guest code; the flags still behave, and a program that polls them
 *           still works.
 * @property {(notice: import('./notify.js').WaveNotice) => void} [deliverDone]
 *           Runs a callback-form WOM_DONE on a thread of its own, the way the
 *           device's driver would, and never on the thread whose call retired
 *           the buffer. A build without one falls back to `notify`, which
 *           parks the caller and runs the callback on its stack -- and a
 *           program whose write path and callback take the same lock recurses
 *           there until the stack runs out.
 * @property {() => any} [output]
 *           Where the samples go. Handed down rather than reached for: the
 *           audio layer sits above this one and cannot be imported from here.
 *           Absent, or answering null, means there is nothing listening and the
 *           cursor falls back to the clock.
 * @property {() => any} [openOutput]
 *           The sound output made where it does not stand yet, at the program's
 *           first device: null where there is none (MMSYSERR_NODRIVER).
 * @property {(api: string, detail: string) => void} [divergence]
 *           Where a call that answers differently from Windows says so.
 * @property {ReturnType<typeof import('./timers.js').createTimerService>} [timers]
 *           The multimedia timer service (`timers.js`). Absent in a build
 *           that cannot run a thread: `timeSetEvent` then answers no timer.
 * @property {() => import('../quartz/graph.js').Film | null} [film]
 *           A film the filter graph's machinery plays, for MCI's video
 *           devices (`mci-video.js`). Absent, every film MCI is asked to open
 *           fails to load its driver, as on a machine without one.
 * @property {(key: number) => boolean} [keyDown]
 *           Whether a virtual key is held now: a film's break key.
 * @property {(bytes: number) => number} [allocate]  the process heap, where a sound
 *           PlaySound plays is kept while it plays
 * @property {(address: number) => void} [free]
 */


/**
 * Which ordinal is which export, for a program that links WINMM.dll by number.
 * Windows exports PlaySoundA a second time as ordinal 2, with no name.
 *
 * @type {Readonly<Record<number, string>>}
 */
export const WINMM_ORDINALS = Object.freeze({
    2: 'PlaySoundA',
});

/**
 * @param {WinmmHost} host
 */
export function createWinmmFunctions(host){
    const { guest } = host;

    /**
     * The mixer takes only what fits in its ring. Check the caller's full
     * request before reserving. Expansion may straddle an odd ring offset.
     * @param {any} track @param {number} at @param {number} length
     * @param {number} [companded]
     */
    const playBytes = (track, at, length, companded = 0)=>{
        if (!companded)
        {
            if (!track.writeMade)
            {
                return withGuestBytes(guest, at, length, bytes=>track.write(bytes));
            }
            verifyGuestRange(guest, at, length);
            return track.writeMade(length, guest.snapshot, at);
        }
        const samples = guestFields(guest, at, length);
        const alaw = companded === WAVE_FORMAT_ALAW;
        /**
         * @param {number} offset @param {number} bytes @param {Uint8Array} out @param {number} into
         */
        const expand = (offset, bytes, out, into)=>{
            let i = into;
            const end = into + bytes;
            let source = Math.floor(offset / 2);
            if (offset % 2)
            {
                out[i++] = expandG711(samples.getUint8(source++), alaw) >> 8;
            }
            while (i < end)
            {
                const value = expandG711(samples.getUint8(source++), alaw);
                out[i++] = value;
                if (i < end)
                {
                    out[i++] = value >> 8;
                }
            }
        };
        if (track.writeMade)
        {
            return track.writeMade(length * 2, expand);
        }
        // External sinks may expose only the original synchronous push API.
        let frames = 0;
        writeMade((_, part)=>{ frames += track.write(part); }, 0, length * 2,
            (part, offset)=>expand(offset, part.length, part, 0), 2);
        return frames;
    };
    /**
     * @typedef {Object} WaveOut
     * @property {number} handle
     * @property {number} bytesPerSecond
     * @property {number} callbackKind
     * @property {number} callbackTarget
     * @property {number | bigint} callbackInstance
     * @property {{ header: number, length: number }[]} queue
     * @property {number} playedBytes  Into the buffer at the head of the queue.
     * @property {number} position     Bytes played to the end since the open or the last reset.
     * @property {number} blockAlign   Bytes a sample frame takes, for TIME_SAMPLES.
     * @property {number} openedAs     The device id it was opened by, WAVE_MAPPER's included.
     * @property {number} sinceMs      When the cursor was last settled.
     * @property {boolean} paused
     * @property {any} track           The mixer's source, or null.
     * @property {number} trackBytes   Guest bytes the device had played last time.
     * @property {number} companded    WAVE_FORMAT_ALAW or _MULAW where the track is given the
     *                                 16-bit samples a byte expands to; 0 otherwise.
     * @property {import('./notify.js').WaveNotice[]} pending  Owed, not yet told.
     * @property {boolean} delivering  A flush() is walking `pending` right now.
     * @property {number} written      Buffers handed over, ever.
     * @property {number} retired      Of those, the ones handed back.
     * @property {number} bytesWritten
     * @property {number} bytesRetired
     */

    /** @type {Map<number, WaveOut>} */
    const devices = new Map();
    /** Handles start here, above every device id: one below it is an id. */
    const FIRST_HANDLE = 0x1000;
    let nextHandle = FIRST_HANDLE;

    /**
     * The device's volume as waveOutSetVolume last set it. There is one
     * device, so one level, heard through every track it plays.
     */
    let volume = 0xffffffff;

    /** The gain a track plays at for the volume's one level, the low word. */
    const gain = ()=>(volume & 0xffff) / 0xffff;

    /**
     * Which of MMSYSERR_NOERROR, MMSYSERR_BADDEVICEID and MMSYSERR_INVALHANDLE
     * an hwo names: the volume calls take an open device's handle or a device
     * id, WAVE_MAPPER included.
     *
     * @param {number} hwo
     */
    const volumeTarget = hwo=>{
        const value = wholeAddress(hwo);
        if (devices.has(value) || value === 0 || value === 0xffffffff)
        {
            return MMSYSERR_NOERROR;
        }
        return value < FIRST_HANDLE ? MMSYSERR_BADDEVICEID : MMSYSERR_INVALHANDLE;
    };

    /**
     * A string into a caller's buffer of `room` characters, cut to fit with
     * its terminator; nothing at all when there is no room or no buffer.
     *
     * @param {number} address @param {number} room @param {string} text
     * @param {boolean} wide
     */
    const writeText = (address, room, text, wide)=>{
        if (address)
        {
            guest.setText(address, text, wide, room);
        }
    };

    /**
     * WAVEOUTCAPS of the one device, its name ANSI or, `wide`, UTF-16, cut
     * to what the caller offered: an older header is shorter, and writing the
     * whole of ours past it would land in whatever follows.
     *
     * @param {number} caps @param {number} size @param {boolean} wide
     */
    const putCaps = (caps, size, wide)=>{
        const layout = wide ? WAVEOUTCAPSW : WAVEOUTCAPS;
        const bytes = new Uint8Array(layout.size);
        const fields = bufferPort(bytes);
        for (let at = 0; at < WAVE_OUT_NAME.length; at++)
        {
            (wide ? fields.set16 : fields.set8)(layout.szPname + at * (wide ? 2 : 1),
                WAVE_OUT_NAME.charCodeAt(at));
        }
        fields.set32(layout.dwFormats, WAVE_FORMATS);
        fields.set8(layout.wChannels, 2);
        fields.set32(layout.dwSupport, WAVE_SUPPORT);
        guest.setBytes(caps, bytes.subarray(0, Math.min(size, layout.size)));
        return MMSYSERR_NOERROR;
    };

    /**
     * A family's GetErrorText, for either width: the codes it knows are the
     * shared ones and its own.
     *
     * @param {boolean} wide @param {Map<number, string>} texts
     */
    const errorText = (wide, texts)=>({
        /** @param {number[]} args */
        handler: ([error, buffer, room])=>{
            const text = texts.get(error);
            if (text === undefined)
            {
                return MMSYSERR_BADERRNUM;
            }
            if (room !== 0 && !buffer)
            {
                return MMSYSERR_INVALPARAM;
            }
            writeText(buffer, room, text, wide);
            return MMSYSERR_NOERROR;
        },
    });

    /**
     * The video driver: films opened by MCI, played by the filter graph's
     * machinery. Absent where nothing can play one, and then every open of a
     * film fails to load its driver as before.
     */
    const video = host.film
        ? createMciVideo({ film: host.film, keyDown: host.keyDown ?? (()=>false),
            divergence: host.divergence })
        : null;

    /**
     * mciSendString, for either width. A command the video driver takes may
     * answer later -- an open reads the file, a `play ... wait` lasts the film
     * -- and the calling thread waits for it, as it does on Windows.
     *
     * @param {boolean} wide
     */
    const sendString = wide=>({
        /** @param {number[]} args */
        handler: ([command, buffer, room])=>{
            if (!command)
            {
                return MCIERR_MISSING_COMMAND_STRING;
            }
            const text = guest.text(command, wide, wide ? 2048 : 1024);
            /** @param {{ error: number, text?: string }} answer */
            const answered = answer=>{
                writeText(buffer, room, answer.text ?? '', wide);
                return answer.error;
            };
            /** @param {{ error: number, text?: string } | null} ours  Null: not the video's. */
            const settled = ours=>answered(ours ?? mciString(text));
            const ours = video?.command(mciWords(text)) ?? null;
            return ours instanceof Promise ? ours.then(settled) : settled(ours);
        },
    });

    /**
     * mciSendCommand, for either width: MCI_OPEN_PARMS is one layout, its
     * strings of the call's width.
     *
     * @param {boolean} wide
     */
    const sendCommand = wide=>({
        /** @param {number[]} args */
        handler: ([, message, options, block])=>{
            const flags = lowDword(options);
            const parameters = wholeAddress(Number(block));
            if (message !== MCI_OPEN)
            {
                return MCIERR_INVALID_DEVICE_ID;
            }
            if (!parameters)
            {
                return MCIERR_NULL_PARAMETER_BLOCK;
            }
            const at = MCI_OPEN_PARMS.at(guest.pointerSize);
            /** @param {number} address @param {number} limit */
            const text = (address, limit)=>guest.text(address, wide, wide ? limit * 2 : limit);
            if ((flags & MCI_OPEN_TYPE) !== 0)
            {
                const type = guest.ptr(parameters + at.lpstrDeviceType);
                if ((flags & MCI_OPEN_TYPE_ID) !== 0)
                {
                    const id = type & 0xffff;
                    return id >= MCI_DEVTYPE_FIRST && id <= MCI_DEVTYPE_LAST
                        ? MCIERR_CANNOT_LOAD_DRIVER : MCIERR_INVALID_DEVICE_NAME;
                }
                return openFailure(text(type, 128));
            }
            if ((flags & MCI_OPEN_ELEMENT) !== 0)
            {
                return openFailure(text(guest.ptr(parameters + at.lpstrElementName), 260));
            }
            return MCIERR_MISSING_DEVICE_NAME;
        },
    });

    /**
     * mciGetErrorString, for either width.
     *
     * @param {boolean} wide
     */
    const errorString = wide=>({
        /** @param {number[]} args */
        handler: ([error, buffer, room])=>{
            const text = MCI_ERROR_TEXT.get(error);
            if (text === undefined || !buffer)
            {
                return 0;
            }
            writeText(buffer, room, text, wide);
            return 1;
        },
    });

    /** @param {number} handle */
    const deviceOf = handle=>devices.get(handle) ?? null;

    /** @param {number} header @returns {number} */
    const flagsOf = header=>guest.u32(header + WAVEHDR.dwFlags);

    /** @param {number} header @param {number} flags */
    const setFlags = (header, flags)=>guest.set32(header + WAVEHDR.dwFlags, flags);

    /**
     * Records that the caller is owed a notification.
     *
     * Queued rather than delivered, because delivering may mean running guest
     * code and this is called from `settle`, which several entry points reach
     * through a synchronous helper. Only the entry point itself can wait for
     * guest code -- by returning a promise -- so only the entry point delivers.
     *
     * A callback-form WOM_DONE is the exception: it goes straight to the
     * thread that exists for it, which is where Windows delivers it, and never
     * waits for an entry point. The open and close notices stay on the caller,
     * because on Windows they are delivered inside the call that caused them.
     *
     * @param {WaveOut} device @param {number} message @param {number} param
     */
    const notice = (device, message, param)=>{
        const owed = {
            kind: device.callbackKind,
            target: device.callbackTarget,
            instance: device.callbackInstance,
            device: device.handle,
            message,
            param,
        };
        if (host.deliverDone && message === MM_WOM_DONE && owed.kind === CALLBACK_FUNCTION)
        {
            host.deliverDone(owed);
            return;
        }
        device.pending.push(owed);
    };

    /**
     * Delivers what `notice` queued, then answers what the entry point was
     * going to answer.
     *
     * The answer is a plain number while nothing has to wait and a promise once
     * something does. That shape is forced: the callback form runs guest code,
     * the bridge can only run guest code by parking the calling thread on a
     * promise, and a handler parks by *returning* one. The window, thread and
     * event forms are host-side bookkeeping and never wait, so a program using
     * one of those pays nothing and no thread is held at all.
     *
     * One notice at a time is the contract rather than an implementation
     * detail: a callback re-entered while it is still running would see a
     * program half way through refilling the buffer it was told about. A notice
     * queued by a nested call -- a callback that writes another buffer, which is
     * the usual shape -- is drained by the loop already running instead of
     * starting a second one, which also keeps that nested call from waiting on
     * the callback it is itself inside.
     *
     * @param {WaveOut} device @param {number} result
     * @param {boolean} [canRunGuest]  False from `tick`, which has no thread.
     * @returns {number | Promise<number>}
     */
    const flush = (device, result, canRunGuest = true)=>{
        const notify = host.notify;
        if (!notify || device.delivering)
        {
            return result;
        }
        device.delivering = true;
        // Read now, before the first notice suspends anything: every notice in
        // this burst belongs to the call being answered, and after an await the
        // thread on the processor is somebody else.
        const asked = host.currentThread?.() ?? null;
        for (;;)
        {
            const next = device.pending[0];
            // Stopping rather than skipping: these are delivered in the order
            // they happened, and a later one overtaking a deferred callback
            // would tell a program about the second buffer first.
            if (!next || (!canRunGuest && next.kind === CALLBACK_FUNCTION))
            {
                device.delivering = false;
                return result;
            }
            device.pending.shift();
            const answer = notify(next, asked);
            if (typeof (/** @type {any} */ (answer))?.then === 'function')
            {
                return (async()=>{
                    try
                    {
                        await answer;
                        for (let more = device.pending.shift(); more;
                            more = device.pending.shift())
                        {
                            await notify(more, asked);
                        }
                    }
                    finally
                    {
                        device.delivering = false;
                    }
                    return result;
                })();
            }
        }
    };

    /**
     * Advances the play cursor to now, and returns whatever finished.
     *
     * Nothing queued means the cursor does not run: a device that kept counting
     * through silence would hand back the next buffer written to it the instant
     * it arrived, and the program would spin refilling a queue that was never
     * full.
     *
     * @param {WaveOut} device
     */
    const settle = device=>{
        const now = host.now();
        if (device.paused)
        {
            device.sinceMs = now;
            return;
        }

        const elapsed = Math.max(0, now - device.sinceMs);
        device.sinceMs = now;
        if (device.track)
        {
            // What the device actually played, in the guest's own bytes. Asked
            // for in those terms rather than converted from frames by the rate:
            // that conversion floors, so a buffer played in full reports back a
            // fraction short and never retires -- which is exactly how a sound
            // library's one-buffer probe of a device hangs for ever.
            //
            // Taken as a difference rather than as a position because the
            // cursor is relative to the head of the queue, which moves.
            // A G.711 byte went to the track as two.
            const played = (device.track.playedBytes
                ? device.track.playedBytes()
                : device.track.played() * device.bytesPerSecond / device.track.rate)
                / (device.companded ? 2 : 1);
            device.playedBytes += Math.max(0, played - device.trackBytes);
            device.trackBytes = played;
        }
        else
        {
            device.playedBytes += elapsed * device.bytesPerSecond / 1000;
        }

        while (device.queue.length > 0 && device.playedBytes >= device.queue[0].length)
        {
            const done = /** @type {{ header: number, length: number }} */
                (device.queue.shift());
            device.playedBytes -= done.length;
            device.position += done.length;
            // The flag is set before the notice is queued, and so before any
            // callback runs: a program told a buffer is back reads the flag to
            // find out which, and finding it clear would be a lie about the
            // buffer it was just handed.
            setFlags(done.header, flagsOf(done.header) & ~WHDR_INQUEUE | WHDR_DONE);
            device.retired++;
            device.bytesRetired += done.length;
            notice(device, MM_WOM_DONE, done.header);
        }
        if (device.queue.length === 0)
        {
            // The cursor is reset rather than left where it reached, and this
            // is what keeps a drained device from counting through silence: a
            // device that kept its position would hand back the next buffer
            // written to it instantly and the program would spin.
            device.playedBytes = 0;
        }
    };

    /**
     * An entry point whose first argument is a device handle, and which settles
     * that device before doing anything else.
     *
     * Settling is what retires a buffer, and a retired buffer owes its caller a
     * notification -- so every one of these answers through `flush`, and every
     * one of them may therefore answer with a promise rather than a number.
     *
     * @param {string} sig @param {(device: WaveOut, args: number[]) => number} body
     */
    const onDevice = (sig, body)=>({
        sig,
        /** @param {number[]} args */
        handler: args=>{
            const device = deviceOf(args[0]);
            if (!device)
            {
                return MMSYSERR_INVALHANDLE;
            }
            settle(device);
            return flush(device, body(device, args));
        },
    });

    /**
     * The driver messages waveOutMessage and waveInMessage answer alike, the
     * device already found. `preferred` is the device the mapper would
     * choose, -1 where there is none to choose.
     *
     * @param {number} message @param {number} first @param {number} second
     * @param {number} preferred
     */
    const driverMessage = (message, first, second, preferred)=>{
        switch (message)
        {
            case DRV_QUERYMAPPABLE:
                return MMSYSERR_NOERROR;
            case DRV_QUERYDEVICEINTERFACESIZE:
                if (first === 0)
                {
                    return MMSYSERR_INVALPARAM;
                }
                guest.set32(first, (SOUND_DEVICE_INTERFACE.length + 1) * 2);
                return MMSYSERR_NOERROR;
            case DRV_QUERYDEVICEINTERFACE:
                if (first === 0 || second < (SOUND_DEVICE_INTERFACE.length + 1) * 2)
                {
                    return MMSYSERR_INVALPARAM;
                }
                guest.writeWide(first, SOUND_DEVICE_INTERFACE);
                return MMSYSERR_NOERROR;
            case DRVM_MAPPER_PREFERRED_GET:
            case DRVM_MAPPER_CONSOLEVOICECOM_GET:
                // Both answers are written, the device and its flags, so both
                // pointers are needed; one missing is the caller's mistake.
                if (first === 0 || second === 0)
                {
                    return MMSYSERR_INVALPARAM;
                }
                guest.set32(first, preferred);
                guest.set32(second, 0);
                return MMSYSERR_NOERROR;
            default:
                return MMSYSERR_NOTSUPPORTED;
        }
    };

    /**
     * The calls on devices this build does not have, each with the one answer it gives.
     *
     * @param {number} answer
     * @param {string[]} signatures  each by its name, or the names of all that share it
     */
    const noDevice = (answer, signatures)=>Object.fromEntries(signatures.flatMap(
        sig=>namesOf(partsOf(sig).name).map(name=>[name, { sig, handler: ()=>answer }])));

    /**
     * The one sound PlaySound plays at a time: starting another stops it.
     *
     * @type {{ track: any, at: number, length: number, frames: number, loop: boolean } | null}
     */
    let playing = null;

    const stopSound = ()=>{
        const sound = playing;
        playing = null;
        try
        {
            sound?.track?.close();
        }
        finally
        {
            if (sound?.at)
            {
                host.free?.(sound.at);
            }
        }
    };

    /**
     * PlaySound's body, shared with sndPlaySound: null stops what is playing,
     * a WAVE image in memory replaces it. Waiting for the sound to finish --
     * what a call without SND_ASYNC does -- is not done, and is reported.
     *
     * @param {number} sound @param {number} flags
     */
    const playSound = (sound, flags)=>{
        if (!sound)
        {
            stopSound();
            return 1;
        }
        // SND_RESOURCE includes the SND_MEMORY bit, so it is told apart first.
        if ((flags & SND_RESOURCE) === SND_RESOURCE || (flags & SND_MEMORY) === 0)
        {
            host.divergence?.('PlaySound', (flags & SND_RESOURCE) === SND_RESOURCE
                ? 'a resource is not played'
                : (flags & SND_FILENAME) !== 0 ? 'a file is not played'
                    : 'a registry alias is not played');
            return 0;
        }
        // The RIFF header carries the image's own length, so the whole of it
        // can be read without the caller saying how much there is.
        if (!host.allocate || !host.free)
        {
            return 0;
        }
        const wave = keepWave(guest, { allocate: host.allocate, free: host.free },
            sound, 8 + guest.u32(sound + 4));
        if (!wave)
        {
            return 0;
        }
        const { at, length } = wave;
        let track = null;
        let kept = false;
        try
        {
            if (host.openOutput?.() === null)
            {
                return 0;
            }
            stopSound();
            if ((flags & SND_ASYNC) === 0)
            {
                host.divergence?.('PlaySound', 'a synchronous call does not wait for the sound');
            }
            track = host.output?.()?.open({ ...wave.format, whole: true }) ?? null;
            if (track)
            {
                track.gain = gain();
            }
            playing = {
                track,
                at,
                length,
                frames: track ? playBytes(track, at, length) : 0,
                loop: (flags & SND_LOOP) !== 0,
            };
            kept = true;
            return 1;
        }
        finally
        {
            if (!kept)
            {
                host.free(at);
                track?.close();
            }
        }
    };

    /**
     * How often each period under the system's tick is held, its index: Windows grants one
     * 65535 times and ends only what was begun. A longer one changes nothing and is not held.
     */
    const periods = new Uint16Array(16);
    /** @param {number[]} args */
    const beginPeriod = ([period])=>{
        const asked = period >>> 0;
        if (asked === 0 || periods[asked] === 0xffff)
        {
            return TIMERR_NOCANDO;
        }
        periods[asked]++;
        return MMSYSERR_NOERROR;
    };
    /** @param {number[]} args */
    const endPeriod = ([period])=>{
        const asked = period >>> 0;
        if (asked === 0 || periods[asked] === 0)
        {
            return TIMERR_NOCANDO;
        }
        periods[asked]--;
        return MMSYSERR_NOERROR;
    };

    const table = {
        /**
         * The guest's own clock. A frame loop divides by the difference between
         * two of these, so it must be the clock that advances with the guest.
         * Where kernel32 keeps its clock block the export is GetTickCount's
         * routine in the guest instead (`win32/module.js`); this answers for a
         * build without one, and is the reference that routine keeps to.
         */
        timeGetTime: {
            sig: 'DWORD timeGetTime(void)',
            handler: ()=>host.now() >>> 0,
        },

        /**
         * Granted by having nothing to do: the clocks count milliseconds without a
         * period, as on a machine where another process holds one of a millisecond.
         */
        timeBeginPeriod: { sig: 'MMRESULT timeBeginPeriod(UINT uPeriod)', handler: beginPeriod },

        /**
         * The timer's routine runs on the timer thread (`timers.js`), never
         * on the caller; the resolution is accepted and not honoured beyond
         * the clock's own millisecond.
         */
        timeSetEvent: {
            sig: 'MMRESULT timeSetEvent(UINT uDelay, UINT uResolution, '
                + 'LPTIMECALLBACK lpTimeProc, DWORD_PTR dwUser, UINT fuEvent)',
            /** @param {number[]} args */
            handler: args=>{
                const [delay, , proc, , flags] = args;
                return host.timers?.set(delay >>> 0, wholeAddress(proc), args[3],
                    flags >>> 0) ?? 0;
            },
        },
        timeKillEvent: {
            sig: 'MMRESULT timeKillEvent(UINT uTimerID)',
            /** @param {number[]} args */
            handler: ([id])=>(host.timers ? host.timers.kill(id) : MMSYSERR_INVALPARAM),
        },
        timeEndPeriod: { sig: 'MMRESULT timeEndPeriod(UINT uPeriod)', handler: endPeriod },

        timeGetSystemTime: {
            sig: 'MMRESULT timeGetSystemTime(LPMMTIME pmmt, UINT cbmmt)',
            /** @param {number[]} args */
            handler: ([time, size])=>{
                if (size < 8)
                {
                    return MMSYSERR_INVALPARAM;
                }
                guest.set32s(time, [TIME_MS, host.now()]);
                return MMSYSERR_NOERROR;
            },
        },

        /**
         * The periods timeSetEvent takes, one millisecond to MAX_PERIOD: the
         * clock has no finer grain than that, and a longer delay is refused.
         */
        timeGetDevCaps: {
            sig: 'MMRESULT timeGetDevCaps(LPTIMECAPS ptc, UINT cbtc)',
            /** @param {number[]} args */
            handler: ([caps, size])=>{
                if (!caps || size < 8)
                {
                    return TIMERR_NOCANDO;
                }
                guest.set32s(caps, [1, MAX_PERIOD]);
                return MMSYSERR_NOERROR;
            },
        },

        waveOutGetNumDevs: { sig: 'UINT waveOutGetNumDevs(void)', handler: ()=>1 },

        /**
         * One level, the low word, for the one device whichever handle or id
         * names it, and read back in both words as a device without separate
         * left and right control reports it.
         */
        waveOutGetVolume: {
            sig: 'MMRESULT waveOutGetVolume(HWAVEOUT hwo, LPDWORD pdwVolume)',
            /** @param {number[]} args */
            handler: ([hwo, out])=>{
                const target = volumeTarget(hwo);
                if (target !== MMSYSERR_NOERROR)
                {
                    return target;
                }
                if (!out)
                {
                    return MMSYSERR_INVALPARAM;
                }
                const level = volume & 0xffff;
                guest.set32(out, level | level << 16);
                return MMSYSERR_NOERROR;
            },
        },
        waveOutSetVolume: {
            sig: 'MMRESULT waveOutSetVolume(HWAVEOUT hwo, DWORD dwVolume)',
            /** @param {number[]} args */
            handler: ([hwo, level])=>{
                const target = volumeTarget(hwo);
                if (target !== MMSYSERR_NOERROR)
                {
                    return target;
                }
                volume = level;
                for (const device of devices.values())
                {
                    if (device.track)
                    {
                        device.track.gain = gain();
                    }
                }
                if (playing?.track)
                {
                    playing.track.gain = gain();
                }
                return MMSYSERR_NOERROR;
            },
        },

        /**
         * waveIn's pair is this pair under another name, and midiIn's is
         * midiOut's: winmm exports each as the other.
         */
        waveOutGetErrorTextA: signed(
            'MMRESULT waveOutGetErrorTextA(MMRESULT mmrError, '
                + 'LPSTR pszText, UINT cchText)',
            errorText(false, WAVE_ERROR_TEXT)),
        waveOutGetErrorTextW: signed(
            'MMRESULT waveOutGetErrorTextW(MMRESULT, LPWSTR, UINT)',
            errorText(true, WAVE_ERROR_TEXT)),
        waveInGetErrorTextA: signed(
            'MMRESULT waveInGetErrorTextA(MMRESULT mmrError, LPSTR pszText, UINT cchText)',
            errorText(false, WAVE_ERROR_TEXT)),
        waveInGetErrorTextW: signed(
            'MMRESULT waveInGetErrorTextW(MMRESULT mmrError, LPWSTR pszText, UINT cchText)',
            errorText(true, WAVE_ERROR_TEXT)),
        midiOutGetErrorTextA: signed(
            'MMRESULT midiOutGetErrorTextA(MMRESULT mmrError, LPSTR pszText, UINT cchText)',
            errorText(false, MIDI_ERROR_TEXT)),
        midiOutGetErrorTextW: signed(
            'MMRESULT midiOutGetErrorTextW(MMRESULT mmrError, LPWSTR pszText, UINT cchText)',
            errorText(true, MIDI_ERROR_TEXT)),
        midiInGetErrorTextA: signed(
            'MMRESULT midiInGetErrorTextA(MMRESULT mmrError, LPSTR pszText, UINT cchText)',
            errorText(false, MIDI_ERROR_TEXT)),
        midiInGetErrorTextW: signed(
            'MMRESULT midiInGetErrorTextW(MMRESULT mmrError, LPWSTR pszText, UINT cchText)',
            errorText(true, MIDI_ERROR_TEXT)),

        waveOutGetDevCapsA: {
            sig: 'MMRESULT waveOutGetDevCapsA(UINT_PTR uDeviceID, LPWAVEOUTCAPSA pwoc, UINT cbwoc)',
            /** @param {number[]} args */
            handler: ([device, caps, size])=>{
                // WAVE_MAPPER is -1 and names whichever device the system would
                // pick, which here is the only one; an open handle names its
                // own device, as winmm's wave tests ask it.
                if (volumeTarget(device) !== MMSYSERR_NOERROR)
                {
                    return MMSYSERR_BADDEVICEID;
                }
                if (caps < NEVER_MAPPED)
                {
                    return MMSYSERR_INVALPARAM;
                }
                return putCaps(caps, size, false);
            },
        },

        /** The name in UTF-16. */
        waveOutGetDevCapsW: {
            sig: 'MMRESULT waveOutGetDevCapsW(UINT_PTR, LPWAVEOUTCAPSW, UINT)',
            /** @param {number[]} args */
            handler: ([device, caps, size])=>{
                if (volumeTarget(device) !== MMSYSERR_NOERROR)
                {
                    return MMSYSERR_BADDEVICEID;
                }
                if (caps < NEVER_MAPPED)
                {
                    return MMSYSERR_INVALPARAM;
                }
                return putCaps(caps, size, true);
            },
        },

        /**
         * The driver messages a program sends past the API, to the device by
         * id or by handle: whether it may be mapped, its interface name and
         * the name's size, and -- asked of WAVE_MAPPER -- the device the
         * mapper prefers, which is the one there is. Any other message is
         * one this driver does not support.
         */
        waveOutMessage: {
            sig: 'MMRESULT waveOutMessage(HWAVEOUT hwo, UINT uMsg, DWORD_PTR dw1, DWORD_PTR dw2)',
            /** @param {number[]} args */
            handler: ([hwo, message, first, second])=>{
                const target = volumeTarget(hwo);
                return target !== MMSYSERR_NOERROR
                    ? target : driverMessage(message, wholeAddress(Number(first)),
                        wholeAddress(Number(second)), 0);
            },
        },

        waveOutGetID: onDevice('MMRESULT waveOutGetID(HWAVEOUT hwo, LPUINT puDeviceID)',
            (device, [, out])=>{
            // The id the device was opened by: WAVE_MAPPER's -1 for one the
            // mapper chose, as winmm's wave tests read it back.
                guest.set32(out, device.openedAs);
                return MMSYSERR_NOERROR;
            }),

        /**
         * Where the cursor has reached. This is what a program polls when it
         * does not wait on anything, and polling it is what moves the cursor at
         * all -- there is no interrupt here, so time is credited to the device
         * whenever the device is asked about.
         *
         * The position counts from the open or the last reset and stands
         * still once everything written has played, as winmm's wave tests
         * read it after a whole queue. The device answers in bytes or in
         * samples; any other unit asked for is answered in bytes, with
         * `wType` saying so, and an MMTIME shorter than its twelve bytes is
         * MMSYSERR_ERROR.
         */
        waveOutGetPosition: onDevice('MMRESULT waveOutGetPosition(HWAVEOUT hwo, LPMMTIME pmmt, '
            + 'UINT cbmmt)', (device, [, time, size])=>{
            if (size < MMTIME_SIZE)
            {
                return MMSYSERR_ERROR;
            }
            const wanted = guest.u32(time);
            const head = device.queue[0]?.length ?? 0;
            const bytes = device.position + Math.floor(Math.min(device.playedBytes, head));
            const unit = wanted === TIME_SAMPLES ? TIME_SAMPLES : TIME_BYTES;
            guest.set32s(time, [unit, unit === TIME_SAMPLES
                ? Math.floor(bytes / device.blockAlign) : bytes]);
            return MMSYSERR_NOERROR;
        }),

        /**
         * WAVE_FORMAT_QUERY asks whether the format would be accepted without
         * opening anything, and a program uses it to choose among formats.
         */
        waveOutOpen: {
            sig: 'MMRESULT waveOutOpen(LPHWAVEOUT phwo, UINT uDeviceID, '
                + 'LPCWAVEFORMATEX pwfx, DWORD_PTR dwCallback, DWORD_PTR dwInstance, '
                + 'DWORD fdwOpen)',
            /** @param {number[]} args */
            handler: args=>{
                const [out, device, format, , , flags] = args;
                const id = lowDword(device);
                if (id !== WAVE_MAPPER && id !== 0)
                {
                    return MMSYSERR_BADDEVICEID;
                }
                if (!format)
                {
                    return MMSYSERR_INVALPARAM;
                }

                // The extension too, where the tag says there is one: read where it
                // lies, the open done with it before the program runs again.
                const header = guestFields(guest, format,
                    guest.u16(format + WAVEFORMATEX.wFormatTag) === WAVE_FORMAT_EXTENSIBLE
                        ? 40 : WAVEFORMATEX.size);
                const judged = judgeWaveFormat(header, ((flags >>> 0) & WAVE_FORMAT_DIRECT) !== 0);
                if (judged.result !== MMSYSERR_NOERROR)
                {
                    // An open that fails leaves no handle; a query touches nothing.
                    if (((flags >>> 0) & WAVE_FORMAT_QUERY) === 0 && out)
                    {
                        guest.setPtr(out, 0);
                    }
                    return judged.result;
                }
                let bytesPerSecond = header.getUint32(WAVEFORMATEX.nAvgBytesPerSec, true);
                if (bytesPerSecond === 0)
                {
                    // Derivable, and worth deriving: a zero rate would make the
                    // cursor stand still and every buffer queue for ever.
                    bytesPerSecond = header.getUint32(WAVEFORMATEX.nSamplesPerSec, true)
                        * header.getUint16(WAVEFORMATEX.nChannels, true)
                        * Math.max(1, header.getUint16(WAVEFORMATEX.wBitsPerSample, true) / 8);
                }
                if (bytesPerSecond === 0)
                {
                    return MMSYSERR_INVALPARAM;
                }

                if (((flags >>> 0) & WAVE_FORMAT_QUERY) !== 0)
                {
                    return MMSYSERR_NOERROR;
                }
                // A-law and mu-law reach the device as the 16-bit samples they
                // expand to; float is told to the mixer, and 24 valid bits in 32
                // play as 32.
                const companded = judged.tag === WAVE_FORMAT_ALAW
                    || judged.tag === WAVE_FORMAT_MULAW ? judged.tag : 0;

                if (host.openOutput?.() === null)
                {
                    return MMSYSERR_NODRIVER;
                }
                const handle = nextHandle++;
                const mixer = host.output?.() ?? null;
                /** @type {WaveOut} */
                const opened = {
                    handle,
                    openedAs: id,
                    bytesPerSecond,
                    callbackKind: (flags >>> 0) & CALLBACK_TYPEMASK,
                    callbackTarget: args[3],
                    callbackInstance: args[4],
                    queue: [],
                    playedBytes: 0,
                    position: 0,
                    blockAlign: header.getUint16(WAVEFORMATEX.nBlockAlign, true) || 1,
                    sinceMs: host.now(),
                    paused: false,
                    track: mixer?.open({
                        sampleRate: header.getUint32(WAVEFORMATEX.nSamplesPerSec, true),
                        channels: header.getUint16(WAVEFORMATEX.nChannels, true),
                        bitsPerSample: companded ? 16 : judged.bits,
                        ...judged.tag === WAVE_FORMAT_IEEE_FLOAT ? { float: true } : {},
                    }) ?? null,
                    companded,
                    trackBytes: 0,
                    pending: [],
                    delivering: false,
                    written: 0,
                    retired: 0,
                    bytesWritten: 0,
                    bytesRetired: 0,
                };
                if (opened.track)
                {
                    opened.track.gain = gain();
                }
                devices.set(handle, opened);
                // The handle reaches the caller before the open notice does: the
                // callback is handed that same handle and a program may use it
                // straight away, so the variable it is going to read had better
                // already hold it.
                guest.setPtr(out, handle);
                notice(opened, MM_WOM_OPEN, 0);
                return flush(opened, MMSYSERR_NOERROR);
            },
        },

        waveOutPrepareHeader: {
            sig: 'MMRESULT waveOutPrepareHeader(HWAVEOUT hwo, LPWAVEHDR pwh, UINT cbwh)',
            /** @param {number[]} args */
            handler: ([handle, header, size])=>{
                if (!deviceOf(handle))
                {
                    return MMSYSERR_INVALHANDLE;
                }
                if (size < WAVEHDR.size)
                {
                    return MMSYSERR_INVALPARAM;
                }
                // A header already prepared is left as it is; one that is not
                // starts afresh, neither done nor queued whatever its flags said,
                // as winmm's wave tests read them back.
                const flags = flagsOf(header);
                if ((flags & WHDR_PREPARED) === 0)
                {
                    setFlags(header, flags & ~(WHDR_DONE | WHDR_INQUEUE) | WHDR_PREPARED);
                }
                return MMSYSERR_NOERROR;
            },
        },
        waveOutUnprepareHeader: onDevice(
            'MMRESULT waveOutUnprepareHeader(HWAVEOUT hwo, LPWAVEHDR pwh, UINT cbwh)',
            (device, [, header])=>{
                const flags = flagsOf(header);
                if ((flags & WHDR_INQUEUE) !== 0)
                {
                    // Unpreparing a buffer the device still owns would let the caller
                    // reuse memory that is about to be read.
                    return WAVERR_STILLPLAYING;
                }
                setFlags(header, flags & ~WHDR_PREPARED);
                return MMSYSERR_NOERROR;
            }),

        /**
         * The buffer stays the caller's; only its length is taken. Refusing an
         * unprepared header is not pedantry -- preparing is what tells the
         * caller its memory is about to be read by something else.
         */
        waveOutWrite: onDevice('MMRESULT waveOutWrite(HWAVEOUT hwo, LPWAVEHDR pwh, UINT cbwh)',
            (device, [, header, size])=>{
                if (size < WAVEHDR.size)
                {
                    return MMSYSERR_INVALPARAM;
                }

                const at = header;
                const flags = flagsOf(at);
                if ((flags & WHDR_PREPARED) === 0)
                {
                    return WAVERR_UNPREPARED;
                }
                if ((flags & WHDR_INQUEUE) !== 0)
                {
                    return WAVERR_STILLPLAYING;
                }

                const length = guest.u32(at + WAVEHDR.dwBufferLength);
                setFlags(at, flags & ~WHDR_DONE | WHDR_INQUEUE);
                if (device.queue.length === 0)
                {
                // The cursor starts now, not whenever the device was opened.
                    device.sinceMs = host.now();
                    device.playedBytes = 0;
                }
                device.queue.push({ header: at, length });
                device.written++;
                device.bytesWritten += length;
                // The bytes go into the track's ring now, read where they lie: the
                // buffer stays the caller's and it is entitled to refill it the moment
                // the header comes back, long before the sound in it is heard.
                if (device.track && length > 0)
                {
                    playBytes(device.track, guest.ptr(at + WAVEHDR.lpData), length,
                        device.companded);
                }
                return MMSYSERR_NOERROR;
            }),

        waveOutPause: onDevice('MMRESULT waveOutPause(HWAVEOUT hwo)', device=>{
            device.paused = true;
            if (device.track)
            {
                device.track.paused = true;
            }
            return MMSYSERR_NOERROR;
        }),
        waveOutRestart: {
            sig: 'MMRESULT waveOutRestart(HWAVEOUT hwo)',
            /** @param {number[]} args */
            handler: ([handle])=>{
                const device = deviceOf(handle);
                if (!device)
                {
                    return MMSYSERR_INVALHANDLE;
                }
                device.paused = false;
                if (device.track)
                {
                    device.track.paused = false;
                }
                device.sinceMs = host.now();
                return MMSYSERR_NOERROR;
            },
        },

        /**
         * Every queued buffer comes back marked done. A program calls this to
         * stop, and then waits for its buffers -- so they have to arrive, or the
         * wait never ends.
         */
        waveOutReset: {
            sig: 'MMRESULT waveOutReset(HWAVEOUT hwo)',
            /** @param {number[]} args */
            handler: ([handle])=>{
                const device = deviceOf(handle);
                if (!device)
                {
                    return MMSYSERR_INVALHANDLE;
                }
                for (const queued of device.queue)
                {
                    setFlags(queued.header,
                        flagsOf(queued.header) & ~WHDR_INQUEUE | WHDR_DONE);
                    device.retired++;
                    device.bytesRetired += queued.length;
                    notice(device, MM_WOM_DONE, queued.header);
                }
                device.queue = [];
                device.playedBytes = 0;
                device.position = 0;
                device.trackBytes = 0;
                device.track?.reset();
                device.sinceMs = host.now();
                // The whole queue comes back at once, so this is where a
                // callback form is held longest -- one guest call per buffer,
                // in order, before the reset answers.
                return flush(device, MMSYSERR_NOERROR);
            },
        },

        waveOutClose: onDevice('MMRESULT waveOutClose(HWAVEOUT hwo)', (device, [handle])=>{
            if (device.queue.length > 0)
            {
            // Documented, and a program depends on it: it closes, sees
            // this, resets, and closes again.
                return WAVERR_STILLPLAYING;
            }
            device.track?.close();
            devices.delete(handle);
            notice(device, MM_WOM_CLOSE, 0);
            return MMSYSERR_NOERROR;
        }),

        PlaySoundA: {
            sig: 'BOOL PlaySoundA(LPCSTR pszSound, HMODULE hmod, DWORD fdwSound)',
            /** @param {number[]} args */
            handler: ([sound, , flags])=>playSound(sound, flags),
        },
        sndPlaySoundA: {
            sig: 'BOOL sndPlaySoundA(LPCSTR pszSound, UINT fuSound)',
            /** @param {number[]} args */
            handler: ([sound, flags])=>playSound(sound, flags),
        },
        /** PlaySoundA under the name it had first. */
        PlaySound: {
            sig: 'BOOL PlaySound(LPCSTR, HMODULE, DWORD)',
            /** @param {number[]} args */
            handler: ([sound, , flags])=>playSound(sound, flags),
        },

        /**
         * The same calls: a sound is played only from a WAVE image in
         * memory, and no name -- the one thing the width is about -- is read.
         */
        PlaySoundW: {
            sig: 'BOOL PlaySoundW(LPCWSTR pszSound, HMODULE hmod, DWORD fdwSound)',
            /** @param {number[]} args */
            handler: ([sound, , flags])=>playSound(sound, flags),
        },
        sndPlaySoundW: {
            sig: 'BOOL sndPlaySoundW(LPCWSTR, UINT)',
            /** @param {number[]} args */
            handler: ([sound, flags])=>playSound(sound, flags),
        },

        /**
         * Recording. There is no capture device, and saying so is what lets a
         * program fall back; the rest of the wave-in surface then answers on a
         * handle nothing ever opened.
         */
        ...noDevice(0, ['UINT waveInGetNumDevs(void)']),
        ...noDevice(MMSYSERR_BADDEVICEID, [
            'MMRESULT waveInGetDevCapsA/W(UINT_PTR uDeviceID, LPWAVEINCAPSA pwic, UINT cbwic)',
            'MMRESULT waveInOpen(LPHWAVEIN phwi, UINT uDeviceID, LPCWAVEFORMATEX pwfx, '
                + 'DWORD_PTR dwCallback, DWORD_PTR dwInstance, DWORD fdwOpen)',
        ]),
        ...noDevice(MMSYSERR_INVALHANDLE, [
            'MMRESULT waveInPrepareHeader/waveInUnprepareHeader/waveInAddBuffer(HWAVEIN hwi, '
                + 'LPWAVEHDR pwh, UINT cbwh)',
            'MMRESULT waveInStart/waveInStop/waveInReset/waveInClose(HWAVEIN hwi)',
            'MMRESULT waveInGetPosition(HWAVEIN hwi, LPMMTIME pmmt, UINT cbmmt)',
            'MMRESULT waveInGetID(HWAVEIN hwi, LPUINT puDeviceID)',
        ]),

        /**
         * Only the mapper answers, and what it answers is that there is no
         * device to prefer: -1, as winmm's capture tests expect of a machine
         * without one.
         */
        waveInMessage: {
            sig: 'MMRESULT waveInMessage(HWAVEIN hwi, UINT uMsg, DWORD_PTR dw1, DWORD_PTR dw2)',
            /** @param {number[]} args */
            handler: ([hwi, message, first, second])=>((hwi | 0) === -1
                && (message === DRVM_MAPPER_PREFERRED_GET
                    || message === DRVM_MAPPER_CONSOLEVOICECOM_GET)
                ? driverMessage(message, wholeAddress(Number(first)),
                    wholeAddress(Number(second)), -1)
                : MMSYSERR_BADDEVICEID),
        },

        /** Midi in: no port to record from. */
        ...noDevice(0, ['UINT midiInGetNumDevs(void)']),
        ...noDevice(MMSYSERR_BADDEVICEID, [
            'MMRESULT midiInOpen(LPHMIDIIN phmi, UINT uDeviceID, DWORD_PTR dwCallback, '
                + 'DWORD_PTR dwInstance, DWORD fdwOpen)',
            'MMRESULT midiInGetDevCapsA/W(UINT_PTR uDeviceID, LPMIDIINCAPSA pmic, UINT cbmic)',
        ]),
        ...noDevice(MMSYSERR_INVALHANDLE, [
            'MMRESULT midiInClose/midiInStart/midiInStop/midiInReset(HMIDIIN hmi)',
            'MMRESULT midiInAddBuffer/midiInPrepareHeader/midiInUnprepareHeader(HMIDIIN hmi, '
                + 'LPMIDIHDR pmh, UINT cbmh)',
            'MMRESULT midiInGetID(HMIDIIN hmi, LPUINT puDeviceID)',
            'MMRESULT midiInMessage(HMIDIIN hmi, UINT uMsg, DWORD_PTR dw1, DWORD_PTR dw2)',
        ]),

        /** Midi out: no synthesiser and no port. */
        ...noDevice(0, ['UINT midiOutGetNumDevs(void)']),
        ...noDevice(MMSYSERR_BADDEVICEID, [
            'MMRESULT midiOutGetDevCapsA/W(UINT_PTR uDeviceID, LPMIDIOUTCAPSA pmoc, UINT cbmoc)',
            'MMRESULT midiOutOpen(LPHMIDIOUT phmo, UINT uDeviceID, DWORD_PTR dwCallback, '
                + 'DWORD_PTR dwInstance, DWORD fdwOpen)',
        ]),
        ...noDevice(MMSYSERR_INVALHANDLE, [
            'MMRESULT midiOutClose/midiOutReset(HMIDIOUT hmo)',
            'MMRESULT midiOutShortMsg(HMIDIOUT hmo, DWORD dwMsg)',
            'MMRESULT midiOutLongMsg/midiOutPrepareHeader/midiOutUnprepareHeader(HMIDIOUT hmo, '
                + 'LPMIDIHDR pmh, UINT cbmh)',
            'MMRESULT midiOutGetVolume(HMIDIOUT hmo, LPDWORD pdwVolume)',
            'MMRESULT midiOutSetVolume(HMIDIOUT hmo, DWORD dwVolume)',
            'MMRESULT midiOutGetID(HMIDIOUT hmo, LPUINT puDeviceID)',
            'MMRESULT midiOutMessage(HMIDIOUT hmo, UINT uMsg, DWORD_PTR dw1, DWORD_PTR dw2)',
        ]),

        /** Midi streams, which play through a midi out device there is none of. */
        ...noDevice(MMSYSERR_BADDEVICEID, [
            'MMRESULT midiStreamOpen(LPHMIDISTRM phms, LPUINT puDeviceID, DWORD cMidi, '
                + 'DWORD_PTR dwCallback, DWORD_PTR dwInstance, DWORD fdwOpen)',
        ]),
        ...noDevice(MMSYSERR_INVALHANDLE, [
            'MMRESULT midiStreamClose/midiStreamPause/midiStreamRestart/midiStreamStop('
                + 'HMIDISTRM hms)',
            'MMRESULT midiStreamOut(HMIDISTRM hms, LPMIDIHDR pmh, UINT cbmh)',
            'MMRESULT midiStreamPosition(HMIDISTRM hms, LPMMTIME lpmmt, UINT cbmmt)',
            'MMRESULT midiStreamProperty(HMIDISTRM hms, LPBYTE lppropdata, DWORD dwProperty)',
        ]),

        /** The mixer, which a program uses to find the volume controls. */
        ...noDevice(0, ['UINT mixerGetNumDevs(void)']),
        ...noDevice(MMSYSERR_BADDEVICEID, [
            'MMRESULT mixerGetDevCapsA/W(UINT_PTR uMxId, LPMIXERCAPSA pmxcaps, UINT cbmxcaps)',
            'MMRESULT mixerOpen(LPHMIXER phmx, UINT uMxId, DWORD_PTR dwCallback, '
                + 'DWORD_PTR dwInstance, DWORD fdwOpen)',
        ]),
        ...noDevice(MMSYSERR_INVALHANDLE, [
            'MMRESULT mixerClose(HMIXER hmx)',
            'MMRESULT mixerGetID(HMIXEROBJ hmxobj, UINT *puMxId, DWORD fdwId)',
            'MMRESULT mixerGetLineInfoA/W(HMIXEROBJ hmxobj, LPMIXERLINEA pmxl, DWORD fdwInfo)',
            'MMRESULT mixerGetLineControlsA/W(HMIXEROBJ hmxobj, LPMIXERLINECONTROLSA pmxlc, '
                + 'DWORD fdwControls)',
            'MMRESULT mixerGetControlDetailsA/W(HMIXEROBJ hmxobj, LPMIXERCONTROLDETAILS pmxcd, '
                + 'DWORD fdwDetails)',
            'MMRESULT mixerSetControlDetails(HMIXEROBJ hmxobj, LPMIXERCONTROLDETAILS pmxcd, '
                + 'DWORD fdwDetails)',
        ]),

        /** The auxiliary output, an older way to the same volume. */
        ...noDevice(0, ['UINT auxGetNumDevs(void)']),
        ...noDevice(MMSYSERR_BADDEVICEID, [
            'MMRESULT auxGetDevCapsA(UINT_PTR uDeviceID, LPAUXCAPSA pac, UINT cbac)',
            'MMRESULT auxGetVolume(UINT uDeviceID, LPDWORD pdwVolume)',
            'MMRESULT auxSetVolume(UINT uDeviceID, DWORD dwVolume)',
        ]),

        /**
         * MCI, which drives CD audio and video among other things. No MCI
         * device is ever open here, so a command to a device id finds none,
         * and an open fails the way it fails where the driver has nothing to
         * drive.
         */
        mciSendCommandA: signed('MCIERROR mciSendCommandA(MCIDEVICEID mciId, UINT uMsg, '
            + 'DWORD_PTR dwParam1, DWORD_PTR dwParam2)', sendCommand(false)),
        mciSendCommandW: signed('MCIERROR mciSendCommandW(MCIDEVICEID mciId, UINT uMsg, '
            + 'DWORD_PTR dwParam1, DWORD_PTR dwParam2)', sendCommand(true)),

        /**
         * The string form of the same machine: what it answers is written to
         * the caller's buffer, and an error leaves the buffer empty.
         */
        mciSendStringA: signed(
            'MCIERROR mciSendStringA(LPCSTR lpszCommand, '
                + 'LPSTR lpszReturnString, UINT cchReturn, HWND hwndCallback)',
            sendString(false)),
        mciSendStringW: signed(
            'MCIERROR mciSendStringW(LPCWSTR, LPWSTR, UINT, HWND)',
            sendString(true)),

        /** No device of any name is open, and `all` is every device's id. */
        mciGetDeviceIDA: {
            sig: 'MCIDEVICEID mciGetDeviceIDA(LPCSTR pszDevice)',
            /** @param {number[]} args */
            handler: ([name])=>(!name ? 0 : deviceIdOf(guest.cstr(name, 128))
                || (video?.deviceId(guest.cstr(name, 128)) ?? 0)),
        },
        mciGetDeviceIDW: {
            sig: 'MCIDEVICEID mciGetDeviceIDW(LPCWSTR pszDevice)',
            /** @param {number[]} args */
            handler: ([name])=>(!name ? 0 : deviceIdOf(guest.wstr(name, 256))
                || (video?.deviceId(guest.wstr(name, 256)) ?? 0)),
        },
        /** An element id belongs to a device that opened it, and none is open. */
        mciGetDeviceIDFromElementIDA: {
            sig: 'MCIDEVICEID mciGetDeviceIDFromElementIDA(DWORD dwElementID, '
                + 'LPCSTR lpstrType)',
            handler: ()=>0,
        },
        mciGetDeviceIDFromElementIDW: {
            sig: 'MCIDEVICEID mciGetDeviceIDFromElementIDW(DWORD, '
                + 'LPCWSTR)',
            handler: ()=>0,
        },

        /**
         * TRUE with the text of an MCI error, cut to the buffer; FALSE, and
         * the buffer left alone, for a code MCI has no text for.
         */
        mciGetErrorStringA: signed(
            'BOOL mciGetErrorStringA(MCIERROR mcierr, LPSTR pszText, '
                + 'UINT cchText)',
            errorString(false)),
        mciGetErrorStringW: signed(
            'BOOL mciGetErrorStringW(MCIERROR, LPWSTR, UINT)',
            errorString(true)),

        /**
         * Joysticks. The input layer is a stub, so there are none -- and a
         * program polling one it was told about would read the same neutral
         * position for ever without knowing why.
         */
        ...noDevice(0, ['UINT joyGetNumDevs(void)']),
        ...noDevice(JOYERR_PARMS, [
            'MMRESULT joyGetDevCapsA(UINT_PTR uJoyID, LPJOYCAPSA pjc, UINT cbjc)',
            'MMRESULT joyGetPosEx(UINT uJoyID, LPJOYINFOEX pji)',
            'MMRESULT joyGetPos(UINT uJoyID, LPJOYINFO pji)',
        ]),
        /**
         * The control panel telling
         * the driver its settings moved. With no joystick there is nothing to
         * reread, and the notice is taken.
         */
        joyConfigChanged: {
            sig: 'MMRESULT joyConfigChanged(DWORD dwFlags)',
            handler: ()=>JOYERR_NOERROR,
        },
    };

    return {
        table,

        /**
         * Moves every open device's cursor, from outside any guest call.
         *
         * This is what a device driver's interrupt does and there is nothing
         * here that does it otherwise: the cursor only advances inside `settle`,
         * and `settle` is only reached from an entry point. A program that waits
         * for a buffer by spinning on WHDR_DONE in its own header -- which is a
         * normal thing to write, because on Windows the flag is set by somebody
         * else's thread -- calls nothing while it spins, so without this the
         * flag it is waiting for can never be set and the wait is a deadlock by
         * construction. Whoever drives the machine calls this on its own
         * schedule; the cost is one pass over the open devices.
         *
         * The flag is set here, and so is the notification: the window and
         * event forms are host-side, and a callback-form WOM_DONE has a thread
         * of its own to run on. Only a build without that thread has to hold a
         * callback back, because then the one place it can run is inside the
         * next entry point the program calls.
         */
        tick(){
            for (const device of devices.values())
            {
                settle(device);
                flush(device, MMSYSERR_NOERROR, false);
            }
            // A looped sound is fed a copy ahead of the one being heard, so
            // the seam between two falls where the file's own end is.
            if (playing?.loop && playing.track && playing.track.pending() < playing.frames)
            {
                playBytes(playing.track, playing.at, playing.length);
            }
        },

        /**
         * What every open device is doing, for whoever is measuring.
         *
         * A program that stops because a buffer did not come back is silent
         * about it -- it is inside its own wait, and from outside the whole
         * machine merely looks slow. These are the figures that tell the two
         * apart, and each is here because its absence has cost time:
         *
         * - `cursor` says which of the two clocks is driving this device. The
         *   two paths behave differently and only one of them is exercised by a
         *   page with the sound off, so a defect that only appears with a real
         *   device is invisible until this says which one ran.
         * - `written` against `retired` is the stall itself: a program hands
         *   over buffers and waits for them back, and a gap that stops closing
         *   is the failure, whatever caused it.
         * - `owed` and `deferred` say the buffer *did* come back and the
         *   program has not been told. With the notice thread this is only
         *   ever the open and close notices between a call and its answer.
         *   Without it a callback waits for the next winmm call the program
         *   makes, a program that made its last one is never told again, and
         *   `deferred` with a growing `owed` is exactly that shape.
         */
        diagnostics: ()=>[...devices.values()].map(device=>({
            handle: device.handle,
            cursor: device.track ? 'device' : 'clock',
            bytesPerSecond: device.bytesPerSecond,
            paused: device.paused,
            queued: device.queue.length,
            written: device.written,
            retired: device.retired,
            bytesWritten: device.bytesWritten,
            bytesRetired: device.bytesRetired,
            owed: device.pending.length,
            deferred: device.pending[0]?.kind === CALLBACK_FUNCTION,
        })),
    };
}
