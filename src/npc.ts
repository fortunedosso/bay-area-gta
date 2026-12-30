import * as THREE from 'three'
import { mergeAndDispose, paint } from './carMesh.ts'
import { ROAD_Y } from './cityBuilder.ts'
import type { BuildingCollider, RoundBody } from './collision.ts'
import { getElevation } from './elevation.ts'
import { eventBus } from './events.ts'
import type { GroundPoint } from './geo.ts'
import { PATAGONIA_GREEN, type Interaction, type Inventory } from './inventory.ts'
import { pushOutOfCar, type PlayerState } from './player.ts'
import { damp, dampAngle, vehicleForward, type VehiclePose } from './vehicle.ts'
import type { Strike } from './weapons.ts'

export type NpcKind = 'generic' | 'tech_bro' | 'bookstore_owner' | 'hippie'
export type NpcState = 'idle' | 'wander' | 'approach' | 'attack' | 'flee' | 'defeated'

/** Plain simulation state with no rendering objects. Heading works like the car's. */
export interface Npc extends RoundBody {
  readonly id: string
  readonly kind: NpcKind
  readonly name: string
  readonly home: GroundPoint
  /** Ground height under the feet. */
  y: number
  heading: number
  state: NpcState
  /** Seconds left before an idle, wandering or fleeing NPC does something else. */
  timer: number
  destination: GroundPoint
  health: number
  /** Its part in the scenario is done, so it never repeats. */
  hasReacted: boolean
  attackCooldown: number
  /** Seconds left of staring at an accident. */
  lookTime: number
  readonly lookAt: GroundPoint
  /** 1 right after being hit, fading to 0. */
  flash: number
  /** 1 at the peak of a shove, fading to 0. */
  lunge: number
  /** 0 is standing, 1 is flat on the ground. */
  fall: number
}

/** Three hits with the bat, or six with bare fists. */
const HEALTH = 6
const RADIUS = 0.35
const MAX_SUBSTEP = 1 / 60

// Speeds in m/s.
const WANDER_SPEED = 1.2
const APPROACH_SPEED = 3.4
const ATTACK_SPEED = 4
const FLEE_SPEED = 4.5
const MOVE_RESPONSE = 8
const TURN_RESPONSE = 8

const WANDER_RADIUS = 7
const WANDER_SECONDS = 8
const FLEE_SECONDS = 4
/** Close enough to a destination, in meters. */
const ARRIVED = 0.6
/** Scenario NPCs stay and face a player this close, rather than walking home. */
const ATTENTION_DISTANCE = 8

const SHOVE_DISTANCE = 1.3
const SHOVE_COOLDOWN = 1.2
/** Speed a shove gives the player, in m/s. */
const SHOVE_SPEED = 6
/** Cosine of the widest angle from the player's facing at which a strike still lands. */
const STRIKE_MIN_COS = Math.cos(THREE.MathUtils.degToRad(70))

/** How close an accident has to be to turn heads, and for how many seconds. */
const ACCIDENT_DISTANCE = 10
const ACCIDENT_SECONDS = 2

const REACTION_DISTANCE = 22
const GIVE_UP_DISTANCE = 30
/** Where an approaching NPC stops to talk. */
const TALK_DISTANCE = 2.6
const TRADE_DISTANCE = 4
/** Beyond REACTION_DISTANCE, so there is time to try on the vest after the fight. */
const REACTION_NPC_DISTANCE = 26
/** Extra time for that, in seconds, in case the fight drifts toward one of them. */
const REACTION_DELAY = 3

const HUSTLE_REWARD = 50
const MUGGING_AMOUNT = 30
const BOOK_PRICE = 10

/** Middle of the lawn in Washington Square Park. */
export const PARK_CENTER: GroundPoint = { x: 38, z: -36 }

const BYSTANDERS: readonly GroundPoint[] = [
  { x: 22, z: -52 },
  { x: 58, z: -40 },
  { x: 30, z: -22 },
  { x: 66, z: -62 },
  { x: 70, z: -20 },
]

