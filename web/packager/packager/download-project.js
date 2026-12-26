// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this file,
// You can obtain one at https://mozilla.org/MPL/2.0/.
//
// Derived from TurboWarp/packager@33ff9ff. FastWarp changes are described in web/packager/UPSTREAM-CHANGES.md.

import optimizeSb3Json from './minify/sb3.js';
import {downloadProjectFromBuffer} from '@turbowarp/sbdl';

const unknownAnalysis = () => ({
  stageVariables: [],
  stageComments: [],
  usesMusic: true,
  usesSteamworks: false,
  extensions: [],
  // Scratch 2 conversion is not proved here, so hardware and other large optional extensions
  // stay available.
  usesOmittedExtensions: true,
});

const analyzeScratch2 = (projectData) => {
  const stageVariables = (projectData.variables || [])
    .map(({name, isPersistent}) => ({
      name,
      isCloud: isPersistent
    }));
  // This may have some false positives, but that's okay.
  const stringified = JSON.stringify(projectData);
  const usesMusic = stringified.includes('drum:duration:elapsed:from:') ||
    stringified.includes('playDrum') ||
    stringified.includes('noteOn:duration:elapsed:from:');
  return {
    ...unknownAnalysis(),
    stageVariables,
    usesMusic
  };
};

export const analyzeScratch3 = (projectData) => {
  const stage = projectData.targets[0];
  if (!stage || !stage.isStage) {
    throw new Error('Project does not have stage');
  }
  const stageVariables = Object.values(stage.variables)
    .map(([name, _value, cloud]) => ({
      name,
      isCloud: !!cloud
    }));
  const stageComments = Object.values(stage.comments)
    .map((i) => i.text);
  // The samples are unreachable when no music block exists, even if the extension is listed:
  // an exported project cannot add blocks, and instrument choice happens only through those blocks.
  // Scan the blocks rather than trusting the extensions array: scratch-vm derives the extensions
  // it loads from block opcodes, so a stale or missing array entry is not authoritative.
  const usesMusic = projectData.targets.some(target =>
    Object.values(target.blocks || {}).some(block => String(block && block.opcode || '').startsWith('music_')));
  const usesSteamworks = projectData.extensions.includes('steamworks');
  const extensions = projectData.extensionURLs ? Object.values(projectData.extensionURLs) : [];
  // The min scaffolding leaves out large extensions that an exported project cannot add after
  // packaging. Pen and music stay because they are small or share the embedded sample pack.
  const omitted = new Set(['wedo2', 'microbit', 'ev3', 'makeymakey', 'boost', 'gdxfor', 'text2speech', 'translate', 'videoSensing']);
  const omittedOpcode = opcode => {
    opcode = String(opcode || '');
    return omitted.has(opcode.slice(0, opcode.indexOf('_')));
  };
  const usesOmittedExtensions = projectData.extensions.some(extension => omitted.has(extension)) ||
    (projectData.monitors || []).some(monitor => omittedOpcode(monitor && monitor.opcode)) ||
    projectData.targets.some(target => Object.values(target.blocks || {}).some(block => omittedOpcode(block && block.opcode)));
  return {
    ...unknownAnalysis(),
    stageVariables,
    stageComments,
    usesMusic,
    usesSteamworks,
    extensions,
    usesOmittedExtensions
  };
};

const mutateScratch3InPlace = (projectData) => {
  const makeImpliedCloudVariables = (projectData) => {
    const stage = projectData.targets.find((i) => i.isStage);
    if (stage) {
      for (const variable of Object.values(stage.variables)) {
        const name = variable[0];
        if (typeof name === 'string' && name.startsWith('☁')) {
          variable[2] = true;
        }
      }
    }
  };

  const disableNonsenseCloudVariables = (projectData) => {
    const DISABLE_CLOUD_VARIABLES = [
      // The "original" Sprunki project includes a cloud variable presumably used to detect who
      // clicked on the report button. That seems like a Scratch community guidelines violation but
      // that's not our job to enforce. This affects us because these games are very popular and
      // create thousands of unnecessary concurrent cloud variable connections for a feature that
      // can't work because there is no report button to click on.
      '☁ potential reporters'
    ];

    // I want a more general solution here that automatically disables all unused cloud variables,
    // but making that work in the presence of various unknown extensions seems non-trivial.

    const stage = projectData.targets.find((i) => i.isStage);
    if (stage) {
      for (const variable of Object.values(stage.variables)) {
        // variable is [name, value, isCloud?]
        // isCloud's only allowed values are "not defined" or "true". scratch-parser rejects "false".
        if (variable[2] && DISABLE_CLOUD_VARIABLES.includes(variable[0])) {
          variable.length = 2;
        }
      }
    }
  };

  // Order matters -- check for implied cloud variables before disabling some of them.
  makeImpliedCloudVariables(projectData);
  disableNonsenseCloudVariables(projectData);
  optimizeSb3Json(projectData);
};

export const downloadProject = async (projectData, progressCallback = () => {}, signal) => {
  let analysis = unknownAnalysis();

  const options = {
    signal,

    onProgress(type, loaded, total) {
      progressCallback(type, loaded, total);
    },

    processJSON(type, projectData) {
      if (type === 'sb3') {
        mutateScratch3InPlace(projectData);
        analysis = analyzeScratch3(projectData);
        return projectData;
      }
      if (type === 'sb2') {
        analysis = analyzeScratch2(projectData);
      }
    }
  };

  const project = await downloadProjectFromBuffer(projectData, options);
  if (project.type !== 'sb3') {
    project.type = 'blob';
  }
  project.analysis = analysis;
  return project;
};
