// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this file,
// You can obtain one at https://mozilla.org/MPL/2.0/.
//
// Derived from TurboWarp/packager@33ff9ff. FastWarp changes are described in web/packager/UPSTREAM-CHANGES.md.

import gamepad from './gamepad/index.js';
import pointerlock from './pointerlock.js';
import specialCloudBehaviors from './special-cloud-behaviors.js';
import unsafeCloudBehaviors from './unsafe-cloud-behaviors.js';
import pause from './pause.js';

const run = (scaffolding, options) => {
  const api = {
    scaffolding,
    options
  };

  if (options.gamepad) gamepad(api);
  if (options.pointerlock) pointerlock(api);
  if (options.specialCloudBehaviors) specialCloudBehaviors(api);
  if (options.unsafeCloudBehaviors) unsafeCloudBehaviors(api);
  if (options.pause) pause(api);
};

window.ScaffoldingAddons = {
  run
};
