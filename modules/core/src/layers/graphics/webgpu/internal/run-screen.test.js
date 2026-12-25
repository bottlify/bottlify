/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The run's screen over surfaces it borrows, against one that copies every frame it is given:
 * the canvas and the picture a tool would read are the same bytes after every task, whatever
 * the programs do between two presents - draw half of the next frame and send it off, write
 * into the surface shown, let go of it - and whatever is laid over the picture meanwhile.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testScratch } from '../../../cache/testing.fixture.js';
import { createBackend } from '../backend.js';
import { createFakeDevice } from './checked-device.fixture.js';
import { SETTLE_SHOWN, createRunScreen } from './run-screen.js';

const FORMAT = 'bgra8unorm';
/** Render attachment, texture binding and both copies: what a drawing API makes its own of. */
const DRAWN = 0x17;
const STORAGE = 0x08;
const TEXTURE_BINDING = 0x04;

/** @typedef {{ left: number, top: number, right: number, bottom: number }} Rect */

/**
 * A device, the one backend of the graphics worker on it, and the screen: `borrows`, or every
 * frame is copied as it is presented.
 *
 * @param {boolean} borrows
 */
function rig(borrows){
    const gpu = createFakeDevice();
    /** @type {{ processId: number, rect: Rect, visible: boolean }[]} the topmost first */
    let windows = [];
    /** Whose frame is being played. */
    let playing = 1;
    /** Presented in this task and not shown yet, by process. @type {Map<number, any>} */
    const waiting = new Map();
    let frames = 0;
    const screen = createRunScreen({ device: gpu.device, queue: gpu.queue, screen: gpu.screen,
        canvas: gpu.canvas, windows: ()=>windows, foreground: ()=>null, now: ()=>0 });
    const backend = createBackend({ scratches: testScratch, device: gpu.device, queue: gpu.queue,
        now: ()=>0,
        onScreen: { wrote: screen.wrote, overwriting: screen.overwriting,
            submitting: presents=>screen.submitting(presents ? playing : null) },
        presentTo: ({ surface })=>{
            const frame = { surface, frameIndex: ++frames, source: playing, lent: borrows };
            screen.take(frame);
            waiting.set(playing, frame);
        } });
    /** @param {any} frame @param {any} surface @param {number} value */
    const fill = (frame, surface, value)=>frame.beginPass({ target: surface, clear: true,
        clearValue: { r: value / 255, g: value / 255, b: value / 255, a: 1 } });
    return { gpu, screen, backend, waiting,
        /** @param {string} label @param {number} width @param {number} [usage] */
        surface: (label, width, usage = DRAWN)=>backend.createSurface({ label, width, height: 4,
            format: FORMAT, usage }),
        /** @param {typeof windows} next */
        place: next=>{
            windows = next;
        },
        /**
         * A frame of `source`: passes that fill surfaces, `more` of it, then a present or, with
         * none, a flush.
         *
         * @param {number} source @param {[any, number][]} passes @param {any} [shown]
         * @param {(frame: any) => void} [more]
         */
        frame(source, passes, shown, more){
            playing = source;
            const frame = backend.beginFrame({ cut: null });
            passes.forEach(([surface, value])=>fill(frame, surface, value));
            more?.(frame);
            shown && frame.present(shown);
            frame.end();
        },
        /** Texels for a surface, at once or `staged` for the next frame, whoever's it is.
         * @param {any} surface @param {number} value @param {boolean} staged */
        upload: ({ texture, width }, value, staged)=>backend.uploadTexture({ texture,
            format: FORMAT, width, height: 4, staging: staged,
            data: new Uint8Array(width * 16).fill(value) }),
        /** The task ends: what was presented in it is shown. */
        task(){
            const ended = [...waiting.values()];
            waiting.clear();
            ended.forEach(frame=>screen.show(frame));
        },
        /** The canvas, and what a tool reads of the screen: a byte a pixel. */
        seen(){
            const texels = (/** @type {any} */ texture)=>texture?.bytes
                ? [...texture.bytes].filter((_, at)=>at % 4 === 0).join(' ') : 'nothing';
            const standing = screen.standing();
            return { canvas: gpu.screen.canvas.width > 0
                ? texels(gpu.screen.getCurrentTexture()) : 'nothing',
            size: [gpu.canvas.width, gpu.canvas.height],
            standing: standing && [texels(standing.surface.texture), standing.surface.width] };
        } };
}

/** The whole of a screen, and a part. */
const WHOLE = { left: 0, top: 0, right: 8, bottom: 4 };
const PART = { left: 2, top: 1, right: 5, bottom: 3 };
/** @param {number} processId @param {Rect} [rect] */
const window = (processId, rect = WHOLE)=>({ processId, rect, visible: true });
const VEIL = new Uint8Array(3 * 2 * 4).fill(0x77);

