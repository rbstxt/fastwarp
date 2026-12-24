// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this file,
// You can obtain one at https://mozilla.org/MPL/2.0/.
//
// Derived from TurboWarp/packager@33ff9ff. FastWarp changes are described in web/packager/UPSTREAM-CHANGES.md.

import {ScratchStorage} from './scratch-libraries.js';

class StorageWithProgress extends ScratchStorage {
  constructor () {
    super();

    this._totalAssets = 0;
    this._loadedAssets = 0;
  }

  _updateProgress () {
    if (this.onprogress) {
      this.onprogress(this._totalAssets, this._loadedAssets);
    }
  }

  load (assetType, asset, assetFormat) {
    const isAsset = (
      assetType === this.AssetType.ImageBitmap ||
      assetType === this.AssetType.ImageVector ||
      assetType === this.AssetType.Sound ||
      assetType === this.AssetType.Font
    );
    if (isAsset) {
      this._totalAssets++;
      this._updateProgress();
      return super.load(assetType, asset, assetFormat)
        .then((loadedAsset) => {
          this._loadedAssets++;
          this._updateProgress();
          return loadedAsset;
        });
    }
    return super.load(assetType, asset, assetFormat);
  }
}

export default StorageWithProgress;
