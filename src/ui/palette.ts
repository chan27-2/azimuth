// Series colours for charts: five muted hues, validated on the app's dark surface for lightness, chroma,
// colour-blind separation and contrast (dataviz validator). Assigned in this order, never cycled; anything
// past five goes into OTHER. Red, amber and green stay reserved for status.
export const SERIES = ["#4a76b8", "#b0743a", "#22907a", "#8268c0", "#8f8a36"];
export const OTHER = "#3a3a3a";
export const seriesColor = (k: number) => SERIES[k] ?? OTHER;
