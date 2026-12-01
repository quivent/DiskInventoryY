// A fictional workstation inventory. File allocations are expressed in MiB.
const MiB = 1024 ** 2;

function files(entries) {
  return entries.map(([name, mib]) => ({ name, size: mib * MiB }));
}

function folder(name, children) {
  children.sort((a, b) => b.size - a.size || a.name.localeCompare(b.name));
  return { name, size: children.reduce((sum, child) => sum + child.size, 0), children };
}

function collection(name, entries) {
  return folder(name, files(entries));
}

export const root = folder("Studio Disk", [
  folder("Movies", [
    collection("Field recordings", [
      ["Tide pools.mov", 12400], ["Harbor morning.mov", 8150],
      ["North ridge.mov", 6450], ["Salt flats.mov", 4260], ["Dune walk.mov", 3010],
    ]),
    collection("Exports", [
      ["Coastline master.mov", 8420], ["Coastline review.mp4", 2100],
      ["Trailer master.mov", 1480], ["Trailer web.mp4", 187],
    ]),
    collection("Proxies", [
      ["Tide pools proxy.mov", 945], ["Harbor proxy.mov", 627], ["Ridge proxy.mov", 476],
    ]),
  ]),
  folder("Library", [
    folder("Developer", [
      folder("Xcode", [
        collection("DerivedData", [
          ["Index.noindex", 8930], ["ModuleCache.noindex", 4480], ["Build products.zip", 3260],
        ]),
      ]),
      collection("CoreSimulator", [
        ["Phone runtime.dmg", 6400], ["Tablet runtime.dmg", 4990],
      ]),
    ]),
    collection("Caches", [
      ["Preview thumbnails.db", 1630], ["Media cache.bin", 1140], ["Asset catalog.db", 688],
    ]),
  ]),
  folder("Pictures", [
    collection("Coastal atlas", [
      ["Contact sheet.tif", 2300], ["Reef panorama.psb", 6200],
      ["Estuary mosaic.tif", 4100], ["Shoreline map.tif", 1930],
    ]),
    collection("Night survey", [
      ["Star trails.tif", 3420], ["Observatory panorama.psb", 2820], ["Moonrise.tif", 1590],
    ]),
  ]),
  folder("Projects", [
    folder("Atlas viewer", [
      collection("node_modules", [
        ["Terrain assets.tar", 1834], ["Browser runtime.zip", 624], ["Map fixtures.bin", 412],
      ]),
      collection("public", [["terrain.mbtiles", 3530], ["imagery.pmtiles", 2100], ["index.html", 1]]),
    ]),
    folder("Waveform", [
      collection("target", [["libwaveform.a", 2660], ["waveform.dSYM.zip", 1290], ["waveform", 870]]),
      collection("fixtures", [["estuary.wav", 660], ["open-water.wav", 532]]),
    ]),
  ]),
  folder("Music", [
    collection("Field audio", [
      ["Rain on glass.wav", 3090], ["Harbor bells.wav", 1740], ["Marsh at dawn.wav", 1450],
    ]),
    collection("Mixdowns", [["Estuary.flac", 520], ["Sea wall.flac", 420], ["Open water.flac", 324]]),
  ]),
  collection("Downloads", [
    ["Survey imagery.zip", 3520], ["Instrument samples.zip", 2170],
    ["Terrain tools.dmg", 870], ["Map symbols.pdf", 48],
  ]),
]);

// Keep district colors consistent when a folder fills the instrument.
function markDistrict(node, color) {
  node.color = color;
  node.children?.forEach(child => markDistrict(child, color));
}
const districts = ['#42d1bb','#e5a460','#6baee0','#af95d9','#e68676','#9fc582'];
export function colorDistricts(volume) {
  volume.children.forEach((node, i) => markDistrict(node, districts[i % districts.length]));
}
colorDistricts(root);
