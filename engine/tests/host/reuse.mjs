// Runs another test with the results of procedures used again, each time compared with a real run (a trap if they differ).
// usage: node --import ./tests/host/reuse.mjs tests/host/random.mjs     REUSE=10: used again without the comparison, 2: only where it takes less time
const instantiate = WebAssembly.instantiate, mode = Number(process.env.REUSE) || 4;
WebAssembly.instantiate = async (...args) => {
    const result = await instantiate(...args), {exports} = result.instance ?? result;
    if (!exports.bwc_parse_for) return result;
    const bwc = {...exports, bwc_parse_for: (at, length, features) => exports.bwc_parse_for(at, length, (features & 1) | mode)};
    return result.instance ? {...result, instance: {exports: bwc}} : {exports: bwc};
};
