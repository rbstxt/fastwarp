import {Player} from '../web/host/player.js';

const project = new URLSearchParams(location.search).get('project');
const player = new Player(document.getElementById('project'));
const print = text => console.log(`[PROJECT] ${text}`);
player.env.log = (_, text) => print(text);
await player.loadFile(await (await fetch(project)).blob());
await player.picturesReady;
const {runtime, info} = player;
let printed = 0, idle = null;
player.started = true;
player.audio.begin();
runtime.greenFlag();
const timer = setInterval(() => {
    if (!info.logs) for (const target of runtime.targets) for (const variable of target.info.lists || []) {
        if (variable.name !== 'output' || !target.isStage) continue;
        const length = target.listLength(variable);
        if (length < printed) printed = 0;
        if (length > printed) for (const text of target.readListItems(variable, printed, length - printed)) print(text);
        printed = length;
    }
    if (runtime.threads.length) idle = null;
    else if (performance.now() - (idle ??= performance.now()) > 2000) {
        clearInterval(timer);
        console.log('[IDLE]');
    }
}, 50);
