import * as THREE from 'three'
import { loft, mergeAndDispose, paint } from './carMesh.ts'
import { ROAD_Y, type Road } from './cityBuilder.ts'
import type { BuildingCollider } from './collision.ts'
import { getElevation } from './elevation.ts'
import { eventBus, type GameEvents } from './events.ts'
import type { GroundPoint } from './geo.ts'
import { block, createPersonGeometry } from './npc.ts'
import { PLAYER_RADIUS, type PlayerState } from './player.ts'
import { CAR, damp, dampAngle, type VehicleState } from './vehicle.ts'
import type { Strike, WeaponId } from './weapons.ts'

export type WaymoState = 'CRUISING' | 'YIELDING' | 'FLEEING' | 'STUCK_RECOVERY'
export type ScooterState = 'RIDING' | 'CRASHED' | 'REMOUNTING'
export type PedestrianState = 'WANDERING' | 'CHASING_WAYMO' | 'TIRED' | 'KNOCKED_DOWN'

const WAYMO_COUNT = 4
const SCOOTER_COUNT = 6
const PEDESTRIAN_COUNT = 6

// Distances from the player, in meters.
const INTERACTION_DISTANCE = 100
const RECYCLE_DISTANCE = 180
const RESPAWN_MIN = 90
const RESPAWN_MAX = 140
const FIRST_SPAWN_MIN = 20
const SPAWN_TRIES = 40

// Speeds in m/s.
const CRUISE_SPEED = 6
const FLEE_SPEED = 9
const REVERSE_SPEED = 3
const RIDE_SPEED = 5
const WANDER_SPEED = 1.3
const CHASE_SPEED = 7
const TIRED_SPEED = 0.4
const SPEED_RESPONSE = 5
const TURN_RESPONSE = 7

const WAYMO = { halfLength: 2.35, halfWidth: 0.98 }
const BODY_RADIUS = 0.35

const HARASS_DISTANCE = 18
const ESCAPE_DISTANCE = 30
const FLEE_SECONDS = 10
const CHASE_MIN_SECONDS = 8
const CHASE_MAX_SECONDS = 10
const TIRED_SECONDS = 12
/** A chaser stops this far from the center of a Waymo, to wave its fists at it. */
const CHASE_STOP_DISTANCE = 3.2

/** Clear road a Waymo wants in front of its bumper, and what counts as touching. */
const YIELD_GAP = 4.5
const CONTACT_GAP = 0.6
const YIELD_MIN_SECONDS = 0.6
/** After this long, a Waymo stops waiting and turns around. Two of them could wait forever. */
const YIELD_MAX_SECONDS = 6
const STUCK_SPEED = 0.5
const STUCK_SECONDS = 2.5
const REVERSE_SECONDS = 1.2

const CRASH_SECONDS = 3.5
const REMOUNT_SECONDS = 0.8
const KNOCKDOWN_SECONDS = 2.5
const IMMUNITY_SECONDS = 2
const PLAYER_SHOVE = 5
const LOOK_DISTANCE = 10
const LOOK_SECONDS = 2

/** The player's car only bumps and knocks over above this speed. Below, it nudges. */
const CAR_IMPACT_SPEED = 2
const CAR_CIRCLE_RADIUS = 0.9
const CAR_CIRCLE_SPACING = 1.3
const RAM_COOLDOWN = 1
/** Share of the car's speed into a Waymo that it loses. Above 1, it bounces back. */
const RAM_SPEED_LOSS = 1.3
const MAX_RAM_SHOVE = 4
const SHOVE_RESPONSE = 4

/** Cosine of the widest angle from the player's facing at which a strike still lands. */
const STRIKE_MIN_COS = Math.cos(THREE.MathUtils.degToRad(70))

/* ---------------------------------------------------------------- Path graph */

type Lane = 'road' | 'bike' | 'sidewalk'

/**
 * The streets as directed edges. The two directions of a segment are neighbors, so `edge ^ 1` is
 * the way back.
 */
interface PathGraph {
  edgeCount: number
  nodeX: Float64Array
  nodeZ: Float64Array
  from: Int32Array
  to: Int32Array
  length: Float64Array
  /** Unit direction of travel. */
  dirX: Float64Array
  dirZ: Float64Array
  /** How far right of the center line cars drive, scooters ride and people walk. */
  lanes: Readonly<Record<Lane, Float64Array>>
  /** The edges leaving node n are outEdges[outStart[n]] up to outEdges[outStart[n + 1]]. */
  outStart: Int32Array
  outEdges: Int32Array
}

interface Segment {
  a: number
  b: number
  width: number
}

/** Uses only the streets that connect to the one closest to `start`. */
function createPathGraph(
  roads: readonly Road[],
  collider: BuildingCollider,
  start: GroundPoint,
): PathGraph {
  const points: GroundPoint[] = []
  const segments: Segment[] = []
  const ids = new Map<string, number>()
  // Streets that meet share a map point, so equal coordinates mean a junction.
  const nodeAt = (point: GroundPoint): number => {
    const key = `${point.x.toFixed(2)},${point.z.toFixed(2)}`
    let id = ids.get(key)
    if (id === undefined) {
      id = points.push(point) - 1
      ids.set(key, id)
    }
    return id
  }
  for (const { path, width } of roads) {
    for (let i = 1; i < path.length; i++) {
      const a = nodeAt(path[i - 1])
      const b = nodeAt(path[i])
      // Some streets run through a building, such as covered driveways and garage ramps.
      if (a !== b && collider.isPathFree(path[i - 1], path[i], 0.5)) segments.push({ a, b, width })
    }
  }

  const connected = findConnected(points, segments, start)
  const kept = segments.filter(({ a }) => connected.has(a))
  const edgeCount = kept.length * 2
  const graph: PathGraph = {
    edgeCount,
    nodeX: Float64Array.from(points, ({ x }) => x),
    nodeZ: Float64Array.from(points, ({ z }) => z),
    from: new Int32Array(edgeCount),
    to: new Int32Array(edgeCount),
    length: new Float64Array(edgeCount),
    dirX: new Float64Array(edgeCount),
    dirZ: new Float64Array(edgeCount),
    lanes: {
      road: new Float64Array(edgeCount),
      bike: new Float64Array(edgeCount),
      sidewalk: new Float64Array(edgeCount),
    },
    outStart: new Int32Array(points.length + 1),
    outEdges: new Int32Array(edgeCount),
  }
  const leaving: number[][] = points.map(() => [])
  kept.forEach(({ a, b, width }, i) => {
    for (const edge of [i * 2, i * 2 + 1]) {
      const from = points[edge % 2 === 0 ? a : b]
      const to = points[edge % 2 === 0 ? b : a]
      const length = Math.hypot(to.x - from.x, to.z - from.z)
      graph.from[edge] = edge % 2 === 0 ? a : b
      graph.to[edge] = edge % 2 === 0 ? b : a
      graph.length[edge] = length
      graph.dirX[edge] = (to.x - from.x) / length
      graph.dirZ[edge] = (to.z - from.z) / length
      const half = width / 2
      const road = freeOffset(from, to, half / 2, 0, WAYMO.halfWidth, collider)
      const bike = freeOffset(from, to, half - 0.6, road, 0.5, collider)
      graph.lanes.road[edge] = road
      graph.lanes.bike[edge] = bike
      graph.lanes.sidewalk[edge] = freeOffset(from, to, half + 1.2, bike, 0.5, collider)
      leaving[graph.from[edge]].push(edge)
    }
  })
  let next = 0
  leaving.forEach((edges, node) => {
    graph.outStart[node] = next
    for (const edge of edges) graph.outEdges[next++] = edge
  })
  graph.outStart[points.length] = next
  return graph
}

