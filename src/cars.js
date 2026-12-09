import { build3000GT, buildGolf4, buildR34 } from './carModel.js';

// Selectable cars. Each spec feeds the vehicle model in car.js; numbers come from the factory
// specifications (power/torque, gearing, mass, dimensions, tyres, drivetrain layout).
// FRONT_SPLIT: share of drive torque sent to the front axle (0 = RWD, 1 = FWD, between = AWD;
// with AWD, torque one axle can't use moves to the other, like a viscous / ATTESA centre coupling).

const G = 9.81;
const kmh = (v) => v / 3.6;
const deg = (d) => (d * Math.PI) / 180;

const RAW = [
  {
    id: '3000gt',
    name: 'Mitsubishi 3000GT VR-4',
    blurb: '3.0 V6 twin-turbo · 320 hp · 6-speed · AWD · 4WS',
    build: build3000GT,
    CYLINDERS: 6,
    MASS: 1725,
    INERTIA: 2750,
    CG_FRONT: 0.99, // ~60/40 front/rear, 2,470 mm wheelbase
    CG_REAR: 1.48,
    CG_HEIGHT: 0.5,
    WHEEL_R: 0.327, // 245/40ZR18
    TYRE_W: 0.245,
    TRACK: 1.56,
    MU_FRONT: 1.02,
    MU_REAR: 1.1,
    GEARS: [3.266, 1.904, 1.241, 0.918, 0.733, 0.589],
    REVERSE_GEAR: 3.153,
    FINAL_DRIVE: 3.872,
    DRIVE_EFF: 0.82,
    FRONT_SPLIT: 0.45,
    IDLE_RPM: 750,
    REDLINE: 7000,
    UPSHIFT_RPM: 6600,
    DOWNSHIFT_RPM: 3000,
    TOP_SPEED: kmh(250), // electronically limited
    TORQUE_CURVE: [[0, 260], [1000, 290], [2000, 380], [2500, 427], [4500, 420], [5500, 400], [6000, 380], [7000, 310]],
    BOOST_SHARE: 0.4,
    SPOOL_TIME: 0.45,
    CD_A: 0.33 * 1.95,
    LIFT_A: 0.15, // downforce coefficient × area (m²)
    BRAKE_FRONT: 0.7,
    MAX_STEER: 0.55,
    REAR_STEER_MAX: deg(1.5), // active four-wheel steering
    NOS_TOP_SPEED: kmh(285),
    HIT_RADIUS: 0.95,
    HIT_OFFSETS: [0.95, -1.55],
  },
  {
    id: 'r34',
    name: 'Nissan Skyline GT-R (R34)',
    blurb: '2.6 RB26DETT twin-turbo I6 · 280 PS · 6-speed · ATTESA AWD · HICAS',
    build: buildR34,
    CYLINDERS: 6,
    MASS: 1560,
    INERTIA: 2450,
    CG_FRONT: 1.2, // 55/45, 2,665 mm wheelbase
    CG_REAR: 1.465,
    CG_HEIGHT: 0.5,
    WHEEL_R: 0.327, // 245/40ZR18
    TYRE_W: 0.245,
    TRACK: 1.48,
    MU_FRONT: 1.04,
    MU_REAR: 1.12,
    GEARS: [3.827, 2.36, 1.685, 1.312, 1.0, 0.793], // Getrag 6-speed
    REVERSE_GEAR: 3.28,
    FINAL_DRIVE: 3.545,
    DRIVE_EFF: 0.82,
    FRONT_SPLIT: 0.15, // ATTESA E-TS: rear-driven, front axle joins in when the rears slip
    IDLE_RPM: 900,
    REDLINE: 8000,
    UPSHIFT_RPM: 7500,
    DOWNSHIFT_RPM: 3600,
    TOP_SPEED: kmh(250), // derestricted (JDM cars were limited to 180 km/h)
    // RB26: 392 N·m at 4,400 rpm, 280 PS (official) at 6,800 rpm; big turbos -> more lag.
    TORQUE_CURVE: [[0, 200], [1500, 240], [3000, 330], [4400, 392], [6000, 375], [6800, 330], [8000, 255]],
    BOOST_SHARE: 0.5,
    SPOOL_TIME: 0.6,
    CD_A: 0.34 * 1.95,
    LIFT_A: 0.2, // downforce coefficient × area (m²)
    BRAKE_FRONT: 0.65,
    MAX_STEER: 0.55,
    REAR_STEER_MAX: deg(1), // Super HICAS
    NOS_TOP_SPEED: kmh(290),
    HIT_RADIUS: 0.93,
    HIT_OFFSETS: [1.05, -1.4],
  },
  {
    id: 'golf4',
    name: 'Volkswagen Golf GTI Mk4 1.8T',
    blurb: '1.8 turbo I4 · 150 PS · 5-speed · FWD',
    build: buildGolf4,
    CYLINDERS: 4,
    MASS: 1250,
    INERTIA: 1850,
    CG_FRONT: 0.95, // ~62/38, 2,511 mm wheelbase
    CG_REAR: 1.56,
    CG_HEIGHT: 0.55,
    WHEEL_R: 0.316, // 205/55R16
    TYRE_W: 0.205,
    TRACK: 1.5,
    MU_FRONT: 0.97,
    MU_REAR: 1.08, // light rear: a touch of lift-off rotation, but it gathers itself
    GEARS: [3.3, 1.944, 1.308, 1.034, 0.838], // 02J 5-speed
    REVERSE_GEAR: 3.06,
    FINAL_DRIVE: 3.938,
    DRIVE_EFF: 0.9,
    FRONT_SPLIT: 1, // front-wheel drive
    IDLE_RPM: 800,
    REDLINE: 6500,
    UPSHIFT_RPM: 6100,
    DOWNSHIFT_RPM: 2400,
    TOP_SPEED: kmh(250), // not limited: drag caps it near the factory 216 km/h
    // AGU 1.8T: 210 N·m from 1,750 to 4,600 rpm, 150 PS at 5,700 rpm.
    TORQUE_CURVE: [[0, 140], [1000, 165], [1750, 210], [4600, 210], [5700, 188], [6500, 150]],
    BOOST_SHARE: 0.4,
    SPOOL_TIME: 0.5,
    CD_A: 0.32 * 2.12,
    LIFT_A: 0.05, // downforce coefficient × area (m²)
    BRAKE_FRONT: 0.72,
    MAX_STEER: 0.6,
    REAR_STEER_MAX: 0,
    NOS_TOP_SPEED: kmh(250),
    HIT_RADIUS: 0.88,
    HIT_OFFSETS: [0.8, -1.3],
  },
];

/** Adds derived values (wheelbase, aero, brake and handbrake force). */
function finish(s) {
  return {
    ...s,
    WHEELBASE: s.CG_FRONT + s.CG_REAR,
    DRAG: 0.5 * 1.2 * s.CD_A, // ½ρ·Cd·A
    LIFT: 0.5 * 1.2 * (s.LIFT_A ?? 0), // ½ρ·Cl·A: downforce = LIFT · v²
    PEAK_TORQUE: Math.max(...s.TORQUE_CURVE.map(([, t]) => t)),
    BRAKE_FORCE: s.MASS * G * 1.3, // more than grip allows: ABS limits it
    HANDBRAKE_FORCE: 0.5 * s.MASS * G,
    TOP_REVERSE: kmh(40),
  };
}

export const CARS = RAW.map(finish);
export const carById = (id) => CARS.find((c) => c.id === id) ?? CARS[0];
