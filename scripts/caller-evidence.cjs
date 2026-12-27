// Compiler-only baseline. A direct call is depth one. Count each upstream
// call site on a shortest path once, even if a diamond branches below it.
// Do not truncate the denominator to Trace's report or parse limits.
function caller(site) {
  const [file, name] = site.split(":");
  return file + "#" + name;
}

function indirectSites(expected, target) {
  const reverse = new Map();
  for (const [site, destination] of expected) {
    if (!reverse.has(destination)) reverse.set(destination, []);
    reverse.get(destination).push(site);
  }
  const distance = new Map([[target, 0]]);
  const sites = new Map();
  for (const [destination, depth] of distance) {
    if (depth >= 5) continue;
    for (const site of reverse.get(destination) ?? []) {
      const parent = caller(site);
      if (!distance.has(parent)) distance.set(parent, depth + 1);
      if (depth && distance.get(parent) === depth + 1) sites.set(site, depth + 1);
    }
  }
  return sites;
}

// Validate every jump, including local steps, against the compiler. A longer
// valid route can be displayed, but it doesn't count as finding a shortest one.
function verifyChain(expected, target, sites) {
  if (!sites.length || sites.length > 5) throw Error("Unexpected chain length");
  const visited = new Set([target]);
  for (let i = sites.length - 1; i >= 0; i--) {
    const site = sites[i];
    const parent = caller(site);
    if (expected.get(site) !== target || visited.has(parent))
      return { site, expected: expected.get(site) ?? null, reported: target, cycle: visited.has(parent) };
    target = parent;
    visited.add(parent);
  }
}
module.exports = { indirectSites, verifyChain };