function findConnected(
  points: readonly GroundPoint[],
  segments: readonly Segment[],
  start: GroundPoint,
): Set<number> {
  const neighbors: number[][] = points.map(() => [])
  for (const { a, b } of segments) {
    neighbors[a].push(b)
    neighbors[b].push(a)
  }
  let closest = -1
  let distance = Infinity
  points.forEach((point, i) => {
    const d = distanceBetween(point, start)
    if (d >= distance || neighbors[i].length === 0) return
    closest = i
    distance = d
  })
  const found = new Set<number>()
  if (closest < 0) return found
  found.add(closest)
  // A set also visits what is added while it is being walked.
  for (const node of found) for (const neighbor of neighbors[node]) found.add(neighbor)
  return found
}

/**
 * `offset`, or `fallback` where buildings leave no room. Checked once here, so that nobody has to
 * look for walls on the way.
 */
function freeOffset(
  from: GroundPoint,
  to: GroundPoint,
  offset: number,
  fallback: number,
  radius: number,
  collider: BuildingCollider,
): number {
  const length = distanceBetween(from, to)
  const sideX = (-(to.z - from.z) / length) * offset
  const sideZ = ((to.x - from.x) / length) * offset
  const a = { x: from.x + sideX, z: from.z + sideZ }
  const b = { x: to.x + sideX, z: to.z + sideZ }
  const free = collider.isPathFree(from, a, radius) && collider.isPathFree(a, b, radius)
  return free ? offset : fallback
}

/* -------------------------------------------------------------------- Agents */

/** Something that moves along the streets. Heading works like the car's. */
interface Follower {
  readonly id: string
  x: number
  /** Ground height. */
  y: number
  z: number
  heading: number
  /** Actual speed along the path in m/s, negative in reverse. */
  speed: number
  edge: number
  lane: Lane
  nextEdge: number
  nextLane: Lane
  /** Distance along the edge at which to turn into the next one. */
  turnAt: number
  /** How to choose streets: 1 toward the goal, -1 away from it, 0 at random. */
  goalSign: -1 | 0 | 1
  goal: GroundPoint | undefined
  /** Close enough to the player to interact. */
  near: boolean
  /** Seconds left in the current state, where that state has a limit. */
  timer: number
  /** 0 is upright, 1 is flat on the ground. */
  fall: number
  /** Changes between the bike lane and the sidewalk at junctions. */
  weaves: boolean
}

export interface Waymo extends Follower {
  readonly state: WaymoState
  /** The only way to change state. */
  setState(next: WaymoState): void
  /** Seconds of fear left. Keeps running while it frees itself. */
  fleeTime: number
  stuckTime: number
  ramCooldown: number
  shoveX: number
  shoveZ: number
}

interface Person extends Follower {
  /** Seconds left during which it cannot be knocked over again. */
  immunity: number
  /** Seconds left of staring at an accident. */
  lookTime: number
  lookX: number
  lookZ: number
}

export interface ScooterRider extends Person {
  readonly state: ScooterState
  /** The only way to change state. */
  setState(next: ScooterState): void
}

export interface Pedestrian extends Person {
  readonly state: PedestrianState
  /** The only way to change state. */
  setState(next: PedestrianState): void
  target: Waymo | undefined
}

export interface AmbientSystem {
  readonly object: THREE.Object3D
  readonly waymos: readonly Waymo[]
  readonly scooters: readonly ScooterRider[]
  readonly pedestrians: readonly Pedestrian[]
  update(player: PlayerState, car: VehicleState, driving: boolean, dt: number): void
  /** Lands a blow on the closest Waymo in front of the player. Only the bat impresses it. */
  strike(player: PlayerState, strike: Strike, weapon: WeaponId): void
}

/**
 * Traffic and people around the player. Nothing in `update` allocates memory, except that the
 * event bus copies its handler list for the occasional event.
 */
