// Runs another test with a memory that grows at almost every call into the runtime. Growing takes the old buffer
// away, so a view of the memory that JavaScript holds across such a call reads nothing and loses what is written.
// usage: node --import ./tests/host/grow.mjs tests/host/run.mjs
const instantiate = WebAssembly.instantiate;
WebAssembly.instantiate = async (...args) => {
    const result = await instantiate(...args), instance = result.instance ?? result, {exports} = instance;
    if (!exports.rt_alloc || !exports.rt_init) return result;
    let calls = 0;
    const rt = {...exports};
    for (const name of Object.keys(rt)) if (typeof rt[name] === 'function' && name.startsWith('rt_')) {
        rt[name] = (...values) => {
            const answer = exports[name](...values);
            if (calls++ < 3000 || calls % 256 === 0) try { exports.memory.grow(1); } catch { /* as large as it gets */ }
            return answer;
        };
    }
    return result.instance ? {...result, instance: {exports: rt}} : {exports: rt};
};
