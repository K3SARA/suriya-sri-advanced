// Builds prisma/template.db: an EMPTY SQLite database with the current schema.
// The desktop installer ships this file as the client's starting database, so
// the developer's working database (prisma/distributor.db) never leaves this machine.
// On first start the server creates the administrator account (admin / admin123,
// which must be changed at first login).
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const templatePath = path.join(root, 'prisma', 'template.db');
const schema = fs.readFileSync(path.join(root, 'prisma', 'schema.prisma'), 'utf8');

if (!/provider\s*=\s*"sqlite"/.test(schema)) {
  console.error('[Template DB] prisma/schema.prisma is not using sqlite. Run scripts/prepare-prisma.js without a Postgres DATABASE_URL first.');
  process.exit(1);
}

for (const file of [templatePath, `${templatePath}-journal`]) {
  if (fs.existsSync(file)) fs.unlinkSync(file);
}

execFileSync(
  process.execPath,
  [path.join(root, 'node_modules', 'prisma', 'build', 'index.js'), 'db', 'push', '--skip-generate'],
  {
    cwd: root,
    stdio: 'inherit',
    // Relative SQLite paths resolve against the schema folder: this is prisma/template.db
    env: { ...process.env, DATABASE_URL: 'file:./template.db' }
  }
);

if (!fs.existsSync(templatePath)) {
  console.error('[Template DB] prisma db push did not create prisma/template.db');
  process.exit(1);
}
console.log(`[Template DB] Empty starting database ready: ${templatePath}`);