export function createAmbientSystem(
  roads: readonly Road[],
  collider: BuildingCollider,
  start: GroundPoint,
): AmbientSystem {
  const graph = createPathGraph(roads, collider, start)
  const hasStreets = graph.edgeCount > 0
  const waymos = Array.from({ length: hasStreets ? WAYMO_COUNT : 0 }, (_, i) => createWaymo(i))
  const scooters = Array.from({ length: hasStreets ? SCOOTER_COUNT : 0 }, (_, i) =>
    createScooterRider(i),
  )
  const pedestrians = Array.from({ length: hasStreets ? PEDESTRIAN_COUNT : 0 }, (_, i) =>
    createPedestrian(i),
  )
  const followers: readonly Follower[] = [...waymos, ...scooters, ...pedestrians]
  for (const follower of followers) {
    respawn(follower, start, undefined, FIRST_SPAWN_MIN, RESPAWN_MAX)
  }
  const view = createAmbientView(waymos, scooters, pedestrians)
  view.sync(0)

  let playerImmunity = 0
  // Reused for every event.
  const harassed: GameEvents['waymo:harassed'] = { id: '', source: 'chaser', x: 0, z: 0 }
  const knockedDown: GameEvents['npc:knocked_down'] = { id: '', victim: '', x: 0, z: 0 }

  eventBus.on('waymo:harassed', ({ id }) => {
    for (const waymo of waymos) {
      if (waymo.id !== id) continue
      waymo.fleeTime = FLEE_SECONDS
      // One that is freeing itself flees as soon as it is done.
      if (waymo.state !== 'STUCK_RECOVERY') waymo.setState('FLEEING')
      if (waymo.goal && headsToward(waymo, waymo.goal)) turnAround(waymo)
      else planTurn(waymo)
    }
  })
  eventBus.on('npc:knocked_down', ({ x, z }) => {
    for (const rider of scooters) if (rider.state === 'RIDING') lookAt(rider, x, z)
    for (const walker of pedestrians) {
      if (walker.state === 'WANDERING' || walker.state === 'TIRED') lookAt(walker, x, z)
    }
  })

  return {
    object: view.object,
    waymos,
    scooters,
    pedestrians,

    update(player, car, driving, dt) {
      playerImmunity = Math.max(0, playerImmunity - dt)
      const viewer: GroundPoint = driving ? car : player
      for (let i = 0; i < followers.length; i++) {
        const follower = followers[i]
        const distance = distanceSquared(follower, viewer)
        follower.near = distance < INTERACTION_DISTANCE ** 2
        if (distance > RECYCLE_DISTANCE ** 2 && follower.goalSign === 0 && follower.fall === 0) {
          // Out of sight behind a walker, but all around a car, which may be going anywhere.
          respawn(follower, viewer, driving ? undefined : player.heading, RESPAWN_MIN, RESPAWN_MAX)
        }
      }

      for (let i = 0; i < waymos.length; i++) updateWaymo(waymos[i], player, car, driving, dt)
      for (let i = 0; i < scooters.length; i++) updateScooter(scooters[i], dt)
      for (let i = 0; i < pedestrians.length; i++) updatePedestrian(pedestrians[i], dt)

      collideRiders(player, driving)
      collideWithCar(car, driving)
      collideWithWaymos(player, car, driving)

      for (let i = 0; i < followers.length; i++) {
        followers[i].y = getElevation(followers[i].x, followers[i].z)
      }
      view.sync(dt)
    },

    strike(player, { reach }, weapon) {
      if (weapon !== 'baseball_bat') return
      const forwardX = Math.sin(player.heading)
      const forwardZ = -Math.cos(player.heading)
      let closest: Waymo | undefined
      let closestDistance = reach
      for (const waymo of waymos) {
        // Nearest point of the bodywork, because a Waymo is longer than the bat.
        toLocal(waymo, player)
        const along = clamp(local.along, WAYMO.halfLength)
        const across = clamp(local.across, WAYMO.halfWidth)
        const sin = Math.sin(waymo.heading)
        const cos = Math.cos(waymo.heading)
        const dx = waymo.x + sin * along + cos * across - player.x
        const dz = waymo.z - cos * along + sin * across - player.z
        const distance = Math.hypot(dx, dz)
        const ahead = dx * forwardX + dz * forwardZ
        if (distance > closestDistance || ahead < distance * STRIKE_MIN_COS) continue
        closest = waymo
        closestDistance = distance
      }
      if (closest) harass(closest, player, 'bat')
    },
  }

  /* ---- States ---- */

  function createWaymo(index: number): Waymo {
    let state: WaymoState = 'CRUISING'
    const waymo: Waymo = {
      ...createFollower(`waymo-${index + 1}`, 'road'),
      fleeTime: 0,
      stuckTime: 0,
      ramCooldown: 0,
      shoveX: 0,
      shoveZ: 0,
      get state() {
        return state
      },
      setState(next) {
        state = next
        waymo.stuckTime = 0
        switch (next) {
          case 'CRUISING':
            waymo.fleeTime = 0
            waymo.goal = undefined
            waymo.goalSign = 0
            break
          case 'YIELDING':
            waymo.timer = 0
            break
          case 'FLEEING':
            waymo.goalSign = -1
            break
          case 'STUCK_RECOVERY':
            waymo.timer = REVERSE_SECONDS
            break
        }
      },
    }
    return waymo
  }

  function createScooterRider(index: number): ScooterRider {
    let state: ScooterState = 'RIDING'
    const rider: ScooterRider = {
      ...createPerson(`scooter-${index + 1}`, 'bike'),
      weaves: true,
      get state() {
        return state
      },
      setState(next) {
        if (next === 'RIDING' && state !== 'RIDING') rider.immunity = IMMUNITY_SECONDS
        state = next
        switch (next) {
          case 'RIDING':
            break
          case 'CRASHED':
            rider.timer = CRASH_SECONDS
            rider.speed = 0
            rider.lookTime = 0
            break
          case 'REMOUNTING':
            rider.timer = REMOUNT_SECONDS
            break
        }
      },
    }
    return rider
  }

  function createPedestrian(index: number): Pedestrian {
    let state: PedestrianState = 'WANDERING'
    const walker: Pedestrian = {
      ...createPerson(`pedestrian-${index + 1}`, 'sidewalk'),
      target: undefined,
      get state() {
        return state
      },
      setState(next) {
        if (state === 'KNOCKED_DOWN' && next !== state) walker.immunity = IMMUNITY_SECONDS
        state = next
        const chasing = next === 'CHASING_WAYMO'
        if (!chasing) walker.target = undefined
        walker.goal = walker.target
        walker.goalSign = chasing ? 1 : 0
        walker.lane = walker.nextLane = chasing ? 'road' : 'sidewalk'
        switch (next) {
          case 'WANDERING':
            break
          case 'CHASING_WAYMO':
            walker.lookTime = 0
            walker.timer =
              CHASE_MIN_SECONDS + Math.random() * (CHASE_MAX_SECONDS - CHASE_MIN_SECONDS)
            break
          case 'TIRED':
            walker.timer = TIRED_SECONDS
            break
          case 'KNOCKED_DOWN':
            walker.timer = KNOCKDOWN_SECONDS
            walker.speed = 0
            walker.lookTime = 0
            break
        }
        planTurn(walker)
      },
    }
    return walker
  }

  function updateWaymo(
    waymo: Waymo,
    player: PlayerState,
    car: VehicleState,
    driving: boolean,
    dt: number,
  ) {
    waymo.ramCooldown = Math.max(0, waymo.ramCooldown - dt)
    waymo.x += waymo.shoveX * dt
    waymo.z += waymo.shoveZ * dt
    waymo.shoveX = damp(waymo.shoveX, 0, SHOVE_RESPONSE, dt)
    waymo.shoveZ = damp(waymo.shoveZ, 0, SHOVE_RESPONSE, dt)

    if (waymo.fleeTime > 0) {
      waymo.fleeTime = Math.max(0, waymo.fleeTime - dt)
      const threat = waymo.goal
      if (threat && distanceSquared(waymo, threat) > ESCAPE_DISTANCE ** 2) waymo.fleeTime = 0
    }
    const gap = waymo.near ? clearance(waymo, 1, player, car, driving) : Infinity

    switch (waymo.state) {
      case 'CRUISING':
        follow(waymo, CRUISE_SPEED, 5, dt)
        if (gap < YIELD_GAP) waymo.setState('YIELDING')
        break
      case 'YIELDING':
        waymo.speed = gap < CONTACT_GAP ? 0 : damp(waymo.speed, 0, SPEED_RESPONSE, dt)
        advance(waymo, dt)
        waymo.timer += dt
        if (waymo.timer > YIELD_MAX_SECONDS) waymo.setState('STUCK_RECOVERY')
        else if (gap > YIELD_GAP && waymo.timer > YIELD_MIN_SECONDS) waymo.setState('CRUISING')
        break
      case 'FLEEING':
        if (gap < CONTACT_GAP) waymo.speed = 0
        else follow(waymo, FLEE_SPEED, 5, dt)
        waymo.stuckTime = waymo.speed < STUCK_SPEED ? waymo.stuckTime + dt : 0
        if (waymo.fleeTime === 0) waymo.setState('CRUISING')
        else if (waymo.stuckTime > STUCK_SECONDS) waymo.setState('STUCK_RECOVERY')
        break
      case 'STUCK_RECOVERY': {
        const blocked = waymo.near && clearance(waymo, -1, player, car, driving) < CONTACT_GAP
        waymo.speed = blocked ? 0 : -REVERSE_SPEED
        advance(waymo, dt)
        waymo.timer -= dt
        if (waymo.timer > 0) break
        waymo.speed = 0
        waymo.setState(waymo.fleeTime > 0 ? 'FLEEING' : 'CRUISING')
        turnAround(waymo)
        break
      }
    }
  }

  function updateScooter(rider: ScooterRider, dt: number) {
    rider.immunity = Math.max(0, rider.immunity - dt)
    switch (rider.state) {
      case 'RIDING':
        if (keepLooking(rider, dt)) break
        follow(rider, rider.near && isBehindWaymo(rider) ? 0 : RIDE_SPEED, 2.5, dt)
        break
      case 'CRASHED':
        rider.fall = Math.min(1, rider.fall + dt * 2)
        rider.timer -= dt
        if (rider.timer <= 0) rider.setState('REMOUNTING')
        break
      case 'REMOUNTING':
        rider.fall = Math.max(0, rider.fall - dt / REMOUNT_SECONDS)
        rider.timer -= dt
        if (rider.timer > 0) break
        rider.fall = 0
        rider.setState('RIDING')
        break
    }
  }

  function updatePedestrian(walker: Pedestrian, dt: number) {
    walker.immunity = Math.max(0, walker.immunity - dt)
    const falling = walker.state === 'KNOCKED_DOWN' && walker.timer > 0.4
    walker.fall = falling ? Math.min(1, walker.fall + dt * 4) : Math.max(0, walker.fall - dt * 2.5)

    switch (walker.state) {
      case 'WANDERING': {
        const waymo = walker.near ? findWaymo(walker) : undefined
        if (waymo) {
          walker.target = waymo
          walker.setState('CHASING_WAYMO')
          if (waymo.fleeTime === 0) harass(waymo, walker, 'chaser')
        } else if (!keepLooking(walker, dt)) {
          follow(walker, WANDER_SPEED, 1.2, dt)
        }
        break
      }
      case 'CHASING_WAYMO': {
        walker.timer -= dt
        const waymo = walker.target
        const gap = waymo ? distanceSquared(walker, waymo) : Infinity
        if (!waymo || walker.timer <= 0 || gap > ESCAPE_DISTANCE ** 2) {
          walker.setState('TIRED')
        } else if (gap < CHASE_STOP_DISTANCE ** 2) {
          walker.speed = 0
          face(walker, waymo.x, waymo.z, dt)
        } else {
          if (isBehind(walker, waymo)) turnAround(walker)
          follow(walker, CHASE_SPEED, 2, dt)
        }
        break
      }
      case 'TIRED':
        walker.timer -= dt
        if (walker.timer <= 0) walker.setState('WANDERING')
        else if (!keepLooking(walker, dt)) follow(walker, TIRED_SPEED, 1.2, dt)
        break
      case 'KNOCKED_DOWN':
        walker.timer -= dt
        if (walker.timer <= 0) walker.setState('WANDERING')
        break
    }
  }

  /** The closest Waymo within reach of a pedestrian's temper. */
  function findWaymo(walker: Pedestrian): Waymo | undefined {
    let closest: Waymo | undefined
    let closestDistance = HARASS_DISTANCE ** 2
    for (let i = 0; i < waymos.length; i++) {
      const distance = distanceSquared(walker, waymos[i])
      if (distance > closestDistance) continue
      closest = waymos[i]
      closestDistance = distance
    }
    return closest
  }

  /* ---- Interactions ---- */

  function harass(
    waymo: Waymo,
    threat: GroundPoint,
    source: GameEvents['waymo:harassed']['source'],
  ) {
    // The threat itself rather than a copy, so the Waymo keeps track of where it goes.
    waymo.goal = threat
    harassed.id = waymo.id
    harassed.source = source
    harassed.x = threat.x
    harassed.z = threat.z
    eventBus.emit('waymo:harassed', harassed)
  }

  function reportKnockdown(id: string, victim: string, at: GroundPoint) {
    knockedDown.id = id
    knockedDown.victim = victim
    knockedDown.x = at.x
    knockedDown.z = at.z
    eventBus.emit('npc:knocked_down', knockedDown)
  }

  function collideRiders(player: PlayerState, driving: boolean) {
    const reach = (BODY_RADIUS * 2) ** 2
    for (let i = 0; i < scooters.length; i++) {
      const rider = scooters[i]
      if (!canRiderCrash(rider)) continue

      if (!driving && playerImmunity === 0 && distanceSquared(rider, player) < reach) {
        player.velocityX += Math.sin(rider.heading) * PLAYER_SHOVE
        player.velocityZ -= Math.cos(rider.heading) * PLAYER_SHOVE
        playerImmunity = IMMUNITY_SECONDS
        rider.setState('CRASHED')
        reportKnockdown(rider.id, 'player', rider)
        continue
      }
      for (let j = 0; j < pedestrians.length; j++) {
        const walker = pedestrians[j]
        if (!canWalkerFall(walker) || distanceSquared(rider, walker) >= reach) continue
        rider.setState('CRASHED')
        walker.setState('KNOCKED_DOWN')
        reportKnockdown(rider.id, walker.id, rider)
        break
      }
      if (rider.state !== 'RIDING') continue
      for (let j = i + 1; j < scooters.length; j++) {
        const other = scooters[j]
        if (!canRiderCrash(other) || distanceSquared(rider, other) >= reach) continue
        rider.setState('CRASHED')
        other.setState('CRASHED')
        reportKnockdown(rider.id, other.id, rider)
        break
      }
    }
  }

  /** The player's car knocks people over at speed and gently pushes them aside otherwise. */
  function collideWithCar(car: VehicleState, driving: boolean) {
    const fast =
      driving && car.velocityX ** 2 + car.velocityZ ** 2 > CAR_IMPACT_SPEED ** 2
    for (let i = 0; i < scooters.length; i++) {
      const rider = scooters[i]
      if (!rider.near || rider.state !== 'RIDING') continue
      if (!pushOutOfBox(rider, BODY_RADIUS, car, CAR.halfLength, CAR.halfWidth)) continue
      if (!fast || rider.immunity > 0) continue
      rider.setState('CRASHED')
      reportKnockdown('player-car', rider.id, rider)
    }
    for (let i = 0; i < pedestrians.length; i++) {
      const walker = pedestrians[i]
      if (!walker.near || walker.state === 'KNOCKED_DOWN') continue
      if (!pushOutOfBox(walker, BODY_RADIUS, car, CAR.halfLength, CAR.halfWidth)) continue
      if (!fast || walker.immunity > 0) continue
      walker.setState('KNOCKED_DOWN')
      reportKnockdown('player-car', walker.id, walker)
    }
  }

  /** Waymos are solid for everybody. */
  function collideWithWaymos(player: PlayerState, car: VehicleState, driving: boolean) {
    for (let i = 0; i < waymos.length; i++) {
      const waymo = waymos[i]
      if (!waymo.near) continue
      const { halfLength, halfWidth } = WAYMO
      if (!driving && pushOutOfBox(player, PLAYER_RADIUS, waymo, halfLength, halfWidth)) {
        player.y = getElevation(player.x, player.z)
      }
      for (let j = 0; j < scooters.length; j++) {
        if (scooters[j].state !== 'RIDING') continue
        pushOutOfBox(scooters[j], BODY_RADIUS, waymo, halfLength, halfWidth)
      }
      for (let j = 0; j < pedestrians.length; j++) {
        if (pedestrians[j].state === 'KNOCKED_DOWN') continue
        pushOutOfBox(pedestrians[j], BODY_RADIUS, waymo, halfLength, halfWidth)
      }
      for (let circle = -1; circle <= 1; circle++) {
        collideCarCircle(waymo, car, circle * CAR_CIRCLE_SPACING, driving)
      }
    }
  }

  function collideCarCircle(waymo: Waymo, car: VehicleState, offset: number, driving: boolean) {
    const centerX = car.x + Math.sin(car.heading) * offset
    const centerZ = car.z - Math.cos(car.heading) * offset
    carCircle.x = centerX
    carCircle.z = centerZ
    if (!pushOutOfBox(carCircle, CAR_CIRCLE_RADIUS, waymo, WAYMO.halfLength, WAYMO.halfWidth)) return
    const pushX = carCircle.x - centerX
    const pushZ = carCircle.z - centerZ
    const depth = Math.hypot(pushX, pushZ)
    if (depth === 0) return

    // A parked car stays where it is.
    const share = driving ? 0.5 : 0
    car.x += pushX * share
    car.z += pushZ * share
    waymo.x -= pushX * (1 - share)
    waymo.z -= pushZ * (1 - share)
    if (!driving) return

    const normalX = pushX / depth
    const normalZ = pushZ / depth
    const impact = -(car.velocityX * normalX + car.velocityZ * normalZ)
    if (impact <= 0) return
    car.velocityX += normalX * impact * RAM_SPEED_LOSS
    car.velocityZ += normalZ * impact * RAM_SPEED_LOSS
    if (impact < CAR_IMPACT_SPEED || waymo.ramCooldown > 0) return
    waymo.ramCooldown = RAM_COOLDOWN
    const shove = Math.min(impact * 0.5, MAX_RAM_SHOVE)
    waymo.shoveX = -normalX * shove
    waymo.shoveZ = -normalZ * shove
    harass(waymo, car, 'car')
  }

  /** Free meters in front of (1) or behind (-1) a Waymo's bumper. */
  function clearance(
    waymo: Waymo,
    direction: 1 | -1,
    player: PlayerState,
    car: VehicleState,
    driving: boolean,
  ): number {
    let gap = gapTo(waymo, direction, car, CAR.halfLength, 1.1)
    if (!driving) gap = Math.min(gap, gapTo(waymo, direction, player, PLAYER_RADIUS, PLAYER_RADIUS))
    for (let i = 0; i < waymos.length; i++) {
      if (waymos[i] === waymo) continue
      gap = Math.min(gap, gapTo(waymo, direction, waymos[i], WAYMO.halfLength, 1.1))
    }
    for (let i = 0; i < pedestrians.length; i++) {
      gap = Math.min(gap, gapTo(waymo, direction, pedestrians[i], BODY_RADIUS, BODY_RADIUS))
    }
    for (let i = 0; i < scooters.length; i++) {
      // Riders on the move look after themselves.
      if (scooters[i].state === 'RIDING') continue
      gap = Math.min(gap, gapTo(waymo, direction, scooters[i], 0.6, 0.6))
    }
    return gap
  }

  function isBehindWaymo(rider: ScooterRider): boolean {
    for (let i = 0; i < waymos.length; i++) {
      toLocal(rider, waymos[i])
      if (local.along > 0 && local.along < 4 && Math.abs(local.across) < 1.2) return true
    }
    return false
  }

  /* ---- Following the streets ---- */

  function laneOffset(edge: number, lane: Lane): number {
    return graph.lanes[lane][edge]
  }

  function alongEdge(follower: Follower): number {
    const { edge } = follower
    const node = graph.from[edge]
    return (
      (follower.x - graph.nodeX[node]) * graph.dirX[edge] +
      (follower.z - graph.nodeZ[node]) * graph.dirZ[edge]
    )
  }

  /** Whether the current street leads toward a point. */
  function headsToward(follower: Follower, point: GroundPoint): boolean {
    const { edge } = follower
    const dx = point.x - follower.x
    const dz = point.z - follower.z
    return dx * graph.dirX[edge] + dz * graph.dirZ[edge] > 0
  }

  /** Clearly behind, so that a target to the side does not make a chaser spin around. */
  function isBehind(follower: Follower, point: GroundPoint): boolean {
    const { edge } = follower
    const dx = point.x - follower.x
    const dz = point.z - follower.z
    return dx * graph.dirX[edge] + dz * graph.dirZ[edge] < -0.6 * Math.hypot(dx, dz)
  }

  function turnAround(follower: Follower) {
    follower.edge ^= 1
    planTurn(follower)
  }

  /** Chooses the next street and where to turn into it, which is where the two lanes cross. */
  function planTurn(follower: Follower) {
    const { edge, goal, goalSign } = follower
    const node = graph.to[edge]
    const first = graph.outStart[node]
    const end = graph.outStart[node + 1]
    // Going back is only for dead ends.
    let next = edge ^ 1
    let bestScore = -Infinity
    let goalX = 0
    let goalZ = 0
    if (goal && goalSign !== 0) {
      goalX = goal.x - graph.nodeX[node]
      goalZ = goal.z - graph.nodeZ[node]
      const scale = goalSign / Math.max(Math.hypot(goalX, goalZ), 1)
      goalX *= scale
      goalZ *= scale
    }
    const whim = goalSign === 0 ? 1 : 0.3
    for (let i = first; i < end; i++) {
      const candidate = graph.outEdges[i]
      if (candidate === (edge ^ 1)) continue
      const score =
        graph.dirX[candidate] * goalX + graph.dirZ[candidate] * goalZ + Math.random() * whim
      if (score <= bestScore) continue
      bestScore = score
      next = candidate
    }
    follower.nextEdge = next
    follower.nextLane = follower.lane
    if (follower.weaves && end - first > 2) {
      follower.nextLane = Math.random() < 0.5 ? 'sidewalk' : 'bike'
    }

    const offset = laneOffset(edge, follower.lane)
    const nextOffset = laneOffset(next, follower.nextLane)
    const cos = graph.dirX[edge] * graph.dirX[next] + graph.dirZ[edge] * graph.dirZ[next]
    // Negative for a right turn, which starts before the junction.
    const side = graph.dirZ[edge] * graph.dirX[next] - graph.dirX[edge] * graph.dirZ[next]
    const limit = Math.max(offset, nextOffset) * 1.5
    const past = Math.abs(side) < 0.2 ? 0 : clamp((nextOffset - offset * cos) / side, limit)
    follower.turnAt = graph.length[edge] + past
  }

  /** Moves toward a point a little ahead on the lane, which rounds corners and U-turns. */
  function follow(follower: Follower, speed: number, lookAhead: number, dt: number) {
    let along = alongEdge(follower)
    // Several short edges may be behind already, but never loop for long.
    for (let hop = 0; hop < 4 && along >= follower.turnAt - lookAhead * 0.6; hop++) {
      follower.edge = follower.nextEdge
      follower.lane = follower.nextLane
      planTurn(follower)
      along = alongEdge(follower)
    }
    const { edge } = follower
    const node = graph.from[edge]
    const offset = laneOffset(edge, follower.lane)
    const ahead = along + lookAhead
    const dx = graph.nodeX[node] + graph.dirX[edge] * ahead - graph.dirZ[edge] * offset - follower.x
    const dz = graph.nodeZ[node] + graph.dirZ[edge] * ahead + graph.dirX[edge] * offset - follower.z
    const distance = Math.hypot(dx, dz)
    if (distance === 0) return

    const heading = Math.atan2(dx, -dz)
    follower.heading = dampAngle(follower.heading, heading, TURN_RESPONSE, dt)
    // Slower while it still has to turn.
    const facing = Math.max(0.3, Math.cos(heading - follower.heading))
    follower.speed = damp(follower.speed, speed * facing, SPEED_RESPONSE, dt)
    follower.x += (dx / distance) * follower.speed * dt
    follower.z += (dz / distance) * follower.speed * dt
  }

  /** Puts a follower on a random street within a ring around a point, if one turns up. */
  function respawn(
    follower: Follower,
    center: GroundPoint,
    /** Prefer spots behind someone who faces this way. */
    facing: number | undefined,
    min: number,
    max: number,
  ) {
    for (let i = 0; i < SPAWN_TRIES; i++) {
      const edge = Math.floor(Math.random() * graph.edgeCount)
      const along = Math.random() * graph.length[edge]
      const offset = laneOffset(edge, follower.lane)
      const node = graph.from[edge]
      const x = graph.nodeX[node] + graph.dirX[edge] * along - graph.dirZ[edge] * offset
      const z = graph.nodeZ[node] + graph.dirZ[edge] * along + graph.dirX[edge] * offset
      const dx = x - center.x
      const dz = z - center.z
      const distance = Math.hypot(dx, dz)
      if (distance < min || distance > max) continue
      const inView =
        facing !== undefined && dx * Math.sin(facing) - dz * Math.cos(facing) > 0
      if (inView && i < SPAWN_TRIES / 2) continue
      follower.x = x
      follower.z = z
      follower.y = getElevation(x, z)
      follower.edge = edge
      follower.heading = Math.atan2(graph.dirX[edge], -graph.dirZ[edge])
      planTurn(follower)
      return
    }
    // Nothing found. A follower that was never placed still needs a valid street.
    if (follower.edge < 0) {
      follower.edge = Math.floor(Math.random() * graph.edgeCount)
      follower.x = graph.nodeX[graph.from[follower.edge]]
      follower.z = graph.nodeZ[graph.from[follower.edge]]
      follower.y = getElevation(follower.x, follower.z)
      planTurn(follower)
    }
  }
}

