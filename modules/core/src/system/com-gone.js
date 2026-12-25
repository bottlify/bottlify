/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a COM call between processes answers when nobody can serve it, one
 * table for the run's side and a process's. `disconnected` tells the reply
 * from one the object itself made.
 */

/** @typedef {Readonly<{ hr: number, disconnected: true }>} NoReply */

/** @param {number} hr @returns {NoReply} */
const noReply = hr=>Object.freeze({ hr: hr | 0, disconnected: /** @type {true} */ (true) });

/** The server lives and the object no longer does: RPC_E_DISCONNECTED. */
export const OBJECT_GONE = noReply(0x80010108);

/** The server's process ended before the call was sent: RPC_S_SERVER_UNAVAILABLE. */
export const SERVER_GONE = noReply(0x800706ba);

/** It ended with the call sent, how much of it done not known: RPC_S_CALL_FAILED. */
export const SERVER_DIED = noReply(0x800706be);
