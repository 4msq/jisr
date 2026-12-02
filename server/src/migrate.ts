import { loadConfig } from './config.js';
import { openDatabase, runMigrations } from './db.js';

const config = loadConfig();
const db = openDatabase(config.databasePath);
const applied = runMigrations(db);
console.log(
  applied.length > 0
    ? `Applied migrations: ${applied.join(', ')}`
    : 'Database schema is up to date.'
);
db.close();
