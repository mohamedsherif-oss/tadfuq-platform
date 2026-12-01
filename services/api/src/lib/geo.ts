// Approximate location for sign-in records: the nearest Egyptian city to the
// browser's coordinates. Coordinates themselves are not stored.
const CITIES: [string, number, number][] = [
  ['Cairo', 30.044, 31.236], ['Giza', 30.013, 31.209], ['New Cairo', 30.03, 31.47], ['6th of October', 29.97, 30.94],
  ['Alexandria', 31.2, 29.918], ['Port Said', 31.265, 32.302], ['Suez', 29.967, 32.55], ['Ismailia', 30.604, 32.272],
  ['Mansoura', 31.04, 31.378], ['Tanta', 30.786, 31.0], ['Zagazig', 30.587, 31.502], ['Damietta', 31.417, 31.815],
  ['10th of Ramadan', 30.29, 31.75], ['Beni Suef', 29.074, 31.097], ['Minya', 28.11, 30.75], ['Assiut', 27.18, 31.18],
  ['Sohag', 26.556, 31.695], ['Luxor', 25.687, 32.639], ['Aswan', 24.089, 32.899], ['Hurghada', 27.257, 33.811],
  ['Sharm El Sheikh', 27.915, 34.33],
];

export function approxLocation(lat: number, lng: number): string {
  let best = CITIES[0], bestD = Infinity;
  for (const c of CITIES) {
    const d = (c[1] - lat) ** 2 + (c[2] - lng) ** 2;
    if (d < bestD) { best = c; bestD = d; }
  }
  return bestD > 9 ? 'Outside Egypt' : `${best[0]}, Egypt`;
}
