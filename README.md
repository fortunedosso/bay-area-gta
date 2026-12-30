# Bay Area GTA (North Beach Sandbox)

A 1 km × 1 km playable 3D slice of **North Beach / Russian Hill, San Francisco** built in **Three.js + TypeScript + Vite**—with real OpenStreetMap building/road geometry, USGS elevation hills, on-foot exploration, and an arcade driving controller (keyboard + Bluetooth Xbox controller via the browser Gamepad API).

## Why I Built This
I wanted to get hands-on with **Claude Code** for the first time and see how an agentic terminal workflow compares to my usual chat-based architecture/verification workflow. Starting from a blank folder on an M1 MacBook Air, the goal was to iterate from zero to a drivable, walkable Bay Area sandbox in just a handful of prompts.

## What Worked Well (The First 20%)
- **Ridiculous prototyping speed:** Going from a raw OpenStreetMap Overpass export to 2,483 merged 3D buildings, 211 road ribbons, real San Francisco elevation hills, and a drivable car took only about 20 minutes and a few focused prompts.
- **Clean local loop:** Running `claude` in Terminal alongside Sublime Text and Vite hot-reload kept overhead tiny on a fanless M1 MacBook Air.
- **Token hygiene pays off:** Keeping a concise `CLAUDE.md` with strict guardrails (blocking reads on `public/north-beach.json`, `node_modules/`, and `dist/`), using `/clear` between milestones, and leaning on prompt caching kept usage surprisingly low across the whole build.

## Shortcomings & Lessons Learned (The Last 80%)
- **Edge cases break the illusion fast:** Vague prompts like *"add an interaction"* or *"let me exit the car"* invite brittle hacks—things like spawning inside a building wall, clipping off hills, or NPCs chasing a car at 60 mph. Explicitly defining edge cases (distance cutoffs, fallback spawn points, cooldowns, and state-machine resets) up front made a night-and-day difference.
- **Initial environment friction:** Getting Node/npm, Overpass API headers (`406 Not Acceptable`), and `CLAUDE.md` vs. `README.md` auto-loading sorted out took a bit of troubleshooting before the agent loop really flew.

## Why Human Craft Still Matters
Building a playable slice of real-world San Francisco in ~20 minutes proved to me how impressive AI technical execution has become—but it also made it clear that **the real flavor of great games comes from dedicated people with unique ideas, taste, and hard-earned skills.**

I noticed this exact contrast in map design: in older games like *Modern Warfare 2*, maps often copied their real-life counterparts nearly 1:1. That felt incredible at the time, but real-world geometry isn't built for gameplay, so those maps were wide open to one-sided exploits and awkward angles. In newer releases like *Modern Warfare 4*, you can clearly see the deliberate sightlines, pacing, and routes carefully crafted by level designers to give players a balanced, memorable experience.

AI excels at compressing the technical grunt work—extruding real streets, wiring physics, and spinning up a sandbox fast. Paired with well-researched, observant creators who understand *why* a sightline works or how a world should feel, it's an incredible tool.

## Controls
- **On foot:** `WASD` / Arrows or Left Stick to move · `Shift` or `A` to sprint · Mouse drag / Right Stick to look · `F`/`E` or `Y` to enter the car
- **Driving:** `WASD` / Arrows or `RT`/`LT` + Left Stick · `Space` or `A`/`RB` to drift/handbrake · `F`/`E` or `Y` to exit (below 15 mph)


## Run Locally
```bash
npm install
npm run dev
```


## Data Sources & Open Source Credits
- **Map geometry:** Building footprints and road networks © [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors, licensed under the [Open Database License (ODbL)](https://opendatacommons.org/licenses/odbl/), fetched via the [Overpass API](https://overpass-api.de/).
- **Elevation data:** Terrain heightmap sourced from the [U.S. Geological Survey (USGS) 3D Elevation Program (3DEP)](https://www.usgs.gov/3d-elevation-program) (public domain).
- **3D engine & tooling:** Built with [Three.js](https://threejs.org/) (MIT), [Vite](https://vite.dev/) (MIT), and [TypeScript](https://www.typescriptlang.org/) (Apache-2.0).
