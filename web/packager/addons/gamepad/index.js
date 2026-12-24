// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this file,
// You can obtain one at https://mozilla.org/MPL/2.0/.
//
// Derived from TurboWarp/packager@33ff9ff. FastWarp changes are described in web/packager/UPSTREAM-CHANGES.md.

import gamepadUserscript from './userscript.js';
import gamepadUserstyle from './style.css?raw'

const addStylesheet = (css) => {
  const stylesheet = document.createElement('style');
  stylesheet.textContent = css;
  document.head.appendChild(stylesheet);
};

const run = ({ scaffolding, options }) => {
  gamepadUserscript(scaffolding, options.pointerlock);
  addStylesheet(gamepadUserstyle);
};

export default run;
