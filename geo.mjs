const RADIUS_OF_EARTH = 6_371_008.8;
export const SEARCH_RADIUS = 5000;
const radians = value => value * Math.PI / 180;

// The source guide stores GCJ-02 POIs. Convert locally into the browser's WGS84
// frame for distances and Apple Maps. Keep the original for mainland map links.
function gcjOffset(lat, lon) {
  const x = lon - 105;
  const y = lat - 35;
  const a = 6378245;
  const eccentricity = 0.006693421622965943;
  const p = Math.PI;
  const common = (20 * Math.sin(6 * x * p) + 20 * Math.sin(2 * x * p)) * 2 / 3;
  const latOffset = -100 + 2 * x + 3 * y + 0.2 * y * y + 0.1 * x * y
    + 0.2 * Math.sqrt(Math.abs(x)) + common
    + (20 * Math.sin(y * p) + 40 * Math.sin(y * p / 3)) * 2 / 3
    + (160 * Math.sin(y * p / 12) + 320 * Math.sin(y * p / 30)) * 2 / 3;
  const lonOffset = 300 + x + 2 * y + 0.1 * x * x + 0.1 * x * y
    + 0.1 * Math.sqrt(Math.abs(x)) + common
    + (20 * Math.sin(x * p) + 40 * Math.sin(x * p / 3)) * 2 / 3
    + (150 * Math.sin(x * p / 12) + 300 * Math.sin(x * p / 30)) * 2 / 3;
  const magic = 1 - eccentricity * Math.sin(radians(lat)) ** 2;
  return {
    lat: latOffset * 180 / (a * (1 - eccentricity) / magic ** 1.5 * p),
    lon: lonOffset * 180 / (a / Math.sqrt(magic) * Math.cos(radians(lat)) * p),
  };
}

export function wgsPoint(point) {
  if (!point) return null;
  const { lat, lon, crs } = point;
  if (!Number.isFinite(lat) || Math.abs(lat) > 90
      || !Number.isFinite(lon) || Math.abs(lon) > 180) return null;
  if (crs === "WGS84") return { lat, lon, crs };
  if (crs !== "GCJ-02" || lat < 0.83 || lat > 55.83 || lon < 72 || lon > 138) return null;
  // ponytail: a short inverse iteration is sufficient for the verified Nanjing POIs.
  let candidate = { lat, lon };
  for (let i = 0; i < 4; i++) {
    const offset = gcjOffset(candidate.lat, candidate.lon);
    candidate = { lat: lat - offset.lat, lon: lon - offset.lon };
  }
  return { ...candidate, crs: "WGS84" };
}

export function metresBetween(a, b) {
  const haversine = Math.sin(radians(b.lat - a.lat) / 2) ** 2
    + Math.cos(radians(a.lat)) * Math.cos(radians(b.lat)) * Math.sin(radians(b.lon - a.lon) / 2) ** 2;
  return 2 * RADIUS_OF_EARTH * Math.asin(Math.sqrt(Math.min(1, haversine)));
}

export function withinRadius(venues, origin, tag) {
  if (!origin) return [];
  return venues.filter(venue => venue.pointKind === "门店" && venue.nearby !== false
      && venue.wgs && (!tag || venue.tag === tag))
    .map(venue => ({ venue, metres: metresBetween(origin, venue.wgs) }))
    .filter(result => result.metres <= SEARCH_RADIUS)
    .sort((a, b) => a.metres - b.metres || a.venue.id.localeCompare(b.venue.id));
}

export function distanceLabel(metres) {
  if (metres < 1000) return [Math.min(999, Math.round(metres)).toString(), "米"];
  return [(metres / 1000).toFixed(2).replace(/0$/, ""), "公里"];
}

export function relativeMetres(origin, target) {
  return {
    x: radians(target.lon - origin.lon) * Math.cos(radians((origin.lat + target.lat) / 2)) * RADIUS_OF_EARTH,
    y: radians(origin.lat - target.lat) * RADIUS_OF_EARTH,
  };
}

export function deviceFamily({ userAgent = "", platform = "", maxTouchPoints = 0 }) {
  if (/iPhone|iPad|iPod/i.test(userAgent) || (platform === "MacIntel" && maxTouchPoints > 1)) return "ios";
  if (/Android/i.test(userAgent)) return "android";
  if (/Mac/i.test(platform + userAgent)) return "mac";
  return "other";
}

function link(base, params) {
  return `${base}?${new URLSearchParams(params)}`;
}

export function mapChoices(venue, family) {
  const { point, wgs, name, address, pointKind } = venue;
  if (!wgs) return [];
  const destination = pointKind === "门店" ? name : `${name}（${pointKind}定位点）`;
  const amap = {
    name: "高德地图", icon: "compass", description: "步行路线 · 可打开高德网页",
    url: link("https://uri.amap.com/navigation", {
      to: `${point.lon},${point.lat},${destination}`,
      mode: "walk", coordinate: point.crs === "GCJ-02" ? "gaode" : "wgs84",
      callnative: 1, src: "nanjing-food-nearby",
    }),
  };
  const apple = {
    name: "苹果地图", icon: "map", description: "打开 Apple 地图查看步行路线",
    url: link("https://maps.apple.com/", { daddr: `${wgs.lat.toFixed(6)},${wgs.lon.toFixed(6)}`, dirflg: "w" }),
  };
  const baidu = {
    name: "百度地图", icon: "pin", description: "查看分店图钉 · 在地图中选路线",
    url: link("https://api.map.baidu.com/marker", {
      location: `${point.lat},${point.lon}`, title: destination, content: address, output: "html",
      coord_type: point.crs === "GCJ-02" ? "gcj02" : "wgs84", src: "webapp.nanjing.foodnearby",
    }),
  };
  if (family === "ios" || family === "mac") return [apple, amap, baidu];
  if (family === "android") {
    const pin = link(`geo:${wgs.lat.toFixed(6)},${wgs.lon.toFixed(6)}`, {
      q: `${wgs.lat.toFixed(6)},${wgs.lon.toFixed(6)}(${destination})`,
    });
    return [amap, baidu, { name: "手机地图应用", icon: "map", description: "交给 Android 的地图处理程序", url: pin }];
  }
  return [amap, baidu, apple];
}

export function amapPointLink(venue) {
  if (!venue.wgs) return null;
  const { point, amapPoi, name, pointKind } = venue;
  const params = amapPoi ? { poiid: amapPoi } : {
    position: `${point.lon},${point.lat}`, name: pointKind === "门店" ? name : pointKind,
    coordinate: point.crs === "GCJ-02" ? "gaode" : "wgs84",
  };
  return link("https://uri.amap.com/marker", { ...params, callnative: 1 });
}
