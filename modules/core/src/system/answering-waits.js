/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the keeper's thread answers while it blocks is served inside every
 * Cellar wait by the thread's hook (`whileWaiting`, set by `run-cache.js`), so
 * a wait needs nothing of its own. Temporary: this goes with the graphics
 * lending's move onto Cellar's lending (`graphics/remote/lending.js`, `fence.js`).
 *
 * @param {(deadline: number) => boolean} wait @param {number} deadline
 */
export const waitAnswering = (wait, deadline)=>wait(deadline);