function createFollower(id: string, lane: Lane): Follower {
  return {
    id,
    x: 0,
    y: 0,
    z: 0,
    heading: 0,
    speed: 0,
    edge: -1,
    lane,
    nextEdge: 0,
    nextLane: lane,
    turnAt: 0,
    goalSign: 0,
    goal: undefined,
    near: false,
    timer: 0,
    fall: 0,
    weaves: false,
  }
}

function createPerson(id: string, lane: Lane): Person {
  return { ...createFollower(id, lane), immunity: 0, lookTime: 0, lookX: 0, lookZ: 0 }
}

function canRiderCrash(rider: ScooterRider): boolean {
  return rider.near && rider.state === 'RIDING' && rider.immunity === 0
}

function canWalkerFall(walker: Pedestrian): boolean {
  return walker.near && walker.state !== 'KNOCKED_DOWN' && walker.immunity === 0
}

/** Moves straight ahead, or back at a negative speed. */
function advance(follower: Follower, dt: number): void {
  follower.x += Math.sin(follower.heading) * follower.speed * dt
  follower.z -= Math.cos(follower.heading) * follower.speed * dt
}

function face(follower: Follower, x: number, z: number, dt: number): void {
  const heading = Math.atan2(x - follower.x, follower.z - z)
  follower.heading = dampAngle(follower.heading, heading, TURN_RESPONSE, dt)
}

