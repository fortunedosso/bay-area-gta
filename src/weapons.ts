import * as THREE from 'three'
import { mergeAndDispose, paint } from './carMesh.ts'
import type { AimInput } from './input.ts'

export type WeaponId = 'unarmed' | 'baseball_bat'

/** A blow at the moment it lands. */
export interface Strike {
  damage: number
  /** Meters, from center to center. */
  reach: number
}

interface Weapon extends Strike {
  id: WeaponId
  label: string
  /** Highest arm angle of the swing, in radians. 0 hangs down, a quarter turn points forward. */
  windUp: number
  /** Arm angle at the end of the blow. */
  followThrough: number
}

const WEAPONS: readonly Weapon[] = [
  { id: 'unarmed', label: '👊 Fists', damage: 1, reach: 1.5, windUp: -0.6, followThrough: 1.6 },
  { id: 'baseball_bat', label: '⚾ Bat', damage: 2, reach: 2.2, windUp: 2.6, followThrough: 0.3 },
]

const COOLDOWN = 0.45
const SWING_SECONDS = 0.34
// Shares of the swing.
const WIND_UP_END = 0.3
const BLOW_END = 0.6
const IMPACT = 0.5

const WHEEL_TIME_SCALE = 0.3
/** Pixels of mouse travel that count as a clear direction, and the most that is remembered. */
const MOUSE_AIM_MIN = 12
const MOUSE_AIM_MAX = 50
const STICK_AIM_MIN = 0.4
/** Direction of the first slot, clockwise from the top. The others follow evenly. */
const FIRST_SLOT_ANGLE = -Math.PI / 2

export interface WeaponInput {
  weaponWheel: boolean
  attack: boolean
  aim: AimInput
}

export interface Weapons {
  readonly equipped: WeaponId
  readonly wheelOpen: boolean
  /** How fast the world should run: slower while the wheel is open. */
  readonly timeScale: number
  /** Right arm angle while swinging, otherwise undefined. */
  readonly armAngle: number | undefined
  /**
   * `allowed` is false while driving or while a panel is open. That closes the wheel without
   * changing weapons and stops any swing. Returns the strike on the frame it lands.
   */
  update(input: WeaponInput, allowed: boolean, dt: number): Strike | undefined
}

/** Weapon choice, the weapon wheel and swing timing. The bat is put into the given hand. */
export function createWeapons(rightHand: THREE.Object3D): Weapons {
  const bat = createBatMesh()
  bat.visible = false
  rightHand.add(bat)
  const wheel = createWheel()

  let equipped = WEAPONS[0]
  let selected = 0
  let wheelOpen = false
  let mouseX = 0
  let mouseY = 0
  let cooldown = 0
  /** Seconds into the swing, or undefined between swings. */
  let swingTime: number | undefined

  return {
    get equipped() {
      return equipped.id
    },
    get wheelOpen() {
      return wheelOpen
    },
    get timeScale() {
      return wheelOpen ? WHEEL_TIME_SCALE : 1
    },
    get armAngle() {
      return swingTime === undefined ? undefined : armAngleAt(equipped, swingTime / SWING_SECONDS)
    },

    update({ weaponWheel, attack, aim }, allowed, dt) {
      updateWheel(weaponWheel, allowed, aim)

      const scaled = dt * (wheelOpen ? WHEEL_TIME_SCALE : 1)
      cooldown = Math.max(0, cooldown - scaled)
      if (!allowed) {
        swingTime = undefined
        return undefined
      }
      if (attack && !wheelOpen && cooldown === 0) {
        cooldown = COOLDOWN
        swingTime = 0
        return undefined
      }
      if (swingTime === undefined) return undefined

      const impactTime = IMPACT * SWING_SECONDS
      const before = swingTime
      const after = before + scaled
      swingTime = after < SWING_SECONDS ? after : undefined
      return before < impactTime && after >= impactTime
        ? { damage: equipped.damage, reach: equipped.reach }
        : undefined
    },
  }

  function updateWheel(held: boolean, allowed: boolean, aim: AimInput) {
    if (!allowed) {
      wheelOpen = false
    } else if (held && !wheelOpen) {
      wheelOpen = true
      selected = WEAPONS.indexOf(equipped)
      mouseX = mouseY = 0
    } else if (!held && wheelOpen) {
      wheelOpen = false
      if (equipped !== WEAPONS[selected]) swingTime = undefined
      equipped = WEAPONS[selected]
      bat.visible = equipped.id === 'baseball_bat'
    }

    if (wheelOpen) {
      mouseX += aim.mouseX
      mouseY += aim.mouseY
      const travel = Math.hypot(mouseX, mouseY)
      // Forgetting old travel lets a short move the other way change the choice.
      if (travel > MOUSE_AIM_MAX) {
        mouseX *= MOUSE_AIM_MAX / travel
        mouseY *= MOUSE_AIM_MAX / travel
      }
      if (Math.hypot(aim.stickX, aim.stickY) > STICK_AIM_MIN) {
        selected = slotAt(aim.stickX, aim.stickY)
      } else if (travel > MOUSE_AIM_MIN) {
        selected = slotAt(mouseX, mouseY)
      }
    }
    wheel.show(wheelOpen, selected)
  }
}

