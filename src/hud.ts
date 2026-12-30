import type { CityData } from './cityBuilder.ts'
import { eventBus } from './events.ts'
import type { GroundPoint } from './geo.ts'
import { CHECKPOINTS, nextCheckpoint, RACE_SECONDS, type RaceState } from './race.ts'
import type { Session } from './session.ts'
import { forwardSpeed, MPH_PER_METER_PER_SECOND, vehicleForward, type VehiclePose } from './vehicle.ts'

/** Seconds left at which the clock turns red. */
const LOW_TIME = 10
const DIALOGUE_SECONDS = 6
const MAX_DIALOGUE_LINES = 3

/** Side of the square map, in CSS pixels. */
const MAP_SIZE = 180
/** Meters of city shown across the map. */
const MAP_SPAN = 420
const MAP_SCALE = MAP_SIZE / MAP_SPAN
const MAP_COLORS = {
  ground: '#2b2f36',
  building: '#4b515c',
  road: '#aab0ba',
  car: '#ff4a33',
  player: '#ffffff',
  checkpoint: '#35e0ff',
}

export interface Hud {
  /**
   * The race clock and checkpoints only show while a race is given. The corner prompt is the
   * session's own unless another one is given.
   */
  update(session: Session, race: RaceState | undefined, promptText?: string): void
}

/** Speedometer, mini-map, corner prompt and optional race clock, drawn over the 3D view. */
export function createHud(city: CityData): Hud {
  const root = document.createElement('div')
  root.className = 'hud'
  const clock = addText(root, 'hud-clock')
  const message = addText(root, 'hud-message')
  const speed = addText(root, 'hud-speed')
  const prompt = addText(root, 'hud-prompt')
  showDialogue(addText(root, 'hud-dialogue'))
  const miniMap = createMiniMap(city)
  root.append(miniMap.canvas)
  document.body.append(root)

  return {
    update(session, race, promptText = session.prompt) {
      const { mode, vehicle, player } = session
      const mph = Math.round(Math.abs(forwardSpeed(vehicle)) * MPH_PER_METER_PER_SECOND)
      setText(speed, mode === 'driving' ? `${mph} MPH` : '')
      setText(prompt, promptText)
      setText(clock, race ? race.timeLeft.toFixed(1) : '')
      setText(message, race ? raceMessage(race) : '')
      if (race) clock.classList.toggle('low', race.timeLeft < LOW_TIME && race.phase !== 'finished')
      miniMap.draw(vehicle, mode === 'onFoot' ? player : undefined, race && nextCheckpoint(race))
    },
  }
}

/** Adds each spoken line for a few seconds, so people talking at once can all be read. */
function showDialogue(container: HTMLElement): void {
  container.setAttribute('role', 'log')
  eventBus.on('dialogue:show', ({ speaker, text }) => {
    const line = document.createElement('p')
    const name = document.createElement('b')
    name.textContent = `${speaker}: `
    line.append(name, text)
    container.append(line)
    if (container.childElementCount > MAX_DIALOGUE_LINES) container.firstElementChild?.remove()
    window.setTimeout(() => line.remove(), DIALOGUE_SECONDS * 1000)
  })
}

function raceMessage(race: RaceState): string {
  switch (race.phase) {
    case 'ready':
      return `Reach ${CHECKPOINTS.length} checkpoints in ${RACE_SECONDS} seconds. Drive to start.`
    case 'running':
      return `${race.next + 1}/${CHECKPOINTS.length}  ${CHECKPOINTS[race.next].name}`
    case 'finished': {
      const time = (RACE_SECONDS - race.timeLeft).toFixed(1)
      return `Finished in ${time} s (best ${race.bestTime?.toFixed(1)} s). Press R to race again.`
    }
    case 'timeUp':
      return 'Time up. Press R to try again.'
  }
}

function addText(parent: HTMLElement, className: string): HTMLElement {
  const element = document.createElement('div')
  element.className = className
  parent.append(element)
  return element
}

/** Skips unchanged text, so the browser has no layout work on most frames. */
function setText(element: HTMLElement, text: string): void {
  if (element.textContent !== text) element.textContent = text
}