function lookAt(person: Person, x: number, z: number): void {
  if ((person.x - x) ** 2 + (person.z - z) ** 2 > LOOK_DISTANCE ** 2) return
  person.lookTime = LOOK_SECONDS
  person.lookX = x
  person.lookZ = z
}

/** Stands and stares while there is something to see. */
function keepLooking(person: Person, dt: number): boolean {
  if (person.lookTime === 0) return false
  person.lookTime = Math.max(0, person.lookTime - dt)
  person.speed = 0
  face(person, person.lookX, person.lookZ, dt)
  return true
}

interface Pose extends GroundPoint {
  heading: number
}

/** Results of the helpers below, reused so that they do not allocate. */
const local = { along: 0, across: 0 }
const carCircle: GroundPoint = { x: 0, z: 0 }

/** Writes where a point is ahead and to the right of a pose into `local`. */
function toLocal(pose: Pose, point: GroundPoint): void {
  const sin = Math.sin(pose.heading)
  const cos = Math.cos(pose.heading)
  const dx = point.x - pose.x
  const dz = point.z - pose.z
  local.along = dx * sin - dz * cos
  local.across = dx * cos + dz * sin
}

/** Free meters between a Waymo's bumper and something in its way. */
function gapTo(
  waymo: Pose,
  direction: 1 | -1,
  other: GroundPoint,
  halfLength: number,
  halfWidth: number,
): number {
  toLocal(waymo, other)
  const ahead = local.along * direction
  if (ahead <= 0 || Math.abs(local.across) > WAYMO.halfWidth + halfWidth) return Infinity
  return Math.max(0, ahead - WAYMO.halfLength - halfLength)
}

