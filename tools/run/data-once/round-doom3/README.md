# A round of 22 places in Doom 3

`round.json` holds the places, points of the floor reached on foot from the start: `nav.py` and
`places.py` took them from the level's own `.aas48`, each as far from the rest as could be.
`round.cfg` binds `a` to `v` to them, 70 units over the floor; `round-by-keys.py` holds the page's code.

Command line: `+set win_outputDebugString 1 +set com_skipIntroVideos 1 +set r_fullscreen 0
+bind F8 getviewpos +bind F10 god +exec round.cfg +map game/demo_mc_underground`, with `round.cfg`
in `C:\App\demo`.

By the clock from the first place told by `getviewpos` (the level is on): 2 s `F10`; 20 s the first
place, then one each 4 s. In each: the place's key; from 0.4 s the right arrow held to 3.7 s and the
up arrow to 1.0 s. 108 s it stands. Monsters are left in.
