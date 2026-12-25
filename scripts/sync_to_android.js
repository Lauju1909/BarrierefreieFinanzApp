const fs = require('fs');
const path = require('path');

const srcDir = path.resolve(__dirname, '..');
const androidDir = path.resolve(__dirname, '..', '..', 'BarrierefreieFinanzApp_Android');

if (!fs.existsSync(androidDir)) {
  console.error('Android directory not found:', androidDir);
  process.exit(1);
}

// 1. Copy to www
const wwwDir = path.join(androidDir, 'www');
if (fs.existsSync(wwwDir)) {
  for (const file of ['index.html', 'app.js', 'sync_engine.js', 'style.css', 'version.json']) {
    if (fs.existsSync(path.join(srcDir, file))) {
      fs.copyFileSync(path.join(srcDir, file), path.join(wwwDir, file));
    }
  }
  console.log('✓ Synced index.html, app.js, sync_engine.js, style.css, version.json to www/');
}

// 2. Copy to assets/public if exists
const assetsDir = path.join(androidDir, 'android', 'app', 'src', 'main', 'assets', 'public');
if (fs.existsSync(assetsDir)) {
  for (const file of ['index.html', 'app.js', 'sync_engine.js', 'style.css', 'version.json']) {
    if (fs.existsSync(path.join(srcDir, file))) {
      fs.copyFileSync(path.join(srcDir, file), path.join(assetsDir, file));
    }
  }
  console.log('✓ Synced to android/app/src/main/assets/public/');
}

// 3. Update package.json
const verJson = JSON.parse(fs.readFileSync(path.join(srcDir, 'version.json'), 'utf8'));
const currentVersion = verJson.version || '6.9.75';
const patchNum = parseInt(currentVersion.split('.')[2] || '75', 10);

const pkgPath = path.join(androidDir, 'package.json');
if (fs.existsSync(pkgPath)) {
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  pkg.version = currentVersion;
  fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2), 'utf8');
  console.log(`✓ Updated package.json to ${currentVersion}`);
}

// 4. Update build.gradle
const gradlePath = path.join(androidDir, 'android', 'app', 'build.gradle');
if (fs.existsSync(gradlePath)) {
  let gradle = fs.readFileSync(gradlePath, 'utf8');
  gradle = gradle.replace(/versionCode \d+/, `versionCode ${patchNum}`);
  gradle = gradle.replace(/versionName "[^"]+"/, `versionName "${currentVersion}"`);
  fs.writeFileSync(gradlePath, gradle, 'utf8');
  console.log(`✓ Updated build.gradle (versionCode ${patchNum}, versionName "${currentVersion}")`);
}

console.log('Android sync complete!');
