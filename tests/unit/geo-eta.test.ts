import { describe, expect, it } from 'vitest';
import { calculateDistanceKm, calculateEtaMinutes } from '../../src/utils/geo.js';

describe('Geo & ETA Utilities', () => {
  it('calculates accurate Haversine distance', () => {
    const dist = calculateDistanceKm(30.9, 75.85, 30.945, 75.85);
    expect(dist).toBeGreaterThan(4.5);
    expect(dist).toBeLessThan(5.5);
  });

  it('computes realistic ETA from live rider coordinates', () => {
    const etaPickedUp = calculateEtaMinutes({
      orderStatus: 'PICKED_UP',
      riderLat: 30.9,
      riderLng: 75.85,
      restaurantLat: 30.89,
      restaurantLng: 75.84,
      deliveryLat: 30.945, // ~5km away
      deliveryLng: 75.85,
      speedKmh: 25,
    });
    expect(etaPickedUp).toBeGreaterThanOrEqual(10);
    expect(etaPickedUp).toBeLessThanOrEqual(15);
  });

  it('returns 0 ETA for DELIVERED orders', () => {
    expect(
      calculateEtaMinutes({
        orderStatus: 'DELIVERED',
        riderLat: 30.9,
        riderLng: 75.85,
        restaurantLat: 30.9,
        restaurantLng: 75.85,
        deliveryLat: 30.9,
        deliveryLng: 75.85,
      })
    ).toBe(0);
  });
});
