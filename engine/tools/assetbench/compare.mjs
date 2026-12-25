// Runs the two renderer copies in separate Chromium processes against real projects. The report
// is aggregate counts, timings and hashes only; project pictures never leave the job.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { serve } from '../ref/server.mjs';
import { launch } from '../conform/common.mjs';

const ids = (process.argv.find((x, i) => process.argv[i - 1] === '--ids') || process.env.IDS || '')
    .split(/[,\s]+/).filter(Boolean);
if (!ids.length) throw new Error('--ids is required');
const server = await serve();

const runSide = async side => {
    const browser = await launch();
    try {
        const page = await browser.newPage();
        page.on('console', message => console.log(`${side} page:`, message.text().slice(0, 300)));
        page.on('pageerror', error => console.log(`${side} page error:`, String(error).slice(0, 500)));
        await page.goto(`http://127.0.0.1:${server.address().port}/tests/assetcompare.html`);
        return await page.evaluate(([ids, side]) => window.assetPrepare(ids, side), [ids, side]);
    } finally {
        await browser.close();
    }
};

const sameNumber = (a, b) => a === b || (Number.isNaN(a) && Number.isNaN(b));
const tileDifference = (a, b) => {
    if (!a || !b || a.length !== b.length) return null;
    const indices = [];
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) indices.push(i);
    return {count: indices.length, first: indices.slice(0, 12)};
};

const compareRecords = (base, opt) => {
    const mismatches = [];
    const hashPairs = [];
    const count = Math.max(base.length, opt.length);
    for (let i = 0; i < count; i++) {
        const a = base[i], b = opt[i];
        const bad = [];
        if (!a || !b) bad.push('missing');
        else {
            if ((a.metrics || []).length !== (b.metrics || []).length || !(a.metrics || []).every((x, j) => sameNumber(x, b.metrics[j]))) bad.push('metrics');
            for (const key of ['type', 'loaded', 'textureWidth', 'textureHeight', 'textureHash', 'silhouetteWidth', 'silhouetteHeight', 'silhouetteHash']) {
                if (!sameNumber(a[key], b[key])) bad.push(key);
            }
        }
        if (a && b && a.features && a.features.format === 'svg' && a.features.image && a.features.text) {
            hashPairs.push({costume: i, md5ext: a.md5ext, base: a.textureHash && a.textureHash.slice(0, 16), opt: b.textureHash && b.textureHash.slice(0, 16)});
        }
        if (bad.length) mismatches.push({costume: i, bad, md5ext: (a || b).md5ext, features: (a || b).features,
            textureTiles: a && b && tileDifference(a.textureTiles, b.textureTiles),
            silhouetteTiles: a && b && tileDifference(a.silhouetteTiles, b.silhouetteTiles), base: a && {
            metrics: a.metrics, textureWidth: a.textureWidth, textureHeight: a.textureHeight,
            textureHash: a.textureHash && a.textureHash.slice(0, 16), sourceSrcHash: a.sourceSrcHash && a.sourceSrcHash.slice(0, 16), preparedEarly: a.preparedEarly, photo: a.photo, silhouetteWidth: a.silhouetteWidth,
            silhouetteHeight: a.silhouetteHeight, silhouetteHash: a.silhouetteHash && a.silhouetteHash.slice(0, 16)
        }, opt: b && {
            metrics: b.metrics, textureWidth: b.textureWidth, textureHeight: b.textureHeight,
            textureHash: b.textureHash && b.textureHash.slice(0, 16), sourceSrcHash: b.sourceSrcHash && b.sourceSrcHash.slice(0, 16), preparedEarly: b.preparedEarly, photo: b.photo, silhouetteWidth: b.silhouetteWidth,
            silhouetteHeight: b.silhouetteHeight, silhouetteHash: b.silhouetteHash && b.silhouetteHash.slice(0, 16)
        }});
    }
    return {mismatches, hashPairs};
};

