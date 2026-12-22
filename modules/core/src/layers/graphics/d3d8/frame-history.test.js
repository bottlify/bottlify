/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { settledBytes } from '../opengl/allocation.fixture.js';
import { random } from '../remote/played-fixtures.js';
import { createFrameHistory } from './frame-history.js';

const SURFACES = [null, { w: 640, h: 480 }, { w: 256, h: 256 }, { w: 1024, h: 1024 }];
const VIEWPORT = { x: 1, y: 2, width: 3, height: 4 };
const FOGS = ['3/00102030/0..1/1', '0/ffffffff/1..20/0.5/vsv-', '1/00000000/0..0/0'];

/** One frame drawn at random. @param {ReturnType<typeof random>} next */
function frameOf(next){
    const draws = Array.from({ length: next.below(30) }, ()=>({ surface: next.pick(SURFACES),
        view: [next.below(3), 0, 64 * (1 + next.below(4)), 64],
        fog: next.below(2) === 0 ? next.pick(FOGS) : '' }));
    return { draws, back: next.pick(SURFACES.slice(1)), clear: next.below(3) - 1,
        lights: Array.from({ length: next.below(4) }, ()=>({
            Diffuse: { r: next.below(1000) / 999, g: next.below(2), b: 0.12345 },
            Position: { x: next.below(100) - 50.4, y: 0.6, z: -7 } })) };
}

/** @param {ReturnType<typeof createFrameHistory>} history @param {any} frame @param {number} index */
function record(history, frame, index){
    const stats = history.current();
    // By index: an iterator's results would be counted with what the history makes.
    for (let at = 0; at < frame.draws.length; at++)
    {
        const { surface, view, fog } = frame.draws[at];
        stats.draws++;
        const into = stats.targetOf(surface) ?? stats.addTarget(surface, surface?.w ?? -1,
            surface?.h ?? -1);
        into.draws++;
        into.through(view[0], view[1], view[2], view[3]);
        if (surface !== frame.back)
        {
            stats.offscreenDraws++;
            into.offscreen = true;
        }
        if (fog)
        {
            stats.foggedBy(fog);
        }
    }
    stats.clearColor = frame.clear;
    return history.close(index, frame.back, frame.back.w, frame.back.h,
        VIEWPORT, frame.lights);
}

/** What the renderer wrote of a frame at its present. @param {any} frame @param {number} index */
function written(frame, index){
    const targets = new Map();
    const fogs = new Map();
    for (const { surface, view, fog } of frame.draws)
    {
        const into = targets.get(surface) ?? { draws: 0, views: new Set() };
        targets.set(surface, into);
        into.draws++;
        into.views.add(view.join());
        if (fog)
        {
            fogs.set(fog, (fogs.get(fog) ?? 0) + 1);
        }
    }
    const round = (/** @type {number} */ value)=>Math.round(value * 1000) / 1000;
    const offscreen = [...targets.keys()].filter(surface=>surface !== frame.back);
    return { index, draws: frame.draws.length, placeholder: 0, truncated: 0, uploads: 0,
        textures: 0, clears: 0,
        clearColor: frame.clear < 0 ? '' : `#${frame.clear.toString(16).padStart(8, '0')}`,
        offscreenDraws: offscreen.reduce((sum, one)=>sum + targets.get(one).draws, 0),
        offscreenTargets: offscreen.length,
        targets: [...targets].map(([surface, { draws, views }])=>
            `${surface === frame.back ? 'back ' : ''}`
            + `${surface ? `${surface.w}x${surface.h}` : 'none'} x${draws}`
            + (views.size > 1 ? ` in ${Math.min(views.size, 8)}${views.size >= 8 ? '+' : ''} views`
                : '')).join(', '),
        viewport: '1,2 3x4', target: `${frame.back.w}x${frame.back.h}`,
        fogged: frame.draws.filter((/** @type {any} */ one)=>one.fog).length,
        fog: frame.draws.findLast((/** @type {any} */ one)=>one.fog)?.fog ?? '',
        fogs: [...fogs].map(([setting, draws])=>`${setting}x${draws}`).join(' '),
        lights: frame.lights.map((/** @type {any} */ { Diffuse, Position })=>
            `${round(Diffuse.r)},${round(Diffuse.g)},${round(Diffuse.b)}@${Math.round(Position.x)},`
            + `${Math.round(Position.y)},${Math.round(Position.z)}`).join(' '),
        drawMs: 0, heldDraws: 0 };
}

test('the report tells the last frames as they were written at each present, in order', ()=>{
    const next = random(3);
    const history = createFrameHistory(7, true);
    /** @type {any[]} */
    const wanted = [];
    for (let index = 0; index < 400; index++)
    {
        const frame = frameOf(next);
        const closed = record(history, frame, index);
        const told = written(frame, index);
        if (next.below(2) === 0)
        {
            // Its replay ends after the present, before the record comes round again.
            closed.replayMs = 1.23456;
            /** @type {any} */ (told).replayMs = 1.23;
        }
        wanted.push(told);
        assert.deepEqual(history.told(), wanted.slice(-7));
        assert.ok(closed.targets.every(into=>into.surface === null), 'no surface is kept');
    }
});

test('a frame like those before it leaves nothing for the collector', async()=>{
    const next = random(5);
    const history = createFrameHistory(4, true);
    const frames = Array.from({ length: 8 }, ()=>frameOf(next));
    let index = 0;
    const play = ()=>{
        for (let k = 0; k < 4000; k++)
        {
            record(history, frames[k & 7], index++);
        }
    };
    play();
    const left = await settledBytes(play, 4000 * 16) / 4000;
    // The text of a frame was 1 to 2 KB.
    assert.ok(left <= 16, `${left.toFixed(0)} bytes a frame`);
});
