// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this file,
// You can obtain one at https://mozilla.org/MPL/2.0/.
//
// Derived from TurboWarp/packager@33ff9ff. FastWarp changes are described in web/packager/UPSTREAM-CHANGES.md.

import {setAdapter} from '../adapter.js';
import Packager from '../packager.js';
import WebAdapter from './adapter.js';

setAdapter(new WebAdapter());

export default Packager;
