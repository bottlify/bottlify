/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Whether this thread keeps the frames of some space from going (Cellar's quiet): a wait it makes
 * then for another thread never ends where that one waits for a frame to go. A wait for another
 * thread stands outside (the cpu layer's `outsideFrames`), the pages it needs pinned first;
 * `tools/checks/section-waits.preload.mjs` throws at one that does not, in every test.
 */

/** This thread's sections entered and not left, one a quiet. */
export const standing = { sections: 0 };
