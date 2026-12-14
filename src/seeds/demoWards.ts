export interface DemoWardSeed {
  name: string;
  code: string;
  isDemo: true;
  isActive: true;
  boundary: {
    type: "Polygon";
    coordinates: number[][][];
  };
}

/**
 * Illustrative demo ward polygons for Udaipur lake zones.
 * NOTE: These are prototype/demo boundaries only and NOT official municipal ward boundaries.
 * Coordinates follow GeoJSON [longitude, latitude] ordering.
 */
export const DEMO_WARDS: DemoWardSeed[] = [
  {
    name: "Pichola Demo Ward",
    code: "DEMO-PICHOLA",
    isDemo: true,
    isActive: true,
    boundary: {
      type: "Polygon",
      coordinates: [
        [
          [73.668, 24.560],
          [73.695, 24.560],
          [73.695, 24.582],
          [73.668, 24.582],
          [73.668, 24.560],
        ],
      ],
    },
  },
  {
    name: "Fateh Sagar Demo Ward",
    code: "DEMO-FATEHSAGAR",
    isDemo: true,
    isActive: true,
    boundary: {
      type: "Polygon",
      coordinates: [
        [
          [73.665, 24.585],
          [73.695, 24.585],
          [73.695, 24.612],
          [73.665, 24.612],
          [73.665, 24.585],
        ],
      ],
    },
  },
  {
    name: "Ambamata Demo Ward",
    code: "DEMO-AMBAMATA",
    isDemo: true,
    isActive: true,
    boundary: {
      type: "Polygon",
      coordinates: [
        [
          [73.650, 24.572],
          [73.668, 24.572],
          [73.668, 24.595],
          [73.650, 24.595],
          [73.650, 24.572],
        ],
      ],
    },
  },
];
