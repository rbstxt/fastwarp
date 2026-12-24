// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this file,
// You can obtain one at https://mozilla.org/MPL/2.0/.
//
// Derived from TurboWarp/packager@33ff9ff. FastWarp changes are described in web/packager/UPSTREAM-CHANGES.md.

module.exports = function (isSprite, input, callback) {
    if ('objName' in input) {
        input.projectVersion = 2;
        return callback(null, input);
    }
    if (isSprite) {
        if ('name' in input) {
            input.projectVersion = 3;
            return callback(null, input);
        }
    } else {
        if ('targets' in input) {
            input.projectVersion = 3;
            return callback(null, input);
        }
    }
    callback(new Error('Could not parse as a valid SB2 or SB3 project.'));
};
