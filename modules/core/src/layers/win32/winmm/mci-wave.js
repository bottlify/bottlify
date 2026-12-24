/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * MCI's `waveaudio` device: a WAVE file, or a new empty one, played from and to
 * a position in the time format set (milliseconds, bytes or samples), stopped,
 * paused, resumed and sought. The samples lie in the program's heap and play
 * through the output waveOut and PlaySound use (`player.js`).
 *
 * There is no capture device, so `record` answers as a machine without one, and
 * a new file stays empty; `save` and `delete` are refused and said.
 */

import { frameBytes } from './player.js';
import { keepWave } from './wave.js';
import { MCIERR, mciInteger, keywordAt, wordAfter } from './mci-words.js';

/** The time formats by the names `set` takes and by MCI_FORMAT_*. */
const [MILLISECONDS, BYTES, SAMPLES] = [0, 8, 9];
const TIME_FORMATS = new Map([['milliseconds', MILLISECONDS], ['ms', MILLISECONDS],
    ['bytes', BYTES], ['samples', SAMPLES]]);
const TIME_FORMAT_NAMES = new Map([[MILLISECONDS, 'milliseconds'], [BYTES, 'bytes'],
    [SAMPLES, 'samples']]);

/** MCI_STATUS_* items by number, which a command string may name them by too. */
const STATUS_ITEMS = ['', 'length', 'position', 'number of tracks', 'mode', 'media present',
    'time format', 'ready', 'current track'];

/** What a new file's `set` takes, and the field of its format each is, where it is one. */
const FORMAT_KEYWORDS = new Map([['samplespersec', 'sampleRate'], ['channels', 'channels'],
    ['bitspersample', 'bitsPerSample'], ['bytespersec', null], ['alignment', null]]);

/** @type {Readonly<Record<string, string>>} */
const CAPABILITIES = Object.freeze({
    'can play': 'true', 'can record': 'false', 'can save': 'true', 'can eject': 'false',
    'compound device': 'true', 'device type': 'waveaudio', 'has audio': 'true',
    'has video': 'false', 'uses files': 'true', 'inputs': '0', 'outputs': '1',
});

/**
 * @typedef {Object} WavePlay
 * @property {number} from @property {number} to
 * @property {import('./player.js').Clip | null} clip  while it sounds
 * @property {import('./mci.js').Ended | null} ended  until it is told of, through a pause
 */

/**
 * @typedef {Object} WaveDevice  its positions bytes into the samples
 * @property {{ block: number, at: number, length: number }} sound  block 0 for a new file
 * @property {import('./wave.js').WaveFormat} format
 * @property {string} file  the element opened, '' for a new one
 * @property {number} timeFormat  MCI_FORMAT_*
 * @property {number} position  where it stands while nothing plays
 * @property {boolean} paused
 * @property {WavePlay} play  the last one
 */

/**
 * @typedef {Object} MciWaveHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {ReturnType<typeof import('./player.js').createPlayer>} player
 * @property {(bytes: number) => number} allocate
 * @property {(address: number) => void} free
 * @property {(name: string) => Promise<{ at: number, size: number } | symbol | null>} readFile
 * @property {() => any} [openOutput]
 * @property {(api: string, detail: string) => void} [divergence]
 */

/**
 * @param {MciWaveHost} host
 * @returns {import('./mci.js').Driver}
 */