/** The same program on both screens, compared after each step. @param {((r: any) => void)[]} steps */
function both(steps){
    const [borrowing, copying] = [rig(true), rig(false)];
    steps.forEach((step, at)=>{
        step(borrowing);
        step(copying);
        // What presented and is not shown yet is another task's.
        assert.deepEqual(borrowing.seen(), copying.seen(), `after step ${at}: ${step}`);
    });
    assert.deepEqual([borrowing.gpu.errors, copying.gpu.errors], [[], []]);
    return { borrowing, copying };
}

/** One process, its window over the screen, its surface `s` and another, `t`. @param {any} r */
const one = r=>{
    r.place([window(1)]);
    r.s = r.surface('s', 8);
    r.t = r.surface('t', 8);
};
/** Whole frames of it. @type {(value: number) => (r: any) => void} */
const whole = value=>r=>{
    r.frame(1, [[r.s, value]], r.s);
    r.task();
};

test('frames of one process alone reach the canvas with no copy of them kept, and a surface\'s'
    + ' worth of memory less', ()=>{
    const { borrowing, copying } = both([one, whole(10), whole(20), whole(30)]);
    assert.equal(borrowing.screen.figures().kept, 0);
    assert.equal(copying.screen.figures().kept, 3);
    assert.equal(borrowing.gpu.of('copyTextureToTexture').length, 3, 'the canvas\'s alone');
    const layers = (/** @type {any} */ r)=>r.gpu.of('createTexture').filter(
        (/** @type {any} */ call)=>/^layer/.test(call.descriptor.label)).length;
    assert.deepEqual([layers(borrowing), layers(copying)], [0, 1]);
});

test('half of the next frame sent off, the picture seen from then on is the last whole one: under'
    + ' a message box, a second process\'s window, and as it goes', ()=>{
    const half = (/** @type {any} */ r)=>r.frame(1, [[r.s, 99]]);
    for (const event of [
        (/** @type {any} */ r)=>r.screen.veil(1, { width: 8, height: 4 }, [PART], VEIL),
        (/** @type {any} */ r)=>{
            const other = r.surface('other', 8);
            r.place([window(2, PART), window(1)]);
            r.frame(2, [[other, 200]], other);
            r.task();
        },
    ])
    {
        const { borrowing } = both([one, whole(10), half, event, half,
            (/** @type {any} */ r)=>r.screen.unveil(1),
            (/** @type {any} */ r)=>{
                r.place([window(1)]);
                r.screen.forget(2);
            }, whole(50), whole(60)]);
        assert.ok(borrowing.screen.figures().kept > 0);
    }
});

test('a frame presented and spoiled within the task is shown as it was presented', ()=>{
    both([one, r=>{
        r.frame(1, [[r.s, 10]], r.s);
        r.frame(1, [[r.s, 99]]);
        r.task();
    }, r=>{
        r.frame(1, [[r.s, 20]], r.s);
        r.frame(1, [[r.s, 30]], r.s);
        r.task();
    }]);
});

test('a flush that leaves the surface shown alone takes no copy of it', ()=>{
    // As OpenGL draws: into its own colour, a swap copying into the surface shown.
    const { borrowing } = both([one, whole(10), r=>r.frame(1, [[r.t, 99]]), r=>r.frame(1, []),
        whole(20)]);
    assert.equal(borrowing.screen.figures().kept, 0);
});

test('a surface let go of, or written past the frames, leaves its last picture', ()=>{
    both([one, whole(10), r=>r.backend.destroySurface(r.s),
        r=>r.screen.veil(1, { width: 8, height: 4 }, [PART], VEIL), r=>r.screen.unveil(1)]);
    // Let go of while a frame may still read it: destroyed once that frame is submitted.
    both([one, whole(10), r=>r.backend.releaseSurface(r.s), r=>{
        r.backend.markPresent();
        r.backend.beginFrame({}).end();
        assert.ok(r.s.texture.destroyed);
    }, r=>r.screen.veil(1, { width: 8, height: 4 }, [PART], VEIL)]);
    both([one, whole(10), r=>r.upload(r.s, 99, false),
        r=>r.screen.veil(1, { width: 8, height: 4 }, [PART], VEIL)]);
    both([one, whole(10), r=>r.backend.dispose(),
        r=>r.screen.veil(1, { width: 8, height: 4 }, [PART], VEIL)]);
});

test('what another process\'s frame carries into the surface shown is no part of its picture', ()=>{
    /** @type {((r: any) => void)[]} by what a frame writes a texture with */
    const ways = [r=>r.frame(2, [[r.s, 99]], r.other), r=>{
        r.upload(r.s, 99, true);
        r.frame(2, [], r.other);
    }, r=>r.frame(2, [], r.other, ()=>r.upload(r.s, 99, true)),
    r=>r.frame(2, [], r.other, (/** @type {any} */ frame)=>frame.copyTexture(
        { texture: r.t.texture }, { texture: r.s.texture }, { width: 8, height: 4 })),
    r=>r.frame(2, [], r.other, (/** @type {any} */ frame)=>frame.copyThroughBuffer(
        { texture: r.t.texture }, { texture: r.s.texture }, { width: 8, height: 4 }, 4))];
    for (const way of ways)
    {
        const { borrowing } = both([one, r=>{
            r.other = r.surface('other', 8);
            r.frame(1, [[r.t, 55]]);
        }, whole(10), way, r=>r.task(),
        r=>r.screen.veil(1, { width: 8, height: 4 }, [PART], VEIL)]);
        assert.equal(borrowing.screen.figures().kept, 1);
    }
});

