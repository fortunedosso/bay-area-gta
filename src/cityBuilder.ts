import * as THREE from 'three'
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js'
import { getElevation } from './elevation.ts'
import { project, type GroundPoint } from './geo.ts'

const DEFAULT_BUILDING_HEIGHT = 10
const METERS_PER_LEVEL = 3
/** How far the road surface is drawn above the terrain, in meters. */
export const ROAD_Y = 0.15
const MAX_MITER = 2
const CAP_SEGMENTS = 12
/** Longest distance between ground samples on a road, in meters. */
const GROUND_SAMPLE_SPACING = 2
/** Longest distance between ground samples along a building wall, in meters. */
const WALL_SAMPLE_SPACING = 1
/** Sinks buildings slightly, to cover ground dips between the wall samples. */
const FOUNDATION_DEPTH = 0.1

const DEFAULT_ROAD_WIDTH = 9
const ROAD_WIDTHS: Record<string, number> = {
  primary: 16,
  secondary: 13,
  tertiary: 11,
  residential: 9,
  unclassified: 8,
}

const BUILDING_PALETTE = [0xe8dcc8, 0xd9c7b0, 0xcfd6d8, 0xe3c9b8, 0xc9cdb8, 0xdedad2, 0xc8b4a4]

export interface Building {
  id: number
  /** Open ring: the closing point is not repeated. */
  footprint: GroundPoint[]
  /** Just below the lowest ground under the walls, so the building never floats on a slope. */
  base: number
  height: number
}

export interface Road {
  id: number
  path: GroundPoint[]
  width: number
}

/** Plain map data with no rendering state, so physics can use it too. */
export interface CityData {
  buildings: Building[]
  roads: Road[]
}

interface OsmWay {
  type: string
  id: number
  geometry?: { lat: number; lon: number }[]
  tags?: Record<string, string>
}

/** Needs the elevation grid to be loaded first, because buildings are anchored to the ground. */
export async function loadCityData(url = '/north-beach.json'): Promise<CityData> {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`Failed to load ${url}: HTTP ${response.status}`)
  const { elements } = (await response.json()) as { elements: OsmWay[] }
  return parseCityData(elements)
}

function parseCityData(elements: OsmWay[]): CityData {
  const buildings: Building[] = []
  const roads: Road[] = []

  for (const { type, id, geometry, tags } of elements) {
    if (type !== 'way' || !geometry || !tags) continue
    const points = withoutRepeats(geometry.map(({ lat, lon }) => project(lat, lon)))

    if (tags.building) {
      if (points.length > 1 && samePoint(points[0], points[points.length - 1])) points.pop()
      if (points.length < 3) continue
      const base = lowestGround(points) - FOUNDATION_DEPTH
      buildings.push({ id, footprint: points, base, height: buildingHeight(tags) })
    } else if (tags.highway) {
      // The Broadway Tunnel runs under the buildings, so it has no surface ribbon.
      const underground = tags.tunnel === 'yes' || Number(tags.layer) < 0
      if (underground || points.length < 2) continue
      roads.push({ id, path: points, width: ROAD_WIDTHS[tags.highway] ?? DEFAULT_ROAD_WIDTH })
    }
  }

  return { buildings, roads }
}

/** Checks along the walls as well as at the corners, because the ground can dip between corners. */
function lowestGround(footprint: GroundPoint[]): number {
  let lowest = Infinity
  footprint.forEach((from, i) => {
    const to = footprint[(i + 1) % footprint.length]
    const steps = Math.ceil(Math.hypot(to.x - from.x, to.z - from.z) / WALL_SAMPLE_SPACING)
    for (let step = 0; step < steps; step++) {
      const { x, z } = lerpPoint(from, to, step / steps)
      lowest = Math.min(lowest, getElevation(x, z))
    }
  })
  return lowest
}

function buildingHeight(tags: Record<string, string>): number {
  const height = Number.parseFloat(tags.height)
  if (height > 0) return height
  const levels = Number.parseFloat(tags['building:levels'])
  if (levels > 0) return levels * METERS_PER_LEVEL
  return DEFAULT_BUILDING_HEIGHT
}

function samePoint(a: GroundPoint, b: GroundPoint): boolean {
  return Math.hypot(a.x - b.x, a.z - b.z) < 0.01
}

function withoutRepeats(points: GroundPoint[]): GroundPoint[] {
  return points.filter((point, i) => i === 0 || !samePoint(point, points[i - 1]))
}

/** Builds the whole city as two meshes: one for buildings, one for roads. */
export function createCityGroup({ buildings, roads }: CityData): THREE.Group {
  const city = new THREE.Group()
  city.name = 'city'

  if (buildings.length > 0) {
    const mesh = new THREE.Mesh(
      mergeAndDispose(buildings.map(createBuildingGeometry)),
      new THREE.MeshLambertMaterial({ vertexColors: true }),
    )
    mesh.name = 'buildings'
    city.add(mesh)
  }

  if (roads.length > 0) {
    const mesh = new THREE.Mesh(
      mergeAndDispose(roads.map(createRoadGeometry)),
      new THREE.MeshLambertMaterial({ color: 0x3b3e44 }),
    )
    mesh.name = 'roads'
    mesh.position.y = ROAD_Y
    city.add(mesh)
  }

  return city
}

function mergeAndDispose(geometries: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const merged = mergeGeometries(geometries)
  for (const geometry of geometries) geometry.dispose()
  return merged
}

