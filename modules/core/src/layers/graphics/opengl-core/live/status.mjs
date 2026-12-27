/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

const label = document.querySelector('h1');
document.title = 'Bottlify · OpenGL on Rust/WASM';
const style = document.createElement('style');
style.textContent = `
body { margin: 0; background: #101317; text-align:center; }
h1 { color: #b4e8d2; font: 14px/36px monospace; height:36px; margin:0; }
#frame { border:0; width:min(100vw, (100vh - 40px)*4/3); height:auto; image-rendering:auto; }
#out { text-align:left; }
`;
document.head.append(style);
label.textContent = 'Bottlify  /  Loading OpenGL · Rust WASM';
let last = -Infinity;
async function update(){
    try
    {
        const reply = await window.__bottlify__?.debug?.('devices');
        const report = reply?.devices?.find(d=>d?.rust);
        if (!report)
        {
            return;
        }
        const { swaps, draws, submitted, lists, pipelines, error } = report.rust;
        const failure = report.failure || error;
        label.textContent = failure ? 'Rust GL error · ' + failure.split('\n')[0]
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

// The regular CDP page has no keyboard or mouse forwarding. Only capture input
// after an explicit click, and release held controls when the window loses focus.
const canvas = document.querySelector('#frame');
const keys = new Set();
const buttons = new Set();
const names = ['left', 'middle', 'right'];
const send = event=>window.__bottlify__?.input?.(event);
canvas.tabIndex = 0;
canvas.title = 'Click to play · WASD to move · Esc to release the mouse';
canvas.addEventListener('keydown', event=>{
    if (event.metaKey || event.altKey || event.repeat)
    {
        return;
    }
    event.preventDefault();
    keys.add(event.code);
    send({ kind: 'key', code: event.code, down: true });
});
canvas.addEventListener('keyup', event=>{
    if (keys.delete(event.code))
    {
        send({ kind: 'key', code: event.code, down: false });
    }
});
canvas.addEventListener('mousedown', event=>{
    if (document.pointerLockElement !== canvas)
    {
        canvas.focus();
        void canvas.requestPointerLock();
        return;
    }
    const button = names[event.button];
    if (button)
    {
        buttons.add(button);
        send({ kind: 'pointerButton', button, down: true });
    }
});
canvas.addEventListener('mouseup', event=>{
    const button = names[event.button];
    if (buttons.delete(button))
    {
        send({ kind: 'pointerButton', button, down: false });
    }
});
canvas.addEventListener('contextmenu', event=>event.preventDefault());
canvas.addEventListener('mousemove', event=>{
    if (document.pointerLockElement === canvas)
    {
        send({ kind: 'pointerMove', dx: event.movementX, dy: event.movementY });
    }
});
function release(){
    for (const code of keys)
    {
        send({ kind: 'key', code, down: false });
    }
    for (const button of buttons)
    {
        send({ kind: 'pointerButton', button, down: false });
    }
    keys.clear();
    buttons.clear();
}
document.addEventListener('pointerlockchange', ()=>{
    if (document.pointerLockElement !== canvas)
    {
        release();
        canvas.blur();
    }
});
window.addEventListener('blur', release);
canvas.addEventListener('blur', release);
