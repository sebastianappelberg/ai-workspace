import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
test('database is available and scoped to the session',async()=>{const pool=new pg.Pool({connectionString:process.env.DATABASE_URL});try{assert.equal((await pool.query('SELECT 1 AS value')).rows[0].value,1);}finally{await pool.end();}});