export type Sector = 'forward' | 'backRight' | 'backLeft'

const REACTION_SECTORS: Readonly<Partial<Record<NpcKind, Sector>>> = {
  tech_bro: 'forward',
  hippie: 'backRight',
  bookstore_owner: 'backLeft',
}

/** Degrees clockwise from where the viewer faces, from 0 up to 360. */
export function relativeBearing(viewer: VehiclePose, target: GroundPoint): number {
  const bearing = Math.atan2(target.x - viewer.x, viewer.z - target.z) - viewer.heading
  return THREE.MathUtils.euclideanModulo(THREE.MathUtils.radToDeg(bearing), 360)
}

export function sectorAt(bearing: number): Sector {
  if (bearing >= 300 || bearing < 60) return 'forward'
  return bearing < 180 ? 'backRight' : 'backLeft'
}

export interface NpcSystem {
  readonly object: THREE.Object3D
  readonly npcs: readonly Npc[]
  update(player: PlayerState, car: VehiclePose, driving: boolean, dt: number): void
  /** Lands a blow on the closest NPC in front of the player. */
  strike(player: PlayerState, strike: Strike): void
  /** Buying a book, while its seller is close and offering. */
  interaction(player: GroundPoint): Interaction | undefined
}

/**
 * The Washington Square Park scenario: beat the Tech Bro in the middle, then the others react
 * depending on what the player wears. They stand around him as seen from `start`.
 */
