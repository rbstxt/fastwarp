// A sound keeps both of its channels, at full volume, unless the project pans it.
import assert from 'node:assert/strict';
import {HostAudio} from '../../web/host/audio.js';

class Node {
    constructor (context) { this.context = context; this.to = []; this.gain = {value: 1}; this.playbackRate = {value: 1}; }
    connect (node, output = 0, input = 0) { this.to.push([node, input]); }
    disconnect () { this.to = []; }
    start () {}
    stop () {}
}
class Context {
    constructor () { this.state = 'running'; this.destination = new Node(this); }
    createGain () { return new Node(this); }
    createBufferSource () { return new Node(this); }
    createChannelMerger () { return Object.assign(new Node(this), {merger: true}); }
}
// What reaches `end` when `signal` = [left, right] leaves `node`, following the Web Audio mixing rules.
function heard (node, end, [left, right], input = 0) {
    if (node === end) return [left, right];
    const gain = node.gain.value;
    let out = [left * gain, right * gain];
    if (node.merger) { const mono = (left + right) / 2; out = input ? [0, mono] : [mono, 0]; }
    return node.to.map(([next, at]) => heard(next, end, out, at)).reduce((a, b) => [a[0] + b[0], a[1] + b[1]], [0, 0]);
}
const near = (got, want) => got.forEach((value, i) => assert.ok(Math.abs(value - want[i]) < 1e-9, `${got} instead of ${want}`));

for (const shared of [false, true]) {
    const context = new Context(), output = shared ? new Node(context) : null, end = output ?? context.destination;
    const audio = new HostAudio({now: () => 0, AudioContextClass: function () { return context; }, output});
    audio.sounds.set('0:0', {buffer: {duration: 1}, duration: 1});
    const target = {volume: 100, soundEffects: {pitch: 0, pan: 0}};
    const player = audio.play(target, 0, 0), sounds = signal => heard(player.source, end, signal);
    near(sounds([1, 0]), [1, 0]);
    near(sounds([0.5, 0.25]), [0.5, 0.25]);
    target.soundEffects.pan = -100; audio.updateTarget(target);
    near(sounds([1, 0]), [0.5, 0]);
    target.soundEffects.pan = 50; audio.updateTarget(target); audio.updateTarget(target);
    near(sounds([1, 1]), [Math.cos(0.75 * Math.PI / 2), Math.sin(0.75 * Math.PI / 2)]);
    target.volume = 50; audio.clearEffects(target);
    near(sounds([1, 0]), [0.5, 0]);
    target.soundEffects.pan = 100;
    const panned = audio.play(target, 0, 0);
    near(heard(panned.source, end, [1, 1]), [0, 0.5]);
}
console.log('audio ok');
