import type { CameraInput } from './chaseCamera.ts'
import type { WalkControls } from './player.ts'
import type { VehicleControls } from './vehicle.ts'

/** Raw pointing, for choosing a direction. Positive is right and down. */
export interface AimInput {
  /** Right stick, -1 to 1. */
  stickX: number
  stickY: number
  /** Mouse travel since the last frame, in pixels. */
  mouseX: number
  mouseY: number
}

/** Everything the user is asking for. The same keys and sticks drive the car and the player. */
export interface GameInput {
  drive: VehicleControls
  walk: WalkControls
  camera: CameraInput
  aim: AimInput
  /** True for as long as the weapon wheel button is held. */
  weaponWheel: boolean
  // The rest are true only on the frame the button goes down.
  /** Use what is close by: pick up, buy, or enter or leave the car. */
  interact: boolean
  reset: boolean
  attack: boolean
  inventory: boolean
  /** Accept the choice in an open menu. */
  confirm: boolean
}

export interface GameInputSource {
  /** Reads every device. Call once per frame. */
  poll(): GameInput
}

/** What one device is doing right now. */
interface DeviceInput extends VehicleControls, WalkControls {
  look: number
  lookDown: number
  interact: boolean
  reset: boolean
  attack: boolean
  inventory: boolean
  confirm: boolean
  weaponWheel: boolean
}

const STICK_DEADZONE = 0.12
/** Above 1 makes small stick movements gentler. Full deflection still gives full lock. */
const STICK_CURVE = 1.6
/** Triggers can rest slightly above zero. */
const TRIGGER_DEADZONE = 0.04

/** Standard gamepad mapping, using the Xbox names. */
const BUTTON = { A: 0, Y: 3, LB: 4, RB: 5, LT: 6, RT: 7, view: 8, dpadDown: 13 }
const AXIS = { leftX: 0, leftY: 1, rightX: 2, rightY: 3 }
/** How far the right trigger has to be pulled to attack. */
const ATTACK_PULL = 0.5

/** Camera turn per pixel of mouse drag, in radians. */
const DRAG_SENSITIVITY = 0.005
/** A left press is a click up to this much travel (pixels) and time (ms). Beyond it, it is a drag. */
const CLICK_TRAVEL = 6
const CLICK_TIME = 250

const KEYS = {
  throttle: ['KeyW', 'ArrowUp'],
  brake: ['KeyS', 'ArrowDown'],
  left: ['KeyA', 'ArrowLeft'],
  right: ['KeyD', 'ArrowRight'],
  handbrake: ['Space'],
  sprint: ['ShiftLeft', 'ShiftRight'],
  interact: ['KeyF', 'KeyE'],
  reset: ['KeyR'],
  inventory: ['KeyI'],
  confirm: ['Enter'],
  weaponWheel: ['KeyQ'],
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
  lookDown: 0,
  interact: false,
  reset: false,
  attack: false,
  inventory: false,
  confirm: false,
  weaponWheel: false,
}

export function createGameInput(): GameInputSource {
  const readKeyboard = trackKeyboard()
  const readPointer = trackPointer()
  const interactPressed = detectPress()
  const resetPressed = detectPress()
  const attackPressed = detectPress()
  const inventoryPressed = detectPress()
  const confirmPressed = detectPress()

  return {
    poll() {
      const keyboard = readKeyboard()
      const gamepad = readGamepad()
      const pointer = readPointer()
      const interact = interactPressed(keyboard.interact || gamepad.interact)
      const attack = attackPressed(gamepad.attack)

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
        camera: { look: gamepad.look, drag: pointer.drag * DRAG_SENSITIVITY },
        aim: {
          stickX: gamepad.look,
          stickY: gamepad.lookDown,
          mouseX: pointer.moveX,
          mouseY: pointer.moveY,
        },
        weaponWheel: keyboard.weaponWheel || gamepad.weaponWheel,
        interact: interact || pointer.clickedPrompt,
        reset: resetPressed(keyboard.reset || gamepad.reset),
        attack: attack || pointer.clickedWorld,
        inventory: inventoryPressed(keyboard.inventory || gamepad.inventory),
        confirm: confirmPressed(keyboard.confirm || gamepad.confirm),
      }
    },
  }
}

/** The returned function is told whether a button is down, and is true only when it goes down. */
function detectPress(): (down: boolean) => boolean {
  let wasDown = false
  return (down) => {
    const pressed = down && !wasDown
    wasDown = down
    return pressed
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
    lookDown: 0,
    interact: isHeld(KEYS.interact),
    reset: isHeld(KEYS.reset),
    attack: false,
    inventory: isHeld(KEYS.inventory),
    confirm: isHeld(KEYS.confirm),
    weaponWheel: isHeld(KEYS.weaponWheel),
  })
}

/** Pointer activity since the last frame. */
interface PointerActivity {
  /** Horizontal pixels moved with the left button down. */
  drag: number
  moveX: number
  moveY: number
  /** A left click on the 3D view, rather than on a menu. */
  clickedWorld: boolean
  /** A left click on the corner prompt, which stands in for the interact button. */
  clickedPrompt: boolean
}

/** Adds up what the mouse does. The returned function gives the total since its last call. */
function trackPointer(): () => PointerActivity {
  const idle: PointerActivity = {
    drag: 0,
    moveX: 0,
    moveY: 0,
    clickedWorld: false,
    clickedPrompt: false,
  }
  let activity = { ...idle }
  let lastX = 0
  let pressTime = -Infinity
  let pressTravel = 0

  window.addEventListener('pointerdown', (event) => {
    lastX = event.clientX
    if (event.button !== 0) return
    pressTime = event.timeStamp
    pressTravel = 0
  })
  window.addEventListener('pointermove', (event) => {
    if (event.buttons & 1) activity.drag += event.clientX - lastX
    lastX = event.clientX
    activity.moveX += event.movementX
    activity.moveY += event.movementY
    pressTravel += Math.hypot(event.movementX, event.movementY)
  })
  window.addEventListener('pointerup', (event) => {
    if (event.button !== 0 || !(event.target instanceof Element)) return
    if (event.timeStamp - pressTime > CLICK_TIME || pressTravel > CLICK_TRAVEL) return
    if (event.target.closest('.hud-prompt')) activity.clickedPrompt = true
    else if (event.target instanceof HTMLCanvasElement) activity.clickedWorld = true
  })
  return () => {
    const latest = activity
    activity = { ...idle }
    return latest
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
    lookDown: stickValue(pad.axes[AXIS.rightY]),
    interact: pad.buttons[BUTTON.Y].pressed,
    reset: pad.buttons[BUTTON.view].pressed,
    attack: pad.buttons[BUTTON.RT].value > ATTACK_PULL,
    inventory: pad.buttons[BUTTON.dpadDown].pressed,
    confirm: pad.buttons[BUTTON.A].pressed,
    weaponWheel: pad.buttons[BUTTON.LB].pressed,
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
