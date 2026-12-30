import type { CameraInput } from './chaseCamera.ts'
import type { WalkControls } from './player.ts'
import type { VehicleControls } from './vehicle.ts'

/** Everything the user is asking for. The same keys and sticks drive the car and the player. */
export interface GameInput {
  drive: VehicleControls
  walk: WalkControls
  camera: CameraInput
  /** Enter or leave the car. True only on the frame the button goes down. */
  interact: boolean
  /** True only on the frame the reset button goes down. */
  reset: boolean
}

export interface GameInputSource {
  /** Reads every device. Call once per frame. */
  poll(): GameInput
}

/** What one device is doing right now. */
interface DeviceInput extends VehicleControls, WalkControls {
  look: number
  interact: boolean
  reset: boolean
}

const STICK_DEADZONE = 0.12
/** Above 1 makes small stick movements gentler. Full deflection still gives full lock. */
const STICK_CURVE = 1.6
/** Triggers can rest slightly above zero. */
const TRIGGER_DEADZONE = 0.04

/** Standard gamepad mapping, using the Xbox names. */
const BUTTON = { A: 0, Y: 3, RB: 5, LT: 6, RT: 7, view: 8 }
const AXIS = { leftX: 0, leftY: 1, rightX: 2 }

/** Camera turn per pixel of mouse drag, in radians. */
const DRAG_SENSITIVITY = 0.005

const KEYS = {
  throttle: ['KeyW', 'ArrowUp'],
  brake: ['KeyS', 'ArrowDown'],
  left: ['KeyA', 'ArrowLeft'],
  right: ['KeyD', 'ArrowRight'],
  handbrake: ['Space'],
  sprint: ['ShiftLeft', 'ShiftRight'],
  interact: ['KeyF', 'KeyE'],
  reset: ['KeyR'],
}
const GAME_KEYS = new Set(Object.values(KEYS).flat())

const IDLE: DeviceInput = {
  throttle: 0,
  brake: 0,
  steer: 0,
  handbrake: false,
  moveRight: 0,
  moveForward: 0,
  sprint: false,
  look: 0,
  interact: false,
  reset: false,
}

export function createGameInput(): GameInputSource {
  const readKeyboard = trackKeyboard()
  const readDrag = trackDrag()
  let interactWasDown = false
  let resetWasDown = false

  return {
    poll() {
      const keyboard = readKeyboard()
      const gamepad = readGamepad()
      const interactDown = keyboard.interact || gamepad.interact
      const resetDown = keyboard.reset || gamepad.reset
      const interact = interactDown && !interactWasDown
      const reset = resetDown && !resetWasDown
      interactWasDown = interactDown
      resetWasDown = resetDown

      // The stronger request wins on each control, so an idle device never cancels an active one.
      return {
        drive: {
          throttle: Math.max(keyboard.throttle, gamepad.throttle),
          brake: Math.max(keyboard.brake, gamepad.brake),
          steer: stronger(keyboard.steer, gamepad.steer),
          handbrake: keyboard.handbrake || gamepad.handbrake,
        },
        walk: {
          moveRight: stronger(keyboard.moveRight, gamepad.moveRight),
          moveForward: stronger(keyboard.moveForward, gamepad.moveForward),
          sprint: keyboard.sprint || gamepad.sprint,
        },
        camera: { look: gamepad.look, drag: readDrag() * DRAG_SENSITIVITY },
        interact,
        reset,
      }
    },
  }
}

/** Shows a small corner badge for as long as a controller is connected. */
export function showGamepadBadge(): void {
  const badge = document.createElement('div')
  badge.className = 'gamepad-badge'
  badge.setAttribute('role', 'status')
  document.body.append(badge)

  const update = () => {
    const connected = connectedGamepads()
    if (connected.length === 0) badge.textContent = ''
    else if (connected.some(isStandard)) badge.textContent = '🎮 Controller connected'
    else badge.textContent = '🎮 Controller not supported by this browser'
  }
  window.addEventListener('gamepadconnected', update)
  window.addEventListener('gamepaddisconnected', update)
  update()
}

