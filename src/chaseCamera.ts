import type * as THREE from 'three'
import { getElevation } from './elevation.ts'
import type { Mode } from './session.ts'
import { damp, dampAngle } from './vehicle.ts'

interface Framing {
  distance: number
  height: number
  lookAtHeight: number
}

const WALKING: Framing = { distance: 4, height: 2.1, lookAtHeight: 1.35 }
const DRIVING: Framing = { distance: 6.5, height: 2.4, lookAtHeight: 1.1 }

/** Extra meters of distance per m/s in the car, so speed is easier to feel. */
const SPEED_PULLBACK = 0.06
const MIN_GROUND_CLEARANCE = 1.2
const MAX_LOOK_ANGLE = Math.PI / 3
/** How fast the stick turns the camera on foot, in radians per second. */
const ORBIT_SPEED = 2.8

const TURN_RESPONSE = 4.5
const HEIGHT_RESPONSE = 8
const PULLBACK_RESPONSE = 2.5
const LOOK_RESPONSE = 6
/** Pace of the move between the walking and driving views. */
const TRANSITION_RESPONSE = 4

/** Whatever the camera follows: the car or the player. */
export interface CameraTarget {
  x: number
  y: number
  z: number
  heading: number
  velocityX: number
  velocityZ: number
}

export interface CameraInput {
  /** Right stick: -1 (left) to 1 (right). */
  look: number
  /** Mouse drag since the last frame, in radians. */
  drag: number
}

export interface ChaseCamera {
  /** Where the camera looks. Heading works like the car's. */
  readonly heading: number
  update(target: CameraTarget, mode: Mode, input: CameraInput, dt: number): void
  /** Jumps straight behind the target, for spawns and resets. */
  snap(target: CameraTarget, mode: Mode): void
}

/**
 * Follows the car's heading while driving, and is turned by the user on foot.
 * The angle, height and distance are damped rather than the position itself. A damped position
 * would trail further behind the faster the car goes.
 */
export function createChaseCamera(camera: THREE.PerspectiveCamera): ChaseCamera {
  let currentMode: Mode | undefined
  let heading = 0
  let groundHeight = 0
  let pullback = 0
  let lookAngle = 0
  /** 0 is the walking view, 1 the driving view. */
  let blend = 0
  /** What is left of the jump from the previous target, which fades out after a mode change. */
  let shiftX = 0
  let shiftZ = 0
  let focusX = 0
  let focusZ = 0

  return {
    get heading() {
      return heading + lookAngle
    },
    update(target, mode, { look, drag }, dt) {
      if (mode !== currentMode) {
        currentMode = mode
        shiftX = focusX - target.x
        shiftZ = focusZ - target.z
        heading += lookAngle
        lookAngle = 0
      }

      const driving = mode === 'driving'
      if (driving) {
        heading = dampAngle(heading, target.heading, TURN_RESPONSE, dt)
        lookAngle = damp(lookAngle, look * MAX_LOOK_ANGLE, LOOK_RESPONSE, dt)
      } else {
        heading += look * ORBIT_SPEED * dt + drag
      }
      const speed = driving ? Math.hypot(target.velocityX, target.velocityZ) : 0
      pullback = damp(pullback, speed * SPEED_PULLBACK, PULLBACK_RESPONSE, dt)
      groundHeight = damp(groundHeight, target.y, HEIGHT_RESPONSE, dt)
      blend = damp(blend, driving ? 1 : 0, TRANSITION_RESPONSE, dt)
      shiftX = damp(shiftX, 0, TRANSITION_RESPONSE, dt)
      shiftZ = damp(shiftZ, 0, TRANSITION_RESPONSE, dt)
      place(target)
    },
    snap(target, mode) {
      currentMode = mode
      heading = target.heading
      groundHeight = target.y
      pullback = 0
      lookAngle = 0
      blend = mode === 'driving' ? 1 : 0
      shiftX = 0
      shiftZ = 0
      place(target)
    },
  }

  function place(target: CameraTarget) {
    focusX = target.x + shiftX
    focusZ = target.z + shiftZ
    const angle = heading + lookAngle
    const distance = mix('distance') + pullback
    const cameraX = focusX - Math.sin(angle) * distance
    const cameraZ = focusZ + Math.cos(angle) * distance
    const lowest = getElevation(cameraX, cameraZ) + MIN_GROUND_CLEARANCE
    camera.position.set(cameraX, Math.max(groundHeight + mix('height'), lowest), cameraZ)
    camera.lookAt(focusX, groundHeight + mix('lookAtHeight'), focusZ)
  }

  function mix(key: keyof Framing): number {
    return WALKING[key] + (DRIVING[key] - WALKING[key]) * blend
  }
}
