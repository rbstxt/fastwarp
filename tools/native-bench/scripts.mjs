// Projects about scripts and their order, written as short trees, for fuzz-threads.mjs and thread-cases.mjs.
//
// {sprites: [{name, hidden?, vars?, lists?: {name: items}, costumes?, sounds?: {name: seconds}, scripts: [[hat, ...blocks]], procs?: {name: {warp?, body}}}], backdrops?: [names], fenced?}
// The first sprite is the stage. A block is an array: its name, then its arguments; a body is an array of blocks.
// An argument is a number, a text or a reporter, which is an array too. All sprites share the list "log" and the
// variables of the stage; those of a sprite belong to each of its clones.

const field = (name, value, id = null) => ({[name]: [value, id]});
// name: [opcode, inputs in order, fields in order]. SUBSTACK and SUBSTACK2 take bodies.
const BLOCKS = {
    log: ['data_addtolist', ['ITEM'], () => field('LIST', 'log', 'log')],
    insertLog: ['data_insertatlist', ['INDEX', 'ITEM'], () => field('LIST', 'log', 'log')],
    clearLog: ['data_deletealloflist', [], () => field('LIST', 'log', 'log')],
    // Lists of the sprite itself, whose name comes first.
    addTo: ['data_addtolist', ['ITEM'], 'list'],
    clearList: ['data_deletealloflist', [], 'list'],
    deleteOf: ['data_deleteoflist', ['INDEX'], 'list'],
    insertAt: ['data_insertatlist', ['INDEX', 'ITEM'], 'list'],
    wait: ['control_wait', ['DURATION']],
    waitUntil: ['control_wait_until', ['CONDITION']],
    repeat: ['control_repeat', ['TIMES', 'SUBSTACK']],
    until: ['control_repeat_until', ['CONDITION', 'SUBSTACK']],
    while: ['control_while', ['CONDITION', 'SUBSTACK']],
    forever: ['control_forever', ['SUBSTACK']],
    if: ['control_if', ['CONDITION', 'SUBSTACK']],
    ifElse: ['control_if_else', ['CONDITION', 'SUBSTACK', 'SUBSTACK2']],
    atOnce: ['control_all_at_once', ['SUBSTACK']],
    broadcast: ['event_broadcast', ['BROADCAST_INPUT']],
    broadcastWait: ['event_broadcastandwait', ['BROADCAST_INPUT']],
    stopAll: ['control_stop', [], () => field('STOP_OPTION', 'all')],
    stopThis: ['control_stop', [], () => field('STOP_OPTION', 'this script')],
    stopOthers: ['control_stop', [], () => field('STOP_OPTION', 'other scripts in sprite')],
    clone: ['control_create_clone_of', ['CLONE_OPTION']],
    deleteClone: ['control_delete_this_clone', []],
    ask: ['sensing_askandwait', ['QUESTION']],
    say: ['looks_say', ['MESSAGE']],
    sayFor: ['looks_sayforsecs', ['MESSAGE', 'SECS']],
    thinkFor: ['looks_thinkforsecs', ['MESSAGE', 'SECS']],
    show: ['looks_show', []],
    hide: ['looks_hide', []],
    moveX: ['motion_changexby', ['DX']],
    glide: ['motion_glidesecstoxy', ['SECS', 'X', 'Y']],
    ghost: ['looks_changeeffectby', ['CHANGE'], () => field('EFFECT', 'GHOST')],
    play: ['sound_play', ['SOUND_MENU']],
    playUntilDone: ['sound_playuntildone', ['SOUND_MENU']],
    stopSounds: ['sound_stopallsounds', []],
    clearSoundEffects: ['sound_cleareffects', []],
    setPitch: ['sound_seteffectto', ['VALUE'], () => field('EFFECT', 'PITCH')],
    volume: ['sound_setvolumeto', ['VOLUME']],
    pitch: ['sound_changeeffectby', ['VALUE'], () => field('EFFECT', 'PITCH')],
    backdrop: ['looks_switchbackdropto', ['BACKDROP']],
    backdropWait: ['looks_switchbackdroptoandwait', ['BACKDROP']],
    nextBackdrop: ['looks_nextbackdrop', []],
    front: ['looks_gotofrontback', [], () => field('FRONT_BACK', 'front')],
    back: ['looks_gotofrontback', [], () => field('FRONT_BACK', 'back')],
    forward: ['looks_goforwardbackwardlayers', ['NUM'], () => field('FORWARD_BACKWARD', 'forward')],
    resetTimer: ['sensing_resettimer', []],
    count: ['control_incr_counter', []],
    penDown: ['pen_penDown', []],
    clearPen: ['pen_clear', []],
    gotoxy: ['motion_gotoxy', ['X', 'Y']],
    setX: ['motion_setx', ['X']],
    setY: ['motion_sety', ['Y']],
    moveY: ['motion_changeyby', ['DY']],
    steps: ['motion_movesteps', ['STEPS']],
    right: ['motion_turnright', ['DEGREES']],
    left: ['motion_turnleft', ['DEGREES']],
    point: ['motion_pointindirection', ['DIRECTION']],
    towards: ['motion_pointtowards', ['TOWARDS']],
    goTo: ['motion_goto', ['TO']],
    glideTo: ['motion_glideto', ['SECS', 'TO']],
    turns: ['motion_setrotationstyle', [], name => field('STYLE', name)],
    size: ['looks_setsizeto', ['SIZE']],
    grow: ['looks_changesizeby', ['CHANGE']],
    effect: ['looks_seteffectto', ['VALUE'], name => field('EFFECT', name)],
    changeEffect: ['looks_changeeffectby', ['CHANGE'], name => field('EFFECT', name)],
    clearEffects: ['looks_cleargraphiceffects', []],
    costume: ['looks_switchcostumeto', ['COSTUME']],
    nextCostume: ['looks_nextcostume', []],
    changeVolume: ['sound_changevolumeby', ['VOLUME']],
    // Reporters
    '+': ['operator_add', ['NUM1', 'NUM2']],
    '*': ['operator_multiply', ['NUM1', 'NUM2']],
    mod: ['operator_mod', ['NUM1', 'NUM2']], letter: ['operator_letter_of', ['LETTER', 'STRING']],
    '>': ['operator_gt', ['OPERAND1', 'OPERAND2']],
    '<': ['operator_lt', ['OPERAND1', 'OPERAND2']],
    '=': ['operator_equals', ['OPERAND1', 'OPERAND2']],
    not: ['operator_not', ['OPERAND']],
    and: ['operator_and', ['OPERAND1', 'OPERAND2']],
    or: ['operator_or', ['OPERAND1', 'OPERAND2']],
    join: ['operator_join', ['STRING1', 'STRING2']],
    round: ['operator_round', ['NUM']],
    timer: ['sensing_timer', []],
    answer: ['sensing_answer', []],
    key: ['sensing_keypressed', ['KEY_OPTION']],
    mouseDown: ['sensing_mousedown', []],
    x: ['motion_xposition', []],
    volumeNow: ['sound_volume', []],
    backdropName: ['looks_backdropnumbername', [], () => field('NUMBER_NAME', 'name')],
    direction: ['motion_direction', []],
    y: ['motion_yposition', []],
    sizeNow: ['looks_size', []],
    costumeNow: ['looks_costumenumbername', [], name => field('NUMBER_NAME', name)],
    backdropNumber: ['looks_backdropnumbername', [], () => field('NUMBER_NAME', 'number')],
    of: ['sensing_of', ['OBJECT'], name => field('PROPERTY', name)],
    distance: ['sensing_distanceto', ['DISTANCETOMENU']],
    mouseX: ['sensing_mousex', []],
    mouseY: ['sensing_mousey', []],
    username: ['sensing_username', []],
    days: ['sensing_dayssince2000', []],
    current: ['sensing_current', [], name => field('CURRENTMENU', name)],
    counter: ['control_get_counter', []],
    itemOfLog: ['data_itemoflist', ['INDEX'], () => field('LIST', 'log', 'log')],
    itemOf: ['data_itemoflist', ['INDEX'], 'list'],
    lengthOf: ['data_lengthoflist', [], 'list'],
    logLength: ['data_lengthoflist', [], () => field('LIST', 'log', 'log')]
};
const HATS = {
    flag: () => ['event_whenflagclicked'],
    key: key => ['event_whenkeypressed', field('KEY_OPTION', key)],
    receive: name => ['event_whenbroadcastreceived', field('BROADCAST_OPTION', name, 'm_' + name.toLowerCase())],
    cloned: () => ['control_start_as_clone'],
    click: stage => [stage ? 'event_whenstageclicked' : 'event_whenthisspriteclicked'],
    backdropIs: name => ['event_whenbackdropswitchesto', field('BACKDROP', name)],
    timerOver: value => ['event_whengreaterthan', field('WHENGREATERTHANMENU', 'TIMER'), {VALUE: value}]
};
const BODIES = new Set(['SUBSTACK', 'SUBSTACK2']);