/** Moves a circle out of a box through the nearest side. Returns whether they touched. */
function pushOutOfBox(
  body: GroundPoint,
  radius: number,
  box: Pose,
  halfLength: number,
  halfWidth: number,
): boolean {
  toLocal(box, body)
  const alongDepth = halfLength + radius - Math.abs(local.along)
  const acrossDepth = halfWidth + radius - Math.abs(local.across)
  if (alongDepth <= 0 || acrossDepth <= 0) return false
  const sin = Math.sin(box.heading)
  const cos = Math.cos(box.heading)
  if (acrossDepth < alongDepth) {
    const push = local.across < 0 ? -acrossDepth : acrossDepth
    body.x += cos * push
    body.z += sin * push
  } else {
    const push = local.along < 0 ? -alongDepth : alongDepth
    body.x += sin * push
    body.z -= cos * push
  }
  return true
}

function clamp(value: number, limit: number): number {
  return Math.min(Math.max(value, -limit), limit)
}

function distanceSquared(a: GroundPoint, b: GroundPoint): number {
  return (a.x - b.x) ** 2 + (a.z - b.z) ** 2
}

function distanceBetween(a: GroundPoint, b: GroundPoint): number {
  return Math.sqrt(distanceSquared(a, b))
}

/* ---------------------------------------------------------------------- View */

