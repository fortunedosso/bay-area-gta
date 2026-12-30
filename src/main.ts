import './style.css'
import * as THREE from 'three'
import { createCarMesh } from './carMesh.ts'
import { createChaseCamera } from './chaseCamera.ts'
import { createCityGroup, loadCityData, type CityData } from './cityBuilder.ts'
import { createBuildingCollider } from './collision.ts'
import { loadElevation } from './elevation.ts'
import { createHud } from './hud.ts'
import { createGameInput, showGamepadBadge } from './input.ts'
import { createPlayerMesh } from './player.ts'
import { createRaceMode } from './race.ts'
import { createSession } from './session.ts'
import { createTerrainMesh } from './terrain.ts'

/** Warm sunset haze. The fog shares it, so distant buildings melt into the sky. */
const HAZE_COLOR = 0xe6c3a3
/** Subtle coastal fog: about 5% at 250 m, 20% at 500 m and 55% at 1 km. */
const FOG_DENSITY = 0.0009
/** Longest frame to simulate, in seconds, so the car does not leap after a stall or tab switch. */
const MAX_FRAME_TIME = 0.1

const app = document.querySelector<HTMLDivElement>('#app')!

const renderer = new THREE.WebGLRenderer({ antialias: true })
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
renderer.setSize(window.innerWidth, window.innerHeight)
app.append(renderer.domElement)

const scene = new THREE.Scene()
scene.background = new THREE.Color(HAZE_COLOR)
scene.fog = new THREE.FogExp2(HAZE_COLOR, FOG_DENSITY)

const camera = new THREE.PerspectiveCamera(55, window.innerWidth / window.innerHeight, 1, 5000)
camera.position.set(350, 380, 650)

// Golden hour: a low amber sun over the Pacific, with cool skylight filling the shaded walls.
scene.add(new THREE.HemisphereLight(0xb9c6e6, 0x8a705c, 2.3))
const sun = new THREE.DirectionalLight(0xffb46b, 2.8)
sun.position.set(-800, 320, 250)
scene.add(sun)

showGamepadBadge()

window.addEventListener('resize', () => {
  camera.aspect = window.innerWidth / window.innerHeight
  camera.updateProjectionMatrix()
  renderer.setSize(window.innerWidth, window.innerHeight)
})

/** Set once the city has loaded, so nothing can start out inside a building. */
let updateGame: ((dt: number) => void) | undefined
let previousTime = performance.now()

renderer.setAnimationLoop((time) => {
  const dt = Math.min(Math.max((time - previousTime) / 1000, 0), MAX_FRAME_TIME)
  previousTime = time
  updateGame?.(dt)
  renderer.render(scene, camera)
})

try {
  await loadElevation()
  scene.add(createTerrainMesh())
  const cityData = await loadCityData()
  scene.add(createCityGroup(cityData))
  updateGame = startGame(cityData)
  console.info(`City loaded: ${cityData.buildings.length} buildings, ${cityData.roads.length} roads`)
} catch (error) {
  console.error(error)
  const message = document.createElement('p')
  message.className = 'load-error'
  message.textContent = 'Could not load the city map. See the browser console for details.'
  app.append(message)
}

/** Puts the player, the car and the HUD in the world and returns their per-frame update. */
function startGame(cityData: CityData): (dt: number) => void {
  const input = createGameInput()
  const session = createSession(createBuildingCollider(cityData.buildings))
  const { vehicle, player } = session
  const car = createCarMesh()
  const person = createPlayerMesh()
  const chaseCamera = createChaseCamera(camera)
  const hud = createHud(cityData)
  // Parked for now: call race.start() from a street trigger to begin the checkpoint race.
  const race = createRaceMode(scene)
  scene.add(car.object, person.object)
  chaseCamera.snap(player, session.mode)

  return (dt) => {
    const request = input.poll()
    if (request.reset) {
      session.reset()
      race.restart()
    }
    session.step(request, chaseCamera.heading, dt)
    race.update(vehicle, dt)

    const driving = session.mode === 'driving'
    const target = driving ? vehicle : player
    if (request.reset) chaseCamera.snap(target, session.mode)
    chaseCamera.update(target, session.mode, request.camera, dt)
    car.sync(vehicle)
    person.object.visible = !driving
    person.sync(player)
    hud.update(session, race.state)
  }
}
