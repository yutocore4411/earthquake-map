import { memo } from "react";

interface QuakeLegendProps {
  maxScale: number | null;
}

const LEGEND_ITEMS = [
  { scale: 10, label: "1", cls: "", colorCls: "i1" },
  { scale: 20, label: "2", cls: "", colorCls: "i2" },
  { scale: 30, label: "3", cls: "", colorCls: "i3" },
  { scale: 40, label: "4", cls: "", colorCls: "i4" },
  { scale: 45, label: "5", cls: "leg-under", colorCls: "i5m" },
  { scale: 50, label: "5", cls: "leg-over", colorCls: "i5p" },
  { scale: 55, label: "6", cls: "leg-under", colorCls: "i6m" },
  { scale: 60, label: "6", cls: "leg-over", colorCls: "i6p" },
  { scale: 70, label: "7", cls: "", colorCls: "i7" },
] as const;

export const QuakeLegend = memo(function QuakeLegend({ maxScale }: QuakeLegendProps) {
  const effectiveMax = maxScale && maxScale >= 10 ? maxScale : 70;
  const visibleItems = LEGEND_ITEMS.filter((item) => item.scale <= effectiveMax);
  const gridStyle = { gridTemplateColumns: `repeat(${visibleItems.length}, 25px)` };
  return (
    <section className="legend" aria-label="震度凡例">
      <div className="legend-row" style={gridStyle}>
        {visibleItems.map((item) => (
          <span key={item.scale} className={item.cls || undefined}>
            {item.label}
          </span>
        ))}
      </div>
      <div className="legend-colors" style={gridStyle}>
        {visibleItems.map((item) => (
          <i key={item.scale} className={item.colorCls} />
        ))}
      </div>
    </section>
  );
});