export function createNpcSystem(
  collider: BuildingCollider,
  inventory: Inventory,
  start: GroundPoint,
): NpcSystem {
  const approach = Math.atan2(PARK_CENTER.x - start.x, start.z - PARK_CENTER.z)
  const around = (degrees: number) =>
    findSpot(collider, approach + THREE.MathUtils.degToRad(degrees))

  const target = createNpc('park-tech-bro', 'tech_bro', 'Tech Bro', PARK_CENTER)
  const techBros = [
    createNpc('tech-bro-1', 'tech_bro', 'Tech Bro Chad', around(-3)),
    createNpc('tech-bro-2', 'tech_bro', 'Tech Bro Brad', around(3)),
  ]
  const bookseller = createNpc('bookstore-owner', 'bookstore_owner', 'Bookstore Owner', around(240))
  const hippie = createNpc('hippie', 'hippie', 'Hippie', around(120))
  const bystanders = BYSTANDERS.map((spot, i) =>
    createNpc(`bystander-${i + 1}`, 'generic', 'Local', spot),
  )
  const npcs = [target, ...techBros, bookseller, hippie, ...bystanders]
  const view = createNpcView(npcs)

  let fightWon = false
  let reactionDelay = REACTION_DELAY
  let sellingBooks = false

  eventBus.on('npc:defeated', ({ id, x, z }) => {
    if (id !== target.id) return
    fightWon = true
    eventBus.emit('item:dropped', { item: 'patagonia_vest', amount: 1, x, z })
  })
  eventBus.on('npc:knocked_down', ({ x, z }) => {
    for (const npc of npcs) {
      if (npc.state !== 'idle' && npc.state !== 'wander') continue
      if (Math.hypot(npc.x - x, npc.z - z) > ACCIDENT_DISTANCE) continue
      enterIdle(npc)
      npc.lookTime = ACCIDENT_SECONDS
      npc.lookAt.x = x
      npc.lookAt.z = z
    }
  })

  return {
    object: view.object,
    npcs,

    update(player, car, driving, dt) {
      if (fightWon) reactionDelay = Math.max(0, reactionDelay - dt)
      for (const npc of npcs) {
        if (npc.state !== 'defeated') {
          const distance = distanceBetween(npc, player)
          const engaged = npc.state === 'approach' || npc.state === 'attack'
          if (engaged && (driving || distance > GIVE_UP_DISTANCE)) enterIdle(npc)
          if (!driving) considerReaction(npc, player, distance)
          act(npc, player, driving, distance, dt)
        }
        animate(npc, dt)
      }
      const steps = Math.max(1, Math.ceil(dt / MAX_SUBSTEP))
      for (let i = 0; i < steps; i++) {
        for (const npc of npcs) move(npc, driving ? undefined : player, car, dt / steps)
      }
      view.sync()
    },

    strike(player, { damage, reach }) {
      const forward = vehicleForward(player)
      let closest: Npc | undefined
      let closestDistance = reach
      for (const npc of npcs) {
        if (npc.state === 'defeated') continue
        const distance = distanceBetween(npc, player)
        const ahead = (npc.x - player.x) * forward.x + (npc.z - player.z) * forward.z
        if (distance > closestDistance || ahead < distance * STRIKE_MIN_COS) continue
        closest = npc
        closestDistance = distance
      }
      if (closest) takeHit(closest, damage)
    },

    interaction(player) {
      const distance = distanceBetween(bookseller, player)
      const available =
        sellingBooks && bookseller.state === 'idle' && inventory.torso === 'default'
      if (!available || distance > TRADE_DISTANCE) return undefined
      return {
        distance,
        prompt: `Press F / Y or click here to buy an AI Book (${BOOK_PRICE} tokens)`,
        run: sellBook,
      }
    },
  }

  /** Reacts to an NPC in its own sector around the player, or to one the player turns to. */
  function considerReaction(npc: Npc, player: PlayerState, distance: number) {
    const sector = REACTION_SECTORS[npc.kind]
    const ready = fightWon && reactionDelay === 0 && !npc.hasReacted && npc !== target
    if (!ready || !sector || distance > REACTION_DISTANCE) return
    if (npc.state !== 'idle' && npc.state !== 'wander') return
    const seenIn = sectorAt(relativeBearing(player, npc))
    if (seenIn !== sector && seenIn !== 'forward') return

    if (npc.kind === 'tech_bro') reactAsTechBros(npc)
    else npc.state = 'approach'
  }

  /** The group reacts together, so the reward is only paid once. */
  function reactAsTechBros(speaker: Npc) {
    const blendsIn = inventory.torso === 'patagonia_vest'
    for (const npc of techBros) {
      npc.hasReacted = true
      if (npc.state === 'defeated') continue
      if (blendsIn) enterIdle(npc)
      else npc.state = 'attack'
    }
    if (blendsIn) {
      say(speaker, `Love the hustle, king! Here's ${HUSTLE_REWARD} computing tokens. Go ship something.`)
      eventBus.emit('item:picked', { item: 'computing_tokens', amount: HUSTLE_REWARD })
    } else {
      say(speaker, 'Bro, did you just deprecate our co-founder? Get them!')
    }
  }

  /** An approaching NPC has reached the player. */
  function react(npc: Npc) {
    npc.hasReacted = true
    enterIdle(npc)
    if (npc === hippie) {
      say(npc, 'Far out, you won! Peace was never an option, man. Have a mushroom.')
      eventBus.emit('item:picked', { item: 'mushroom', amount: 1 })
    } else if (inventory.torso === 'patagonia_vest') {
      const stolen = inventory.takeTokens(MUGGING_AMOUNT)
      npc.lunge = 1
      say(
        npc,
        stolen > 0
          ? `Boo! Boo, tech bro! I'm taking ${stolen} tokens for the rent you raised!`
          : 'Boo! Boo, tech bro! No tokens on you? Typical. All equity, no cash.',
      )
    } else {
      sellingBooks = true
      say(
        npc,
        'B-books! Fresh books! They were d-definitely not written with AI. ' +
          'W-why would you ask? I do take computing tokens.',
      )
    }
  }

  function sellBook() {
    if (inventory.counts.computing_tokens < BOOK_PRICE) {
      say(bookseller, `It's ${BOOK_PRICE} computing tokens. I c-can't run my, uh, bookshop on nothing.`)
      return
    }
    inventory.takeTokens(BOOK_PRICE)
    bookseller.lunge = 1
    eventBus.emit('item:picked', { item: 'ai_book', amount: 1 })
    say(bookseller, `*pockets ${BOOK_PRICE} tokens* E-enjoy! Ignore any "As a language model" bits.`)
  }

  function act(npc: Npc, player: PlayerState, driving: boolean, distance: number, dt: number) {
    npc.timer = Math.max(0, npc.timer - dt)
    npc.attackCooldown = Math.max(0, npc.attackCooldown - dt)
    npc.lookTime = Math.max(0, npc.lookTime - dt)

    switch (npc.state) {
      case 'idle': {
        steer(npc, npc, 0, dt)
        const attentive = npc.kind !== 'generic' && !driving && distance < ATTENTION_DISTANCE
        if (npc.lookTime > 0) face(npc, npc.lookAt, dt)
        else if (attentive) face(npc, player, dt)
        else if (npc.timer === 0) startWandering(npc)
        break
      }
      case 'wander':
        steer(npc, npc.destination, WANDER_SPEED, dt)
        if (npc.timer === 0 || distanceBetween(npc, npc.destination) < ARRIVED) enterIdle(npc)
        break
      case 'approach':
        steer(npc, player, APPROACH_SPEED, dt)
        if (distance <= TALK_DISTANCE) react(npc)
        break
      case 'attack':
        steer(npc, player, distance > SHOVE_DISTANCE ? ATTACK_SPEED : 0, dt)
        face(npc, player, dt)
        if (distance <= SHOVE_DISTANCE && npc.attackCooldown === 0) shove(npc, player, distance)
        break
      case 'flee':
        steer(npc, { x: 2 * npc.x - player.x, z: 2 * npc.z - player.z }, FLEE_SPEED, dt)
        if (npc.timer === 0) enterIdle(npc)
        break
      case 'defeated':
        break
    }
  }

  function move(npc: Npc, player: PlayerState | undefined, car: VehiclePose, dt: number) {
    if (npc.state === 'defeated') return
    const previous = { x: npc.x, z: npc.z }
    npc.x += npc.velocityX * dt
    npc.z += npc.velocityZ * dt
    if (player) keepApart(npc, player)
    for (const other of npcs) {
      if (other !== npc && other.state !== 'defeated') keepApart(npc, other)
    }
    pushOutOfCar(npc, car)
    // Walls come last, so nothing can push an NPC into a building.
    collider.slide(npc, RADIUS, previous)
    npc.y = getElevation(npc.x, npc.z)
  }
}

