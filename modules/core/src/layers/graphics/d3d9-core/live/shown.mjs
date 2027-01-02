/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A frame sent: the ticket a bound on the frames in flight counts it by, one kept and not shown
 * among them, as the GPU is given it all the same; then its picture to the screen.
 *
 * @param {any} on  `backend`, `probe`, `frames`, and `label` of what is shown
 * @param {WeakMap<any, any>} screens  what shows each texture, made once
 * @param {number} id  the surface's @param {boolean} shown
 * @returns {any} the texture
 */
export function sendFrame({ backend, probe, frames, label }, screens, id, shown){
    const ticket = frames?.recorded();
    const frame = shown ? backend.beginFrame() : null;
    let texture;
    try
    {
        texture = probe.flush(id, frame?.ahead);
        if (shown && !screens.has(texture))
        {
            const { width, height, format } = texture;
            screens.set(texture, backend.surfaceOver(texture, { label, width, height, format }));
        }
        frame?.present(screens.get(texture));
    }
    finally
    {
        frame?.end();
        shown && probe.settled();
    }
    frames?.submitted(ticket);
    return texture;
}
