import type { Building } from './cityBuilder.ts'
import type { GroundPoint } from './geo.ts'
import { vehicleForward, type VehicleCollider, type VehicleState } from './vehicle.ts'

/** Grid cell size in meters. Small enough that each lookup only sees a handful of walls. */
const CELL_SIZE = 8

/** An outline made of equal circles, placed along the direction of travel. */
interface Outline {
  radius: number
  /** How far ahead of the center each circle is. */
  offsets: number[]
}

const CAR_OUTLINE: Outline = { radius: 0.9, offsets: [1.3, 0, -1.3] }

/** Share of the speed into a wall that comes back out. */
const RESTITUTION = 0.3
/** Below this impact speed (m/s) the car just leans on the wall, so it slides without jitter. */
const MIN_BOUNCE_SPEED = 1.5
/** Speed lost along the wall, as a share of the speed lost into it. */
const WALL_FRICTION = 0.2
/** How strongly an off-center hit turns the car along the wall. */
const YAW_KICK = 0.5

const MAX_ITERATIONS = 6
const TOLERANCE = 0.01

interface Wall {
  ax: number
  az: number
  dx: number
  dz: number
  lengthSquared: number
}

interface Contact {
  depth: number
  /** Unit vector from the wall toward the body. */
  normalX: number
  normalZ: number
  /** How far ahead of the center the touching circle is. */
  offset: number
}

/** Something round that moves over the ground, such as a person. */
export interface RoundBody extends GroundPoint {
  velocityX: number
  velocityZ: number
}

export interface BuildingCollider extends VehicleCollider {
  /** Moves a round body out of any wall it touches, so it slides along. `previous` was free. */
  slide(body: RoundBody, radius: number, previous: GroundPoint): void
  /**
   * Whether a circle can move straight between two points without touching a wall. When it starts
   * outdoors, a free path also means that the end is outdoors.
   */
  isPathFree(from: GroundPoint, to: GroundPoint, radius: number): boolean
}

/** Keeps the car and the player out of the building footprints. */
export function createBuildingCollider(buildings: Building[]): BuildingCollider {
  const cells = indexWalls(buildings)

  return {
    /** The car bounces off hard hits and slides along walls. */
    resolve(state, previous) {
      for (let i = 0; i < MAX_ITERATIONS; i++) {
        const contact = deepestContact(cells, state, state.heading, CAR_OUTLINE)
        if (!contact) return
        state.x += contact.normalX * contact.depth
        state.z += contact.normalZ * contact.depth
        applyImpact(state, contact)
      }
      if (!deepestContact(cells, state, state.heading, CAR_OUTLINE)) return
      // Wedged between walls that push against each other, so go back to the last free spot.
      state.x = previous.x
      state.z = previous.z
      state.heading = previous.heading
      state.velocityX = 0
      state.velocityZ = 0
      state.yawRate = 0
    },

    slide(body, radius, previous) {
      const outline = { radius, offsets: [0] }
      for (let i = 0; i < MAX_ITERATIONS; i++) {
        const contact = deepestContact(cells, body, 0, outline)
        if (!contact) return
        const { normalX, normalZ, depth } = contact
        body.x += normalX * depth
        body.z += normalZ * depth
        const intoWall = Math.min(0, body.velocityX * normalX + body.velocityZ * normalZ)
        body.velocityX -= normalX * intoWall
        body.velocityZ -= normalZ * intoWall
      }
      if (!deepestContact(cells, body, 0, outline)) return
      body.x = previous.x
      body.z = previous.z
      body.velocityX = 0
      body.velocityZ = 0
    },

    isPathFree(from, to, radius) {
      const outline = { radius, offsets: [0] }
      // Steps no longer than the radius cannot jump over a wall.
      const steps = Math.max(1, Math.ceil(Math.hypot(to.x - from.x, to.z - from.z) / radius))
      for (let i = 0; i <= steps; i++) {
        const x = from.x + ((to.x - from.x) * i) / steps
        const z = from.z + ((to.z - from.z) * i) / steps
        if (deepestContact(cells, { x, z }, 0, outline)) return false
      }
      return true
    },
  }
}

function applyImpact(state: VehicleState, { normalX, normalZ, offset }: Contact): void {
  const impactSpeed = -(state.velocityX * normalX + state.velocityZ * normalZ)
  if (impactSpeed <= 0) return

  const bounce = impactSpeed > MIN_BOUNCE_SPEED ? RESTITUTION : 0
  const impulse = impactSpeed * (1 + bounce)
  const tangentX = -normalZ
  const tangentZ = normalX
  const along = state.velocityX * tangentX + state.velocityZ * tangentZ
  const slide = Math.sign(along) * Math.max(0, Math.abs(along) - impactSpeed * WALL_FRICTION)
  state.velocityX = tangentX * slide + normalX * impactSpeed * bounce
  state.velocityZ = tangentZ * slide + normalZ * impactSpeed * bounce

  const forward = vehicleForward(state)
  const sideways = -forward.z * normalX + forward.x * normalZ
  state.yawRate += impulse * offset * sideways * YAW_KICK
}

function deepestContact(
  cells: Map<string, Wall[]>,
  center: GroundPoint,
  heading: number,
  { radius, offsets }: Outline,
): Contact | undefined {
  const forward = vehicleForward({ heading })
  const reach = Math.max(...offsets) + radius
  let deepest: Contact | undefined

  const lastCol = cellIndex(center.x + reach)
  const lastRow = cellIndex(center.z + reach)
  for (let col = cellIndex(center.x - reach); col <= lastCol; col++) {
    for (let row = cellIndex(center.z - reach); row <= lastRow; row++) {
      for (const wall of cells.get(cellKey(col, row)) ?? []) {
        for (const offset of offsets) {
          const x = center.x + forward.x * offset - wall.ax
          const z = center.z + forward.z * offset - wall.az
          const t = Math.min(Math.max((x * wall.dx + z * wall.dz) / wall.lengthSquared, 0), 1)
          const awayX = x - wall.dx * t
          const awayZ = z - wall.dz * t
          const distance = Math.hypot(awayX, awayZ)
          const depth = radius - distance
          if (depth <= (deepest?.depth ?? TOLERANCE) || distance === 0) continue
          deepest = { depth, normalX: awayX / distance, normalZ: awayZ / distance, offset }
        }
      }
    }
  }
  return deepest
}

/** Lists every wall under each grid cell its bounding box touches. */
function indexWalls(buildings: Building[]): Map<string, Wall[]> {
  const cells = new Map<string, Wall[]>()
  for (const { footprint } of buildings) {
    footprint.forEach((a, i) => {
      const b = footprint[(i + 1) % footprint.length]
      const dx = b.x - a.x
      const dz = b.z - a.z
      const lengthSquared = dx * dx + dz * dz
      if (lengthSquared === 0) return
      const wall: Wall = { ax: a.x, az: a.z, dx, dz, lengthSquared }

      const lastCol = cellIndex(Math.max(a.x, b.x))
      const lastRow = cellIndex(Math.max(a.z, b.z))
      for (let col = cellIndex(Math.min(a.x, b.x)); col <= lastCol; col++) {
        for (let row = cellIndex(Math.min(a.z, b.z)); row <= lastRow; row++) {
          const key = cellKey(col, row)
          const walls = cells.get(key)
          if (walls) walls.push(wall)
          else cells.set(key, [wall])
        }
      }
    })
  }
  return cells
}

function cellIndex(meters: number): number {
  return Math.floor(meters / CELL_SIZE)
}

function cellKey(col: number, row: number): string {
  return `${col},${row}`
}