function createNpc(id: string, kind: NpcKind, name: string, { x, z }: GroundPoint): Npc {
  return {
    id,
    kind,
    name,
    home: { x, z },
    x,
    y: getElevation(x, z),
    z,
    velocityX: 0,
    velocityZ: 0,
    heading: Math.random() * Math.PI * 2,
    state: 'idle',
    timer: idleSeconds(),
    destination: { x, z },
    health: HEALTH,
    hasReacted: false,
    attackCooldown: 0,
    lookTime: 0,
    lookAt: { x, z },
    flash: 0,
    lunge: 0,
    fall: 0,
  }
}

/** A spot around the park center in this direction, pulled in if a building is in the way. */
function findSpot(collider: BuildingCollider, heading: number): GroundPoint {
  const forward = vehicleForward({ heading })
  for (let distance = REACTION_NPC_DISTANCE; distance > 0; distance -= 2) {
    const spot = {
      x: PARK_CENTER.x + forward.x * distance,
      z: PARK_CENTER.z + forward.z * distance,
    }
    if (collider.isPathFree(PARK_CENTER, spot, RADIUS)) return spot
  }
  return PARK_CENTER
}

function say({ name }: Npc, text: string): void {
  eventBus.emit('dialogue:show', { speaker: name, text })
}

function idleSeconds(): number {
  return 2 + Math.random() * 3
}

function enterIdle(npc: Npc): void {
  npc.state = 'idle'
  npc.timer = idleSeconds()
}

