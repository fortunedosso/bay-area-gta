import type { ItemId, Torso } from './inventory.ts'
import type { NpcKind } from './npc.ts'

/** Everything the game systems tell each other about, and what comes along with it. */
export interface GameEvents {
  'npc:defeated': { id: string; kind: NpcKind; x: number; z: number }
  /** Something should appear on the ground. */
  'item:dropped': { item: ItemId; amount: number; x: number; z: number }
  /** The player received something, from the ground or as a gift. */
  'item:picked': { item: ItemId; amount: number }
  'clothing:equipped': { slot: 'torso'; item: Torso }
  'dialogue:show': { speaker: string; text: string }
  /** Somebody scared a Waymo from this position. The payload is reused, so copy what you keep. */
  'waymo:harassed': { id: string; source: 'chaser' | 'bat' | 'car'; x: number; z: number }
  /**
   * `id` ran into `victim` here. They can be 'player-car' and 'player'. The payload is reused, so
   * copy what you keep.
   */
  'npc:knocked_down': { id: string; victim: string; x: number; z: number }
}

type Handler<K extends keyof GameEvents> = (payload: GameEvents[K]) => void

export interface EventBus {
  /** Returns a function that removes the handler again. */
  on<K extends keyof GameEvents>(type: K, handler: Handler<K>): () => void
  off<K extends keyof GameEvents>(type: K, handler: Handler<K>): void
  emit<K extends keyof GameEvents>(type: K, payload: GameEvents[K]): void
}

export function createEventBus(): EventBus {
  const handlers: { [K in keyof GameEvents]: Set<Handler<K>> } = {
    'npc:defeated': new Set(),
    'item:dropped': new Set(),
    'item:picked': new Set(),
    'clothing:equipped': new Set(),
    'dialogue:show': new Set(),
    'waymo:harassed': new Set(),
    'npc:knocked_down': new Set(),
  }

  return {
    on(type, handler) {
      handlers[type].add(handler)
      return () => handlers[type].delete(handler)
    },
    off(type, handler) {
      handlers[type].delete(handler)
    },
    emit(type, payload) {
      // Copied, so handlers may subscribe or unsubscribe while they run.
      for (const handler of [...handlers[type]]) handler(payload)
    },
  }
}

export const eventBus: EventBus = createEventBus()
