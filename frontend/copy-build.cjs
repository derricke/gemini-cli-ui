const fs = require('fs');
const path = require('path');

const dest = process.platform === 'win32' 
  ? path.join(process.env.USERPROFILE || '', 'Desktop', 'Command-Center.exe')
  : '/mnt/c/Users/derri/Desktop/Command-Center.exe';

const distDir = path.join(__dirname, 'dist-electron');
if (!fs.existsSync(distDir)) {
  console.log('dist-electron directory not found');
  process.exit(0);
}

const files = fs.readdirSync(distDir);
// The portable file generated is just "frontend 0.0.0.exe"
// We look for the one that does not have "Setup" in the name
const portableExe = files.find(f => f.endsWith('.exe') && !f.includes('Setup') && !f.includes('blockmap'));

if (portableExe) {
  fs.copyFileSync(path.join(distDir, portableExe), dest);
  console.log(`\n✅ Successfully copied standalone app to: ${dest}`);
} else {
  console.log('\n⚠️ Executable not found in dist-electron.');
}