/** Bystanders stroll around. Everyone else only walks back to where they belong. */
function startWandering(npc: Npc): void {
  const angle = Math.random() * Math.PI * 2
  const radius = npc.kind === 'generic' ? Math.random() * WANDER_RADIUS : 0
  npc.destination = {
    x: npc.home.x + Math.cos(angle) * radius,
    z: npc.home.z + Math.sin(angle) * radius,
  }
  if (distanceBetween(npc, npc.destination) < ARRIVED) {
    enterIdle(npc)
    return
  }
  npc.state = 'wander'
  npc.timer = WANDER_SECONDS
}

function takeHit(npc: Npc, damage: number): void {
  npc.health -= damage
  npc.flash = 1
  if (npc.health <= 0) {
    npc.state = 'defeated'
    npc.velocityX = 0
    npc.velocityZ = 0
    eventBus.emit('npc:defeated', { id: npc.id, kind: npc.kind, x: npc.x, z: npc.z })
  } else if (npc.kind === 'tech_bro') {
    npc.state = 'attack'
  } else {
    npc.state = 'flee'
    npc.timer = FLEE_SECONDS
  }
}

function shove(npc: Npc, player: PlayerState, distance: number): void {
  npc.attackCooldown = SHOVE_COOLDOWN
  npc.lunge = 1
  if (distance === 0) return
  player.velocityX += ((player.x - npc.x) / distance) * SHOVE_SPEED
  player.velocityZ += ((player.z - npc.z) / distance) * SHOVE_SPEED
}

function steer(npc: Npc, to: GroundPoint, speed: number, dt: number): void {
  const distance = distanceBetween(npc, to)
  const scale = distance > 0 ? speed / distance : 0
  npc.velocityX = damp(npc.velocityX, (to.x - npc.x) * scale, MOVE_RESPONSE, dt)
  npc.velocityZ = damp(npc.velocityZ, (to.z - npc.z) * scale, MOVE_RESPONSE, dt)
  if (scale > 0) face(npc, to, dt)
}

function face(npc: Npc, to: GroundPoint, dt: number): void {
  npc.heading = dampAngle(npc.heading, Math.atan2(to.x - npc.x, npc.z - to.z), TURN_RESPONSE, dt)
}

function animate(npc: Npc, dt: number): void {
  npc.flash = Math.max(0, npc.flash - dt * 5)
  npc.lunge = Math.max(0, npc.lunge - dt * 4)
  if (npc.state === 'defeated') npc.fall = Math.min(1, npc.fall + dt * 3)
}

/** Moves the NPC, never the other body. */
function keepApart(npc: Npc, other: GroundPoint): void {
  const distance = distanceBetween(npc, other)
  const overlap = RADIUS * 2 - distance
  if (overlap <= 0 || distance === 0) return
  npc.x += ((npc.x - other.x) / distance) * overlap
  npc.z += ((npc.z - other.z) / distance) * overlap
}

function distanceBetween(a: GroundPoint, b: GroundPoint): number {
  return Math.hypot(a.x - b.x, a.z - b.z)
}

/** Keeps a fallen body from sinking halfway into the ground. */
const LYING_HEIGHT = 0.2
const LUNGE_ANGLE = 0.45

interface NpcView {
  object: THREE.Object3D
  sync(): void
}

