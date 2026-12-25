const { createHash } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

// Read the same committed metadata through either the app queue or a separate connection.
async function snapshot(db, requestId) {
  const databases = await db.all('PRAGMA database_list');
  const journal = await db.get('PRAGMA journal_mode');
  const count = await db.get('SELECT COUNT(*) AS count FROM sources WHERE request_id=?', [requestId]);
  const request = await db.get('SELECT status,owner_id FROM requests WHERE id=?', [requestId]);
  const sources = await db.all('SELECT id,normalized_url,content FROM sources WHERE request_id=? ORDER BY id', [requestId]);
  return {
    databasePath: databases.find(database => database.name === 'main')?.file,
    journalMode: journal.journal_mode,
    count: count.count,
    request,
    sources: sources.map(source => ({
      id: source.id,
      normalizedUrl: source.normalized_url,
      contentHash: createHash('sha256').update(source.content || '').digest('hex'),
    })),
  };
}

async function readOnlySnapshot(databasePath, requestId) {
  const connection = new DatabaseSync(databasePath, { readOnly: true });
  const query = method => (sql, params = []) => connection.prepare(sql)[method](...params);
  try {
    connection.exec('PRAGMA busy_timeout = 5000');
    return await snapshot({ get: query('get'), all: query('all') }, requestId);
  } finally {
    connection.close();
  }
}

if (require.main === module) {
  readOnlySnapshot(process.argv[2], process.argv[3]).then(result => {
    process.stdout.write(JSON.stringify(result) + '\n');
  }).catch(error => {
    console.error(`${error.code || 'SQLITE_READ_FAILED'}: ${error.message}`);
    process.exitCode = 1;
  });
}
module.exports = { snapshot };
