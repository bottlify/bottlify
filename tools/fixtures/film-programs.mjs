/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Programs of either width that play a film through DirectShow's filter graph, RenderFile and
 * IVideoWindow, and stop at a moment to be looked at. The film is made here, a second of each
 * colour with a white corner: what stands on the screen says which part of it was reached,
 * whether it is the right way up and where it was laid. An answer that is not the one due ends
 * the program with its line's number.
 */

import {
    CLSID_FILTER_GRAPH, IID_IGRAPH_BUILDER, IID_IMEDIA_CONTROL, IID_IMEDIA_EVENT,
    IID_IMEDIA_POSITION, IID_IMEDIA_SEEKING, IID_IVIDEO_WINDOW,
    IMEDIA_EVENT_SLOTS, IVIDEO_WINDOW_SLOTS,
} from '../../modules/core/src/layers/win32/quartz/interfaces.js';
import { partsOf } from '../../modules/core/src/system/signature.js';
import { callProgram, le } from './call-program.mjs';

const WIDTH = 160;
const HEIGHT = 120;
const RATE = 10;
/** RGB555 words a block of Microsoft Video 1 is one colour by, and the colours they are. */
const PARTS = [
    { word: 0xfc00, rgb: 0xff0000 }, { word: 0x83e0, rgb: 0x00ff00 },
    { word: 0x801f, rgb: 0x0000ff },
];
const CORNER = { word: 0xffff, rgb: 0xffffff };
const BLOCK = 4;
const AVIF_HASINDEX = 0x10;
const AVIIF_KEYFRAME = 0x10;

/** @param {string} words */
const ascii = words=>[...Buffer.from(words, 'latin1')];
/** @param {string} words */
const wide = words=>[...Buffer.from(`${words}\0`, 'utf16le')];
/** @param {number[]} values */
const longs = (...values)=>values.flatMap(value=>le(value, 4));
/** @param {string} id @param {number[]} bytes  an even number of them */
const chunk = (id, bytes)=>[...ascii(id), ...le(bytes.length, 4), ...bytes];
/** @param {string} kind @param {number[][]} parts */
const list = (kind, ...parts)=>chunk('LIST', [...ascii(kind), ...parts.flat()]);

/** One picture: blocks from the bottom row up, the top left quarter in the corner's colour.
 * @param {number} word */
function picture(word){
    /** @type {number[]} */
    const blocks = [];
    for (let row = HEIGHT / BLOCK - 1; row >= 0; row--)
    {
        for (let column = 0; column < WIDTH / BLOCK; column++)
        {
            const corner = row < HEIGHT / BLOCK / 2 && column < WIDTH / BLOCK / 2;
            blocks.push(...le(corner ? CORNER.word : word, 2));
        }
    }
    return [...blocks, 0, 0];
}

/** An AVI of a second of each of `PARTS`, every picture a key frame, and no sound. */
export function film(){
    const pictures = PARTS.flatMap(({ word })=>new Array(RATE).fill(picture(word)));
    const size = pictures[0].length;
    const header = chunk('avih', longs(1e6 / RATE, 0, 0, AVIF_HASINDEX, pictures.length, 0, 1,
        size, WIDTH, HEIGHT, 0, 0, 0, 0));
    const stream = chunk('strh', [...ascii('vidsCRAM'), ...longs(0, 0, 0, 1, RATE, 0,
        pictures.length, size, 0xffffffff, 0), ...le(0, 4), ...le(WIDTH, 2), ...le(HEIGHT, 2)]);
    const format = chunk('strf', [...longs(40, WIDTH, HEIGHT), ...le(1, 2), ...le(16, 2),
        ...ascii('CRAM'), ...longs(WIDTH * HEIGHT * 2, 0, 0, 0, 0)]);
    const index = pictures.flatMap((_, i)=>[...ascii('00dc'),
        ...longs(AVIIF_KEYFRAME, 4 + i * (size + 8), size)]);
    return new Uint8Array(chunk('RIFF', [...ascii('AVI '),
        ...list('hdrl', header, list('strl', stream, format)),
        ...list('movi', ...pictures.map(bytes=>chunk('00dc', bytes))), ...chunk('idx1', index)]));
}

/** @param {string} text  a GUID in braces */
const guid = text=>{
    const [a, b, c, d, e] = text.slice(1, -1).split('-');
    return [...le(parseInt(a, 16), 4), ...le(parseInt(b, 16), 2), ...le(parseInt(c, 16), 2),
        ...Buffer.from(d + e, 'hex')];
};
/** A slot of an interface, IUnknown's three before its own. @param {string[]} slots
 * @param {string} name */
const slotIn = (slots, name)=>3 + slots.findIndex(sig=>partsOf(sig).name === name);

