// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this file,
// You can obtain one at https://mozilla.org/MPL/2.0/.
//
// Derived from TurboWarp/packager@33ff9ff. FastWarp changes are described in web/packager/UPSTREAM-CHANGES.md.

const SCAFFOLDING_BUILD_ID = process.env.SCAFFOLDING_BUILD_ID;

const verifyBuildId = (buildId, source) => {
  if (source.endsWith('=^..^=')) {
    return source.endsWith(`${buildId} =^..^=`);
  }
  return true;
};

export {
  SCAFFOLDING_BUILD_ID as buildId,
  verifyBuildId
};
