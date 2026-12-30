import { project } from './geo.ts'

/** Written by scripts/fetch_elevation.py. Row 0 is the north edge, column 0 the west edge. */
export interface ElevationData {
  rows: number
  cols: number
  bounds: { south: number; north: number; west: number; east: number }
  heights: number[]
}

/** The height grid in local meters. Plain data with no rendering state, so physics can use it too. */
export interface ElevationGrid {
  rows: number
  cols: number
  minX: number
  minZ: number
  stepX: number
  stepZ: number
  heights: Float32Array
}

let grid: ElevationGrid | undefined

export async function loadElevation(url = '/elevation.json'): Promise<void> {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`Failed to load ${url}: HTTP ${response.status}`)
  setElevationData((await response.json()) as ElevationData)
}

export function setElevationData({ rows, cols, bounds, heights }: ElevationData): void {
  if (heights.length !== rows * cols) {
    throw new Error(`Elevation grid has ${heights.length} heights, expected ${rows * cols}`)
  }
  const northWest = project(bounds.north, bounds.west)
  const southEast = project(bounds.south, bounds.east)
  grid = {
    rows,
    cols,
    minX: northWest.x,
    minZ: northWest.z,
    stepX: (southEast.x - northWest.x) / (cols - 1),
    stepZ: (southEast.z - northWest.z) / (rows - 1),
    heights: Float32Array.from(heights),
  }
}

export function getElevationGrid(): ElevationGrid {
  if (!grid) throw new Error('Elevation data is not loaded yet')
  return grid
}

/** Ground height in meters at a local position. Outside the grid, the nearest edge height continues. */
export function getElevation(x: number, z: number): number {
  const { rows, cols, minX, minZ, stepX, stepZ, heights } = getElevationGrid()
  const col = clamp((x - minX) / stepX, 0, cols - 1)
  const row = clamp((z - minZ) / stepZ, 0, rows - 1)
  const col0 = Math.min(Math.floor(col), cols - 2)
  const row0 = Math.min(Math.floor(row), rows - 2)
  const u = col - col0
  const v = row - row0

  const i = row0 * cols + col0
  const north = heights[i] * (1 - u) + heights[i + 1] * u
  const south = heights[i + cols] * (1 - u) + heights[i + cols + 1] * u
  return north * (1 - v) + south * v
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max)
}
