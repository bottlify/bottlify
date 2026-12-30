/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The page `game.mjs --rust-gl-page` plays in: the state of the run above the picture, the mouse
 * taken by a click.
 */

import { createDomInput } from '/src/layers/input/dom.js';

/** @type {any} */
const label = document.querySelector('h1');
/** @type {any} */
const canvas = document.querySelector('#frame');
const capture = document.createElement('button');
const status = document.createElement('span');
label.replaceChildren(status, capture);
document.title = 'Bottlify · OpenGL on Rust/WASM';
const style = document.createElement('style');
style.textContent = `
body { margin:0; background:#101317; text-align:center; overflow:hidden; }
h1 { margin:0; padding:0 12px; height:44px; display:flex; gap:18px; align-items:center;
    justify-content:center; color:#b4e8d2; font:13px monospace; }
button { padding:5px 12px; color:#e7fff4; background:#21433a; cursor:pointer;
    font:13px system-ui; border:1px solid #578c7d; border-radius:6px; }
#frame { border:0; width:min(100vw, (100vh - 46px)*4/3); height:auto; image-rendering:auto; }
#out { display:none; }
`;
document.head.append(style);
const game = ()=>/** @type {any} */ (window).__bottlify__;
const locked = ()=>document.pointerLockElement === canvas;
const hint = ()=>{ capture.textContent = locked()
    ? 'Mouse in the game · Esc releases it' : 'Capture the mouse · click the game'; };
hint();

// Use the player's DOM router for relative deltas, held keys, wheel and focus.
// The first press focuses the viewport without firing a weapon.
const controls = createDomInput({ canvas,
    send(event){
        if (event.kind !== 'pointerMove' || controls.focused() || locked())
        {
            void game()?.input?.(event);
        }
    },
});
function engage(){
    controls.focus();
    controls.lockPointer();
}
canvas.addEventListener('pointerdown', (/** @type {any} */ event)=>{
    if (!locked())
    {
        event.preventDefault();
        event.stopImmediatePropagation();
        engage();
    }
}, true);
capture.addEventListener('click', ()=>{
    if (locked())
    {
        document.exitPointerLock();
    }
    else
    {
        engage();
    }
});
canvas.addEventListener('keydown', /** @type {any} */ (/** @type {any} */ event)=>{
    if (event.code === 'F2' && !event.repeat)
    {
        event.preventDefault();
        event.stopImmediatePropagation();
        engage();
    }
}, true);
document.addEventListener('pointerlockchange', ()=>{
    hint();
    if (locked())
    {
        controls.focus();
    }
    else
    {
        canvas.blur();
    }
});
document.addEventListener('pointerlockerror', ()=>{
    capture.textContent = 'The browser did not capture the mouse · press again or F2';
});
window.addEventListener('blur', ()=>canvas.blur());
let last = -Infinity;
async function update(){
    try
    {
        const page = game();
        const frames = page?.presentsNow?.() ?? 0;
        status.textContent = 'OpenGL · Rust/WASM  /  WebGPU   ·   '
            + (frames ? 'frame ' + frames : 'loading...');
        if (page?.result)
        {
            status.textContent = page.result.error ?? 'The game has stopped';
            return;
        }
        const reply = await /** @type {any} */ (window).__bottlify__?.debug?.('devices');
        const report = reply?.devices?.find((/** @type {any} */ d)=>d?.rust);
        if (!report)
        {
            return;
        }
        const { swaps, draws, submitted, lists, pipelines, error } = report.rust;
        const failure = report.failure || error;
        status.textContent = failure ? 'Rust GL error · ' + failure.split('\n')[0]
            : 'Bottlify  /  OpenGL · Rust WASM  /  WebGPU     ·     frame ' + swaps
                + '     ·     draws ' + submitted;
        if (failure || performance.now() - last > 4500)
        {
            last = performance.now();
            const body = failure || 'frames=' + swaps + ' draws=' + draws
                + ' submitted=' + submitted + ' lists=' + lists + ' pipelines=' + pipelines;
            void fetch('/rust-status', { method: 'POST', body });
        }
    }
    catch {
        // The driver can be between the game's contexts or shutting the run down.
    }
    finally
    {
        setTimeout(update, 1250);
    }
}
void update();

/** @param {any} request */
export async function play(request){
    const page = game();
    const visibility = ()=>void fetch('/rust-status', { method: 'POST',
        body: document.visibilityState + ' ' + performance.now() });
    document.addEventListener('visibilitychange', visibility);
    visibility();
    try
    {
        const gpu = await page.gpu;
        if (!gpu.available)
        {
            throw new Error(gpu.reason || 'WebGPU unavailable');
        }
        page.start(request);
    }
    catch (/** @type {any} */ e){
        page.result = { error: e.message };
    }
}
