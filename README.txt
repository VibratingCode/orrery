ORRERY - portable
=================

The procedural planet generator: domain-warped elevation, Worley-driven
rivers, craters and veins, percentile-solved biomes, rendered with Three.js
inside the glass shell.

Gas giants take a different path entirely - no surface, just a banded cloud
deck drawn by anisotropic warping, with vortices and a great spot.

Bakes run in parallel across every core, so a 2048 world takes about a second
rather than eight. Hover the globe or the flat map to read off the biome,
elevation, temperature and moisture under the cursor. Cmd-Z undoes.

RUNNING IT
  1. Unzip the folder anywhere - internal disk, USB stick, external drive.
  2. Double-click "Launch Orrery.command".
  3. First run only: it builds a private Python environment inside the folder
     (or in ~/Library/Application Support/Glass Apps/Orrery if the folder is
     read-only). Needs internet, takes about a minute. Later runs are instant.

  Requires macOS with Python 3.9 or newer. If the Mac has no python3 at all,
  install one from python.org or run: brew install python

OUTSIDE TOOLS
  None. The Three.js renderer is bundled in app/ui/ - no internet needed.

THE FLAT MAP
  Press M. The wheel zooms on whatever is under the cursor rather than on the
  middle of the screen, and double-click zooms in on a point. WASD and the
  arrow keys pan, +/- zoom about the middle, and holding shift makes all of
  them fine - which is what you want when lining a marker up on a river mouth
  rather than crossing an ocean. Recenter puts it back. It reads sharp all the
  way in.

  Choose Place and click to drop a marker: a capital, city, town, a site worth
  naming, a region title spread across an area, or a "you are here" that pulses
  so it can be found at a glance and carries a heading arrow - set it on the
  slider or grab the arrow head and swing it round. Name it in the box that opens; drag the
  marker itself to move it - the cursor changes when one is under it - and
  click it again to rename or delete it. They are all listed in the Places
  section of the side panel, and clicking one there flies the map to it.

  Places belong to the world, so they save with it and they are drawn onto the
  exported map.

TERRITORY
  Choose Claim, add a faction, and tap an island: it is taken whole, and the
  border is the coastline exactly. Drag to paint instead, when a continent has
  to be split between two powers, and Erase paints back to unclaimed.

  The brush is measured on screen, not on the globe, and a ring at the cursor
  shows how big it is. That means zooming in makes it finer: the same stroke
  that covers a coastline at full view covers a headland at ten times in.

  Grow and Shrink push a faction's border out or pull it in a step at a time.
  Grow only takes unclaimed ground, so widening a border never quietly
  swallows a neighbour.

  Claiming stops at ground another faction already holds, so one click can
  never quietly erase a neighbour. To take their land, paint over it.

  Holdings are stored as a grid of owners over the sphere - 4096 by 2048, so a
  cell is about ten kilometres on an Earth-sized world - rather than as drawn
  shapes. That is why a border can follow a coast it was never traced along.
  Claiming a continent is about twenty milliseconds and growing one about the
  same; the map is run-length encoded into the world, so even a continent-wide
  claim is around a hundred kilobytes.

MOONS
  Moons orbit in the planet's equatorial plane - the same plane the rings sit
  in, and outside them - because that is where regular moons actually are: the
  rings and the moons formed from the same disc. They are also sized against
  what they orbit. A moon of a gas giant is a speck, the way Ganymede is under
  four percent of Jupiter; a moon of a rocky world is a companion.

THE CONTROLS
  The right-hand panel is a stack of sections that open and shut and remember
  which they were, running roughly in the order you work: what this world is,
  what it is made of, what it looks like, how it is lit, the system around it,
  and keeping it. Each section says whether its controls rebuild the planet or
  take effect immediately, which is the one thing you cannot tell by looking
  at a slider.

SORTING
  The rail is filtered by the category chips above it. Every world has one,
  and you can retype it in the side panel - including on the worlds that ship
  with the app. A category you invent behaves exactly like one that came in
  the box.

THE SYSTEM VIEW
  Press Y, or use the System button above the viewport. Worlds you add get an
  orbit around a star and are lit by it, so they show real phases. Click one
  to open it in the main view.

  Ringed worlds carry their real ring systems here too - thousands of narrow
  ringlets with hard divisions cut through them, dimmed on the face the star
  is not on, with the planet's shadow lying across them and their own shadow
  falling back onto the planet.

  The star is drawn properly rather than as a bright ball: granulation cells
  with dark lanes between them, limb darkening, starspots in latitude belts,
  a chromosphere and coronal streamers. It is tunable like a planet - class,
  temperature, radius, luminosity, activity and corona - and everything else
  follows from the temperature. Its colour is a real blackbody colour, it is
  the only light in the system, and its brightness falls off with the square
  of the distance, so a red dwarf leaves its worlds rust-coloured and the
  outer ones genuinely dim.

EXPORTING
  PNG   saves whatever is on screen - globe, flat map or system.
  Maps  saves the full texture set for a world as its own folder: albedo,
        normal, roughness, emissive and height as equirectangular PNGs, plus
        the flat projection and a planet.json describing all of it. Point a
        game engine at that folder and the planet is there.

WHERE IT KEEPS THINGS
  Saved planets and exports: ~/Library/Application Support/Orrery
  The private Python environment: ".venv" inside this folder.
  Delete .venv to force a clean re-setup on the next launch.

IF MACOS BLOCKS THE LAUNCHER
  A .command file that arrived through a download or AirDrop is quarantined.
  Either right-click it and choose Open (then Open again), or clear the flag:

      xattr -dr com.apple.quarantine "/path/to/this/folder"

  If double-clicking does nothing at all, the executable bit was lost by the
  unarchiver. Fix it with:

      chmod +x "/path/to/this/folder/Launch Orrery.command"

WHAT IS IN HERE
  Launch Orrery.command   the launcher described above
  requirements.txt    the Python packages the launcher installs
  app/                the application itself - main.py, ui/, backend/

  Nothing is installed system-wide, and nothing is compiled or bundled: this
  is the live source, run in place.