interface MiniMap {
  canvas: HTMLCanvasElement
  /** Centered on the player when on foot, otherwise on the car. */
  draw(car: VehiclePose, player: VehiclePose | undefined, checkpoint: GroundPoint | undefined): void
}

/** North-up map centered on the user. The city is drawn once, then copied every frame. */
function createMiniMap(city: CityData): MiniMap {
  const pixelRatio = Math.min(window.devicePixelRatio, 2)
  const canvas = document.createElement('canvas')
  canvas.className = 'hud-map'
  canvas.width = canvas.height = MAP_SIZE * pixelRatio
  const context = get2dContext(canvas)
  const background = drawCityMap(city, MAP_SCALE * pixelRatio)

  return {
    canvas,
    draw(car, player, checkpoint) {
      const center = player ?? car
      context.setTransform(1, 0, 0, 1, 0, 0)
      context.fillStyle = MAP_COLORS.ground
      context.fillRect(0, 0, canvas.width, canvas.height)
      context.drawImage(
        background.canvas,
        canvas.width / 2 - (center.x - background.minX) * background.scale,
        canvas.height / 2 - (center.z - background.minZ) * background.scale,
      )

      context.setTransform(pixelRatio, 0, 0, pixelRatio, canvas.width / 2, canvas.height / 2)
      if (checkpoint) {
        // A checkpoint beyond the map is shown at its edge, to point the way.
        const x = (checkpoint.x - center.x) * MAP_SCALE
        const y = (checkpoint.z - center.z) * MAP_SCALE
        const shrink = Math.min(1, (MAP_SIZE / 2 - 9) / Math.max(Math.abs(x), Math.abs(y), 1))
        context.strokeStyle = MAP_COLORS.checkpoint
        context.lineWidth = 3
        context.beginPath()
        context.arc(x * shrink, y * shrink, 6, 0, Math.PI * 2)
        context.stroke()
      }

      drawMarker(car, center, MAP_COLORS.car)
      if (player) drawMarker(player, center, MAP_COLORS.player)
    },
  }

  /** A dot with a tick that shows which way it faces. */
  function drawMarker(marker: VehiclePose, center: GroundPoint, color: string) {
    const x = (marker.x - center.x) * MAP_SCALE
    const y = (marker.z - center.z) * MAP_SCALE
    const forward = vehicleForward(marker)
    context.fillStyle = context.strokeStyle = color
    context.lineWidth = 2.5
    context.beginPath()
    context.moveTo(x, y)
    context.lineTo(x + forward.x * 10, y + forward.z * 10)
    context.stroke()
    context.beginPath()
    context.arc(x, y, 4.5, 0, Math.PI * 2)
    context.fill()
  }
}

interface CityMap {
  canvas: HTMLCanvasElement
  minX: number
  minZ: number
  /** Pixels per meter. */
  scale: number
}

function drawCityMap({ buildings, roads }: CityData, scale: number): CityMap {
  let minX = Infinity
  let minZ = Infinity
  let maxX = -Infinity
  let maxZ = -Infinity
  for (const points of [...buildings.map((b) => b.footprint), ...roads.map((r) => r.path)]) {
    for (const { x, z } of points) {
      minX = Math.min(minX, x)
      minZ = Math.min(minZ, z)
      maxX = Math.max(maxX, x)
      maxZ = Math.max(maxZ, z)
    }
  }

  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.ceil((maxX - minX) * scale))
  canvas.height = Math.max(1, Math.ceil((maxZ - minZ) * scale))
  const context = get2dContext(canvas)
  context.scale(scale, scale)
  context.translate(-minX, -minZ)

  context.fillStyle = MAP_COLORS.building
  for (const { footprint } of buildings) {
    context.beginPath()
    for (const { x, z } of footprint) context.lineTo(x, z)
    context.fill()
  }

  context.strokeStyle = MAP_COLORS.road
  context.lineCap = context.lineJoin = 'round'
  for (const { path, width } of roads) {
    context.lineWidth = width
    context.beginPath()
    for (const { x, z } of path) context.lineTo(x, z)
    context.stroke()
  }
  return { canvas, minX, minZ, scale }
}

function get2dContext(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  const context = canvas.getContext('2d')
  if (!context) throw new Error('Canvas 2D is not available')
  return context
}
