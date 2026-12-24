// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this file,
// You can obtain one at https://mozilla.org/MPL/2.0/.
//
// Derived from TurboWarp/packager@33ff9ff. FastWarp changes are described in web/packager/UPSTREAM-CHANGES.md.

class Image {
  constructor (mimeType, data) {
    this.mimeType = mimeType;
    this.buffer = Buffer.from(data);
  }

  readAsURL() {
    return `data:${this.mimeType};base64,${this.buffer.toString('base64')}`;
  }

  readAsBuffer() {
    return this.buffer;
  }
}

export default Image;
