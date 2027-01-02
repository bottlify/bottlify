# Copyright © 2027 Bottlify Project
# Licensed under the Mozilla Public License, version 2.0
# See LICENSE for details

"""The system's own OpenGL, called from outside (`system-gl.mjs`): a line of JSON a call, a line its
answer. Mesa's software driver through EGL, with no window and no package but Python's own."""

import ctypes
import ctypes.util
import json
import os
import sys

os.environ.update(EGL_PLATFORM='surfaceless', LIBGL_ALWAYS_SOFTWARE='1',
                  MESA_GL_VERSION_OVERRIDE='4.6COMPAT', MESA_GLSL_VERSION_OVERRIDE='460')

LETTERS = {'i': ctypes.c_int32, 'f': ctypes.c_float, 'd': ctypes.c_double, 'l': ctypes.c_int64,
           'p': ctypes.c_void_p, 'z': ctypes.c_ssize_t, 'v': None}
OPENGL_API = 0x30A2
ROOM = 1 << 16


def context():
    egl = ctypes.CDLL(ctypes.util.find_library('EGL') or 'libEGL.so.1')
    for name in ('eglGetDisplay', 'eglCreateContext', 'eglGetProcAddress'):
        getattr(egl, name).restype = ctypes.c_void_p
    display = ctypes.c_void_p(egl.eglGetDisplay(None))
    if not egl.eglInitialize(display, None, None) or not egl.eglBindAPI(OPENGL_API):
        raise OSError('EGL has no display')
    config, count = ctypes.c_void_p(), ctypes.c_int()
    wanted = (ctypes.c_int * 5)(0x3040, 8, 0x3033, 1, 0x3038)
    egl.eglChooseConfig(display, wanted, ctypes.byref(config), 1, ctypes.byref(count))
    made = ctypes.c_void_p(egl.eglCreateContext(display, config, None, None))
    if not made.value or not egl.eglMakeCurrent(display, None, None, made):
        raise OSError('EGL has no context of OpenGL')
    return egl


def main():
    egl = context()
    known = {}
    answers = ctypes.create_string_buffer(ROOM)

    def call(name, signature, given):
        returns, letters = signature.split(':')
        if name not in known:
            at = egl.eglGetProcAddress(name.encode())
            if not at:
                raise OSError('no ' + name)
            kind = ctypes.CFUNCTYPE(LETTERS[returns], *[LETTERS[one] for one in letters])
            known[name] = kind(at)
        kept, answered = [], 0

        def put(values):
            kept.append(ctypes.create_string_buffer(bytes(values), max(1, len(values))))
            return ctypes.addressof(kept[-1])

        args = []
        for one in given:
            if not isinstance(one, dict):
                args.append(one)
            elif 'bytes' in one:
                args.append(put(one['bytes']))
            elif 'pointers' in one:
                kept.append((ctypes.c_void_p * len(one['pointers']))(*map(put, one['pointers'])))
                args.append(ctypes.addressof(kept[-1]))
            elif 'answer' in one:
                at = one.get('at', 0)
                answered = max(answered, at + one['answer'])
                args.append(ctypes.addressof(answers) + at)
            else:
                args.append(one.get('f', one.get('d')))
        for k, letter in enumerate(letters):
            if letter == 'i':
                args[k] = ctypes.c_int32(args[k] & 0xffffffff).value
        value = known[name](*args)
        if letters and returns == 'p':
            value = (ctypes.string_at(value) if value else b'').decode('latin1')
        return [value, list(answers.raw[:answered])]

    print(json.dumps('ready'), flush=True)
    for line in sys.stdin:
        try:
            said = call(*json.loads(line))
        except Exception as error:  # pylint: disable=broad-except
            said = {'error': str(error)}
        print(json.dumps(said), flush=True)


main()
