import { getElevation } from './elevation.ts'
import type { GroundPoint } from './geo.ts'

/** What the driver is asking for, whatever device it came from. */
export interface VehicleControls {
  /** 0 to 1. */
  throttle: number
  /** 0 to 1. Brakes while rolling forward, then reverses. */
  brake: number
  /** -1 (full left) to 1 (full right). */
  steer: number
  handbrake: boolean
}

/** Plain simulation state with no rendering objects. Distances in meters, angles in radians. */
export interface VehicleState {
  x: number
  /** Ground height under the car. */
  y: number
  z: number
  velocityX: number
  velocityZ: number
  /** Compass heading: 0 is north (-z), and it grows clockwise, so a quarter turn is east (+x). */
  heading: number
  yawRate: number
  /** Smoothed terrain normal, which gives the car its pitch and roll. */
  up: { x: number; y: number; z: number }
  /** Front wheel angle, positive to the right. */
  steerAngle: number
  /** How far the wheels have rolled, in radians. */
  wheelSpin: number
  /** How fast sideways sliding dies out, per second. Drops during a drift. */
  grip: number
}

/** Solid things in the world. Kept abstract so the car model does not depend on the city. */
export interface VehicleCollider {
  /** Moves the car out of anything it has hit. `previous` is a pose known to be free. */
  resolve(state: VehicleState, previous: Readonly<VehiclePose>): void
}

export type VehiclePose = Pick<VehicleState, 'x' | 'z' | 'heading'>

export const CAR = {
  wheelBase: 2.7,
  trackWidth: 1.64,
  wheelRadius: 0.34,
  halfLength: 2.2,
  halfWidth: 0.91,
}

export const MPH_PER_METER_PER_SECOND = 2.23694

/** Northwest-bound lanes of Columbus Avenue, facing Lombard Street. */
const SPAWN = { x: 14, z: 4.8, heading: Math.atan2(-29, 25) }

const MAX_SUBSTEP = 1 / 120

// Speeds in m/s, accelerations in m/s².
const MAX_SPEED = 45
const MAX_REVERSE_SPEED = 12
const ENGINE_ACCELERATION = 11
const REVERSE_ACCELERATION = 7
const BRAKE_DECELERATION = 22
const HANDBRAKE_DECELERATION = 5
const COAST_DECELERATION = 1.5
/** Holds the car still on hills when it is nearly stopped and no pedal is pressed. */
const HOLD_DECELERATION = 8
const HOLD_SPEED = 0.6
/** Below this speed the brake pedal means reverse. */
const DIRECTION_CHANGE_SPEED = 0.5
/** Weaker than real gravity, so steep hills are felt but never stop the car. */
const SLOPE_GRAVITY = 6

const MAX_STEER_ANGLE = 0.6
/** Speed at which the available steering angle has halved. */
const STEER_FADE_SPEED = 12
const STEER_RESPONSE = 9
const YAW_RESPONSE = 10
const DRIFT_YAW_RESPONSE = 5
const DRIFT_YAW_BOOST = 1.5

const GRIP = 9
const DRIFT_GRIP = 1.4
const GRIP_LOSS_RESPONSE = 14
/** Slow enough that the car slides on for a moment after the handbrake is released. */
const GRIP_RECOVERY_RESPONSE = 2.5
const TILT_RESPONSE = 10

/** Needs the elevation grid to be loaded first. */
export function createVehicle(): VehicleState {
  const state: VehicleState = {
    x: 0,
    y: 0,
    z: 0,
    velocityX: 0,
    velocityZ: 0,
    heading: 0,
    yawRate: 0,
    up: { x: 0, y: 1, z: 0 },
    steerAngle: 0,
    wheelSpin: 0,
    grip: GRIP,
  }
  resetVehicle(state)
  return state
}

/** Puts the car back on Columbus Avenue, upright and at rest. */
export function resetVehicle(state: VehicleState): void {
  state.x = SPAWN.x
  state.z = SPAWN.z
  state.heading = SPAWN.heading
  state.velocityX = 0
  state.velocityZ = 0
  state.yawRate = 0
  state.steerAngle = 0
  state.wheelSpin = 0
  state.grip = GRIP
  const ground = sampleGround(state)
  state.y = ground.height
  state.up = ground.normal
}

/** Advances the car. Long frames are split up so handling does not depend on the frame rate. */
export function stepVehicle(
  state: VehicleState,
  controls: VehicleControls,
  dt: number,
  collider?: VehicleCollider,
): void {
  const steps = Math.ceil(dt / MAX_SUBSTEP)
  for (let i = 0; i < steps; i++) substep(state, controls, dt / steps, collider)
}

/** Unit vector the car points along, ignoring the slope. */
export function vehicleForward({ heading }: Pick<VehicleState, 'heading'>): GroundPoint {
  return { x: Math.sin(heading), z: -Math.cos(heading) }
}

/** Speed along the car's nose in m/s, negative in reverse. */
export function forwardSpeed(state: VehicleState): number {
  const forward = vehicleForward(state)
  return state.velocityX * forward.x + state.velocityZ * forward.z
}

/** Exponential smoothing that behaves the same at any frame rate. */
export function damp(from: number, to: number, response: number, dt: number): number {
  return to + (from - to) * Math.exp(-response * dt)
}

