# Code translated before the program asks for it

Status: made for a program's second run on (`runtime/known-code.js`), measured on Doom 3's demo alone. 2027-01-01.

## Why

Code met for the first time is interpreted until a translator answers, in every run anew. In the first second and a
half of a battle of Call of Duty 4 that was 31 % of the engine's thread, and some 0.64 to 0.77 s of it in all could go
(one run with a profile, Chrome).

## What

A run keeps where each of its regions begins and at which x87 top, the blocks that had run by then, and a sum of its
bytes: about 60 bytes a region, in the run's cache by the bottle, the program and the executor (`disk: 'kept'`). No
translation is kept. The next run has a translator form them while it has nothing else to do, in the order the last one
came to them and up to 500 past the last the program reached; one whose bytes do not lie there yet is looked at again
once a second, twenty times, and then passed over. What is formed is formed of the bytes there are, so a list of other
code costs a look and changes nothing.

What was asked for so is held until the program comes to it, up to 96 MB of machine code a process (`knownHeld`), for
whichever of its executors has use for it, as reckoned: 20 bytes of wasm a byte of the program's code, and 4.5 of machine code a byte of wasm. With as much waiting no
more is asked for until the program comes to some of it; and by whole modules what is past it goes, and is asked for
again as the program comes near. Else code nothing entered is let go of as a relink begins, and a module not run in for
`coldMs`. A slow frame of the report (`slowFrames`) says to how many regions of the list the program came that
there had been no room for. In the second run of Call of Duty 4 (the stand, 317938f46f) a film of 40 s had the
process's executor let go of 631 regions of the battle after it; 426 were made again, and in the 5 s of the battle's
beginning it interpreted 14.5 M instructions, half of all it did in the run. With this, one run: 0.9 M, and the battle's
longest frame 696 ms for 919.

It waits only while the program is not past it: once two places of 64 rows after it were come to, half of each, it goes
as any other code, and a module stays for it only where most of its regions wait. A tenth of a list is not come to in a
run, and by the rows around it alone such code filled the whole bound for good. Doom 3's demo, second runs, two
executors, 512 MB, fake GPU, Chrome, 2027-01-02, the renderer after 100 s: 864 841 MB with this, 1032 1010 1028 by the
rows around, 867 with no list (`knownHeld` 0), 1085 with every module kept that had one region to wait for.

- **Before it**: two runs of a program had 89.6 % of their regions alike in Doom 3 and 79.4 % in Call of Duty 4, and a
  list read 500 ahead covered 92 % and 83 to 96 % of what they interpreted while loading (`recipe.mjs`).
- **Limits**: 1 MB of list, this run's first, in pieces of 64 KB, each a list of its own: where a full bottle has no room
  for one, the others are kept; a region two runs in a row did not come to goes. Where an engine has a bound
  on machine code, only while half of it is free.
- **Kept**: 2.5 s after the last region came, ten after the first at most.

## Measured

Doom 3's demo, Chrome 159, fake GPU, 512 MB, one executor, 100 s, one run each, the same profile: the second had 3055
on the list and asked for 2944; it interpreted 81 M instructions for 153, in 293 thousand stretches for 572, and its
worst frames in play were 67, 44 and 40 ms for 178, 131 and 119. Its frames a second were 61.6 for 60.6. Not measured:
the time to play, memory, Safari, Call of Duty 4.

With two executors, one run each, 100 s: the program's thread's had 2837 on its list, 2792 asked for, and 255 thousand
stretches interpreted; the worst frames 116, 78 and 58 ms for 132, 116 and 88.
