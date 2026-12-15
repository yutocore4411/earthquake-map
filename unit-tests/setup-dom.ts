// Minimal browser global shim so leaflet module initialization in quakeUtils.ts loads in Node.js unit tests
const g = globalThis as any;
if (typeof g.window === "undefined") {
  g.window = g;
}
if (typeof g.devicePixelRatio === "undefined") {
  g.devicePixelRatio = 1;
}
if (typeof g.screen === "undefined") {
  g.screen = { deviceXDPI: 96, logicalXDPI: 96 };
}
if (typeof g.navigator === "undefined") {
  g.navigator = { userAgent: "node", platform: "linux", maxTouchPoints: 0 };
}
if (typeof g.document === "undefined") {
  g.document = {
    documentElement: { style: {} },
    createElement: () => ({ style: {}, getContext: () => null }),
    getElementsByTagName: () => [],
  };
}