/** Like damp, but for angles: always turns the short way around. */
export function dampAngle(from: number, to: number, response: number, dt: number): number {
  const turn = Math.atan2(Math.sin(to - from), Math.cos(to - from))
  return from + turn * (1 - Math.exp(-response * dt))
}

function substep(
  state: VehicleState,
  controls: VehicleControls,
  dt: number,
  collider?: VehicleCollider,
): void {
  const previous: VehiclePose = { x: state.x, z: state.z, heading: state.heading }
  const { throttle, brake, steer, handbrake } = controls

  // Split the velocity into rolling and sliding parts.
  const forward = vehicleForward(state)
  const right = { x: -forward.z, z: forward.x }
  let rolling = state.velocityX * forward.x + state.velocityZ * forward.z
  let sliding = state.velocityX * right.x + state.velocityZ * right.z

  const climb = -(state.up.x * forward.x + state.up.z * forward.z) / state.up.y
  rolling += (pedalAcceleration(rolling, throttle, brake) - climb * SLOPE_GRAVITY) * dt
  rolling = moveTowardZero(rolling, COAST_DECELERATION * dt)
  if (handbrake) rolling = moveTowardZero(rolling, HANDBRAKE_DECELERATION * dt)
  const pedalsReleased = throttle === 0 && brake === 0
  if (pedalsReleased && Math.abs(rolling) < HOLD_SPEED) {
    rolling = moveTowardZero(rolling, HOLD_DECELERATION * dt)
  }

  const gripResponse = handbrake ? GRIP_LOSS_RESPONSE : GRIP_RECOVERY_RESPONSE
  state.grip = damp(state.grip, handbrake ? DRIFT_GRIP : GRIP, gripResponse, dt)
  sliding = damp(sliding, 0, state.grip, dt)

  state.velocityX = forward.x * rolling + right.x * sliding
  state.velocityZ = forward.z * rolling + right.z * sliding

  // Turning only rotates the car. The grip above then pulls the velocity around to follow it.
  const steerLimit = MAX_STEER_ANGLE / (1 + (rolling / STEER_FADE_SPEED) ** 2)
  state.steerAngle = damp(state.steerAngle, steer * steerLimit, STEER_RESPONSE, dt)
  const boost = handbrake ? DRIFT_YAW_BOOST : 1
  const targetYawRate = ((rolling * Math.tan(state.steerAngle)) / CAR.wheelBase) * boost
  const yawResponse = handbrake ? DRIFT_YAW_RESPONSE : YAW_RESPONSE
  state.yawRate = damp(state.yawRate, targetYawRate, yawResponse, dt)
  state.heading += state.yawRate * dt

  state.x += state.velocityX * dt
  state.z += state.velocityZ * dt
  state.wheelSpin += (rolling / CAR.wheelRadius) * dt
  collider?.resolve(state, previous)

  const ground = sampleGround(state)
  state.y = ground.height
  state.up = normalize(
    damp(state.up.x, ground.normal.x, TILT_RESPONSE, dt),
    damp(state.up.y, ground.normal.y, TILT_RESPONSE, dt),
    damp(state.up.z, ground.normal.z, TILT_RESPONSE, dt),
  )
}

function pedalAcceleration(speed: number, throttle: number, brake: number): number {
  const engine = ENGINE_ACCELERATION * Math.max(0, 1 - (speed / MAX_SPEED) ** 2)
  const reverse = REVERSE_ACCELERATION * Math.max(0, 1 - (speed / MAX_REVERSE_SPEED) ** 2)
  if (speed > DIRECTION_CHANGE_SPEED) return throttle * engine - brake * BRAKE_DECELERATION
  if (speed < -DIRECTION_CHANGE_SPEED) return throttle * BRAKE_DECELERATION - brake * reverse
  const pedals = throttle - brake
  return pedals * (pedals > 0 ? engine : reverse)
}

/** Ground height and normal from the four wheel positions, so the car spans small bumps. */
function sampleGround(state: VehicleState) {
  const forward = vehicleForward(state)
  const right = { x: -forward.z, z: forward.x }
  const heightAt = (along: number, across: number) =>
    getElevation(
      state.x + forward.x * along + right.x * across,
      state.z + forward.z * along + right.z * across,
    )

  const halfBase = CAR.wheelBase / 2
  const halfTrack = CAR.trackWidth / 2
  const frontLeft = heightAt(halfBase, -halfTrack)
  const frontRight = heightAt(halfBase, halfTrack)
  const rearLeft = heightAt(-halfBase, -halfTrack)
  const rearRight = heightAt(-halfBase, halfTrack)

  const climb = (frontLeft + frontRight - rearLeft - rearRight) / (2 * CAR.wheelBase)
  const bank = (frontRight + rearRight - frontLeft - rearLeft) / (2 * CAR.trackWidth)
  return {
    height: (frontLeft + frontRight + rearLeft + rearRight) / 4,
    normal: normalize(
      -climb * forward.x - bank * right.x,
      1,
      -climb * forward.z - bank * right.z,
    ),
  }
}

function normalize(x: number, y: number, z: number) {
  const length = Math.hypot(x, y, z)
  return { x: x / length, y: y / length, z: z / length }
}

function moveTowardZero(value: number, amount: number): number {
  return Math.sign(value) * Math.max(0, Math.abs(value) - amount)
}
