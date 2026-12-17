// Put the app icon and version info into the Windows .exe (pure JS, no Wine needed).
// usage: node set-exe-info.js <exe> <ico> <version> <product name>
const fs = require('fs');
const ResEdit = require('resedit');
const [exePath, icoPath, version, product] = process.argv.slice(2);
const exe = ResEdit.NtExecutable.from(fs.readFileSync(exePath), { ignoreCert: true });
const res = ResEdit.NtExecutableResource.from(exe);
const ico = ResEdit.Data.IconFile.from(fs.readFileSync(icoPath));
const groups = ResEdit.Resource.IconGroupEntry.fromEntries(res.entries);
const iconId = groups.length ? groups[0].id : 1;
const lang = groups.length ? groups[0].lang : 1033;
ResEdit.Resource.IconGroupEntry.replaceIconsForResource(res.entries, iconId, lang, ico.icons.map((i) => i.data));
const vi = ResEdit.Resource.VersionInfo.fromEntries(res.entries)[0] || ResEdit.Resource.VersionInfo.createEmpty();
const v = version.split('.').map(Number).concat([0, 0, 0]).slice(0, 4);
vi.setFileVersion(...v, 1033); vi.setProductVersion(...v, 1033);
vi.setStringValues({ lang: 1033, codepage: 1200 }, {
  ProductName: product, FileDescription: product, CompanyName: 'G-code Sim',
  OriginalFilename: product + '.exe', InternalName: product, LegalCopyright: 'MIT',
  FileVersion: version, ProductVersion: version
});
vi.outputToResourceEntries(res.entries);
res.outputResource(exe);
fs.writeFileSync(exePath, Buffer.from(exe.generate()));
console.log('exe icon + version set:', exePath);
