// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this file,
// You can obtain one at https://mozilla.org/MPL/2.0/.
//
// Derived from TurboWarp/packager@33ff9ff. FastWarp changes are described in web/packager/UPSTREAM-CHANGES.md.

import assetCache from './cache.js';
import request from '../../common/request.js';
import {readAsURL, readAsArrayBuffer} from '../../common/readers.js';
import defaultIcon from '../images/default-icon.png';

class WebAdapter {
  async scaffoldingManifest (abortTarget) {
    if (!this._scaffoldingManifest) {
      const manifestURL = new URL('/packager/scaffolding-manifest.json', location.origin).href;
      this._scaffoldingManifest = request({
        url: manifestURL,
        type: 'json',
        abortTarget
      });
    }
    return this._scaffoldingManifest;
  }

  async fetchLocalScaffolding (asset, type, progressCallback, abortTarget) {
    const manifest = await this.scaffoldingManifest(abortTarget);
    const file = manifest[asset.localScaffolding];
    if (!file) throw new Error(`Missing scaffolding asset in manifest: ${asset.localScaffolding}`);
    return request({
      url: new URL(`/${file}`, location.origin).href,
      type,
      estimatedSize: asset.estimatedSize,
      progressCallback,
      abortTarget
    });
  }

  async fetchPackagerBinary (name, abortTarget) {
    const manifest = await this.scaffoldingManifest(abortTarget);
    const file = manifest.binaries && manifest.binaries[name];
    if (!file) throw new Error(`Missing packager binary in manifest: ${name}`);
    return request({
      url: new URL(`/${file}`, location.origin).href,
      type: 'arraybuffer',
      abortTarget
    });
  }

  getCachedAsset (asset) {
    return assetCache.get(asset)
  }

  async cacheAsset (asset, result) {
    await assetCache.set(asset, result);
  }

  getAppIcon (file) {
    if (!file) {
      return request({
        url: defaultIcon,
        type: 'arraybuffer'
      });
    }
    // Convert to PNG
    if (file.type === 'image/png') {
      return readAsArrayBuffer(file);
    }
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const image = new Image();
      image.onload = () => {
        image.onload = null;
        image.onerror = null;
        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          reject(new Error('Cannot get rendering context for icon conversion'));
          return;
        }
        canvas.width = image.width;
        canvas.height = image.height;
        ctx.drawImage(image, 0, 0);
        canvas.toBlob((blob) => {
          URL.revokeObjectURL(url);
          resolve(readAsArrayBuffer(blob));
        });
      };
      image.onerror = () => {
        image.onload = null;
        image.onerror = null;
        reject(new Error('Cannot load icon'));
      };
      image.src = url;
    });
  }

  readAsURL (file, debugInfo) {
    return readAsURL(file)
      .catch((err) => {
        throw new Error(`${debugInfo}: ${err}`);
      });
  }

  fetchExtensionScript (url) {
    return request({
      type: 'text',
      url: url
    });
  }
}

export default WebAdapter;
