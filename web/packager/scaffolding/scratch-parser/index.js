// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this file,
// You can obtain one at https://mozilla.org/MPL/2.0/.
//
// Derived from TurboWarp/packager@33ff9ff. FastWarp changes are described in web/packager/UPSTREAM-CHANGES.md.

const promisify = (functionWithCallback) => (...args) => new Promise((resolve, reject) => {
    functionWithCallback(...args, (err, result) => {
        if (err) {
            if (typeof err === 'string') {
                // This will at least give a partial error stack.
                reject(new Error(err));
            } else {
                reject(err);
            }
        } else {
            resolve(result);
        }
    });
});

var unpack = promisify(require('./lib/unpack'));
var parse = promisify(require('./lib/parse'));
var validate = promisify(require('./lib/validate'));

module.exports = function (input, isSprite, callback) {
    unpack(input, isSprite)
        .then(function (unpackedProject) {
            return parse(unpackedProject[0])
                .then(validate.bind(null, isSprite))
                .then(function (validatedProject) {
                    return [validatedProject, unpackedProject[1]];
                });
        })
        .then(callback.bind(null, null), callback);
};
