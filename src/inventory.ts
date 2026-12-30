import * as THREE from 'three'
import { getElevation } from './elevation.ts'
import { eventBus } from './events.ts'
import type { GroundPoint } from './geo.ts'

export type StackItem = 'computing_tokens' | 'mushroom' | 'ai_book'
export type ItemId = StackItem | 'patagonia_vest'
export type Torso = 'default' | 'patagonia_vest'

export const PATAGONIA_GREEN = 0x2f8f57

export const ITEM_NAMES: Readonly<Record<ItemId, string>> = {
  computing_tokens: 'Computing Tokens',
  mushroom: 'Mushroom',
  ai_book: 'AI Book',
  patagonia_vest: 'Patagonia Vest',
}

/** Pocket money, so there is something to spend or lose before the first reward. */
const STARTING_TOKENS = 20

/** What the player carries and wears. Weapons are kept elsewhere. */
export interface Inventory {
  readonly counts: Readonly<Record<StackItem, number>>
  readonly torso: Torso
  readonly ownsVest: boolean
  /** Takes up to this many tokens, never more than there are. Returns how many were taken. */
  takeTokens(amount: number): number
  /** Puts the vest on or takes it off. Does nothing until the player owns one. */
  toggleVest(): void
}

/** Fills up from `item:picked` events and announces outfit changes as `clothing:equipped`. */
export function createInventory(): Inventory {
  const counts: Record<StackItem, number> = {
    computing_tokens: STARTING_TOKENS,
    mushroom: 0,
    ai_book: 0,
  }
  let torso: Torso = 'default'
  let ownsVest = false

  eventBus.on('item:picked', ({ item, amount }) => {
    if (item === 'patagonia_vest') ownsVest = true
    else counts[item] += Math.max(0, amount)
  })

  return {
    counts,
    get torso() {
      return torso
    },
    get ownsVest() {
      return ownsVest
    },
    takeTokens(amount) {
      const taken = Math.min(Math.max(0, amount), counts.computing_tokens)
      counts.computing_tokens -= taken
      return taken
    },
    toggleVest() {
      if (!ownsVest) return
      torso = torso === 'default' ? 'patagonia_vest' : 'default'
      eventBus.emit('clothing:equipped', { slot: 'torso', item: torso })
    },
  }
}

export interface InventoryPanel {
  readonly open: boolean
  toggle(): void
  close(): void
  /** Refreshes the panel and the small counter that is always on screen. */
  update(): void
}

export function createInventoryPanel(inventory: Inventory): InventoryPanel {
  const counter = document.createElement('div')
  counter.className = 'inventory-counter'

  const panel = document.createElement('div')
  panel.className = 'inventory-panel'
  panel.hidden = true
  const title = document.createElement('h2')
  title.textContent = 'Wardrobe & Inventory'
  const stacks = (['computing_tokens', 'mushroom', 'ai_book'] as const).map((item) => {
    const row = document.createElement('div')
    panel.append(row)
    return { item, row }
  })
  const vest = document.createElement('button')
  vest.type = 'button'
  vest.addEventListener('click', () => {
    inventory.toggleVest()
    // Otherwise the game keys would keep going to the button.
    vest.blur()
  })
  const hint = document.createElement('small')
  hint.textContent = 'Enter / A: wear or remove · I / D-pad Down: close'
  panel.prepend(title)
  panel.append(vest, hint)
  document.body.append(counter, panel)

  return {
    get open() {
      return !panel.hidden
    },
    toggle() {
      panel.hidden = !panel.hidden
    },
    close() {
      panel.hidden = true
    },
    update() {
      const { counts, ownsVest, torso } = inventory
      setText(counter, `🪙 ${counts.computing_tokens}   🍄 ${counts.mushroom}`)
      if (panel.hidden) return
      for (const { item, row } of stacks) setText(row, `${ITEM_NAMES[item]}: ${counts[item]}`)
      const status = !ownsVest ? 'not found yet' : torso === 'default' ? 'wear' : 'worn, remove'
      setText(vest, `Torso: ${ITEM_NAMES.patagonia_vest} (${status})`)
      vest.disabled = !ownsVest
    },
  }
}

function setText(element: HTMLElement, text: string): void {
  if (element.textContent !== text) element.textContent = text
}

/** Something the interact button could do right now. The closest one wins. */
export interface Interaction {
  /** Meters from the player. */
  distance: number
  prompt: string
  run(): void
}

const PICKUP_DISTANCE = 2.5
const DROP_COLORS: Readonly<Record<ItemId, number>> = {
  computing_tokens: 0xffd24a,
  mushroom: 0xff5a4a,
  ai_book: 0x5aa0ff,
  patagonia_vest: PATAGONIA_GREEN,
}
const HOVER_HEIGHT = 0.9
const BEAM_HEIGHT = 2.6

interface Drop extends GroundPoint {
  item: ItemId
  amount: number
  object: THREE.Group
}

export interface WorldDrops {
  /** Spins the drops. */
  update(dt: number): void
  /** Picking up the closest drop in reach, if there is one. */
  interaction(player: GroundPoint): Interaction | undefined
}

/** Glowing items on the ground. They appear on `item:dropped` and leave with `item:picked`. */
export function createWorldDrops(scene: THREE.Scene): WorldDrops {
  const drops = new Set<Drop>()

  eventBus.on('item:dropped', ({ item, amount, x, z }) => {
    const object = createDropObject(DROP_COLORS[item])
    object.position.set(x, getElevation(x, z), z)
    scene.add(object)
    drops.add({ item, amount, x, z, object })
  })

  return {
    update(dt) {
      for (const { object } of drops) object.rotation.y += dt * 1.8
    },
    interaction(player) {
      let closest: Drop | undefined
      let distance = PICKUP_DISTANCE
      for (const drop of drops) {
        const away = Math.hypot(drop.x - player.x, drop.z - player.z)
        if (away > distance) continue
        closest = drop
        distance = away
      }
      if (!closest) return undefined
      const drop = closest
      return {
        distance,
        prompt: `Press F / Y to pick up ${ITEM_NAMES[drop.item]}`,
        run: () => pickUp(drop),
      }
    },
  }

  function pickUp(drop: Drop) {
    if (!drops.delete(drop)) return
    scene.remove(drop.object)
    drop.object.traverse((child) => {
      if (!(child instanceof THREE.Mesh)) return
      child.geometry.dispose()
      child.material.dispose()
    })
    eventBus.emit('item:picked', { item: drop.item, amount: drop.amount })
  }
}

/** Unlit materials make it glow, without the cost of a real light. */
function createDropObject(color: number): THREE.Group {
  const object = new THREE.Group()
  const item = new THREE.Mesh(
    new THREE.BoxGeometry(0.45, 0.5, 0.2),
    new THREE.MeshBasicMaterial({ color }),
  )
  item.position.y = HOVER_HEIGHT
  const beam = new THREE.Mesh(
    new THREE.CylinderGeometry(0.4, 0.55, BEAM_HEIGHT, 12, 1, true),
    new THREE.MeshBasicMaterial({
      color,
      transparent: true,
      opacity: 0.3,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
    }),
  )
  beam.position.y = BEAM_HEIGHT / 2
  object.add(item, beam)
  return object
}
