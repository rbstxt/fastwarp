// The rest of a division by a constant, against scratch-vm's MathUtil.wrap-like rule: %, then one modulus more when it is negative.
import {get, run, set} from './project.mjs';
const mod = (n, k) => { let r = n % k; if (r / k < 0) r += k; return r; };
let s = 5;
const rnd = () => (s = s * 48271 % 2147483647) / 2147483647, view = new DataView(new ArrayBuffer(8));
const any = () => { view.setUint32(0, rnd() * 2 ** 32); view.setUint32(4, rnd() * 2 ** 32); return view.getFloat64(0); };
const values = [0, -0, 1, -1, 0.5, -0.5, 1e-20, -1e-20, 5e-324, -5e-324, -1.5e-323, 2.2e-308, -2.2e-308, Infinity, -Infinity, 2 ** 52, -(2 ** 52), 2 ** 53 - 1, -(2 ** 53) + 1, 2 ** 53 + 2, 1e300, -1e300, 4503599627370495.5, -4503599627370495.5];
while (values.length < 6000) { const x = any(); if (!Number.isNaN(x)) values.push(x); values.push((rnd() - 0.5) * 2 ** Math.floor(rnd() * 60), Math.floor((rnd() - 0.5) * 2 ** Math.floor(rnd() * 56)) / pick()); }
function pick () { return [1, 2, 4, 1024][Math.floor(rnd() * 4)]; }
let n = 0, bad = 0;
for (const k of [1, 2, 4, 256, 65536, 2 ** 32, 2 ** 52, 3, 10, 360, 1000003]) {
    // 1 / result shows the sign of a zero.
    const item = ['data_itemoflist', {INDEX: get('i')}, {LIST: 'in'}], rest = ['operator_mod', {NUM1: item, NUM2: k}];
    const out = await run(['i', 'r'], {in: values.map(x => (Object.is(x, -0) ? '-0' : String(x))), out: []}, [set('i', 1), ['control_repeat', {TIMES: values.length, SUBSTACK: [set('r', rest), ['data_addtolist', {ITEM: get('r')}, {LIST: 'out'}], ['data_addtolist', {ITEM: ['operator_divide', {NUM1: 1, NUM2: get('r')}]}, {LIST: 'out'}], ['data_changevariableby', {VALUE: 1}, {VARIABLE: 'i'}]]}]], {warp: true});
    values.forEach((x, i) => {
        const r = mod(x, k), want = [String(r), String(1 / (Number.isNaN(r) ? 0 : r))], have = [String(out[2 * i]), String(out[(2 * i) + 1])];
        n++;
        if ((want[0] !== have[0] || want[1] !== have[1]) && bad++ < 8) console.log(`${x} mod ${k}: want ${want}, got ${have}`);
    });
}
console.log(`${n} remainders, ${bad} bad`);
process.exit(bad ? 1 : 0);