const CLSCTX_INPROC_SERVER = 1;
const WS_POPUP_VISIBLE = 0x90000000;
const WS_CHILD_VISIBLE = 0x50000000;
const STD_OUTPUT_HANDLE = 0xfffffff5;
const INFINITE = 0xffffffff;
const EC_COMPLETE = 1;
const STATE_PAUSED = 1;
/** IGraphBuilder, IMediaControl and IMediaPosition: the slots asked for here. */
const RENDER_FILE = 13;
const RUN = 7;
const PAUSE = 8;
const GET_STATE = 10;
const GET_DURATION = 7;
const GET_POSITION = 9;
/** IMediaSeeking's. */
const SET_POSITIONS = 14;
const AM_SEEKING_ABSOLUTE = 1;
/** Said by the program once it is where it is to be looked at. */
export const THERE = 'the film is there';

/** Where the picture is laid in the window that owns it, and where it is moved to. */
const PLACE = [80, 60, 320, 240];
const MOVED = [280, 200, 200, 160];

/** The high half of a double: of two that are not negative the larger has the larger.
 * @param {number} value */
const highHalf = value=>new DataView(new Float64Array([value]).buffer).getInt32(4, true);

/**
 * @typedef {Object} Scene  what a program does with its film once it runs
 * @property {(number | 'end')} until  the seconds to play, or to EC_COMPLETE;
 *     0: it is paused and never run
 * @property {boolean} [again]  once played out, sent back to its start and played `until` there
 * @property {number} [moveAt]  the seconds at which the picture is moved
 *
 * @param {32 | 64} bits @param {Scene} scene @returns {Uint8Array}
 */
function filmProgram(bits, { until, again, moveAt }){
    return callProgram({
        bits,
        imports: {
            'KERNEL32.dll': ['Sleep', 'GetStdHandle', 'WriteFile'],
            'USER32.dll': ['CreateWindowExA', 'UpdateWindow'],
            'ole32.dll': ['CoInitialize', 'CoCreateInstance'],
        },
        cells: [],
        variables: ['window', 'graph', 'control', 'position', 'seeking', 'event', 'video',
            'answer', 'asked',
            'output', 'written'],
        data: {
            seconds: le(0, 8), later: le(0, 8), rectangle: longs(0, 0, 0, 0),
            className: ascii('STATIC\0'), title: ascii('film\0'), there: ascii(THERE),
            name: wide('film.avi'), filterGraph: guid(CLSID_FILTER_GRAPH),
            builder: guid(IID_IGRAPH_BUILDER), ofControl: guid(IID_IMEDIA_CONTROL),
            ofPosition: guid(IID_IMEDIA_POSITION), ofEvent: guid(IID_IMEDIA_EVENT),
            ofSeeking: guid(IID_IMEDIA_SEEKING), start: le(0, 8), ofVideo: guid(IID_IVIDEO_WINDOW),
        },
        routines: {},
        room: 0x1800,
        main: p=>{
            let line = 0;
            /** Ends the program where the long at an address is not the one due.
             * @param {number} address @param {number} due */
            const expect = (address, due)=>{
                line++;
                p.load(1, address);
                p.bytes.push(0x8b, 0x01, 0x3d, ...le(due >>> 0, 4), 0x74, 0); // cmp [ecx], due; je
                const from = p.bytes.length;
                p.call('ExitProcess', line);
                p.bytes[from - 1] = p.bytes.length - from;
            };
            /** A method that is to answer S_OK. @param {string} object @param {number} slot
             * @param {import('./call-program.mjs').Arg[]} args */
            const ask = (object, slot, ...args)=>{
                p.method(object, slot, ...args);
                p.keep('answer');
                expect(p.at('answer'), 0);
            };
            const video = (/** @type {string} */ name,
                /** @type {import('./call-program.mjs').Arg[]} */ ...args)=>
                ask('video', slotIn(IVIDEO_WINDOW_SLOTS, name), ...args);
            /** @param {number} seconds */
            const playedTo = seconds=>{
                const look = p.bytes.length;
                p.call('Sleep', 10);
                ask('position', GET_POSITION, p.at('seconds'));
                p.load(1, p.at('seconds') + 4);
                p.bytes.push(0x8b, 0x01, 0x3d, ...le(highHalf(seconds), 4), 0x0f, 0x8c); // jl
                p.bytes.push(...le(look - p.bytes.length - 4 >>> 0, 4));
            };
            /** @param {number[]} place */
            const lay = place=>{
                video('SetWindowPosition', ...place);
                const at = p.at('rectangle');
                video('GetWindowPosition', at, at + 4, at + 8, at + 12);
                place.forEach((edge, i)=>expect(at + 4 * i, edge));
            };

            p.call('CreateWindowExA', 0, p.at('className'), p.at('title'), WS_POPUP_VISIBLE, 0, 0,
                640, 480, 0, 0, 0, 0);
            p.keep('window');
            p.call('UpdateWindow', { of: 'window' });
            p.call('CoInitialize', 0);
            p.call('CoCreateInstance', p.at('filterGraph'), 0, CLSCTX_INPROC_SERVER,
                p.at('builder'), p.at('graph'));
            p.keep('answer');
            expect(p.at('answer'), 0);
            for (const [iid, into] of [['ofControl', 'control'], ['ofPosition', 'position'],
                ['ofSeeking', 'seeking'], ['ofEvent', 'event'], ['ofVideo', 'video']])
            {
                ask('graph', 0, p.at(iid), p.at(into));
            }
            ask('graph', RENDER_FILE, p.at('name'), 0);
            ask('position', GET_DURATION, p.at('seconds'));
            expect(p.at('seconds') + 4, highHalf(PARTS.length));
            video('put_Owner', { of: 'window' });
            video('put_WindowStyle', WS_CHILD_VISIBLE);
            lay(PLACE);
            until !== 0 && ask('control', RUN);
            if (moveAt !== undefined)
            {
                playedTo(moveAt);
                lay(MOVED);
            }
            if (until === 'end' || again)
            {
                ask('event', slotIn(IMEDIA_EVENT_SLOTS, 'WaitForCompletion'), INFINITE,
                    p.at('asked'));
                expect(p.at('asked'), EC_COMPLETE);
            }
            if (again)
            {
                // It runs still: a loop seeks on EC_COMPLETE and calls nothing more.
                ask('seeking', SET_POSITIONS, p.at('start'), AM_SEEKING_ABSOLUTE, 0, 0);
            }
            if (until !== 'end')
            {
                until !== 0 && playedTo(until);
                ask('control', PAUSE);
                ask('control', GET_STATE, INFINITE, p.at('asked'));
                expect(p.at('asked'), STATE_PAUSED);
                ask('position', GET_POSITION, p.at('seconds'));
                // Longer than any one part: a film that went on is of another colour by then.
                p.call('Sleep', 1500);
                ask('position', GET_POSITION, p.at('later'));
                for (const half of [0, 4])
                {
                    p.load(0, p.at('seconds') + half);
                    p.load(1, p.at('later') + half);
                    p.bytes.push(0x8b, 0x00, 0x3b, 0x01, 0x74, 0); // cmp [eax], [ecx]; je
                    const from = p.bytes.length;
                    p.call('ExitProcess', ++line);
                    p.bytes[from - 1] = p.bytes.length - from;
                }
            }
            p.call('GetStdHandle', STD_OUTPUT_HANDLE);
            p.keep('output');
            p.call('WriteFile', { of: 'output' }, p.at('there'), THERE.length, p.at('written'), 0);
            p.call('Sleep', 0x7fffffff);
        },
    });
}

