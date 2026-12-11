/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { diffLines, framesOf, framesText, frameLines, interfaceNames, isPresent, parseCall,
    readableName }
    from './frame-calls.mjs';

/**
 * A log as `game.mjs --log --log-times` writes it: calls of one thread, a
 * present ending each frame.
 *
 * @param {[number, string][]} calls
 */
const log = calls=>calls.map(([at, name])=>
    `${at.toFixed(1)} game.exe#4/2  0x00401000  ${name}(0x1, "a(b)"@0x2) = 0`);

const main = log([
    [5, 'GetTickCount'],
    [10, 'IDirect3DDevice9::Present'],
    [12, 'GetTickCount'], [13, 'IDirect3DDevice9::SetTexture'], [20, 'IDirect3DDevice9::Present'],
    [22, 'GetTickCount'], [30, 'IDirect3DDevice9::Present'],
    [33, 'GetTickCount'],
]);
const dev = log([
    [10, 'IDirect3DDevice9::Present'],
    [12, 'GetTickCount'], [14, 'IDirect3DDevice9::Lock'],
    [15, 'IDirect3DDevice9::Lock'], [20, 'IDirect3DDevice9::Present'],
    [22, 'GetTickCount'], [23, 'IDirect3DDevice9::Lock'], [24, 'IDirect3DDevice9::Lock'],
    [40, 'IDirect3DDevice9::Present'],
]);

test('a line is read with or without its time and its process', ()=>{
    assert.deepEqual(parseCall('12.5 my game.exe#1c/3  0x0040a000  Sleep(0x0) = 0'),
        { time: 12.5, who: 'my game.exe#1c/3', name: 'Sleep' });
    assert.deepEqual(parseCall('0x0040a000  wglSwapBuffers(0x5) = 1'),
        { time: null, who: '', name: 'wglSwapBuffers' });
    assert.deepEqual(parseCall('7.0 a.exe#9/thread-5  0x005feae0  KERNEL32.dll!SetEvent(0x1) = 1'),
        { time: 7, who: 'a.exe#9/thread-5', name: 'KERNEL32.dll!SetEvent' });
    assert.equal(parseCall('label -> 3 "x"'), null);
});

test('a call that waited is one call: its line on parking is not read, its answer'
    + ' is', async()=>{
    const at = '0x005feae0  IDirect3DSwapChain9::Present(0x1, 0x0)';
    assert.equal(parseCall(`10.0 game.exe#4/2  ${at} = waiting`), null);
    assert.equal(parseCall(`12.0 game.exe#4/2  ${at} = 0x0 (was waiting)`)?.name,
        'IDirect3DSwapChain9::Present');
    const frames = await framesOf([`5.0 game.exe#4/2  ${at} = 0x0`,
        `10.0 game.exe#4/2  ${at} = waiting`, `12.0 game.exe#4/2  ${at} = 0x0 (was waiting)`,
        `20.0 game.exe#4/2  ${at} = 0x0`]);
    assert.equal(frames.length, 2, 'three presents: two frames after the first');
});

test('every graphics API presents by one rule', ()=>{
    for (const name of ['IDirect3DDevice8::Present', 'IDirect3DSwapChain9::Present',
        'IDirect3DDevice9Ex::PresentEx', 'IDXGISwapChain1::Present1', 'IDirectDrawSurface7::Flip',
        'SwapBuffers', 'wglSwapBuffers', 'GDI32.dll!SwapBuffers', 'OPENGL32.dll!wglSwapBuffers'])
    {
        assert.ok(isPresent(name), name);
    }
    for (const name of ['IDirect3DDevice9::GetPresentParameters', 'Present', 'glFlush',
        'IDirectDrawSurface::Blt'])
    {
        assert.ok(!isPresent(name), name);
    }
});

test('a frame is the calls after a present up to and with the next', async()=>{
    const frames = await framesOf(main);
    assert.deepEqual(frames.map(frame=>[frame.index, frame.at, frame.ms,
        Object.fromEntries(frame.calls)]), [
        [1, 10, 10, { GetTickCount: 1, 'IDirect3DDevice9::SetTexture': 1,
            'IDirect3DDevice9::Present': 1 }],
        [2, 20, 10, { GetTickCount: 1, 'IDirect3DDevice9::Present': 1 }],
    ]);
    assert.match(frameLines(frames)[0], /^2 frames, #1-#2 over 0\.020 s; a frame 10\.0 ms/);
    assert.match(frameLines(frames)[3], /^#1 {2}0\.010 s {2}10\.0 {2}3 {2}GetTickCount 1, /);
});

test('a window keeps the frames whose present falls in it, from the first present', async()=>{
    const frames = await framesOf(main, { skip: 0.015, seconds: 1 });
    assert.deepEqual(frames.map(frame=>frame.index), [2]);
    await assert.rejects(framesOf(['0x00401000  Sleep(0x0) = 0'], { seconds: 1 }), /--log-times/);
});

test('the frames a function crossed in are joined where its count repeats', ()=>{
    const frames = [1, 2, 3, 5].map(index=>({ index, at: null, ms: null, calls: new Map() }));
    assert.equal(framesText(frames, [2, 2, 3, 3]), '#1-#2 x2, #3 x3, #5 x3');
});

test('a function crossing on one build and never on the other is listed with its frames', async()=>{
    const lines = diffLines(await framesOf(main), await framesOf(dev), 'main', 'dev');
    const at = lines.indexOf('crossing on dev in frames and never on main: 1');
    assert.ok(at > 0, lines.join('\n'));
    assert.equal(lines[at + 1],
        '  IDirect3DDevice9::Lock: 2 of 2 frames, a frame 2 (max 2), 4 in all; #1-#2 x2');
    assert.ok(lines.includes('crossing on main in frames and never on dev: 1'));
    assert.ok(lines.some(line=>line.startsWith('  IDirect3DDevice9::SetTexture')));
});

test('a COM method logged under its IID is named by the interface the engine declares', ()=>{
    const interfaces = interfaceNames();
    assert.equal(readableName('{d0223b96-bf7a-43fd-92bd-a43b0d82b9eb}::Present', interfaces),
        'IDirect3DDevice9::Present');
    assert.equal(readableName('{00000000-0000-0000-0000-0000000000FF}::Lock', interfaces),
        '{00000000-0000-0000-0000-0000000000FF}::Lock');
    assert.equal(readableName('KERNEL32.dll!SetEvent', interfaces), 'KERNEL32.dll!SetEvent');
});
