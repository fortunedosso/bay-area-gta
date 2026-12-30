import * as THREE from 'three'
import { getElevation } from './elevation.ts'
import type { GroundPoint } from './geo.ts'
import type { VehicleState } from './vehicle.ts'

export const RACE_SECONDS = 60
/** How close the car has to get to a checkpoint, in meters. Covers both sides of Columbus Avenue. */
const CHECKPOINT_RADIUS = 14
/** The clock starts once the car moves this fast, in m/s. */
const START_SPEED = 0.5

const BEACON_HEIGHT = 30
/** Sinks the beacon so its foot stays underground on steep streets. */
const BEACON_SINK = 6
const BEACON_COLOR = 0x35e0ff
const FINISH_COLOR = 0x6dff6a

export interface Checkpoint extends GroundPoint {
  name: string
}

/** Up Columbus Avenue, right on Lombard, right on Powell, and back down to Columbus. */
export const CHECKPOINTS: readonly Checkpoint[] = [
  { name: 'Columbus & Filbert', x: -84, z: -76 },
  { name: 'Columbus & Greenwich', x: -178, z: -160 },
  { name: 'Columbus & Lombard', x: -283.6, z: -249.9 },
  { name: 'Lombard & Mason', x: -223.5, z: -260 },
  { name: 'Lombard & Powell', x: -80.1, z: -282.6 },
  { name: 'Powell & Greenwich', x: -63.6, z: -178.7 },
  { name: 'Finish: Powell & Columbus', x: -43, z: -48 },
]

export type RacePhase = 'ready' | 'running' | 'finished' | 'timeUp'

/** Plain race progress with no rendering objects. */
export interface RaceState {
  phase: RacePhase
  /** Index of the next checkpoint. Equals the checkpoint count once finished. */
  next: number
  timeLeft: number
  /** Fastest finish since the page loaded, in seconds. */
  bestTime: number | undefined
}

export function createRace(): RaceState {
  return { phase: 'ready', next: 0, timeLeft: RACE_SECONDS, bestTime: undefined }
}

/** Back to the start line. The best time is kept. */
export function resetRace(race: RaceState): void {
  race.phase = 'ready'
  race.next = 0
  race.timeLeft = RACE_SECONDS
}

export function stepRace(race: RaceState, vehicle: VehicleState, dt: number): void {
  if (race.phase === 'ready' && Math.hypot(vehicle.velocityX, vehicle.velocityZ) > START_SPEED) {
    race.phase = 'running'
  }
  if (race.phase !== 'running') return

  race.timeLeft = Math.max(0, race.timeLeft - dt)
  if (race.timeLeft === 0) {
    race.phase = 'timeUp'
    return
  }

  const { x, z } = CHECKPOINTS[race.next]
  if (Math.hypot(vehicle.x - x, vehicle.z - z) > CHECKPOINT_RADIUS) return
  race.next++
  if (race.next === CHECKPOINTS.length) {
    race.phase = 'finished'
    race.bestTime = Math.min(race.bestTime ?? Infinity, RACE_SECONDS - race.timeLeft)
  }
}

/** The checkpoint to drive to now, or undefined when the race is over. */
export function nextCheckpoint(race: RaceState): Checkpoint | undefined {
  return race.phase === 'timeUp' ? undefined : CHECKPOINTS[race.next]
}

/** The race as an optional activity. Nothing runs or shows until start() is called. */
export interface RaceMode {
  /** Undefined while no race is on. */
  readonly state: RaceState | undefined
  /** Call this from a street trigger. The clock starts once the car moves. */
  start(): void
  /** Goes back to free roam and removes the checkpoint from the scene. */
  stop(): void
  /** Starts the current race over. Does nothing while no race is on. */
  restart(): void
  update(vehicle: VehicleState, dt: number): void
}

export function createRaceMode(scene: THREE.Scene): RaceMode {
  let state: RaceState | undefined
  let beacon: CheckpointBeacon | undefined
  let bestTime: number | undefined

  const stop = () => {
    bestTime = state?.bestTime ?? bestTime
    state = undefined
    if (beacon) scene.remove(beacon.object)
    beacon?.dispose()
    beacon = undefined
  }

  return {
    get state() {
      return state
    },
    start() {
      stop()
      state = { ...createRace(), bestTime }
      beacon = createCheckpointBeacon()
      beacon.sync(state)
      scene.add(beacon.object)
    },
    stop,
    restart() {
      if (state) resetRace(state)
    },
    update(vehicle, dt) {
      if (!state) return
      stepRace(state, vehicle, dt)
      beacon?.sync(state)
    },
  }
}

interface CheckpointBeacon {
  object: THREE.Object3D
  sync(race: RaceState): void
  dispose(): void
}

/** One glowing column that moves from checkpoint to checkpoint. */
function createCheckpointBeacon(): CheckpointBeacon {
  const geometry = new THREE.CylinderGeometry(8, 8, BEACON_HEIGHT, 32, 1, true)
  geometry.translate(0, BEACON_HEIGHT / 2 - BEACON_SINK, 0)
  const material = new THREE.MeshBasicMaterial({
    transparent: true,
    opacity: 0.35,
    side: THREE.DoubleSide,
    depthWrite: false,
    fog: false,
  })
  const object = new THREE.Mesh(geometry, material)
  object.name = 'checkpoint'

  return {
    object,
    sync(race) {
      const checkpoint = nextCheckpoint(race)
      object.visible = checkpoint !== undefined
      if (!checkpoint) return
      const { x, z } = checkpoint
      object.position.set(x, getElevation(x, z), z)
      material.color.set(race.next === CHECKPOINTS.length - 1 ? FINISH_COLOR : BEACON_COLOR)
    },
    dispose() {
      geometry.dispose()
      material.dispose()
    },
  }
}