test('a surface a shader may write into through a view is not borrowed', ()=>{
    const { borrowing } = both([r=>{
        one(r);
        r.s = r.surface('s', 8, DRAWN | STORAGE);
    }, whole(10), whole(20)]);
    assert.equal(borrowing.screen.figures().kept, 2);
});

test('a surface no pass can read is borrowed but while a gamma ramp is in effect, whose pass reads'
    + ' the picture', ()=>{
    const curve = Uint16Array.from({ length: 256 }, (_, k)=>65535 - k * 257);
    const ramp = { red: curve, green: curve, blue: curve };
    const { borrowing, copying } = both([r=>{
        one(r);
        r.s = r.surface('s', 8, DRAWN & ~TEXTURE_BINDING);
    }, whole(10), r=>r.screen.ramp(ramp), r=>r.screen.veil(1, { width: 8, height: 4 }, [PART],
        VEIL), r=>r.screen.unveil(1), whole(20), r=>r.screen.ramp(null), whole(30)]);
    assert.equal(borrowing.screen.figures().kept, 2, 'as the ramp came, and the frame under it');
    assert.equal(borrowing.screen.figures().gammaShown, copying.screen.figures().gammaShown);
});

test('the copy\'s own texture goes once enough frames were shown without one', ()=>{
    const { borrowing: { gpu } } = both([one, whole(10), r=>r.frame(1, [[r.s, 99]]),
        ...Array.from({ length: SETTLE_SHOWN + 1 }, (_, k)=>whole(k % 200))]);
    const layers = gpu.of('createTexture').filter((/** @type {any} */ call)=>
        /^layer/.test(call.descriptor.label));
    assert.deepEqual(layers.map((/** @type {any} */ call)=>call.texture.destroyed), [true]);
});

test('seeded programs of two processes: whole and half frames, veils, windows that come and go,'
    + ' surfaces resized and let go of, a process ending, seen as if every frame were kept', ()=>{
    let copies = 0;
    let borrowed = 0;
    for (let seed = 1; seed <= 150; seed++)
    {
        let state = seed * 7919;
        const below = (/** @type {number} */ n)=>{
            state = Math.imul(state, 1664525) + 1013904223 >>> 0;
            return Math.floor(state / 2 ** 32 * n);
        };
        /** @type {((r: any) => void)[]} */
        const steps = [r=>{
            r.of = { 1: [r.surface('a', 8), r.surface('b', 8)], 2: [r.surface('c', 8),
                r.surface('d', 8)] };
            r.place([window(1)]);
        }];
        for (let k = 0; k < 60; k++)
        {
            const [who, which, other, value] = [1 + below(4) % 3 % 2, below(2), below(2),
                1 + below(250)];
            const roll = below(20);
            const [veiled, tall] = [below(2) === 0, below(3)];
            const width = [8, 8, 6][below(3)];
            const placed = [[window(1)], [window(2)], [window(2, PART), window(1)],
                [window(1, PART), window(2)], []][below(5)];
            steps.push(roll < 8 ? r=>{
                r.frame(who, [[r.of[who][which], value]], r.of[who][which]);
                tall && r.task();
            } : roll < 11 ? r=>r.frame(who, [[r.of[who][which], value], [r.of[who][other], 7]])
                : roll < 13 ? r=>r.screen.veil(who, { width: 8, height: 4 }, [PART],
                    VEIL.map(byte=>byte ^ value))
                    : roll < 14 ? r=>r.screen.unveil(who)
                        : roll < 16 ? r=>r.place(placed)
                            : roll < 18 ? r=>{
                                r.backend.destroySurface(r.of[who][which]);
                                r.of[who][which] = r.surface(`new ${k}`, width);
                            } : roll < 19 ? r=>{
                                r.waiting.delete(who);
                                r.screen.forget(who);
                            } : r=>{
                                const { texture, width: across } = r.of[who][which];
                                r.backend.uploadTexture({ texture, format: FORMAT, width: across,
                                    height: 4, data: new Uint8Array(across * 16).fill(value) });
                            });
            veiled || steps.push(r=>r.task());
        }
        const { borrowing, copying } = both(steps);
        copies += copying.screen.figures().kept;
        borrowed += copying.screen.figures().kept - borrowing.screen.figures().kept;
    }
    assert.ok(borrowed > copies / 4, `${borrowed} of ${copies} copies not made`);
});