const LIDAR_HEIGHT = 1.72
/** Radians per second. */
const LIDAR_SPIN = 9
const HAZARD_BLINKS_PER_SECOND = 2.5
const DECK_HEIGHT = 0.17
/** Keeps a fallen body from sinking halfway into the ground. */
const LYING_HEIGHT = 0.2
const TIRED_LEAN = 0.45

interface AmbientView {
  object: THREE.Object3D
  sync(dt: number): void
}

/** Six draw calls, however many agents there are. */
function createAmbientView(
  waymos: readonly Waymo[],
  scooters: readonly ScooterRider[],
  pedestrians: readonly Pedestrian[],
): AmbientView {
  const object = new THREE.Group()
  object.name = 'ambient'
  const painted = new THREE.MeshLambertMaterial({ vertexColors: true })
  const add = (
    geometry: THREE.BufferGeometry,
    material: THREE.Material,
    count: number,
  ): THREE.InstancedMesh => {
    const mesh = new THREE.InstancedMesh(geometry, material, count)
    // The bounds would go stale as the agents move.
    mesh.frustumCulled = false
    object.add(mesh)
    return mesh
  }
  const bodies = add(createWaymoGeometry(), painted, waymos.length)
  const lidars = add(createLidarGeometry(), painted, waymos.length)
  const hazards = add(
    createHazardGeometry(),
    new THREE.MeshBasicMaterial({ vertexColors: true }),
    waymos.length,
  )
  const decks = add(createScooterGeometry(), painted, scooters.length)
  const riders = add(
    createPersonGeometry(
      { torso: 0x14b8a6, sleeves: 0x14b8a6, pants: 0x22252e, hair: 0xf4f4f0 },
      // A helmet needs a visor.
      [block(0x22252e, 0.26, 0.05, 0.12, 0, 1.68, -0.14)],
    ),
    painted,
    scooters.length,
  )
  const walkers = add(
    createPersonGeometry({ torso: 0xffd91a, sleeves: 0xffd91a, pants: 0x7a1f3d, hair: 0x17191d }),
    painted,
    pedestrians.length,
  )

  const up = new THREE.Vector3()
  const forward = new THREE.Vector3()
  const right = new THREE.Vector3()
  const back = new THREE.Vector3()
  const ground = new THREE.Matrix4()
  const part = new THREE.Object3D()
  part.rotation.order = 'YXZ'
  const matrix = new THREE.Matrix4()
  const hidden = new THREE.Matrix4().makeScale(0, 0, 0)
  let time = 0

  return {
    object,
    sync(dt) {
      time += dt
      const blink = (time * HAZARD_BLINKS_PER_SECOND) % 1 < 0.5
      for (let i = 0; i < waymos.length; i++) {
        const waymo = waymos[i]
        standOnSlope(waymo, 1.4, 0.8)
        bodies.setMatrixAt(i, ground)
        hazards.setMatrixAt(i, blink && waymo.fleeTime > 0 ? ground : hidden)
        part.position.set(0, LIDAR_HEIGHT, 0.1)
        part.rotation.set(0, time * LIDAR_SPIN + i, 0)
        place(lidars, i)
      }

      for (let i = 0; i < scooters.length; i++) {
        const rider = scooters[i]
        const { fall } = rider
        standOnSlope(rider, 0.45, 0.2)
        part.position.set(0, fall * 0.12, 0)
        part.rotation.set(0, 0, (fall * Math.PI) / 2)
        place(decks, i)

        // Over the handlebars with a somersault, and then simply back up.
        const crashing = rider.state === 'CRASHED'
        const hop = crashing ? Math.sin(fall * Math.PI) * 0.9 : 0
        const flip = crashing ? Math.PI * 2 : 0
        part.position.set(
          fall * 0.4,
          DECK_HEIGHT * (1 - fall) + fall * LYING_HEIGHT + hop,
          0.05 - fall * 0.7,
        )
        part.rotation.set(-fall * (Math.PI / 2 + flip), 0, 0)
        place(riders, i)
      }

      for (let i = 0; i < pedestrians.length; i++) {
        const walker = pedestrians[i]
        const { fall, state } = walker
        const lean = state === 'TIRED' ? TIRED_LEAN + Math.sin(time * 5 + i) * 0.06 : 0
        const bounce = Math.abs(Math.sin(time * 9 + i)) * Math.min(walker.speed, 5) * 0.025
        part.position.set(walker.x, walker.y + ROAD_Y + fall * LYING_HEIGHT + bounce, walker.z)
        part.rotation.set((fall * Math.PI) / 2 - lean * (1 - fall), -walker.heading, 0)
        part.updateMatrix()
        walkers.setMatrixAt(i, part.matrix)
      }

      bodies.instanceMatrix.needsUpdate = true
      lidars.instanceMatrix.needsUpdate = true
      hazards.instanceMatrix.needsUpdate = true
      decks.instanceMatrix.needsUpdate = true
      riders.instanceMatrix.needsUpdate = true
      walkers.instanceMatrix.needsUpdate = true
    },
  }

  /** Places `part` relative to `ground`. */
  function place(mesh: THREE.InstancedMesh, index: number) {
    part.updateMatrix()
    mesh.setMatrixAt(index, matrix.multiplyMatrices(ground, part.matrix))
  }

  /** Writes a pose tilted along the terrain into `ground`. */
  function standOnSlope({ x, y, z, heading }: Follower, halfLength: number, halfWidth: number) {
    const sin = Math.sin(heading)
    const cos = Math.cos(heading)
    const front = getElevation(x + sin * halfLength, z - cos * halfLength)
    const rear = getElevation(x - sin * halfLength, z + cos * halfLength)
    const rightSide = getElevation(x + cos * halfWidth, z + sin * halfWidth)
    const leftSide = getElevation(x - cos * halfWidth, z - sin * halfWidth)
    forward.set(sin * 2 * halfLength, front - rear, -cos * 2 * halfLength).normalize()
    right.set(cos * 2 * halfWidth, rightSide - leftSide, sin * 2 * halfWidth)
    up.crossVectors(right, forward).normalize()
    right.crossVectors(forward, up)
    ground.makeBasis(right, up, back.copy(forward).negate())
    ground.setPosition(x, Math.max(y, (front + rear) / 2) + ROAD_Y, z)
  }
}