/** The project.json of such a tree. */
export function project ({sprites, backdrops = ['one'], fenced = true}) {
    const messages = new Set();
    const targets = sprites.map((sprite, index) => {
        const blocks = {}, isStage = index === 0;
        const own = new Set(Object.keys(sprite.vars ?? {}));
        let count = 0;
        const variable = name => (own.has(name) ? [name, `v${index}_${name}`] : [name, 'v0_' + name]);
        const put = (opcode, more = {}) => {
            const id = `s${index}b${count++}`;
            blocks[id] = {opcode, next: null, parent: null, inputs: {}, fields: {}, shadow: false, topLevel: false, ...more};
            return id;
        };
        const args = (id, names, values) => names.forEach((name, i) => {
            const value = values[i];
            if (BODIES.has(name)) {
                const first = body(value, id);
                if (first) blocks[id].inputs[name] = [2, first];
            } else if (name === 'BROADCAST_INPUT' && !Array.isArray(value)) {
                messages.add(value);
                blocks[id].inputs[name] = [1, [11, value, 'm_' + value.toLowerCase()]];
            } else blocks[id].inputs[name] = input(value, id);
        });
        const input = (value, parent) => {
            if (!Array.isArray(value)) return [1, [typeof value === 'number' ? 4 : 10, String(value)]];
            const id = block(value);
            blocks[id].parent = parent;
            return [2, id];
        };
        function block ([name, ...values]) {
            if (name === 'var') return put('data_variable', {fields: {VARIABLE: variable(values[0])}});
            if (name === 'arg') return put('argument_reporter_string_number', {fields: {VALUE: ['n', null]}});
            if (name === 'set' || name === 'change') {
                const id = put(name === 'set' ? 'data_setvariableto' : 'data_changevariableby', {fields: {VARIABLE: variable(values[0])}});
                blocks[id].inputs.VALUE = input(values[1], id);
                return id;
            }
            if (name === 'forEach') {
                const id = put('control_for_each', {fields: {VARIABLE: variable(values[0])}});
                args(id, ['VALUE', 'SUBSTACK'], values.slice(1));
                return id;
            }
            if (name === 'call') {
                const warp = String(!!sprite.procs[values[0]].warp);
                const id = put('procedures_call', {mutation: {tagName: 'mutation', children: [], proccode: values[0] + ' %s', argumentids: '["n"]', warp}});
                blocks[id].inputs.n = input(values[1] ?? 0, id);
                return id;
            }
            const [opcode, names, more] = BLOCKS[name] ?? (() => { throw new Error(`unknown block ${name}`); })();
            const fields = more === 'list' ? list => field('LIST', list, `l${index}_${list}`) : more;
            // A field that is not always the same comes first.
            const id = put(opcode, fields ? {fields: fields.length ? fields(values.shift()) : fields()} : {});
            args(id, names, values);
            return id;
        }
        function body (list, parent) {
            let first = null, last = null;
            for (const item of list ?? []) {
                const id = block(item);
                blocks[id].parent = last ?? parent;
                if (last) blocks[last].next = id;
                first ??= id;
                last = id;
            }
            return first;
        }
        for (const [hat, ...list] of sprite.scripts ?? []) {
            const [name, argument] = [].concat(hat);
            if (name === 'receive') messages.add(argument);
            const [opcode, fields = {}, inputs = {}] = HATS[name](name === 'click' ? isStage : argument);
            const id = put(opcode, {fields, topLevel: true, x: 0, y: 0});
            for (const [key, value] of Object.entries(inputs)) blocks[id].inputs[key] = input(value, id);
            blocks[id].next = body(list, id);
        }
        for (const [name, {warp = false, body: list}] of Object.entries(sprite.procs ?? {})) {
            const id = put('procedures_definition', {topLevel: true, x: 0, y: 0});
            const mutation = {tagName: 'mutation', children: [], proccode: name + ' %s', argumentids: '["n"]', argumentnames: '["n"]', argumentdefaults: '[""]', warp: String(!!warp)};
            const proto = put('procedures_prototype', {shadow: true, parent: id, mutation});
            const n = put('argument_reporter_string_number', {shadow: true, parent: proto, fields: {VALUE: ['n', null]}});
            blocks[proto].inputs.n = [1, n];
            blocks[id].inputs.custom_block = [1, proto];
            blocks[id].next = body(list, id);
        }
        const sound = ([name, seconds], i) => ({name, dataFormat: 'wav', format: '', assetId: String(i).repeat(32), md5ext: String(i).repeat(32) + '.wav', rate: 1000, sampleCount: seconds * 1000});
        const costume = name => ({name, dataFormat: 'svg', assetId: '0'.repeat(32), md5ext: '0'.repeat(32) + '.svg', rotationCenterX: 10, rotationCenterY: 10, bitmapResolution: 1});
        return {
            isStage, name: isStage ? 'Stage' : sprite.name, blocks, comments: isStage && !fenced ? {c: {text: '{"runtimeOptions":{"fencing":false}} // _twconfig_', x: 0, y: 0, width: 1, height: 1, blockId: null, minimized: false}} : {}, currentCostume: 0, sounds: Object.entries(sprite.sounds ?? {}).map(sound), volume: 100, layerOrder: index,
            variables: Object.fromEntries(Object.entries(sprite.vars ?? {}).map(([name, value]) => [`v${index}_${name}`, [name, value]])),
            lists: {...(isStage ? {log: ['log', []]} : {}), ...Object.fromEntries(Object.entries(sprite.lists ?? {}).map(([name, items]) => [`l${index}_${name}`, [name, items]]))}, broadcasts: {},
            costumes: (isStage ? backdrops : sprite.costumes ?? ['box']).map(costume),
            ...(isStage ? {tempo: 60, videoTransparency: 50, videoState: 'off', textToSpeechLanguage: null} : {visible: !sprite.hidden, x: 0, y: 0, size: 100, direction: 90, draggable: false, rotationStyle: 'all around'})
        };
    });
    for (const name of messages) targets[0].broadcasts['m_' + name.toLowerCase()] ??= name;
    return {targets, monitors: [], extensions: ['pen'], meta: {semver: '3.0.0', vm: '0.2.0', agent: ''}};
}

/** As text, one script a line. */
export function show ({sprites, actions = [], turbo}) {
    const text = v => (Array.isArray(v) ? (v.length && Array.isArray(v[0]) ? `{${v.map(text).join('; ')}}` : v.length ? `(${v.map(text).join(' ')})` : '{}') : JSON.stringify(v).replace(/^"([\w.+*=<>-]+)"$/, '$1'));
    const lines = [];
    for (const s of sprites) {
        for (const [hat, ...list] of s.scripts ?? []) lines.push(`${s.name}${s.hidden ? ' (hidden)' : ''}: when ${[].concat(hat).map(text).join(' ')} ${text(list)}`);
        for (const [name, p] of Object.entries(s.procs ?? {})) lines.push(`${s.name}: define ${name}${p.warp ? ' (warp)' : ''} ${text(p.body)}`);
    }
    if (turbo) lines.push('turbo');
    if (actions.length) lines.push('input: ' + actions.map(a => JSON.stringify(a)).join(' '));
    return lines.join('\n');
}
