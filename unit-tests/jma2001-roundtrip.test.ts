import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  JMA2001_DEPTHS,
  JMA2001_DISTS,
  lookupJma2001Times,
  lookupJma2001WaveFront,
} from "../src/data/jma2001.js";

describe("JMA2001 順逆ラウンドトリップ精度検証", () => {
  it("極浅発（b微小）〜深発（0〜700km）と近地〜遠地（0.05〜3000km）のP/S波で元の距離に一致する", () => {
    const testDepths = [
      0, 0.0001, 0.01, 0.5, 1.0, 1.999, 2, 5, 10, 15, 25, 33, 60, 120, 350, 700,
    ];
    const testDists = [
      0.05, 0.5, 1, 1.5, 2, 3, 10, 25, 50, 100, 250, 500, 1000, 1500, 2000, 2500, 3000,
    ];

    for (const depth of testDepths) {
      for (const dist of testDists) {
        const times = lookupJma2001Times(depth, dist);

        const pFront = lookupJma2001WaveFront(depth, times.p, "P");
        assert.ok(pFront !== null, `P波がnullになった: depth=${depth}, dist=${dist}`);
        assert.ok(
          Math.abs(pFront.radiusKm - dist) < 1e-6,
          `P波誤差超過: depth=${depth}, dist=${dist}, got=${pFront.radiusKm}`
        );
        assert.equal(pFront.extrapolated, dist > 2000);

        const sFront = lookupJma2001WaveFront(depth, times.s, "S");
        assert.ok(sFront !== null, `S波がnullになった: depth=${depth}, dist=${dist}`);
        assert.ok(
          Math.abs(sFront.radiusKm - dist) < 1e-6,
          `S波誤差超過: depth=${depth}, dist=${dist}, got=${sFront.radiusKm}`
        );
        assert.equal(sFront.extrapolated, dist > 2000);
      }
    }
  });

  it("JMA2001公式グリッド全点（106深さ × 236距離）のラウンドトリップ誤差が1e-6km未満", () => {
    for (const depth of JMA2001_DEPTHS) {
      for (const dist of JMA2001_DISTS) {
        if (dist === 0) continue;
        const times = lookupJma2001Times(depth, dist);
        const pFront = lookupJma2001WaveFront(depth, times.p, "P");
        const sFront = lookupJma2001WaveFront(depth, times.s, "S");

        assert.ok(pFront !== null && sFront !== null);
        assert.ok(
          Math.abs(pFront.radiusKm - dist) < 1e-6,
          `P波グリッド誤差: depth=${depth}, dist=${dist}, got=${pFront.radiusKm}`
        );
        assert.ok(
          Math.abs(sFront.radiusKm - dist) < 1e-6,
          `S波グリッド誤差: depth=${depth}, dist=${dist}, got=${sFront.radiusKm}`
        );
      }
    }
  });
});