/** Follows which keys are held. The returned function gives the matching input. */
function trackKeyboard(): () => DeviceInput {
  const held = new Set<string>()

  window.addEventListener('keydown', (event) => {
    // Leave browser shortcuts such as Cmd+R alone.
    if (event.metaKey || event.ctrlKey || event.altKey || !GAME_KEYS.has(event.code)) return
    event.preventDefault()
    held.add(event.code)
  })
  window.addEventListener('keyup', (event) => {
    // macOS drops the keyup of any key released while Cmd is held.
    if (event.key === 'Meta') held.clear()
    held.delete(event.code)
  })
  window.addEventListener('blur', () => held.clear())

  const isHeld = (codes: string[]) => codes.some((code) => held.has(code))
  return () => ({
    throttle: Number(isHeld(KEYS.throttle)),
    brake: Number(isHeld(KEYS.brake)),
    steer: Number(isHeld(KEYS.right)) - Number(isHeld(KEYS.left)),
    handbrake: isHeld(KEYS.handbrake),
    moveRight: Number(isHeld(KEYS.right)) - Number(isHeld(KEYS.left)),
    moveForward: Number(isHeld(KEYS.throttle)) - Number(isHeld(KEYS.brake)),
    sprint: isHeld(KEYS.sprint),
    look: 0,
    interact: isHeld(KEYS.interact),
    reset: isHeld(KEYS.reset),
  })
}

/** Adds up horizontal mouse drags. The returned function gives the pixels since its last call. */
function trackDrag(): () => number {
  let pixels = 0
  let lastX = 0
  window.addEventListener('pointerdown', (event) => {
    lastX = event.clientX
  })
  window.addEventListener('pointermove', (event) => {
    if (event.buttons & 1) pixels += event.clientX - lastX
    lastX = event.clientX
  })
  return () => {
    const dragged = pixels
    pixels = 0
    return dragged
  }
}

function readGamepad(): DeviceInput {
  // Browsers may return snapshots, so the pad has to be fetched again on every poll.
  const pad = connectedGamepads().find(isStandard)
  if (!pad) return IDLE
  return {
    throttle: triggerValue(pad.buttons[BUTTON.RT]),
    brake: triggerValue(pad.buttons[BUTTON.LT]),
    steer: stickValue(pad.axes[AXIS.leftX]),
    handbrake: pad.buttons[BUTTON.A].pressed || pad.buttons[BUTTON.RB].pressed,
    moveRight: stickValue(pad.axes[AXIS.leftX]),
    // Pushing the stick up reads as negative.
    moveForward: -stickValue(pad.axes[AXIS.leftY]),
    sprint: pad.buttons[BUTTON.A].pressed,
    look: stickValue(pad.axes[AXIS.rightX]),
    interact: pad.buttons[BUTTON.Y].pressed,
    reset: pad.buttons[BUTTON.view].pressed,
  }
}

function connectedGamepads(): Gamepad[] {
  return navigator.getGamepads().filter((pad) => pad !== null && pad.connected) as Gamepad[]
}

function isStandard(pad: Gamepad): boolean {
  return pad.mapping === 'standard'
}

function triggerValue({ value }: GamepadButton): number {
  return pastDeadzone(value, TRIGGER_DEADZONE)
}

function stickValue(value: number): number {
  return Math.sign(value) * pastDeadzone(Math.abs(value), STICK_DEADZONE) ** STICK_CURVE
}

/** Rescales what is left after the deadzone to 0..1, so there is no jump at its edge. */
function pastDeadzone(value: number, deadzone: number): number {
  return Math.min(Math.max((value - deadzone) / (1 - deadzone), 0), 1)
}

function stronger(a: number, b: number): number {
  return Math.abs(a) >= Math.abs(b) ? a : b
}
