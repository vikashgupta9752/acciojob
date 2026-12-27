import { env } from '../config/env.js';

const EARTH_RADIUS_KM = 6371;

function toRadians(deg: number): number {
  return (deg * Math.PI) / 180;
}

/**
 * Great-circle Haversine distance in kilometers.
 */
export function calculateDistanceKm(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number
): number {
  const dLat = toRadians(lat2 - lat1);
  const dLng = toRadians(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRadians(lat1)) *
      Math.cos(toRadians(lat2)) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_KM * c;
}

export interface EtaInput {
  orderStatus: string;
  riderLat: number | null;
  riderLng: number | null;
  restaurantLat: number;
  restaurantLng: number;
  deliveryLat: number;
  deliveryLng: number;
  speedKmh?: number;
}

/**
 * Estimates delivery ETA in minutes from live rider/restaurant/customer coordinates.
 * Includes realistic prep/pickup buffers depending on current order lifecycle state.
 */
export function calculateEtaMinutes(input: EtaInput): number | null {
  const speed = input.speedKmh ?? env.AVG_DELIVERY_SPEED_KMH;
  const {
    orderStatus,
    riderLat,
    riderLng,
    restaurantLat,
    restaurantLng,
    deliveryLat,
    deliveryLng,
  } = input;

  if (orderStatus === 'DELIVERED' || orderStatus === 'CANCELLED') {
    return 0;
  }

  const restaurantToCustomerKm = calculateDistanceKm(
    restaurantLat,
    restaurantLng,
    deliveryLat,
    deliveryLng
  );

  // Before pickup, include rider->restaurant leg (if assigned) plus restaurant->customer leg
  if (riderLat !== null && riderLng !== null) {
    if (orderStatus === 'PICKED_UP') {
      const remainingKm = calculateDistanceKm(riderLat, riderLng, deliveryLat, deliveryLng);
      const travelMinutes = (remainingKm / speed) * 60;
      return Math.max(1, Math.round(travelMinutes));
    }

    const riderToRestaurantKm = calculateDistanceKm(
      riderLat,
      riderLng,
      restaurantLat,
      restaurantLng
    );
    const totalKm = riderToRestaurantKm + restaurantToCustomerKm;
    const pickupBufferMin = orderStatus === 'READY' ? 3 : 8;
    return Math.max(1, Math.round((totalKm / speed) * 60 + pickupBufferMin));
  }

  // No rider assigned yet: estimate prep + dispatch buffer + restaurant->customer travel
  const prepAndDispatchBufferMin =
    orderStatus === 'PLACED' ? 15 : orderStatus === 'ACCEPTED' ? 10 : 5;
  return Math.max(
    1,
    Math.round((restaurantToCustomerKm / speed) * 60 + prepAndDispatchBufferMin)
  );
}
