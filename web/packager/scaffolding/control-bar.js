// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this file,
// You can obtain one at https://mozilla.org/MPL/2.0/.
//
// Derived from TurboWarp/packager@33ff9ff. FastWarp changes are described in web/packager/UPSTREAM-CHANGES.md.

import styles from './style.css';

class ControlBar {
  constructor () {
    this.hasItem = false;
    this.root = document.createElement('div');
    this.root.className = styles.controlsBar;
    this.start = document.createElement('div');
    this.end = document.createElement('div');
    this.root.appendChild(this.start);
    this.root.appendChild(this.end);
  }

  addToStart (el) {
    this.hasItem = true;
    this.start.appendChild(el);
  }

  addToEnd (el) {
    this.hasItem = true;
    this.end.appendChild(el);
  }

  computeHeight () {
    if (!this.hasItem) {
      return 0;
    }
    return this.root.getBoundingClientRect().height;
  }
}

export default ControlBar;
