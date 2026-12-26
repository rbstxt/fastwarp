// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this file,
// You can obtain one at https://mozilla.org/MPL/2.0/.
//
// Derived from TurboWarp/packager@33ff9ff. FastWarp changes are described in web/packager/UPSTREAM-CHANGES.md.

import {inflate} from 'pako';
import * as Scaffolding from './scaffolding.js';

if (window.Scaffolding) {
  throw new Error('Scaffolding already exists on this page');
}

if (process.env.NODE_ENV !== 'production') {
  console.log('This is not a production build. Set NODE_ENV to production or use `npm run build-prod` for improved file size and performance (This message will go away).');
}

window.Scaffolding = Scaffolding;
// Embedded compiled projects may be inspected before BloodWarp's lazily imported engine module
// has run, so the inflater they share belongs to the scaffolding itself.
window.FASTWARP_INFLATE = inflate;
