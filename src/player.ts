import * as THREE from 'three'
import { mergeAndDispose, paint } from './carMesh.ts'
import { ROAD_Y } from './cityBuilder.ts'
import type { BuildingCollider } from './collision.ts'
import { getElevation } from './elevation.ts'
import type { GroundPoint } from './geo.ts'
import { CAR, damp, dampAngle, vehicleForward, type VehiclePose } from './vehicle.ts'

/** What the walker is asking for, whatever device it came from. */
export interface WalkControls {
  /** -1 (left) to 1 (right), as seen from the camera. */
  moveRight: number
  /** -1 (toward the camera) to 1 (away from it). */
  moveForward: number
  sprint: boolean
}

/** Plain simulation state with no rendering objects. Heading works like the car's. */
export interface PlayerState {
  x: number
  /** Ground height under the feet. */
  y: number
  z: number
  velocityX: number
  velocityZ: number
  heading: number
  /** Phase of the walk cycle, in radians. */
  stride: number
}

export const PLAYER_RADIUS = 0.35

/** Short enough that a sprinting player never moves further than their own radius. */
const MAX_SUBSTEP = 1 / 60

// Speeds in m/s.
const WALK_SPEED = 2.8
const SPRINT_SPEED = 7
const MOVE_RESPONSE = 10
const TURN_RESPONSE = 12
/** Radians of walk cycle per meter. */
const STRIDE_PER_METER = 2.6

export function createPlayer(): PlayerState {
  return { x: 0, y: 0, z: 0, velocityX: 0, velocityZ: 0, heading: 0, stride: 0 }
}

/** Stands the player still at a new spot. */
export function placePlayer(player: PlayerState, { x, z }: GroundPoint, heading: number): void {
  player.x = x
  player.y = getElevation(x, z)
  player.z = z
  player.velocityX = 0
  player.velocityZ = 0
  player.heading = heading
  player.stride = 0
}

/** Moves the player relative to where the camera looks, around buildings and the parked car. */
export function stepPlayer(
  player: PlayerState,
  controls: WalkControls,
  cameraHeading: number,
  dt: number,
  collider: BuildingCollider,
  car: VehiclePose,
): void {
  const steps = Math.ceil(dt / MAX_SUBSTEP)
  for (let i = 0; i < steps; i++) substep(player, controls, cameraHeading, dt / steps, collider, car)
}

function substep(
  player: PlayerState,
  { moveRight, moveForward, sprint }: WalkControls,
  cameraHeading: number,
  dt: number,
  collider: BuildingCollider,
  car: VehiclePose,
): void {
  const sin = Math.sin(cameraHeading)
  const cos = Math.cos(cameraHeading)
  // Two keys at once must not be faster than one.
  const speed = (sprint ? SPRINT_SPEED : WALK_SPEED) / Math.max(1, Math.hypot(moveRight, moveForward))
  const targetX = (sin * moveForward + cos * moveRight) * speed
  const targetZ = (-cos * moveForward + sin * moveRight) * speed
  player.velocityX = damp(player.velocityX, targetX, MOVE_RESPONSE, dt)
  player.velocityZ = damp(player.velocityZ, targetZ, MOVE_RESPONSE, dt)
  if (moveRight !== 0 || moveForward !== 0) {
    player.heading = dampAngle(player.heading, Math.atan2(targetX, -targetZ), TURN_RESPONSE, dt)
  }

  const previous = { x: player.x, z: player.z }
  player.x += player.velocityX * dt
  player.z += player.velocityZ * dt
  pushOutOfCar(player, car)
  // Walls come last, so the car can never squeeze the player into a building.
  collider.slide(player, PLAYER_RADIUS, previous)

  player.stride += Math.hypot(player.x - previous.x, player.z - previous.z) * STRIDE_PER_METER
  player.y = getElevation(player.x, player.z)
}

/** Treats the car as a box and moves the person out through its nearest side. */
export function pushOutOfCar(player: GroundPoint, car: VehiclePose): void {
  const forward = vehicleForward(car)
  const right = { x: -forward.z, z: forward.x }
  const dx = player.x - car.x
  const dz = player.z - car.z
  const along = dx * forward.x + dz * forward.z
  const across = dx * right.x + dz * right.z
  const alongDepth = CAR.halfLength + PLAYER_RADIUS - Math.abs(along)
  const acrossDepth = CAR.halfWidth + PLAYER_RADIUS - Math.abs(across)
  if (alongDepth <= 0 || acrossDepth <= 0) return

  const [axis, push] =
    acrossDepth < alongDepth
      ? [right, across < 0 ? -acrossDepth : acrossDepth]
      : [forward, along < 0 ? -alongDepth : alongDepth]
  player.x += axis.x * push
  player.z += axis.z * push
}

