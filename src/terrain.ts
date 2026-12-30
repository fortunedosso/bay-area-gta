import * as THREE from 'three'
import { getElevation, getElevationGrid } from './elevation.ts'

const GROUND_COLOR = 0x8c9080
const GROUND_EXTENT = 5000
/** Splitting each grid cell keeps the triangles close to the bilinear surface that roads follow. */
const CELL_SUBDIVISIONS = 4

export function createTerrainMesh(): THREE.Mesh {
  const mesh = new THREE.Mesh(
    createTerrainGeometry(),
    // The offset keeps the ground from flickering through the roads just above it.
    new THREE.MeshLambertMaterial({
      color: GROUND_COLOR,
      polygonOffset: true,
      polygonOffsetFactor: 1,
      polygonOffsetUnits: 4,
    }),
  )
  mesh.name = 'terrain'
  return mesh
}

function createTerrainGeometry(): THREE.BufferGeometry {
  const { rows, cols, minX, minZ, stepX, stepZ } = getElevationGrid()
  const xs = axisPositions(minX, stepX, cols)
  const zs = axisPositions(minZ, stepZ, rows)

  const positions: number[] = []
  for (const z of zs) {
    for (const x of xs) positions.push(x, getElevation(x, z), z)
  }

  const indices: number[] = []
  for (let row = 0; row < zs.length - 1; row++) {
    for (let col = 0; col < xs.length - 1; col++) {
      const northWest = row * xs.length + col
      const southWest = northWest + xs.length
      indices.push(northWest, southWest, northWest + 1, southWest, southWest + 1, northWest + 1)
    }
  }

  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
  geometry.setIndex(indices)
  geometry.computeVertexNormals()
  return geometry
}

/** Evenly spaced positions across the grid, plus one far position on each side to reach the horizon. */
function axisPositions(min: number, step: number, count: number): number[] {
  const segments = (count - 1) * CELL_SUBDIVISIONS
  const inner = Array.from({ length: segments + 1 }, (_, i) => min + (i * step) / CELL_SUBDIVISIONS)
  return [-GROUND_EXTENT, ...inner, GROUND_EXTENT]
}