/** A white crossover with a tall cabin. Like everything here, it points along -z. */
function createWaymoGeometry(): THREE.BufferGeometry {
  const white = 0xf4f5f7
  const glass = 0x1f2c38
  const trim = 0x17191d
  const wheel = (x: number, z: number): THREE.BufferGeometry =>
    paint(
      new THREE.CylinderGeometry(0.36, 0.36, 0.26, 14).rotateZ(Math.PI / 2).translate(x, 0.36, z),
      trim,
    )
  return mergeAndDispose([
    loft(white, [
      { z: -2.35, bottom: 0.4, top: 0.75, bottomHalfWidth: 0.8, topHalfWidth: 0.72 },
      { z: -2.05, bottom: 0.3, top: 0.92, bottomHalfWidth: 0.94, topHalfWidth: 0.86 },
      { z: -1.0, bottom: 0.28, top: 1.04, bottomHalfWidth: 0.97, topHalfWidth: 0.9 },
      { z: 2.0, bottom: 0.28, top: 1.08, bottomHalfWidth: 0.97, topHalfWidth: 0.9 },
      { z: 2.33, bottom: 0.4, top: 1.02, bottomHalfWidth: 0.88, topHalfWidth: 0.82 },
    ]),
    loft(glass, [
      { z: -1.15, bottom: 0.98, top: 1.05, bottomHalfWidth: 0.84, topHalfWidth: 0.8 },
      { z: -0.3, bottom: 1.0, top: 1.52, bottomHalfWidth: 0.88, topHalfWidth: 0.68 },
      { z: 1.5, bottom: 1.02, top: 1.54, bottomHalfWidth: 0.88, topHalfWidth: 0.68 },
      { z: 2.2, bottom: 1.02, top: 1.1, bottomHalfWidth: 0.82, topHalfWidth: 0.76 },
    ]),
    loft(white, [
      { z: -0.35, bottom: 1.5, top: 1.55, bottomHalfWidth: 0.72, topHalfWidth: 0.66 },
      { z: 0.4, bottom: 1.5, top: 1.62, bottomHalfWidth: 0.72, topHalfWidth: 0.64 },
      { z: 1.75, bottom: 1.48, top: 1.55, bottomHalfWidth: 0.72, topHalfWidth: 0.66 },
    ]),
    block(trim, 0.5, 0.12, 0.5, 0, 1.66, 0.1),
    // Sensors on the front fenders.
    block(trim, 0.14, 0.2, 0.2, -0.92, 0.95, -1.6),
    block(trim, 0.14, 0.2, 0.2, 0.92, 0.95, -1.6),
    block(0xfff6d8, 0.36, 0.09, 0.1, -0.52, 0.66, -2.32),
    block(0xfff6d8, 0.36, 0.09, 0.1, 0.52, 0.66, -2.32),
    block(0xff2a1a, 1.4, 0.08, 0.06, 0, 0.88, 2.32),
    wheel(-0.86, -1.42),
    wheel(0.86, -1.42),
    wheel(-0.86, 1.42),
    wheel(0.86, 1.42),
  ])
}

/** Stands on y = 0. The window on one side makes the spin visible. */
function createLidarGeometry(): THREE.BufferGeometry {
  return mergeAndDispose([
    paint(new THREE.CylinderGeometry(0.2, 0.22, 0.34, 14).translate(0, 0.17, 0), 0x2b2f36),
    paint(new THREE.CylinderGeometry(0.21, 0.21, 0.05, 14).translate(0, 0.36, 0), 0xf4f5f7),
    block(0x35c8ff, 0.2, 0.2, 0.08, 0, 0.18, -0.19),
  ])
}

function createHazardGeometry(): THREE.BufferGeometry {
  const amber = 0xffa000
  return mergeAndDispose([
    block(amber, 0.22, 0.16, 0.16, -0.82, 0.76, -2.2),
    block(amber, 0.22, 0.16, 0.16, 0.82, 0.76, -2.2),
    block(amber, 0.22, 0.16, 0.16, -0.82, 0.76, 2.3),
    block(amber, 0.22, 0.16, 0.16, 0.82, 0.76, 2.3),
  ])
}

function createScooterGeometry(): THREE.BufferGeometry {
  const metal = 0x2a2d33
  const wheel = (z: number): THREE.BufferGeometry =>
    paint(
      new THREE.CylinderGeometry(0.11, 0.11, 0.06, 10).rotateZ(Math.PI / 2).translate(0, 0.11, z),
      0x15161a,
    )
  return mergeAndDispose([
    block(0x7be042, 0.18, 0.06, 0.8, 0, 0.14, 0),
    block(metal, 0.06, 1.02, 0.06, 0, 0.62, -0.44),
    block(metal, 0.52, 0.05, 0.05, 0, 1.12, -0.42),
    wheel(-0.48),
    wheel(0.46),
  ])
}
