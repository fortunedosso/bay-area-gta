export const ORIGIN = { lat: 37.8005, lon: -122.4105 }

/** Local ground position in meters: +x is east, -z is north. */
export interface GroundPoint {
  x: number
  z: number
}

// WGS84 series expansion for the length of a degree at the origin's latitude.
const phi = (ORIGIN.lat * Math.PI) / 180
const METERS_PER_DEG_LAT = 111132.92 - 559.82 * Math.cos(2 * phi) + 1.175 * Math.cos(4 * phi)
const METERS_PER_DEG_LON = 111412.84 * Math.cos(phi) - 93.5 * Math.cos(3 * phi)

export function project(lat: number, lon: number): GroundPoint {
  return {
    x: (lon - ORIGIN.lon) * METERS_PER_DEG_LON,
    z: -(lat - ORIGIN.lat) * METERS_PER_DEG_LAT,
  }
}
