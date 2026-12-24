// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this file,
// You can obtain one at https://mozilla.org/MPL/2.0/.
//
// Derived from TurboWarp/packager@33ff9ff. FastWarp changes are described in web/packager/UPSTREAM-CHANGES.md.

const fs = require('fs');
const path = require('path');

const languageNames = require('scratch-translate-extension-languages');
const menuMap = languageNames.menuMap;
for (const [languageCode, languageMenu] of Object.entries(menuMap)) {
  const keepLanguages = [
    languageCode,
    languageCode.split('-')[0]
  ];
  const newMenu = languageMenu.filter(({code}) => keepLanguages.includes(code));
  // Empty list can cause crashes at runtime
  if (newMenu.length === 0) {
    throw new Error('menuMap is empty for ' + languageCode);
  }
  menuMap[languageCode] = newMenu;
}
delete languageNames.spokenLanguages;

fs.writeFileSync(path.join(__dirname, 'languages.json'), JSON.stringify(languageNames));
