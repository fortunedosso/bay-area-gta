import type { BuildingCollider } from './collision.ts'
import type { GameInput } from './input.ts'
import type { GroundPoint } from './geo.ts'
import { createPlayer, placePlayer, PLAYER_RADIUS, stepPlayer, type PlayerState } from './player.ts'
import {
  createVehicle,
  MPH_PER_METER_PER_SECOND,
  resetVehicle,
  stepVehicle,
  vehicleForward,
  type VehicleControls,
  type VehicleState,
} from './vehicle.ts'

export type Mode = 'onFoot' | 'driving'

/** Who the user controls right now. Plain state with no rendering objects. */
export interface Session {
  readonly mode: Mode
  readonly vehicle: VehicleState
  readonly player: PlayerState
  /** Short hint for the corner of the screen, or an empty string. */
  readonly prompt: string
  step(input: GameInput, cameraHeading: number, dt: number): void
  /** Puts the car back at its spawn. A player on foot goes back next to it. */
  reset(): void
}

/** How close to the car's center the player has to be to get in, in meters. */
const ENTER_DISTANCE = 4
const MAX_EXIT_SPEED = 15 / MPH_PER_METER_PER_SECOND
/** After pressing exit, the car rolls out to this speed (m/s) before the door opens. */
const STOPPED_SPEED = 0.3
const EXIT_SIDE_DISTANCE = 2
/** Clears the back bumper. */
const EXIT_REAR_DISTANCE = 3
const NOTICE_SECONDS = 2

/** Nobody at the wheel: no pedals, and the handbrake brings the car gently to rest. */
const PARKED: VehicleControls = { throttle: 0, brake: 0, steer: 0, handbrake: true }

/** Starts on foot, next to the parked car. */
export function createSession(collider: BuildingCollider): Session {
  const vehicle = createVehicle()
  const player = createPlayer()
  let mode: Mode = 'onFoot'
  /** The user asked to get out and the car is still slowing down. */
  let exiting = false
  let notice = ''
  let noticeTime = 0
  standNextToCar()

  return {
    get mode() {
      return mode
    },
    get prompt() {
      if (noticeTime > 0) return notice
      return mode === 'onFoot' && canEnter() ? 'Press F / Y to enter' : ''
    },
    vehicle,
    player,

    step(input, cameraHeading, dt) {
      noticeTime = Math.max(0, noticeTime - dt)
      if (input.interact) interact()

      const driven = mode === 'driving' && !exiting
      stepVehicle(vehicle, driven ? input.drive : PARKED, dt, collider)
      if (mode === 'onFoot') {
        stepPlayer(player, input.walk, cameraHeading, dt, collider, vehicle)
      } else if (exiting && carSpeed() < STOPPED_SPEED) {
        exiting = false
        if (standNextToCar()) mode = 'onFoot'
        else notify('No room to get out here')
      }
    },

    reset() {
      resetVehicle(vehicle)
      exiting = false
      noticeTime = 0
      if (mode === 'onFoot') standNextToCar()
    },
  }

  function interact() {
    if (mode === 'onFoot') {
      if (!canEnter()) return
      mode = 'driving'
      noticeTime = 0
    } else if (carSpeed() < MAX_EXIT_SPEED) {
      exiting = true
    } else {
      notify('Slow down to get out')
    }
  }

  function canEnter(): boolean {
    return Math.hypot(player.x - vehicle.x, player.z - vehicle.z) <= ENTER_DISTANCE
  }

  function carSpeed(): number {
    return Math.hypot(vehicle.velocityX, vehicle.velocityZ)
  }

  function notify(text: string) {
    notice = text
    noticeTime = NOTICE_SECONDS
  }

  function standNextToCar(): boolean {
    const spot = findExitSpot(vehicle, collider)
    if (spot) placePlayer(player, spot, vehicle.heading)
    return spot !== undefined
  }
}

/** The driver's side if it is free, then the passenger side, then behind the car. */
export function findExitSpot(
  vehicle: VehicleState,
  collider: BuildingCollider,
): GroundPoint | undefined {
  const forward = vehicleForward(vehicle)
  const spotAt = (along: number, right: number): GroundPoint => ({
    x: vehicle.x + forward.x * along - forward.z * right,
    z: vehicle.z + forward.z * along + forward.x * right,
  })
  const spots = [
    spotAt(0, -EXIT_SIDE_DISTANCE),
    spotAt(0, EXIT_SIDE_DISTANCE),
    spotAt(-EXIT_REAR_DISTANCE, 0),
  ]
  return spots.find((spot) => collider.isPathFree(vehicle, spot, PLAYER_RADIUS))
}
