/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesPerCall } from '../../../../../../tools/fixtures/allocation.mjs';
import { BindingLists, FrameCommands } from './frame-commands.js';

const VIEW = { x: 1, y: 2, width: 30, height: 40, minDepth: 0, maxDepth: 1 };
const PART = { left: 1, top: 2, right: 3, bottom: 4 };
const WHOLE = { left: 0, top: 0, right: 64, bottom: 32 };
const BUILD = { index: 5 };
const UPLOAD = { format: 'rgba8unorm', mipLevel: 1, width: 4, height: 4 };

test('a frame\'s commands are in the order recorded, each with what it was given', ()=>{
    const commands = new FrameCommands();
    const [from, into] = [{ texture: 1 }, { texture: 2 }];
    for (let frame = 0; frame < 3; frame++)
    {
        commands.clear();
        assert.equal(commands.length, 0);
        const pass = commands.pass();
        commands.viewport(VIEW);
        const first = commands.scissor(1, 2, 3, 4);
        commands.scissor(5, 6, 7, 8);
        commands.copy(from, 1, 2, into, 3, 4, 5, 6);
        commands.stretch(from, PART, into, WHOLE, true, BUILD);
        commands.upload(into, { format: 'r8unorm', mipLevel: 1, width: 2, height: 3 },
            undefined, 'a');
        commands.upload(into, { format: 'bc1', mipLevel: 0, width: 4, height: 4, layer: 5, x: 6,
            y: 7, depth: 8 }, 'dxt1', 'b');
        commands.push(BUILD);
        assert.equal(commands.last, BUILD);
        const list = commands.list();
        assert.equal(list[0], pass);
        assert.equal(list[2].rect, first, 'a second scissor leaves the first as it was');
        assert.deepEqual(list.slice(1), [
            { kind: 'viewport', rect: VIEW },
            { kind: 'scissor', rect: { x: 1, y: 2, width: 3, height: 4 } },
            { kind: 'scissor', rect: { x: 5, y: 6, width: 7, height: 8 } },
            { kind: 'copy', source: from, destination: into, sourceOrigin: { x: 1, y: 2 },
                destinationOrigin: { x: 3, y: 4 }, width: 5, height: 6 },
            { kind: 'stretch', source: from, destination: into, rect: PART, destRect: WHOLE,
                linear: true, build: BUILD, pipeline: 5 },
            { kind: 'upload', surface: into, format: 'r8unorm', mipLevel: 1, width: 2, height: 3,
                layer: 0, x: 0, y: 0, depth: 0, blocks: undefined, key: 'a' },
            { kind: 'upload', surface: into, format: 'bc1', mipLevel: 0, width: 4, height: 4,
                layer: 5, x: 6, y: 7, depth: 8, blocks: 'dxt1', key: 'b' },
            BUILD]);
    }
});

test('a viewport of an empty or upturned depth range draws a thousandth over its bottom', ()=>{
    // Wine's d3d9 test_viewport.
    const commands = new FrameCommands();
    commands.viewport({ ...VIEW, minDepth: 0, maxDepth: 0 });
    commands.viewport({ ...VIEW, minDepth: 0.5, maxDepth: 0 });
    assert.deepEqual(commands.list().map(({ rect })=>[rect.minDepth, rect.maxDepth]),
        [[0, 0.001], [0.5, 0.501]]);
});

test('a frame over names none of its surfaces', ()=>{
    const commands = new FrameCommands();
    const surface = {};
    const pass = commands.pass();
    pass.target = pass.depth = pass.extra = pass.attachment.view = surface;
    pass.depthStencilAttachment = pass.attachment;
    commands.copy(surface, 0, 0, surface, 0, 0, 1, 1);
    commands.stretch(surface, PART, surface, WHOLE, false, BUILD);
    commands.upload(surface, UPLOAD, undefined, '');
    const list = commands.list();
    commands.clear();
    assert.ok(commands.items.every(one=>one === null));
    for (const command of list)
    {
        assert.ok(Object.values(command).every(value=>value !== surface), command.kind);
    }
    assert.equal(pass.attachment.view, null);
});

test('a frame as long as an earlier one makes nothing', async()=>{
    const commands = new FrameCommands();
    const surface = {};
    const made = await bytesPerCall(()=>{
        commands.clear();
        for (let time = 0; time < 50; time++)
        {
            commands.pass();
            commands.viewport(VIEW);
            commands.scissor(time, 2, 3, 4);
            commands.copy(surface, 1, 2, surface, 3, 4, 5, 6);
            commands.stretch(surface, PART, surface, WHOLE, true, BUILD);
            commands.upload(surface, UPLOAD, undefined, 'key');
        }
    }, { calls: 4000 });
    assert.ok(made < 100, `${made} bytes by 300 commands`);
});

test('a frame\'s lists are apart, and as many are made as a frame has of one length', async()=>{
    const lists = new BindingLists();
    const all = new Set();
    for (let frame = 0; frame < 60; frame++)
    {
        lists.clear();
        const here = new Set();
        for (let draw = 0; draw < 40; draw++)
        {
            // Ten of each of four lengths, at other draws in every frame.
            const list = lists.take((draw + frame) % 4);
            assert.equal(list.length, (draw + frame) % 4);
            here.add(list);
            all.add(list);
        }
        assert.equal(here.size, 40, 'no two draws have one');
    }
    assert.equal(all.size, 40);
});
