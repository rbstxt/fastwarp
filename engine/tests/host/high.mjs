// Runs another test with everything that a project allocates above 2 GB, where an address is negative as a signed
// number. usage: node --import ./tests/host/high.mjs tests/host/run.mjs
const instantiate = WebAssembly.instantiate, HIGH = 0x80000000;

const raise = result => {
    const instance = result.instance ?? result, {exports} = instance;
    if (!exports.rt_alloc || !exports.rt_init) return result;
    let ready = false;
    const rt = {...exports, rt_alloc: size => {
        const at = exports.rt_alloc(size);
        // The first one is the image of the project, which is always low: it is made before anything else.
        if (!ready) {
            ready = true;
            // Two lists of 1 GB, whose items are never touched, and then whatever small places are left below them.
            for (let i = 0; i < 2; i++) exports.rt_list_grow(exports.rt_alloc(16), HIGH / 16 - 1024);
            for (let i = 0; exports.rt_alloc(1000) >>> 0 < HIGH; i++) if (i > 1e4) throw new Error('no memory above 2 GB');
        }
        return at;
    }};
    return result.instance ? {...result, instance: {exports: rt}} : {exports: rt};
};
WebAssembly.instantiate = async (...args) => raise(await instantiate(...args));