/** The slot in a screen direction, where y points down. */
function slotAt(x: number, y: number): number {
  const slice = (Math.PI * 2) / WEAPONS.length
  const slot = Math.round((Math.atan2(x, -y) - FIRST_SLOT_ANGLE) / slice)
  return ((slot % WEAPONS.length) + WEAPONS.length) % WEAPONS.length
}

/** Raise, strike fast, then let the arm come back down. */
function armAngleAt({ windUp, followThrough }: Weapon, progress: number): number {
  if (progress < WIND_UP_END) return windUp * (progress / WIND_UP_END)
  if (progress < BLOW_END) {
    const blow = (progress - WIND_UP_END) / (BLOW_END - WIND_UP_END)
    return windUp + (followThrough - windUp) * blow
  }
  return followThrough * (1 - (progress - BLOW_END) / (1 - BLOW_END))
}

/** Held at its grip, and pointing forward when the arm hangs down. */
function createBatMesh(): THREE.Mesh {
  const geometry = mergeAndDispose([
    paint(new THREE.CylinderGeometry(0.022, 0.022, 0.32, 6).translate(0, 0.08, 0), 0x2a2522),
    paint(new THREE.CylinderGeometry(0.05, 0.024, 0.55, 8).translate(0, 0.51, 0), 0xc79257),
    paint(new THREE.CylinderGeometry(0.036, 0.036, 0.03, 8).translate(0, -0.09, 0), 0x2a2522),
  ]).rotateX(-1.5)
  const bat = new THREE.Mesh(geometry, new THREE.MeshLambertMaterial({ vertexColors: true }))
  bat.name = 'bat'
  return bat
}

interface WheelView {
  show(open: boolean, selected: number): void
}

function createWheel(): WheelView {
  const overlay = document.createElement('div')
  overlay.className = 'weapon-wheel'
  overlay.hidden = true
  const disc = document.createElement('div')
  disc.className = 'weapon-wheel-disc'
  const slice = 360 / WEAPONS.length
  const firstAngle = THREE.MathUtils.radToDeg(FIRST_SLOT_ANGLE)
  const labels = WEAPONS.map(({ label }, i) => {
    const element = document.createElement('span')
    element.textContent = label
    const angle = THREE.MathUtils.degToRad(firstAngle + slice * i)
    element.style.left = `${50 + Math.sin(angle) * 34}%`
    element.style.top = `${50 - Math.cos(angle) * 34}%`
    return element
  })
  disc.append(...labels)
  overlay.append(disc)
  document.body.append(overlay)
  disc.style.setProperty('--slice', `${slice}deg`)

  return {
    show(open, selected) {
      if (overlay.hidden === open) overlay.hidden = !open
      if (!open) return
      disc.style.setProperty('--from', `${firstAngle + slice * (selected - 0.5)}deg`)
      labels.forEach((label, i) => label.classList.toggle('selected', i === selected))
    },
  }
}
