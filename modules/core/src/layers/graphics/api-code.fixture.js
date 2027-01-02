/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** For a test of the drawing APIs with no process over it, which brings what it loads. */

import { apiCode, DRAWING_LIBRARIES } from './api-code.js';

/** Every part of the drawing APIs' code, and what draws OpenGL on a device of this thread. */
export const bringDrawingApis = async()=>{
    await Promise.all([...Object.values(DRAWING_LIBRARIES).map(({ code })=>apiCode.load(code)),
        apiCode.load('openglDrawn'), apiCode.load('direct3d10Drawn')]);
};