/** The corner, the other three quarters and the black around them. @param {number[]} place
 * @param {number} rgb */
const samplesAt = ([left, top, width, height], rgb)=>[
    { x: left + 8, y: top + 8, rgb: CORNER.rgb },
    { x: left + width - 8, y: top + 8, rgb },
    { x: left + 8, y: top + height - 8, rgb },
    { x: left + width - 8, y: top + height - 8, rgb },
    { x: left - 8, y: top + 8, rgb: 0 },
    { x: left + width + 8, y: top + height + 8, rgb: 0 },
];

/** @param {number[]} place @param {number} part @param {Scene} scene */
const both = (place, part, scene)=>/** @type {const} */ ([32, 64]).map(bits=>({
    program: ()=>filmProgram(bits, scene), samples: samplesAt(place, PARTS[part].rgb),
    files: ()=>({ 'film.avi': film() }), says: THERE, needs: 'vendor/video-decoder.wasm' }));

const [cued32, cued64] = both(PLACE, 0, { until: 0 });
const [first32, first64] = both(PLACE, 0, { until: 0.05 });
const [paused32, paused64] = both(PLACE, 1, { until: 1.5 });
const [again32, again64] = both(PLACE, 1, { until: 1.5, again: true });
const [ended32, ended64] = both(MOVED, 2, { until: 'end', moveAt: 2.1 });

/** Paused before it is run, at its first picture, in its middle, and there once played again
 * from its end; played out, moved on the way. */
export const FILM_STILL = {
    'film-cued': cued32, 'film-cued-64': cued64,
    'film-first': first32, 'film-first-64': first64,
    'film-paused': paused32, 'film-paused-64': paused64,
    'film-again': again32, 'film-again-64': again64,
    'film-ended': ended32, 'film-ended-64': ended64,
};
