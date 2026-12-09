export interface LatLng {
  lat: number;
  lng: number;
}

const EARTH_RADIUS_MILES = 3958.8;

/** Great circle distance in miles. */
export function straightLineMiles(a: LatLng, b: LatLng): number {
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_MILES * Math.asin(Math.sqrt(h));
}

/**
 * Drive time estimate, v1 from the brief: straight line distance times a road factor, at an
 * average speed. Rounded to whole minutes, never below 1 for a different place.
 */
export function estimateDriveMinutes(
  home: LatLng,
  place: LatLng,
  options: { road_factor: number; average_mph: number },
): number {
  const miles = straightLineMiles(home, place) * options.road_factor;
  const minutes = (miles / options.average_mph) * 60;
  return miles < 0.05 ? 0 : Math.max(1, Math.round(minutes));
}