/** One instanced mesh, and so one draw call, for each kind of NPC. */
function createNpcView(npcs: readonly Npc[]): NpcView {
  const object = new THREE.Group()
  object.name = 'npcs'
  const material = new THREE.MeshLambertMaterial({ vertexColors: true })
  const groups = [...new Set(npcs.map(({ kind }) => kind))].map((kind) => {
    const members = npcs.filter((npc) => npc.kind === kind)
    const mesh = new THREE.InstancedMesh(createNpcGeometry(kind), material, members.length)
    // The bounds would go stale as the NPCs move.
    mesh.frustumCulled = false
    object.add(mesh)
    return { mesh, members }
  })
  const pose = new THREE.Object3D()
  pose.rotation.order = 'YXZ'
  const tint = new THREE.Color()

  return {
    object,
    sync() {
      for (const { mesh, members } of groups) {
        members.forEach((npc, i) => {
          pose.position.set(npc.x, npc.y + ROAD_Y + npc.fall * LYING_HEIGHT, npc.z)
          // Falls on its back, and leans forward to shove.
          const pitch = (npc.fall * Math.PI) / 2 - npc.lunge * LUNGE_ANGLE * (1 - npc.fall)
          pose.rotation.set(pitch, -npc.heading, 0)
          pose.updateMatrix()
          mesh.setMatrixAt(i, pose.matrix)
          mesh.setColorAt(i, tint.setRGB(1 + npc.flash * 2, 1 - npc.flash * 0.7, 1 - npc.flash * 0.7))
        })
        mesh.instanceMatrix.needsUpdate = true
        if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true
      }
    },
  }
}

/** Every NPC faces -z and stands on y = 0. */
function createNpcGeometry(kind: NpcKind): THREE.BufferGeometry {
  switch (kind) {
    case 'generic':
      return mergeAndDispose([
        paint(new THREE.CapsuleGeometry(0.3, 1.1, 4, 10).translate(0, 0.85, 0), 0x8a4fd0),
        block(0x2a1a40, 0.34, 0.1, 0.1, 0, 1.45, -0.26),
      ])
    case 'tech_bro':
      return createPersonGeometry({
        torso: PATAGONIA_GREEN,
        sleeves: 0xa9c4e4,
        pants: 0x39404d,
        hair: 0x4a3222,
      })
    case 'bookstore_owner':
      return createPersonGeometry(
        { torso: 0x7a5a3a, sleeves: 0x7a5a3a, pants: 0x3d3328, hair: 0xc9c9c9 },
        [
          // Glasses, and a book in the hand.
          block(0x15161a, 0.26, 0.06, 0.05, 0, 1.63, -0.14),
          block(0x3560a8, 0.06, 0.28, 0.22, 0.28, 0.82, -0.1),
        ],
      )
    case 'hippie':
      return createPersonGeometry(
        { torso: 0xe8862e, sleeves: 0xd9489a, pants: 0x4a6a9a, hair: 0x6b4424 },
        [
          // Long hair and a headband.
          block(0x6b4424, 0.3, 0.42, 0.1, 0, 1.46, 0.13),
          block(0xf2d13c, 0.32, 0.05, 0.32, 0, 1.7, 0),
        ],
      )
  }
}

export interface Outfit {
  torso: number
  sleeves: number
  pants: number
  hair: number
}

const SKIN = 0xd9a07a

export function createPersonGeometry(
  { torso, sleeves, pants, hair }: Outfit,
  extras: THREE.BufferGeometry[] = [],
): THREE.BufferGeometry {
  return mergeAndDispose([
    block(pants, 0.17, 0.84, 0.17, -0.11, 0.42, 0),
    block(pants, 0.17, 0.84, 0.17, 0.11, 0.42, 0),
    block(sleeves, 0.12, 0.6, 0.12, -0.27, 1.08, 0),
    block(sleeves, 0.12, 0.6, 0.12, 0.27, 1.08, 0),
    paint(new THREE.CapsuleGeometry(0.22, 0.34, 3, 8).scale(1, 1, 0.75).translate(0, 1.13, 0), torso),
    paint(new THREE.IcosahedronGeometry(0.15, 1).translate(0, 1.62, 0), SKIN),
    paint(new THREE.IcosahedronGeometry(0.16, 1).scale(1, 0.8, 1).translate(0, 1.68, 0.035), hair),
    ...extras,
  ])
}

export function block(
  color: number,
  width: number,
  height: number,
  depth: number,
  x: number,
  y: number,
  z: number,
): THREE.BufferGeometry {
  return paint(new THREE.BoxGeometry(width, height, depth).translate(x, y, z), color)
}
