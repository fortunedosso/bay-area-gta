import * as THREE from 'three'
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js'
import { ROAD_Y } from './cityBuilder.ts'
import { CAR, vehicleForward, type VehicleState } from './vehicle.ts'

const PAINT = 0xd8321f
const TRIM = 0x17191d
const GLASS = 0x1f2c38
const HEADLIGHT = 0xfff6d8
const TAILLIGHT = 0xff2a1a
const TIRE = 0x15161a
const RIM = 0xc4c9d0

export interface CarMesh {
  object: THREE.Object3D
  /** Copies the simulation state onto the meshes. */
  sync(state: VehicleState): void
}

/** A low-poly coupe in two draw calls: the body, and four instanced wheels. */
export function createCarMesh(): CarMesh {
  const object = new THREE.Group()
  object.name = 'car'
  const material = new THREE.MeshLambertMaterial({ vertexColors: true })
  const wheels = new THREE.InstancedMesh(createWheelGeometry(), material, 4)
  // The bounds would go stale as the wheels move, and the car is nearly always in view.
  wheels.frustumCulled = false
  object.add(new THREE.Mesh(createBodyGeometry(), material), wheels)

  const up = new THREE.Vector3()
  const forward = new THREE.Vector3()
  const right = new THREE.Vector3()
  const back = new THREE.Vector3()
  const basis = new THREE.Matrix4()
  const wheel = new THREE.Object3D()
  wheel.rotation.order = 'YXZ'

  return {
    object,
    sync(state) {
      const { x, z } = vehicleForward(state)
      up.set(state.up.x, state.up.y, state.up.z)
      forward.set(x, 0, z).projectOnPlane(up).normalize()
      right.crossVectors(forward, up)
      basis.makeBasis(right, up, back.copy(forward).negate())
      object.quaternion.setFromRotationMatrix(basis)
      // Roads are drawn slightly above the terrain, and the tires should rest on the road.
      object.position.set(state.x, state.y + ROAD_Y, state.z)

      for (let i = 0; i < 4; i++) {
        const isFront = i < 2
        const side = i % 2 === 0 ? -1 : 1
        wheel.position.set(
          (side * CAR.trackWidth) / 2,
          CAR.wheelRadius,
          ((isFront ? -1 : 1) * CAR.wheelBase) / 2,
        )
        wheel.rotation.set(-state.wheelSpin, isFront ? -state.steerAngle : 0, 0)
        wheel.updateMatrix()
        wheels.setMatrixAt(i, wheel.matrix)
      }
      wheels.instanceMatrix.needsUpdate = true
    },
  }
}

/** One cross-section of a hull: a trapezoid at a given distance along the car. */
export interface Station {
  z: number
  bottom: number
  top: number
  bottomHalfWidth: number
  topHalfWidth: number
}

/** The car points along -z and stands on y = 0. */
function createBodyGeometry(): THREE.BufferGeometry {
  const station = (
    z: number,
    bottom: number,
    top: number,
    bottomHalfWidth: number,
    topHalfWidth: number,
  ): Station => ({ z, bottom, top, bottomHalfWidth, topHalfWidth })

  return mergeAndDispose([
    // Lower body: low nose, rising waistline, short raised tail.
    loft(PAINT, [
      station(-2.2, 0.3, 0.5, 0.74, 0.66),
      station(-1.95, 0.24, 0.62, 0.87, 0.78),
      station(-0.75, 0.22, 0.8, 0.91, 0.83),
      station(1.3, 0.22, 0.88, 0.91, 0.84),
      station(2.05, 0.28, 0.92, 0.88, 0.8),
      station(2.18, 0.36, 0.86, 0.82, 0.76),
    ]),
    // Glasshouse: raked windshield and a fastback rear window.
    loft(GLASS, [
      station(-0.85, 0.74, 0.79, 0.76, 0.74),
      station(-0.05, 0.78, 1.24, 0.79, 0.58),
      station(0.75, 0.8, 1.24, 0.79, 0.58),
      station(1.75, 0.82, 0.92, 0.76, 0.72),
    ]),
    loft(PAINT, [
      station(-0.12, 1.21, 1.26, 0.64, 0.6),
      station(0.3, 1.21, 1.3, 0.64, 0.58),
      station(0.85, 1.2, 1.26, 0.64, 0.59),
    ]),
    // Splitter, side skirts and diffuser in one dark slab.
    box(TRIM, 1.72, 0.1, 4.3, 0, 0.23, 0),
    box(TRIM, 1.5, 0.05, 0.28, 0, 1.0, 2.05),
    box(TRIM, 0.06, 0.12, 0.12, -0.55, 0.94, 2.05),
    box(TRIM, 0.06, 0.12, 0.12, 0.55, 0.94, 2.05),
    box(HEADLIGHT, 0.36, 0.08, 0.12, -0.5, 0.5, -2.16),
    box(HEADLIGHT, 0.36, 0.08, 0.12, 0.5, 0.5, -2.16),
    box(TAILLIGHT, 1.4, 0.08, 0.06, 0, 0.74, 2.17),
  ])
}

function createWheelGeometry(): THREE.BufferGeometry {
  const tire = new THREE.CylinderGeometry(CAR.wheelRadius, CAR.wheelRadius, 0.26, 16)
  // Few sides, so the wheel visibly turns.
  const rim = new THREE.CylinderGeometry(0.21, 0.21, 0.28, 5)
  return mergeAndDispose(
    [paint(tire, TIRE), paint(rim, RIM)].map((geometry) => geometry.rotateZ(Math.PI / 2)),
  )
}

/** Flat-shaded hull through a row of cross-sections, ordered front to back. */
export function loft(color: number, stations: Station[]): THREE.BufferGeometry {
  const rings = stations.map(({ z, bottom, top, bottomHalfWidth, topHalfWidth }) => [
    [-bottomHalfWidth, bottom, z],
    [bottomHalfWidth, bottom, z],
    [topHalfWidth, top, z],
    [-topHalfWidth, top, z],
  ])
  const positions: number[] = []
  const addQuad = (a: number[], b: number[], c: number[], d: number[]) =>
    positions.push(...a, ...b, ...c, ...a, ...c, ...d)

  for (let i = 1; i < rings.length; i++) {
    const front = rings[i - 1]
    const rear = rings[i]
    for (let k = 0; k < 4; k++) {
      const next = (k + 1) % 4
      addQuad(rear[k], front[k], front[next], rear[next])
    }
  }
  const nose = rings[0]
  const tail = rings[rings.length - 1]
  addQuad(nose[3], nose[2], nose[1], nose[0])
  addQuad(tail[0], tail[1], tail[2], tail[3])

  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
  geometry.computeVertexNormals()
  return paint(geometry, color)
}

function box(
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

/** Gives every part the same attributes, position, normal and color, so they can be merged. */
export function paint(source: THREE.BufferGeometry, hex: number): THREE.BufferGeometry {
  const geometry = source.index ? source.toNonIndexed() : source
  if (geometry !== source) source.dispose()
  geometry.deleteAttribute('uv')
  const color = new THREE.Color(hex)
  const colors = new Float32Array(geometry.getAttribute('position').count * 3)
  for (let i = 0; i < colors.length; i += 3) color.toArray(colors, i)
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3))
  return geometry
}

export function mergeAndDispose(geometries: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const merged = mergeGeometries(geometries)
  for (const geometry of geometries) geometry.dispose()
  return merged
}
