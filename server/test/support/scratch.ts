/**
 * Databases of a test's own, for a suite whose subject is a whole database rather than its rows.
 *
 * Bringing a schema forward and putting a backup back both replace what every other suite is
 * standing on, so neither can happen in the shared one.
 */
import { loadConfig } from '../../src/config.js';
import { connect, type Db } from '../../src/db.js';

/** Where a database of this name is, on the server the suites already use. */
export const scratchUrl = (name: string): string => {
  const url = new URL(loadConfig().databaseUrl ?? 'postgres:///syncserver_dev?host=/var/run/postgresql');
  url.pathname = `/${name}`;
  return url.toString();
};

export const scratchDatabases = () => {
  const admin = connect(loadConfig().databaseUrl);
  const made: string[] = [];
  return {
    /** A fresh, empty database: the state a first start meets. The caller closes the pool. */
    async empty(name: string): Promise<Db> {
      await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.query(`CREATE DATABASE ${name}`);
      made.push(name);
      return connect(scratchUrl(name));
    },
    /**
     * FORCE, because a test that failed before closing its pool would otherwise leave a database
     * nobody can drop and the next run cannot create.
     */
    async drop(): Promise<void> {
      for (const name of made) await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.close();
    },
  };
};