const withoutRecords = result => Object.fromEntries(Object.entries(result).filter(([key]) => key !== 'records'));
const blankTotals = () => ({mainMs: 0, elapsed: 0, addElapsed: 0, openElapsed: 0, prepareElapsed: 0, mipMs: 0, outlineMs: 0, timed: {}});
const combine = (baseProjects, optProjects) => {
    const projects = [];
    const totals = {
        projects: 0,
        costumes: 0,
        equalProjects: 0,
        mismatchedCostumes: 0,
        base: blankTotals(),
        opt: blankTotals()
    };
    for (const [index, base] of baseProjects.entries()) {
        const opt = optProjects[index];
        const {mismatches, hashPairs} = compareRecords(base.records, opt ? opt.records : []);
        projects.push({
            id: base.id,
            costumes: base.costumes,
            equal: mismatches.length === 0,
            mismatches,
            hashPairs,
            base: withoutRecords(base),
            opt: opt ? withoutRecords(opt) : null
        });
        totals.projects++;
        totals.costumes += base.costumes;
        totals.equalProjects += mismatches.length === 0 ? 1 : 0;
        totals.mismatchedCostumes += mismatches.length;
        for (const side of ['base', 'opt']) {
            const result = side === 'base' ? base : opt, total = totals[side];
            if (!result) continue;
            for (const key of ['mainMs', 'elapsed', 'addElapsed', 'openElapsed', 'prepareElapsed', 'mipMs', 'outlineMs']) total[key] += result[key];
            for (const [key, value] of Object.entries(result.timed)) total.timed[key] = (total.timed[key] || 0) + value;
        }
    }
    for (const side of ['base', 'opt']) {
        for (const key of ['mainMs', 'elapsed', 'addElapsed', 'openElapsed', 'prepareElapsed', 'mipMs', 'outlineMs']) totals[side][key] = +totals[side][key].toFixed(3);
        for (const key in totals[side].timed) totals[side].timed[key] = +totals[side].timed[key].toFixed(3);
    }
    totals.ratios = {
        main: totals.opt.mainMs / totals.base.mainMs,
        elapsed: totals.opt.elapsed / totals.base.elapsed,
        prepare: totals.opt.prepareElapsed / totals.base.prepareElapsed,
        mip: totals.opt.mipMs / totals.base.mipMs,
        outline: totals.opt.outlineMs / totals.base.outlineMs
    };
    return {projects, totals};
};

const addTimed = (into, timed) => {
    for (const [key, value] of Object.entries(timed)) into[key] = (into[key] || 0) + value;
};

const sumRuns = runs => {
    const totals = {
        projects: 0,
        costumes: 0,
        equalProjects: 0,
        mismatchedCostumes: 0,
        base: blankTotals(),
        opt: blankTotals()
    };
    for (const run of runs) {
        for (const key of ['projects', 'costumes', 'equalProjects', 'mismatchedCostumes']) totals[key] += run.totals[key];
        for (const side of ['base', 'opt']) {
            for (const key of ['mainMs', 'elapsed', 'addElapsed', 'openElapsed', 'prepareElapsed', 'mipMs', 'outlineMs']) {
                totals[side][key] += run.totals[side][key];
            }
            addTimed(totals[side].timed, run.totals[side].timed);
        }
    }
    for (const side of ['base', 'opt']) {
        for (const key of ['mainMs', 'elapsed', 'addElapsed', 'openElapsed', 'prepareElapsed', 'mipMs', 'outlineMs']) totals[side][key] = +totals[side][key].toFixed(3);
        for (const key in totals[side].timed) totals[side].timed[key] = +totals[side].timed[key].toFixed(3);
    }
    totals.ratios = {
        main: totals.opt.mainMs / totals.base.mainMs,
        elapsed: totals.opt.elapsed / totals.base.elapsed,
        prepare: totals.opt.prepareElapsed / totals.base.prepareElapsed,
        mip: totals.opt.mipMs / totals.base.mipMs,
        outline: totals.opt.outlineMs / totals.base.outlineMs
    };
    return totals;
};

try {
    // Cold, independent browser processes. Running both in one page warms Chromium's SVG/image
    // caches for the second copy; even the same renderer compared with itself then differs.
    const repetitions = Math.max(1, Number(process.env.REPETITIONS || 1) || 1);
    const runs = [];
    for (let repetition = 0; repetition < repetitions; repetition++) {
        if (repetitions > 1) console.log(`repetition ${repetition + 1}/${repetitions}`);
        const baseProjects = await runSide('base');
        const optProjects = await runSide('opt');
        const result = combine(baseProjects, optProjects);
        runs.push(result);
        const { totals } = result;
        console.log(JSON.stringify({ ...totals, base: { ...totals.base, timed: undefined }, opt: { ...totals.opt, timed: undefined } }));
        console.log('base timed', JSON.stringify(totals.base.timed));
        console.log('opt timed', JSON.stringify(totals.opt.timed));
        for (const project of result.projects) {
            console.log(`project ${project.id}\t costumes ${project.costumes}\tequal ${project.equal}\tmain ${project.base.mainMs}/${project.opt.mainMs}\telapsed ${project.base.elapsed}/${project.opt.elapsed}`);
        }
    }
    const totals = sumRuns(runs);
    const rendererRevision = name => {
        try {
            return readFileSync(`${name}.sha`, 'utf8').trim();
        } catch {
            return null;
        }
    };
    const result = {repetitions, totals, renderers: {base: rendererRevision('base-web'), opt: rendererRevision('opt-web')}, runs};
    mkdirSync('out', { recursive: true });
    writeFileSync('out/asset-compare.json', JSON.stringify(result, null, 2));
    console.log('all repetitions', JSON.stringify({ ...totals, base: { ...totals.base, timed: undefined }, opt: { ...totals.opt, timed: undefined } }));
    if (totals.mismatchedCostumes) process.exitCode = 1;
} finally {
    server.close();
}