function createBuildingGeometry({ id, footprint, base, height }: Building): THREE.BufferGeometry {
  // Extrusion runs along the shape's +Z; rotating by -90° about X turns that into +Y
  // and maps shape Y to -Z, hence the negated z here.
  const shape = new THREE.Shape(footprint.map(({ x, z }) => new THREE.Vector2(x, -z)))
  const geometry = new THREE.ExtrudeGeometry(shape, { depth: height, bevelEnabled: false })
  geometry.rotateX(-Math.PI / 2)
  geometry.translate(0, base, 0)
  geometry.deleteAttribute('uv')

  const color = new THREE.Color(BUILDING_PALETTE[id % BUILDING_PALETTE.length])
  const colors = new Float32Array(geometry.getAttribute('position').count * 3)
  for (let i = 0; i < colors.length; i += 3) color.toArray(colors, i)
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3))
  return geometry
}

/**
 * Ribbon draped over the ground, with mitered bends and round ends so separate ways join up at
 * intersections. It is subdivided along and across, because the ground also curves under its width.
 */
function createRoadGeometry({ path, width }: Road): THREE.BufferGeometry {
  const half = width / 2
  const strips = Math.ceil(width / GROUND_SAMPLE_SPACING)
  const positions: number[] = []
  const normals: number[] = []
  const indices: number[] = []

  const addVertex = (x: number, z: number) => {
    positions.push(x, getElevation(x, z), z)
    normals.push(...groundNormal(x, z))
  }

  const edges = path.map((_, i) => ribbonEdge(path, i, half))
  edges.forEach((edge, i) => {
    if (i === 0) {
      addRow(edge, edge, 0)
      return
    }
    const previous = edges[i - 1]
    const length = Math.hypot(path[i].x - path[i - 1].x, path[i].z - path[i - 1].z)
    const steps = Math.ceil(length / GROUND_SAMPLE_SPACING)
    for (let step = 1; step <= steps; step++) {
      addRow(previous, edge, step / steps)
      const row = positions.length / 3 - (strips + 1)
      const previousRow = row - (strips + 1)
      for (let s = 0; s < strips; s++) {
        const a = previousRow + s
        const b = row + s
        indices.push(a, a + 1, b, a + 1, b + 1, b)
      }
    }
  })

  for (const end of [path[0], path[path.length - 1]]) addCap(end)

  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3))
  geometry.setIndex(indices)
  return geometry

  /** One left-to-right row of vertices, part of the way from one ribbon edge to the next. */
  function addRow(from: RibbonEdge, to: RibbonEdge, t: number) {
    const left = lerpPoint(from.left, to.left, t)
    const right = lerpPoint(from.right, to.right, t)
    for (let s = 0; s <= strips; s++) {
      const { x, z } = lerpPoint(left, right, s / strips)
      addVertex(x, z)
    }
  }

  function addCap(center: GroundPoint) {
    const first = positions.length / 3
    const rings = Math.ceil(half / GROUND_SAMPLE_SPACING)
    addVertex(center.x, center.z)
    for (let ring = 1; ring <= rings; ring++) {
      const radius = (half * ring) / rings
      const outer = first + 1 + (ring - 1) * CAP_SEGMENTS
      const inner = outer - CAP_SEGMENTS
      for (let i = 0; i < CAP_SEGMENTS; i++) {
        const angle = (i / CAP_SEGMENTS) * Math.PI * 2
        addVertex(center.x + Math.cos(angle) * radius, center.z + Math.sin(angle) * radius)
        const next = (i + 1) % CAP_SEGMENTS
        if (ring === 1) indices.push(first, outer + next, outer + i)
        else indices.push(inner + i, inner + next, outer + i, inner + next, outer + next, outer + i)
      }
    }
  }
}

interface RibbonEdge {
  left: GroundPoint
  right: GroundPoint
}

/** The two mitered side points of the ribbon at one path point. */
function ribbonEdge(path: GroundPoint[], i: number, half: number): RibbonEdge {
  const point = path[i]
  const before = i > 0 ? leftNormal(path[i - 1], point) : leftNormal(point, path[i + 1])
  const after = i < path.length - 1 ? leftNormal(point, path[i + 1]) : before

  let miterX = before.x + after.x
  let miterZ = before.z + after.z
  const length = Math.hypot(miterX, miterZ)
  if (length < 1e-3) {
    // Full U-turn: the miter is undefined, so use the incoming edge.
    miterX = before.x
    miterZ = before.z
  } else {
    miterX /= length
    miterZ /= length
  }
  const cos = miterX * before.x + miterZ * before.z
  const offset = half * Math.min(1 / Math.max(cos, 1e-3), MAX_MITER)
  return {
    left: { x: point.x + miterX * offset, z: point.z + miterZ * offset },
    right: { x: point.x - miterX * offset, z: point.z - miterZ * offset },
  }
}

function lerpPoint(a: GroundPoint, b: GroundPoint, t: number): GroundPoint {
  return { x: a.x + (b.x - a.x) * t, z: a.z + (b.z - a.z) * t }
}

/** Ground normal from the slope around a point, so overlapping roads are shaded alike. */
function groundNormal(x: number, z: number): [number, number, number] {
  const d = GROUND_SAMPLE_SPACING
  const slopeX = (getElevation(x + d, z) - getElevation(x - d, z)) / (2 * d)
  const slopeZ = (getElevation(x, z + d) - getElevation(x, z - d)) / (2 * d)
  const length = Math.hypot(slopeX, 1, slopeZ)
  return [-slopeX / length, 1 / length, -slopeZ / length]
}

/** Unit vector pointing left of travel from a to b, seen from above. */
function leftNormal(a: GroundPoint, b: GroundPoint): GroundPoint {
  const dx = b.x - a.x
  const dz = b.z - a.z
  const length = Math.hypot(dx, dz)
  return { x: dz / length, z: -dx / length }
}
