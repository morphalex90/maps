// Places the tests look at. Drives are stretches of road [x1, z1, x2, z2] in meters from `at`
// (x = east, z = south); `low` starts in a trench, `y` is the height the car must end at (± 1 m), `jolt` a stricter limit than usual.
export const CASES = [
  { name: 'london', at: [51.5085, -0.116] },
  { name: 'nyc', at: [40.7075, -73.999] },
  { name: 'la', at: [34.056, -118.2468] },
  { name: 'tokyo', at: [35.6595, 139.7005] },
  { name: 'milan', at: [45.486, 9.204], drives: [
    { line: [-384.3, -935.8, -399.8, -912.5], low: true },
    { line: [-208.1, -809, -195.5, -835.2], low: true },
    { line: [1279.9, -1356.4, 1284.9, -1378], low: true },
  ] },
  { name: 'bologna', at: [44.4949, 11.3426] },
  { name: 'bologna-nord', at: [44.5205, 11.289], drives: [
    { line: [377, 286, 358, 350], low: true }, // Via del Triumvirato, under eight railway bridges at a tile edge
  ] },
  { name: 'bologna-gobetti', at: [44.51434, 11.33806], drives: [
    { line: [70, 61, 11, 7], y: 39.4 }, // Via Gobetti, on the ground above the tunnel of the same course
  ] },
  { name: 'paris', at: [48.8606, 2.3376] },
  { name: 'venice', at: [45.4375, 12.3358] },
  { name: 'pianoro', at: [44.3779344, 11.3402009], drives: [
    { line: [95, 28, -29, -9], y: 160.4 }, // Via del Fiffo, under the railway
    { line: [-90, -26, 29, 8], y: 161.1 },
    { line: [-10, 40, -10, -30], y: 165.6 }, // and across the ground above it
    { line: [-8, -950.2, -42.5, -950.6], y: 166.1 }, // Via Nazionale, dipping under the railway
  ] },
  { name: 'rastignano', at: [44.4463635, 11.3582182], drives: [
    { line: [9, -13, 16.5, 36], y: 102.7 }, // Via Andrea Costa, a "tunnel" below nothing but a bridge
    { line: [22, 35.5, -55, 81.7], y: 106.3 }, // SP65VAR, over it
  ] },
  { name: 'roma', at: [41.91, 12.53], drives: [
    { line: [159, 757, 176.5, 730], y: 26.5 }, // into a tunnel beside a wider street that stays up
  ] },
  { name: 'positano', at: [40.628, 14.485], drives: [
    { line: [-440, -215, -419, -219], y: 210.3 }, // SS163 on the cliff, across a tile edge
  ] },
  { name: 'torino-sud', at: [45.023, 7.65] }, // a hole in the elevation data
  { name: 'livorno', at: [43.55, 10.31] }, // harbour and moats across a tile edge
  { name: 'dijon', at: [47.322, 5.041], drives: [
    { line: [889, 971, 937, 962] }, // dips under two railway bridges
  ] },
  { name: 'lille', at: [50.637, 3.063], drives: [
    { line: [175.4, -279, 175.8, -285.7], low: true, y: 26.2 }, // a ramp beside a deeper tunnel
  ] },
  { name: 'mainz', at: [49.999, 8.273] }, // a ditch in the elevation data along 50° N
  { name: 'duesseldorf', at: [51.225, 6.776] }, // a bridge that starts right on a tile edge
  { name: 'ulm', at: [48.398, 9.991] }, // a tram and a road on one bridge
  { name: 'barcelona', at: [41.40741, 2.12218], drives: [
    { line: [12.9, -16.7, -24, 20.7], jolt: 0.4 }, // Ronda de Dalt in its trench, close beside the street above
  ] },
  { name: 'aranda', at: [41.67624, -3.6937], drives: [
    { line: [3, -7.5, -20, 0], jolt: 0.25 }, // one of several ramps that join the same straight stretch of an embankment
  ] },
  { name: 'oviedo', at: [43.3653, -5.84251], drives: [
    { line: [-56, 8.4, -20, -0.5], y: 208.6 }, // down a street through a low building, not over its roof
  ] },
  { name: 'valencia', at: [39.466, -0.374] }, // an archway across a tile edge
  { name: 'tenerife', at: [28.064, -16.711] }, // two bridges that part right where they leave the ground
  { name: 'lyon', at: [45.764, 4.8357], drives: [
    { line: [-706, -1037, -608, -1026], low: true, y: 182.4 }, // Tunnel de la Croix-Rousse, far below the hill
    { line: [-192, -983, -80, -972], low: true, y: 183.6 }, // across a tile edge underground
    { line: [431, -343, 426, -389], low: true }, // a ramp across a tile edge
  ] },
  { name: 'la-bridges', at: [34.056, -118.248], measure: false, drives: [
    { line: [-62.4, -404.5, -69.3, -418.3] },
    { line: [-384.5, -209, -349.4, -181.5] },
    { line: [248.8, -365.2, 215.6, -326.4] },
  ] },
  { name: 'waterloo-bridge', at: [51.5045, -0.113], measure: false, drives: [
    { line: [-81.1, -107.6, -135, -203.2] },
    { line: [-163.7, -257.8, -294.9, -492.6] },
  ] },
];