export function createMciWave({ guest, player, allocate, free, readFile, openOutput, divergence }){
    /** Bytes a millisecond plays. @param {WaveDevice} device */
    const perMs = ({ format })=>frameBytes(format) * format.sampleRate / 1000;
    /** @param {WaveDevice} device @param {number} bytes */
    const toFormat = (device, bytes)=>(device.timeFormat === BYTES ? bytes
        : device.timeFormat === SAMPLES ? Math.floor(bytes / frameBytes(device.format))
            : Math.min(Math.round(bytes / perMs(device)),
                Math.floor(device.sound.length / perMs(device))));
    /** @param {WaveDevice} device @param {number} value */
    const fromFormat = (device, value)=>{
        const align = frameBytes(device.format);
        return device.timeFormat === SAMPLES ? value * align
            : Math.floor((device.timeFormat === BYTES ? value : value * perMs(device)) / align)
                * align;
    };
    /** @param {WaveDevice} device */
    const where = device=>(device.play.clip
        ? device.play.from + Math.floor(player.position(device.play.clip)) : device.position);

    /** Silences the play where it stands; it may go on. @param {WaveDevice} device */
    const hold = device=>{
        const { play } = device;
        const { clip } = play;
        if (clip)
        {
            device.position = where(device);
            play.clip = null;
            player.stop(clip);
        }
    };

    /** @param {WaveDevice} device @param {boolean} completed */
    const tell = ({ play }, completed)=>{
        const { ended } = play;
        play.ended = null;
        ended?.(completed);
    };

    /** Ends the play going on, or paused, where it stands. @param {WaveDevice} device */
    const halt = device=>{
        hold(device);
        device.paused = false;
        tell(device, false);
    };

    /**
     * @param {WaveDevice} device @param {number} from @param {number} to
     * @param {WaveDevice['play']['ended']} ended
     */
    const start = (device, from, to, ended)=>{
        hold(device);
        device.paused = false;
        /** @type {WaveDevice['play']} */
        const going = { from, to, clip: null, ended };
        going.clip = player.start({ at: device.sound.at, format: device.format }, from, to,
            { over: completed=>{
                // Stopped by `hold`, the play is not over.
                if (completed)
                {
                    going.clip = null;
                    device.position = to;
                    tell(device, true);
                }
            } });
        device.play = going;
    };

    /** @param {WaveDevice} device @param {string[]} words */
    const status = (device, words)=>{
        if (words.length === 0 || words[0] === 'track')
        {
            return { error: words.length > 0 && mciInteger(words[1]) === null
                ? MCIERR.BAD_INTEGER : MCIERR.MISSING_PARAMETER };
        }
        const { format } = device;
        const align = frameBytes(format);
        /** @type {Record<string, string>} */
        const answers = {
            'length': String(toFormat(device, device.sound.length)),
            'position': String(toFormat(device, where(device))),
            'start position': '0',
            'number of tracks': '1',
            'current track': '1',
            'mode': device.play.clip ? 'playing' : device.paused ? 'paused' : 'stopped',
            'media present': 'true',
            'ready': 'true',
            'time format': TIME_FORMAT_NAMES.get(device.timeFormat) ?? '',
            'samplespersec': String(format.sampleRate),
            'channels': String(format.channels),
            'bitspersample': String(format.bitsPerSample),
            'bytespersec': String(align * format.sampleRate),
            'alignment': String(align),
            'format tag': format.float ? '3' : 'pcm',
            'input': 'none',
            'output': 'Wave Mapper',
            'level': '0',
        };
        const text = answers[STATUS_ITEMS[Number(words[0])] || words.join(' ')];
        return text === undefined ? { error: MCIERR.BAD_CONSTANT } : { error: 0, text };
    };

    /** @param {WaveDevice} device @param {string[]} words */
    const set = (device, words)=>{
        for (let at = 0; at < words.length; at += 2)
        {
            const [word, given] = words.slice(at);
            if (word === 'time' && given === 'format')
            {
                const name = words[++at + 1] ?? '';
                const format = TIME_FORMATS.get(name) ?? mciInteger(name) ?? -1;
                if (!TIME_FORMAT_NAMES.has(format))
                {
                    return { error: MCIERR.BAD_CONSTANT };
                }
                device.timeFormat = format;
                continue;
            }
            if (word === 'format' && given === 'tag')
            {
                at++;
                continue;
            }
            const field = FORMAT_KEYWORDS.get(word);
            if (field === undefined)
            {
                return { error: MCIERR.UNRECOGNIZED_KEYWORD };
            }
            if (device.file !== '')
            {
                return { error: MCIERR.NONAPPLICABLE_FUNCTION };
            }
            const value = mciInteger(given);
            if (value === null)
            {
                return { error: MCIERR.BAD_INTEGER };
            }
            if (value <= 0 || (word === 'bitspersample' && value !== 8 && value !== 16))
            {
                return { error: MCIERR.OUTOFRANGE };
            }
            if (field !== null)
            {
                device.format = { ...device.format, [field]: value };
            }
        }
        return { error: 0 };
    };

    /** @param {WaveDevice} device @param {string[]} words */
    const seek = (device, words)=>{
        const to = words[0] === 'to' ? words[1] : words[0];
        const value = to === 'start' ? 0 : to === 'end' ? device.sound.length : mciInteger(to);
        if (value === null)
        {
            return { error: MCIERR.BAD_INTEGER };
        }
        const position = to === 'end' ? value : fromFormat(device, value);
        if (position < 0 || position > device.sound.length)
        {
            return { error: MCIERR.OUTOFRANGE };
        }
        halt(device);
        device.position = position;
        return { error: 0 };
    };

    return {
        open(file, words){
            if (keywordAt(words, 'shareable') >= 0)
            {
                return { error: MCIERR.UNSUPPORTED_FUNCTION };
            }
            /** @param {WaveDevice['sound']} sound @param {WaveDevice['format']} format */
            const made = (sound, format)=>({ error: 0, device: /** @type {WaveDevice} */ ({
                sound, format, file, timeFormat: MILLISECONDS, position: 0, paused: false,
                play: { from: 0, to: 0, clip: null, ended: null } }) });
            if (file === '')
            {
                // The format a new file records in unless it is set.
                return made({ block: 0, at: 0, length: 0 },
                    { sampleRate: 11025, channels: 1, bitsPerSample: 8 });
            }
            return readFile(file).then(found=>{
                if (found === null || typeof found === 'symbol')
                {
                    return { error: found === null ? MCIERR.FILE_NOT_FOUND
                        : MCIERR.OUT_OF_MEMORY };
                }
                const wave = keepWave(guest, { allocate, free }, found.at, found.size, true);
                return wave ? made(wave, wave.format) : { error: MCIERR.INVALID_FILE };
            });
        },

        /**
         * Refused when the range runs backwards or past the end.
         *
         * @param {WaveDevice} device @param {string[]} words @param {boolean} wait
         * @param {(completed: boolean) => void} ended
         */
        play(device, words, wait, ended){
            void wait;
            /** @param {string} keyword @param {() => number} otherwise */
            const bound = (keyword, otherwise)=>{
                if (keywordAt(words, keyword) < 0)
                {
                    return otherwise();
                }
                const value = mciInteger(wordAfter(words, keyword));
                return value === null ? null : fromFormat(device, value);
            };
            const from = bound('from', ()=>where(device));
            const to = bound('to', ()=>device.sound.length);
            if (from === null || to === null)
            {
                return { error: MCIERR.BAD_INTEGER };
            }
            if (from < 0 || to < from || to > device.sound.length)
            {
                return { error: MCIERR.OUTOFRANGE };
            }
            if (openOutput?.() === null)
            {
                return { error: MCIERR.WAVE_OUTPUTSUNSUITABLE };
            }
            // A new start to the same end keeps what the play was to be told of.
            const goesOn = device.play.ended !== null && device.play.to === to;
            if (!goesOn)
            {
                halt(device);
            }
            start(device, from, to, ended);
            return { error: 0, goesOn };
        },

        /** @param {string} verb @param {WaveDevice} device @param {string[]} given */
        command(verb, device, given){
            const words = given.map(word=>word.toLowerCase());
            switch (verb)
            {
                case 'status':
                    return status(device, words);
                case 'set':
                    return set(device, words);
                case 'capability': {
                    const text = CAPABILITIES[words.join(' ')];
                    return text === undefined ? { error: MCIERR.BAD_CONSTANT } : { error: 0, text };
                }
                case 'info':
                    if (words[0] === 'file')
                    {
                        return device.file === '' ? { error: MCIERR.NONAPPLICABLE_FUNCTION }
                            : { error: 0, text: device.file };
                    }
                    return words[0] === 'product' ? { error: 0, text: 'Wave Audio' }
                        : { error: MCIERR.UNRECOGNIZED_KEYWORD };
                case 'stop':
                    halt(device);
                    return { error: 0 };
                case 'pause':
                    if (!device.play.clip)
                    {
                        return { error: device.paused ? 0 : MCIERR.NONAPPLICABLE_FUNCTION };
                    }
                    hold(device);
                    device.paused = true;
                    return { error: 0 };
                case 'resume':
                    if (device.paused)
                    {
                        start(device, device.position, device.play.to, device.play.ended);
                    }
                    return { error: 0 };
                case 'seek':
                    return seek(device, words);
                case 'cue':
                    return { error: device.play.clip ? MCIERR.NONAPPLICABLE_FUNCTION : 0 };
                case 'record':
                    return { error: MCIERR.WAVE_INPUTSUNSUITABLE };
                case 'save':
                case 'delete':
                    divergence?.('MCI', `the waveaudio device does not ${verb} a file`);
                    return { error: MCIERR.UNSUPPORTED_FUNCTION };
                default:
                    return { error: MCIERR.UNSUPPORTED_FUNCTION };
            }
        },

        /** @param {WaveDevice} device */
        close(device){
            halt(device);
            if (device.sound.block !== 0)
            {
                free(device.sound.block);
            }
        },
    };
}
