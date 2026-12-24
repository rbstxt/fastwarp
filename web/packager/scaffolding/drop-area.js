// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this file,
// You can obtain one at https://mozilla.org/MPL/2.0/.
//
// Derived from TurboWarp/packager@33ff9ff. FastWarp changes are described in web/packager/UPSTREAM-CHANGES.md.

import styles from './style.css';
import {readAsText} from '../common/readers.js';

class DropArea {
  constructor (el, callback) {
    this.el = el;
    this.callback = callback;
    this.el.addEventListener('dragover', this.ondragover.bind(this));
    this.el.addEventListener('dragleave', this.ondragleave.bind(this));
    this.el.addEventListener('drop', this.ondrop.bind(this));
  }

  ondragover (e) {
    if (e.dataTransfer.types.includes('Files')) {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      this.el.classList.add(styles.dropping);
    }
  }

  ondragleave (e) {
    e.preventDefault();
    this.el.classList.remove(styles.dropping);
  }

  ondrop (e) {
    e.preventDefault();
    this.el.classList.remove(styles.dropping);
    if (e.dataTransfer.types.includes('Files') && e.dataTransfer.files.length > 0) {
      Promise.all(Array.from(e.dataTransfer.files).map(readAsText))
        .then((texts) => {
          this.callback(texts);
        });
    }
  }
}

export default DropArea;
