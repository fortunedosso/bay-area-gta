# Project: Bay Area GTA (Three.js + TypeScript + Vite)

## Commands
- Dev server: `npm run dev`
- Type check: `npx tsc --noEmit` (run after editing types or shaders)
- Loop check: `grep -rnE "setTimeout|setInterval|requestAnimationFrame" src/` (ensure single loop in `src/main.ts`)
- Build: `npm run build`

## Architecture & Directory Map
- `src/cityBuilder.ts`: OSM building extrusions, road ribbons, bilinear `getElevation(x, z)` terrain
- `src/vehicle.ts`: Arcade car controller (keyboard + Gamepad API) and chase camera
- `src/main.ts`: Entry point, lighting, scene setup & animation loop
- `public/`: Pre-baked JSON exports (`north-beach.json`, `elevation.json`) — **DO NOT read these files directly**

## Token-Saving Guardrails
- Never read `dist/`, `node_modules/`, `package-lock.json`, or raw JSON/GeoJSON files in `public/`. Use `head -n 20` via bash if you need to inspect a data schema.
- When debugging TypeScript errors, run `npx tsc --noEmit` instead of scanning unrelated files.
- Keep edits strictly scoped to the requested module; do not refactor untouched files.

## Coding Conventions
- Strict TypeScript: no `any`, explicit return types on exported helpers.
- Single loop: no `setTimeout`, `setInterval`, or extra `requestAnimationFrame` in gameplay modules; run the Loop check command after adding new modules.
- Three.js memory hygiene: always call `.dispose()` on dynamically replaced geometries/materials/textures.
- Coordinate system: Y-up, 1 unit = 1 meter, local meters centered at `(37.8005, -122.4105)`, North is `-Z`.
- Performance: keep draw calls low for M1 MacBook Air (merged geometries / `InstancedMesh`, modest shadow maps).