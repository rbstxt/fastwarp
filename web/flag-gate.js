// SPDX-License-Identifier: GPL-3.0-only
/**
 * The player runs nothing before the first green flag, like scratch-gui's, which does not start the VM until then
 * (`lib/vm-manager-hoc.jsx`, `containers/controls.jsx`). "When timer >" and "when loudness >" hats would otherwise
 * start by themselves. The frame loop keeps going, so that costumes and resizes still show. The editor runs scripts
 * from the start, also when it is entered from a project that is still waiting.
 */
export function connectFlagGate(vm, {inEditor}) {
    const {runtime} = vm;
    let waiting = false;
    const closed = () => {
        if (waiting && inEditor()) waiting = false;
        return waiting;
    };
    const wrap = (name, make) => { runtime[name] = make(runtime[name].bind(runtime)); };
    wrap('_step', step => () => {
        if (!closed()) return step();
        if (!document.hidden) runtime.renderer?.draw();
    });
    wrap('startHats', startHats => (...args) => (closed() ? [] : startHats(...args)));
    wrap('greenFlag', greenFlag => () => {
        waiting = false;
        return greenFlag();
    });
    return {
        /** A project has been loaded: nothing of it runs before the flag. */
        projectLoaded() { waiting = !inEditor(); },
    };
}