const SKIN = 0xd9a07a
const HAIR = 0x2b211c
const JACKET = 0x2f6f8f
const PANTS = 0x2c2f3a

const HIP_HEIGHT = 0.84
const SHOULDER_HEIGHT = 1.38
const RIGHT_ARM = 3

interface Limb {
  x: number
  y: number
  length: number
  thickness: number
  color: number
  /** Direction and size of the swing. Opposite arm and leg move together. */
  swing: number
}

const LIMBS: readonly Limb[] = [
  { x: -0.11, y: HIP_HEIGHT, length: HIP_HEIGHT, thickness: 0.17, color: PANTS, swing: 1 },
  { x: 0.11, y: HIP_HEIGHT, length: HIP_HEIGHT, thickness: 0.17, color: PANTS, swing: -1 },
  { x: -0.25, y: SHOULDER_HEIGHT, length: 0.6, thickness: 0.12, color: JACKET, swing: -0.8 },
  { x: 0.25, y: SHOULDER_HEIGHT, length: 0.6, thickness: 0.12, color: JACKET, swing: 0.8 },
]
/** Leg swing in radians per m/s, and its limit. */
const SWING_PER_SPEED = 0.17
const MAX_SWING = 0.85

export interface PlayerMesh {
  object: THREE.Object3D
  /** Follows the right hand. Whatever is added here is held by the player. */
  rightHand: THREE.Object3D
  /** Recolors the torso but not the sleeves. Without a color, it gets its own jacket back. */
  setTorsoColor(color?: number): void
  /** Copies the simulation state onto the meshes. An arm angle replaces the right arm's swing. */
  sync(player: PlayerState, rightArmAngle?: number): void
}

/** A low-poly person in two draw calls: the body, and four instanced limbs. */
export function createPlayerMesh(): PlayerMesh {
  const object = new THREE.Group()
  object.name = 'player'
  // Every limb hangs from a pivot at its top.
  const limbGeometry = new THREE.BoxGeometry(1, 1, 1).translate(0, -0.5, 0)
  const limbs = new THREE.InstancedMesh(limbGeometry, new THREE.MeshLambertMaterial(), LIMBS.length)
  limbs.frustumCulled = false
  LIMBS.forEach(({ color }, i) => limbs.setColorAt(i, new THREE.Color(color)))
  const { geometry: bodyGeometry, torsoVertices } = createBodyGeometry()
  const rightHand = new THREE.Group()
  object.add(
    new THREE.Mesh(bodyGeometry, new THREE.MeshLambertMaterial({ vertexColors: true })),
    limbs,
    rightHand,
  )
  const pivot = new THREE.Object3D()

  return {
    object,
    rightHand,
    setTorsoColor(color = JACKET) {
      const { r, g, b } = new THREE.Color(color)
      const colors = bodyGeometry.getAttribute('color')
      for (let i = 0; i < torsoVertices; i++) colors.setXYZ(i, r, g, b)
      colors.needsUpdate = true
    },
    sync(player, rightArmAngle) {
      object.position.set(player.x, player.y + ROAD_Y, player.z)
      object.rotation.y = -player.heading

      const speed = Math.hypot(player.velocityX, player.velocityZ)
      const reach = Math.sin(player.stride) * Math.min(speed * SWING_PER_SPEED, MAX_SWING)
      LIMBS.forEach(({ x, y, length, thickness, swing }, i) => {
        pivot.position.set(x, y, 0)
        const angle = i === RIGHT_ARM ? (rightArmAngle ?? reach * swing) : reach * swing
        pivot.rotation.x = angle
        pivot.scale.set(thickness, length, thickness)
        pivot.updateMatrix()
        limbs.setMatrixAt(i, pivot.matrix)
        if (i === RIGHT_ARM) {
          rightHand.position.set(x, y - Math.cos(angle) * length, -Math.sin(angle) * length)
          rightHand.rotation.x = angle
        }
      })
      limbs.instanceMatrix.needsUpdate = true
    },
  }
}

/** The player faces -z and stands on y = 0. The torso's vertices come first. */
function createBodyGeometry(): { geometry: THREE.BufferGeometry; torsoVertices: number } {
  const torso = paint(
    new THREE.CapsuleGeometry(0.21, 0.34, 3, 8).scale(1, 1, 0.75).translate(0, 1.13, 0),
    JACKET,
  )
  const torsoVertices = torso.getAttribute('position').count
  const geometry = mergeAndDispose([
    torso,
    paint(new THREE.IcosahedronGeometry(0.15, 1).translate(0, 1.62, 0), SKIN),
    paint(new THREE.IcosahedronGeometry(0.16, 1).scale(1, 0.8, 1).translate(0, 1.68, 0.035), HAIR),
  ])
  return { geometry, torsoVertices }
}
