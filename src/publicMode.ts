/**
 * EarthQuake Map (public distribution build) feature switches.
 *
 * This copy is intentionally separated from the private QuakeMap build.
 * Features that amount to an independent earthquake-motion forecast for a
 * specific place are disabled here:
 * - nationwide grid expansion with locally estimated intensity
 * - synthesized EEW warning areas / synthesized detail points
 * - address/GPS based arrival countdown and predicted intensity
 *
 * Official JMA announcement content, P/S wavefront circles, arrived /
 * not-arrived indication, observed intensity, and tsunami announcements
 * remain enabled. The underlying calculation code is retained so the
 * private and public builds do not drift apart unnecessarily.
 */
export const PUBLIC_DISTRIBUTION = true;

export const PUBLIC_FEATURES = {
  gridExpansion: false,
  synthesizedEewAreas: false,
  synthesizedDetailPoints: false,
  locationArrival: false,
  locationPredictedIntensity: false,
  dmdataRelay: false,
  serverProxy: false,
} as const;
