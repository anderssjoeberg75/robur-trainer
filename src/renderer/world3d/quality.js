/** What each graphics level draws. Distances in metres. */
export const QUALITY = {
  low: {
    maxPixelRatio: 1, minScale: 0.6, antialias: false, shadowMap: 0,
    treeNear: 60, treeFar: 550, terrainDetail: 1.1, grassRadius: 0, clouds: false,
  },
  medium: {
    maxPixelRatio: 1.25, minScale: 0.65, antialias: true, shadowMap: 1024,
    treeNear: 120, treeFar: 1100, terrainDetail: 1.5, grassRadius: 32, clouds: true,
  },
  high: {
    maxPixelRatio: 2, minScale: 0.6, antialias: true, shadowMap: 2048,
    treeNear: 190, treeFar: 1700, terrainDetail: 1.9, grassRadius: 56, clouds: true,
  },
};
